export type ApiErrorCode =
  | "INVALID_INPUT"
  | "INVALID_JSON"
  | "INPUT_TOO_LONG"
  | "RATE_LIMITED"
  | "INVALID_MODEL_OUTPUT"
  | "MODEL_OUTPUT_TRUNCATED"
  | "MODEL_TIMEOUT"
  | "MODEL_UNAVAILABLE"
  | "INTERNAL_ERROR";

export interface ApiErrorBody {
  error: {
    code: ApiErrorCode;
    message: string;
    retryable: boolean;
    retryAfterSeconds?: number;
  };
}

export const DEFAULT_ERROR_MESSAGE =
  "Не удалось обработать встречу. Попробуйте ещё раз.";
