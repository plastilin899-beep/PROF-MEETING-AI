import { NextResponse } from "next/server";

import {
  DEFAULT_ERROR_MESSAGE,
  type ApiErrorBody,
  type ApiErrorCode,
} from "@/lib/errors";
import { LlmError, summarizeWithLlm } from "@/lib/llm";
import { checkRateLimit, getRateLimitConfig } from "@/lib/rate-limit";
import { MAX_INPUT_CHARS, meetingInputSchema } from "@/lib/schemas";

export const runtime = "nodejs";
export const maxDuration = 60;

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

    const result = await summarizeWithLlm(parsedInput.data.text);

    return NextResponse.json(result, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    if (error instanceof LlmError) {
      switch (error.code) {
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
