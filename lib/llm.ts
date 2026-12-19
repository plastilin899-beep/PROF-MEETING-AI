import "server-only";

import { z } from "zod";

import { SYSTEM_PROMPT } from "./prompt";
import { REPAIR_PROMPT, repairUserMessage } from "./repair";
import {
  llmMeetingResultSchema,
  normalizeModelResult,
  type MeetingResult,
} from "./schemas";
import { dedupeTaskDetails } from "./dedupe";
import type { RepairFn } from "./validation";
import type { ValidationIssue } from "./validate";

export type LlmErrorCode =
  | "CONFIG"
  | "MODEL_TIMEOUT"
  | "MODEL_UNAVAILABLE"
  | "INVALID_MODEL_OUTPUT"
  | "MODEL_OUTPUT_TRUNCATED";

export class LlmError extends Error {
  constructor(
    public readonly code: LlmErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

const ROUTERAI_CHAT_URL = "https://routerai.ru/api/v1/chat/completions";
const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1214";
/**
 * Таймауты конвейера подобраны так, чтобы худший сценарий — обе попытки
 * анализа по таймауту плюс таймаут LLM-коррекции — укладывался в лимит
 * платформы maxDuration = 300 с (Fluid, Hobby) с резервом на завершение
 * ответа: 90 + 0,7 + 90 + 60 ≈ 240,7 с, резерв ≈ 59 с. R5.16: вход до
 * 50 000 символов (~15–30 тыс. токенов), поэтому 30 с на попытку мало.
 */
const REQUEST_TIMEOUT_MS = 90_000;
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 700;
/** Коррекция (R5.5 Tier 2) получает тот же бюджет времени, но короче: одна попытка без ретраев. */
const REPAIR_TIMEOUT_MS = 60_000;

type JsonObject = { [key: string]: unknown };

/**
 * Строгая JSON Schema: режим structured outputs у OpenAI-совместимых
 * провайдеров требует additionalProperties: false на каждом объекте,
 * Zod сам этого не добавляет.
 */
function makeStrict(schema: JsonObject): JsonObject {
  const out: JsonObject = { ...schema };
  if (out.type === "object") {
    out.additionalProperties = false;
    const props = out.properties;
    if (props && typeof props === "object" && !Array.isArray(props)) {
      const next: JsonObject = {};
      for (const [key, value] of Object.entries(props)) {
        next[key] =
          value && typeof value === "object"
            ? makeStrict(value as JsonObject)
            : value;
      }
      out.properties = next;
    }
  }
  if (Array.isArray(out.items)) {
    out.items = out.items.map((value) =>
      value && typeof value === "object" ? makeStrict(value as JsonObject) : value,
    );
  } else if (out.items && typeof out.items === "object") {
    out.items = makeStrict(out.items as JsonObject);
  }
  for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"] as const) {
    if (Array.isArray(out[key])) {
      out[key] = (out[key] as unknown[]).map((value) =>
        value && typeof value === "object" ? makeStrict(value as JsonObject) : value,
      );
    }
  }
  for (const key of ["$defs", "definitions"] as const) {
    const defs = out[key];
    if (defs && typeof defs === "object" && !Array.isArray(defs)) {
      const next: JsonObject = {};
      for (const [defKey, value] of Object.entries(defs)) {
        next[defKey] =
          value && typeof value === "object"
            ? makeStrict(value as JsonObject)
            : value;
      }
      out[key] = next;
    }
  }
  return out;
}

/**
 * Один HTTP-вызов модели со structured outputs: транспорт, разбор и строгая
 * валидация ответа. Используется базовым анализом и коррекцией (R5.5).
 * Ключ читается только на сервере и никогда не возвращается клиенту.
 * Модель задаётся переменной окружения LLM_MODEL без изменения кода.
 */
async function callChatOnce(
  apiKey: string,
  model: string,
  messages: Array<{ role: "system" | "user"; content: string }>,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<MeetingResult> {
  const responseSchema = makeStrict(
    z.toJSONSchema(llmMeetingResultSchema) as JsonObject,
  );

  const requestBody = {
    model,
    max_tokens: 8_000,
    messages,
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "meeting_result",
        strict: true,
        schema: responseSchema,
      },
    },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(ROUTERAI_CHAT_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });

    if (!response.ok) {
      const status = response.status;
      if (status === 400 || status === 401 || status === 403 || status === 404) {
        throw new LlmError(
          "CONFIG",
          `Provider rejected the request (${status})`,
        );
      }
      if (status === 408 || status === 409 || status === 429 || status >= 500) {
        throw new LlmError(
          "MODEL_UNAVAILABLE",
          `Provider is temporarily unavailable (${status})`,
        );
      }
      throw new LlmError("MODEL_UNAVAILABLE", `Provider error (${status})`);
    }

    const payload = (await response.json()) as {
      choices?: Array<{
        message?: { content?: string | null };
        finish_reason?: string | null;
      }>;
    };
    // R5.16: молчаливое обрезание недопустимо. Если модель упёрлась в лимит
    // выходных токенов — это явная ошибка, а не укороченный «успех».
    if (payload.choices?.[0]?.finish_reason === "length") {
      throw new LlmError(
        "MODEL_OUTPUT_TRUNCATED",
        "Model output exceeded the max token limit",
      );
    }
    const content = payload.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.trim() === "") {
      throw new LlmError(
        "INVALID_MODEL_OUTPUT",
        "Model response did not include message content",
      );
    }

    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch {
      throw new LlmError("INVALID_MODEL_OUTPUT", "Model response is not valid JSON");
    }

    const parsedModelResult = llmMeetingResultSchema.safeParse(raw);
    if (!parsedModelResult.success) {
      throw new LlmError("INVALID_MODEL_OUTPUT", "Model response failed validation");
    }

    const normalized = normalizeModelResult(parsedModelResult.data);
    if (!normalized.success) {
      throw new LlmError("INVALID_MODEL_OUTPUT", "Model response failed validation");
    }

    // R5.17: дословные повторы между описанием и подробностями убирает
    // детерминированная дедупликация; смысловые остаются модели.
    return {
      ...normalized.data,
      tasks: normalized.data.tasks.map(dedupeTaskDetails),
    };
  } catch (error) {
    if (error instanceof LlmError) throw error;
    if (error instanceof Error && error.name === "AbortError") {
      throw new LlmError("MODEL_TIMEOUT", "Provider request timed out");
    }
    throw new LlmError("MODEL_UNAVAILABLE", "Could not connect to provider");
  } finally {
    clearTimeout(timer);
  }
}

function getApiKey(): string {
  const apiKey = process.env.ROUTERAI_API_KEY;
  if (!apiKey) {
    throw new LlmError("CONFIG", "ROUTERAI_API_KEY is not configured");
  }
  return apiKey;
}

/**
 * Базовый анализ встречи: один вызов модели через RouterAI с одной повторной
 * попыткой (пауза 700 мс — короткие сетевые сбои роутера провайдера обычно
 * проходят за это время). Две попытки — часть общего бюджета времени
 * конвейера, рассчитанного на лимит платформы (см. константы выше).
 */
export async function summarizeWithLlm(text: string): Promise<MeetingResult> {
  const apiKey = getApiKey();
  const model = process.env.LLM_MODEL || DEFAULT_MODEL;

  let lastError: unknown = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * (attempt - 1)));
    }
    try {
      return await callChatOnce(apiKey, model, [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: `<transcript>\n${text}\n</transcript>` },
      ]);
    } catch (error) {
      if (error instanceof LlmError) {
        // Повтор уместен для временной недоступности и для невалидного
        // ответа: на следующей попытке модель может уложиться в лимиты
        // контракта. CONFIG (ключ, некорректный запрос) не повторяем.
        if (error.code === "CONFIG") {
          throw error;
        }
        lastError = error;
        continue;
      }
      lastError = error;
    }
  }

  throw lastError instanceof LlmError
    ? lastError
    : new LlmError("MODEL_UNAVAILABLE", "Provider is temporarily unavailable");
}

/**
 * Точечная LLM-коррекция проблемного результата (R5.5 Tier 2): ровно одна
 * попытка с сокращённым таймаутом 60 с, без ретраев — бюджет коррекции
 * учитывается в общем бюджете конвейера. Любая неудача — null: конвейер
 * вернёт исходный результат со статусом unresolved, правильные поручения
 * не изменятся.
 */
export const repairWithLlm: RepairFn = async (
  transcript: string,
  result: MeetingResult,
  issues: ValidationIssue[],
): Promise<MeetingResult | null> => {
  const apiKey = getApiKey();
  const model = process.env.LLM_MODEL || DEFAULT_MODEL;
  try {
    return await callChatOnce(
      apiKey,
      model,
      [
        { role: "system", content: REPAIR_PROMPT },
        { role: "user", content: repairUserMessage(transcript, result, issues) },
      ],
      REPAIR_TIMEOUT_MS,
    );
  } catch {
    return null;
  }
};
