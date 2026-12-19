import { beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_INPUT_CHARS } from "@/lib/schemas";

const { summarizeMock, repairMock } = vi.hoisted(() => ({
  summarizeMock: vi.fn(),
  repairMock: vi.fn(),
}));

vi.mock("@/lib/llm", () => {
  class LlmError extends Error {
    constructor(
      public readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return { summarizeWithLlm: summarizeMock, repairWithLlm: repairMock, LlmError };
});

import { POST } from "@/app/api/summarize/route";
import { LlmError } from "@/lib/llm";
import { resetRateLimitStore } from "@/lib/rate-limit";

const RESULT = {
  summary: "Команда договорилась выпустить первую версию в пятницу.",
  tasks: [
    {
      title: "Подготовить макет",
      description: "Главную страницу и карточку тарифа.",
      requirements: ["Использовать новый шрифт"],
      assignee: "Аня",
      deadline: null,
    },
    {
      title: "Проверить форму",
      description: "",
      requirements: [],
      assignee: "Борис",
      deadline: null,
    },
  ],
};

function makeRequest(body: string, ip = "10.0.0.1", contentType = "application/json") {
  return new Request("http://localhost/api/summarize", {
    method: "POST",
    headers: { "content-type": contentType, "x-forwarded-for": ip },
    body,
  });
}

describe("POST /api/summarize", () => {
  beforeEach(() => {
    summarizeMock.mockReset();
    repairMock.mockReset();
    repairMock.mockResolvedValue(null);
    resetRateLimitStore();
    process.env.RATE_LIMIT_MAX = "10";
    process.env.RATE_LIMIT_WINDOW_SECONDS = "600";
    // Базовые тесты маршрута выполняются с выключенной поствалидацией;
    // конвейер валидации покрыт отдельным describe ниже.
    process.env.VALIDATION_DISABLED = "1";
  });

  it("возвращает результат с reviewFlags и запрещает кэширование", async () => {
    summarizeMock.mockResolvedValue(RESULT);
    const response = await POST(makeRequest(JSON.stringify({ text: "Текст встречи" })));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ...RESULT, reviewFlags: [] });
    expect(summarizeMock).toHaveBeenCalledWith("Текст встречи");
  });

  it("задача-зависимость помечается reviewFlags, но задачи не изменяются", async () => {
    const depResult = {
      summary: "Смету обещали согласовать; бонусы выплатят после согласования.",
      tasks: [
        {
          title: "Согласовать смету с подрядчиком",
          description: "Обещали прислать смету до конца недели.",
          requirements: [],
          assignee: null,
          deadline: null,
        },
        {
          title: "Выплатить квартальные бонусы",
          description: "Выплатить после согласования сметы.",
          requirements: [],
          assignee: "Аня",
          deadline: null,
        },
      ],
    };
    const transcript =
      "Обещали прислать смету до конца недели. Аня выплатит бонусы после согласования сметы.";
    summarizeMock.mockResolvedValue(depResult);

    const response = await POST(makeRequest(JSON.stringify({ text: transcript })));
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.reviewFlags).toHaveLength(1);
    expect(body.reviewFlags[0]).toMatchObject({
      taskIndex: 0,
      title: "Согласовать смету с подрядчиком",
      assignee: null,
    });
    expect(body.reviewFlags[0].reasons.length).toBeGreaterThan(0);
    expect(body.reviewFlags[0].dependentTasks).toEqual(["Выплатить квартальные бонусы"]);
    // Пометка не меняет сами задачи.
    expect(body.tasks).toEqual(depResult.tasks);
  });

  it("чистый результат отдаёт пустой список reviewFlags", async () => {
    summarizeMock.mockResolvedValue(RESULT);
    const response = await POST(
      makeRequest(JSON.stringify({ text: "Аня подготовит макет до среды. Борис проверит форму." })),
    );
    const body = await response.json();
    expect(body.reviewFlags).toEqual([]);
  });

  it("отклоняет пустой текст и одни пробелы без вызова модели", async () => {
    for (const text of ["", "   \n  "]) {
      const response = await POST(makeRequest(JSON.stringify({ text })));
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.code).toBe("INVALID_INPUT");
      expect(body.error.retryable).toBe(false);
    }
    expect(summarizeMock).not.toHaveBeenCalled();
  });

  it("отклоняет слишком длинный текст кодом 413", async () => {
    const response = await POST(
      makeRequest(JSON.stringify({ text: "а".repeat(MAX_INPUT_CHARS + 1) })),
    );
    expect(response.status).toBe(413);
    expect((await response.json()).error.code).toBe("INPUT_TOO_LONG");
    expect(summarizeMock).not.toHaveBeenCalled();
  });

  it("отклоняет некорректный JSON", async () => {
    const response = await POST(makeRequest("{broken"));
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("INVALID_JSON");
  });

  it("преобразует таймаут модели в 504 с возможностью повтора", async () => {
    summarizeMock.mockRejectedValue(new LlmError("MODEL_TIMEOUT", "timeout"));
    const response = await POST(makeRequest(JSON.stringify({ text: "Встреча" })));
    expect(response.status).toBe(504);
    const body = await response.json();
    expect(body.error).toMatchObject({ code: "MODEL_TIMEOUT", retryable: true });
  });

  it("преобразует невалидный ответ модели в 502", async () => {
    summarizeMock.mockRejectedValue(new LlmError("INVALID_MODEL_OUTPUT", "schema"));
    const response = await POST(makeRequest(JSON.stringify({ text: "Встреча" })));
    expect(response.status).toBe(502);
    expect((await response.json()).error.code).toBe("INVALID_MODEL_OUTPUT");
  });

  it("не раскрывает детали ошибки конфигурации", async () => {
    summarizeMock.mockRejectedValue(new LlmError("CONFIG", "ROUTERAI_API_KEY is not configured"));
    const response = await POST(makeRequest(JSON.stringify({ text: "Встреча" })));
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error.code).toBe("INTERNAL_ERROR");
    expect(body.error.message).not.toContain("ROUTERAI");
  });

  it("ограничивает частоту запросов и возвращает Retry-After", async () => {
    process.env.RATE_LIMIT_MAX = "1";
    summarizeMock.mockResolvedValue(RESULT);

    const first = await POST(makeRequest(JSON.stringify({ text: "Первая встреча" }), "10.0.0.2"));
    const second = await POST(makeRequest(JSON.stringify({ text: "Вторая встреча" }), "10.0.0.2"));

    expect(first.status).toBe(200);
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBeTruthy();
    const body = await second.json();
    expect(body.error).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(body.error.retryAfterSeconds).toBeGreaterThan(0);
  });

  describe("поствалидация R5.5", () => {
    beforeEach(() => {
      process.env.VALIDATION_DISABLED = "0";
    });

    const TRANSCRIPT =
      "Аня: Подготовь макет главной страницы до пятницы. Борис: Проверю форму заявки.";

    it("чистый результат проходит со статусом clean без коррекции", async () => {
      summarizeMock.mockResolvedValue(RESULT);
      const response = await POST(
        makeRequest(JSON.stringify({ text: "Аня: Подготовь макет главной страницы. Борис: Проверю форму заявки." })),
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.validation.status).toBe("clean");
      expect(repairMock).not.toHaveBeenCalled();
    });

    it("потерянный срок восстанавливается детерминированно (Tier 1)", async () => {
      const withLost = {
        ...RESULT,
        tasks: [
          {
            title: "Созвониться с подрядчиком",
            description: "Созвонюсь с ними завтра в 16:00 и зафиксирую правки.",
            requirements: [],
            assignee: "Аня",
            deadline: null,
          },
          ...RESULT.tasks.slice(1),
        ],
      };
      const transcriptLost =
        "Аня: Созвонюсь с ними завтра в 16:00 и зафиксирую правки. Борис: Проверю форму заявки.";
      summarizeMock.mockResolvedValue(withLost);
      const response = await POST(makeRequest(JSON.stringify({ text: transcriptLost })));
      const body = await response.json();
      expect(body.tasks[0].deadline).toBe("завтра в 16:00");
      expect(body.validation.status).toBe("fixed");
      expect(repairMock).not.toHaveBeenCalled();
    });

    it("при неудачной коррекции возвращается исходный результат со статусом unresolved", async () => {
      const badAssignee = {
        ...RESULT,
        tasks: [
          RESULT.tasks[0],
          { ...RESULT.tasks[1], assignee: "Клим Самокрылов" },
        ],
      };
      summarizeMock.mockResolvedValue(badAssignee);
      const response = await POST(makeRequest(JSON.stringify({ text: TRANSCRIPT })));
      const body = await response.json();
      expect({ summary: body.summary, tasks: body.tasks }).toEqual({
        summary: badAssignee.summary,
        tasks: badAssignee.tasks,
      });
      expect(body.validation.status).toBe("unresolved");
      expect(repairMock).toHaveBeenCalledTimes(1);
    });

    it("коррекция отклоняется guard-диффом, если правится задача вне списка проблем", async () => {
      const badAssignee = {
        ...RESULT,
        tasks: [
          RESULT.tasks[0],
          { ...RESULT.tasks[1], assignee: "Клим Самокрылов" },
        ],
      };
      const tampered = {
        ...badAssignee,
        tasks: [badAssignee.tasks[1], badAssignee.tasks[0]], // перестановка задач
      };
      summarizeMock.mockResolvedValue(badAssignee);
      repairMock.mockResolvedValue(tampered);
      const response = await POST(makeRequest(JSON.stringify({ text: TRANSCRIPT })));
      const body = await response.json();
      expect(body.tasks).toEqual(badAssignee.tasks);
      expect(body.validation.status).toBe("unresolved");
    });

    it("успешная точечная коррекция проходит guard и возвращается со статусом fixed", async () => {
      const noDeadlineText = "Аня: Подготовь макет главной страницы. Борис: Проверю форму заявки.";
      const badAssignee = {
        ...RESULT,
        tasks: [
          RESULT.tasks[0],
          { ...RESULT.tasks[1], assignee: "Клим Самокрылов" },
        ],
      };
      const repaired = {
        ...badAssignee,
        tasks: [RESULT.tasks[0], { ...RESULT.tasks[1], assignee: "Борис" }],
      };
      summarizeMock.mockResolvedValue(badAssignee);
      repairMock.mockResolvedValue(repaired);
      const response = await POST(makeRequest(JSON.stringify({ text: noDeadlineText })));
      const body = await response.json();
      expect(body.tasks[1].assignee).toBe("Борис");
      expect(body.validation.status).toBe("fixed");
    });
  });
});
