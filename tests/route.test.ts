import { beforeEach, describe, expect, it, vi } from "vitest";

const { summarizeMock } = vi.hoisted(() => ({ summarizeMock: vi.fn() }));

vi.mock("@/lib/llm", () => {
  class LlmError extends Error {
    constructor(
      public readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return { summarizeWithLlm: summarizeMock, LlmError };
});

import { POST } from "@/app/api/summarize/route";
import { LlmError } from "@/lib/llm";
import { resetRateLimitStore } from "@/lib/rate-limit";

const RESULT = {
  summary: "Команда договорилась выпустить первую версию в пятницу.",
  tasks: [
    { title: "Подготовить макет", assignee: "Аня", deadline: null },
    { title: "Проверить форму", assignee: "Борис", deadline: null },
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
    resetRateLimitStore();
    process.env.RATE_LIMIT_MAX = "10";
    process.env.RATE_LIMIT_WINDOW_SECONDS = "600";
  });

  it("возвращает результат и запрещает кэширование", async () => {
    summarizeMock.mockResolvedValue(RESULT);
    const response = await POST(makeRequest(JSON.stringify({ text: "Текст встречи" })));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(RESULT);
    expect(summarizeMock).toHaveBeenCalledWith("Текст встречи");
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
    const response = await POST(makeRequest(JSON.stringify({ text: "а".repeat(10_001) })));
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
    summarizeMock.mockRejectedValue(new LlmError("CONFIG", "ANTHROPIC_API_KEY is not configured"));
    const response = await POST(makeRequest(JSON.stringify({ text: "Встреча" })));
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error.code).toBe("INTERNAL_ERROR");
    expect(body.error.message).not.toContain("ANTHROPIC");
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
});
