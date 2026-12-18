import "server-only";

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";

import { SYSTEM_PROMPT } from "./prompt";
import {
  llmMeetingResultSchema,
  normalizeModelResult,
  type MeetingResult,
} from "./schemas";

export type LlmErrorCode =
  | "CONFIG"
  | "MODEL_TIMEOUT"
  | "MODEL_UNAVAILABLE"
  | "INVALID_MODEL_OUTPUT";

export class LlmError extends Error {
  constructor(
    public readonly code: LlmErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

const DEFAULT_MODEL = "claude-opus-5-5";
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Один вызов языковой модели со structured outputs.
 * Ключ читается только на сервере и никогда не возвращается клиенту.
 */
export async function summarizeWithLlm(text: string): Promise<MeetingResult> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new LlmError("CONFIG", "ANTHROPIC_API_KEY is not configured");
  }

  const client = new Anthropic({
    apiKey,
    timeout: REQUEST_TIMEOUT_MS,
    maxRetries: 1,
  });

  try {
    const response = await client.messages.parse({
      model: process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
      max_tokens: 8_000,
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: `<transcript>\n${text}\n</transcript>`,
        },
      ],
      output_config: {
        effort: "low",
        format: zodOutputFormat(llmMeetingResultSchema),
      },
    });

    if (!response.parsed_output) {
      throw new LlmError(
        "INVALID_MODEL_OUTPUT",
        `Model response did not match the schema (stop_reason: ${response.stop_reason})`,
      );
    }

    const normalized = normalizeModelResult(response.parsed_output);
    if (!normalized.success) {
      throw new LlmError("INVALID_MODEL_OUTPUT", "Model response failed validation");
    }

    return normalized.data;
  } catch (error) {
    if (error instanceof LlmError) throw error;

    if (error instanceof Anthropic.APIConnectionTimeoutError) {
      throw new LlmError("MODEL_TIMEOUT", "Provider request timed out");
    }

    if (error instanceof Anthropic.APIError) {
      const status = error.status ?? 0;
      if (status === 400 || status === 401 || status === 403 || status === 404) {
        throw new LlmError("CONFIG", `Provider rejected the request (${status})`);
      }
      throw new LlmError(
        "MODEL_UNAVAILABLE",
        `Provider is temporarily unavailable (${status || "network"})`,
      );
    }

    if (error instanceof Anthropic.APIConnectionError) {
      throw new LlmError("MODEL_UNAVAILABLE", "Could not connect to provider");
    }

    throw error;
  }
}
