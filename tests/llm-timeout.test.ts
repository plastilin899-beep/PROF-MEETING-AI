import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LlmError, repairWithLlm, summarizeWithLlm } from "@/lib/llm";

/**
 * Юнит-тесты бюджета времени конвейера (R5.20 RELEASE GATE, п. 2 и п. 4).
 * Провайдер эмулируется заглушкой global.fetch:AbortError имитирует
 * таймаут запроса, живые вызовы не выполняются (бюджет этапа 0 ₽).
 */

const VALID_MODEL_PAYLOAD = {
  summary: "Команда договорилась выпустить первую версию в пятницу.",
  tasks: [
    {
      title: "Подготовить макет",
      description: "Главную страницу и карточку тарифа.",
      requirements: ["Использовать новый шрифт"],
      assignee: "Аня",
      deadline: null,
    },
  ],
};

const CHAT_RESPONSE = {
  choices: [
    {
      message: { content: JSON.stringify(VALID_MODEL_PAYLOAD) },
      finish_reason: "stop",
    },
  ],
};

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as unknown as Response;
}

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

const llmSource = readFileSync(
  fileURLToPath(new URL("../lib/llm.ts", import.meta.url)),
  "utf8",
);

function extractConstant(name: string): number {
  const match = llmSource.match(new RegExp(`const ${name} = ([\\d_]+);`));
  expect(match, `константа ${name} не найдена в lib/llm.ts`).toBeTruthy();
  return Number(match![1]!.replaceAll("_", ""));
}

const VERCEL_MAX_DURATION_MS = 300_000;
/** Требуемый резерв на завершение ответа платформы. */
const RESERVE_MS = 50_000;

describe("таймаут-бюджет конвейера (R5.20)", () => {
  it("худший сценарий «2 попытки + коррекция» укладывается в 300 с с резервом", () => {
    const requestTimeout = extractConstant("REQUEST_TIMEOUT_MS");
    const maxAttempts = extractConstant("MAX_ATTEMPTS");
    const retryDelay = extractConstant("RETRY_DELAY_MS");
    const repairTimeout = extractConstant("REPAIR_TIMEOUT_MS");

    const worstCase =
      requestTimeout * maxAttempts +
      retryDelay * (maxAttempts - 1) +
      repairTimeout;

    expect(requestTimeout).toBe(90_000);
    expect(maxAttempts).toBe(2);
    expect(repairTimeout).toBe(60_000);
    expect(worstCase).toBeLessThanOrEqual(VERCEL_MAX_DURATION_MS - RESERVE_MS);
  });

  it("maxDuration маршрута равен 300 с", () => {
    const routeSource = readFileSync(
      fileURLToPath(new URL("../app/api/summarize/route.ts", import.meta.url)),
      "utf8",
    );
    expect(routeSource).toMatch(/maxDuration = 300/);
  });
});

describe("исчерпание бюджета попыток анализа", () => {
  beforeEach(() => {
    process.env.ROUTERAI_API_KEY = "test-key";
    delete process.env.LLM_MODEL;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw abortError();
      }),
    );
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("обе попытки по таймауту → MODEL_TIMEOUT, ровно 2 вызова провайдера", async () => {
    const promise = summarizeWithLlm("Текст встречи");
    promise.catch(() => {}); // гасим необработанный отказ до матчеров
    // Продвигаем таймеры сквозь паузу ретрая (700 мс) и таймауты попыток.
    await vi.advanceTimersByTimeAsync(2 * 90_000 + 5_000);

    await expect(promise).rejects.toMatchObject({
      name: "LlmError",
      code: "MODEL_TIMEOUT",
    });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
  });

  it("первая попытка недоступна (503), вторая успешна → результат", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ error: "overloaded" }, 503))
        .mockResolvedValueOnce(jsonResponse(CHAT_RESPONSE)),
    );
    const promise = summarizeWithLlm("Текст встречи");
    await vi.advanceTimersByTimeAsync(90_000);

    const result = await promise;
    expect(result.summary).toBe(VALID_MODEL_PAYLOAD.summary);
    expect(result.tasks).toHaveLength(1);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
  });

  it("ошибка конфигурации (401) не повторяется — 1 вызов", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "unauthorized" }, 401)),
    );
    const promise = summarizeWithLlm("Текст встречи");
    promise.catch(() => {}); // гасим необработанный отказ до матчеров
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(promise).rejects.toBeInstanceOf(LlmError);
    await expect(promise).rejects.toMatchObject({ code: "CONFIG" });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });
});

describe("коррекция repairWithLlm в бюджете времени", () => {
  beforeEach(() => {
    process.env.ROUTERAI_API_KEY = "test-key";
    delete process.env.LLM_MODEL;
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw abortError();
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("таймаут коррекции → null без повторов (ровно 1 вызов)", async () => {
    const result = await repairWithLlm("Текст встречи", VALID_MODEL_PAYLOAD, []);
    expect(result).toBeNull();
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it("успешная коррекция возвращает результат модели", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(CHAT_RESPONSE)));
    const result = await repairWithLlm("Текст встречи", VALID_MODEL_PAYLOAD, []);
    expect(result).not.toBeNull();
    expect(result?.tasks[0]?.title).toBe("Подготовить макет");
  });
});
