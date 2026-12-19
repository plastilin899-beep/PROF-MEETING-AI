import { NextResponse } from "next/server";

import {
  DEFAULT_ERROR_MESSAGE,
  type ApiErrorBody,
  type ApiErrorCode,
} from "@/lib/errors";
import { LlmError, repairWithLlm, summarizeWithLlm } from "@/lib/llm";
import { checkRateLimit, getRateLimitConfig } from "@/lib/rate-limit";
import { buildReviewFlags } from "@/lib/review-text";
import { MAX_INPUT_CHARS, meetingInputSchema } from "@/lib/schemas";
import { isValidationEnabled, outcomeToApiField, runValidation } from "@/lib/validation";

export const runtime = "nodejs";
// R5.16: до 50 000 символов входа. 300 с — максимум Fluid Compute на Hobby;
// худший конвейер (3 попытки × 90 с + паузы ретраев ≈ 272 с) укладывается.
export const maxDuration = 300;

const MAX_BODY_BYTES = 60_000;

function errorResponse(
  status: number,
  code: ApiErrorCode,
  message: string,
  retryable: boolean,
  options: { retryAfterSeconds?: number; headers?: Record<string, string> } = {},
) {
  const body: ApiErrorBody = {
    error: {
      code,
      message,
      retryable,
      ...(options.retryAfterSeconds
        ? { retryAfterSeconds: options.retryAfterSeconds }
        : {}),
    },
  };

  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...options.headers },
  });
}

function clientKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  const ip =
    forwarded?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip")?.trim() ||
    "local";
  return `summarize:${ip}`;
}

export async function POST(request: Request) {
  try {
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("application/json")) {
      return errorResponse(
        400,
        "INVALID_JSON",
        "Запрос должен быть в формате JSON.",
        false,
      );
    }

    const rawBody = await request.text();
    if (rawBody.length > MAX_BODY_BYTES) {
      return errorResponse(
        413,
        "INPUT_TOO_LONG",
        `Текст встречи длиннее ${MAX_INPUT_CHARS.toLocaleString("ru-RU")} символов. Сократите его и попробуйте снова.`,
        false,
      );
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return errorResponse(
        400,
        "INVALID_JSON",
        "Не удалось прочитать запрос. Обновите страницу и попробуйте снова.",
        false,
      );
    }

    const parsedInput = meetingInputSchema.safeParse(payload);
    if (!parsedInput.success) {
      const issue = parsedInput.error.issues[0];
      if (issue?.code === "too_big") {
        return errorResponse(
          413,
          "INPUT_TOO_LONG",
          `Текст встречи длиннее ${MAX_INPUT_CHARS.toLocaleString("ru-RU")} символов. Сократите его и попробуйте снова.`,
          false,
        );
      }
      return errorResponse(
        400,
        "INVALID_INPUT",
        "Введите текст встречи, чтобы подвести итоги.",
        false,
      );
    }

    const config = getRateLimitConfig();
    const rate = checkRateLimit(clientKey(request), config);
    if (!rate.allowed) {
      return errorResponse(
        429,
        "RATE_LIMITED",
        `Слишком много запросов. Попробуйте снова через ${rate.retryAfterSeconds} с.`,
        true,
        {
          retryAfterSeconds: rate.retryAfterSeconds,
          headers: { "Retry-After": String(rate.retryAfterSeconds) },
        },
      );
    }

    const baseResult = await summarizeWithLlm(parsedInput.data.text);

    // Поствалидация (R5.5): Tier 1 — детерминированные правки, Tier 2 —
    // точечная LLM-коррекция с guard-диффом. При неудачной коррекции
    // возвращается исходный результат со статусом unresolved. Отключается
    // переменной окружения VALIDATION_DISABLED.
    let result = baseResult;
    let validationField: ReturnType<typeof outcomeToApiField> | undefined;
    if (isValidationEnabled()) {
      const outcome = await runValidation(parsedInput.data.text, baseResult, {
        repair: repairWithLlm,
      });
      result = outcome.result;
      validationField = outcomeToApiField(outcome);
      if (outcome.status === "unresolved") {
        console.error(
          "[summarize] validation unresolved:",
          outcome.repairRejectedReason ?? "high issues remain",
          outcome.remainingIssues.map((i) => i.code).join(","),
        );
      }
    }

    // Детектор «зависимость → задача» (R5.11): помечает задачи, похожие на
    // условие или внешнюю зависимость. Задачи не удаляются и не изменяются —
    // блок «Требует проверки» в UI формируется по reviewFlags (0 ₽, без LLM).
    const reviewFlags = buildReviewFlags(result.tasks, parsedInput.data.text);

    return NextResponse.json(
      {
        ...result,
        reviewFlags,
        ...(validationField ? { validation: validationField } : {}),
      },
      {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      },
    );
  } catch (error) {
    if (error instanceof LlmError) {
      switch (error.code) {
        case "MODEL_OUTPUT_TRUNCATED":
          // Повтор с тем же текстом может уложиться (генерация нестабильна),
          // но чаще нужен более короткий текст — сообщаем это явно.
          return errorResponse(
            502,
            "MODEL_OUTPUT_TRUNCATED",
            "Ответ модели не поместился в лимит токенов. Сократите текст встречи и попробуйте ещё раз.",
            true,
          );
        case "MODEL_TIMEOUT":
          return errorResponse(
            504,
            "MODEL_TIMEOUT",
            "Модель не ответила вовремя. Попробуйте ещё раз.",
            true,
          );
        case "INVALID_MODEL_OUTPUT":
          return errorResponse(
            502,
            "INVALID_MODEL_OUTPUT",
            "Не удалось разобрать ответ модели. Попробуйте ещё раз.",
            true,
          );
        case "MODEL_UNAVAILABLE":
          return errorResponse(
            503,
            "MODEL_UNAVAILABLE",
            "Сервис анализа временно недоступен. Попробуйте ещё раз чуть позже.",
            true,
          );
        case "CONFIG":
          console.error("[summarize] LLM configuration error");
          return errorResponse(
            500,
            "INTERNAL_ERROR",
            "Сервис анализа временно недоступен. Попробуйте позже.",
            false,
          );
      }
    }

    console.error(
      "[summarize] Unexpected error:",
      error instanceof Error ? error.name : "unknown",
    );
    return errorResponse(500, "INTERNAL_ERROR", DEFAULT_ERROR_MESSAGE, true);
  }
}
