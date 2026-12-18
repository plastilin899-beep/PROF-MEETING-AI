import { z } from "zod";

/** Единый лимит для поля ввода, сервера и счётчика. */
export const MAX_INPUT_CHARS = 10_000;
export const MAX_TASKS = 20;

export const meetingInputSchema = z
  .object({
    text: z
      .string({ error: "Текст встречи должен быть строкой." })
      .trim()
      .min(1, "Введите текст встречи, чтобы подвести итоги.")
      .max(
        MAX_INPUT_CHARS,
        `Текст встречи не должен превышать ${MAX_INPUT_CHARS.toLocaleString("ru-RU")} символов.`,
      ),
  })
  .strict();

/**
 * Схема ответа языковой модели. Она передаётся в structured outputs,
 * поэтому здесь только простые типы и описания — без transform и regex.
 */
export const llmMeetingResultSchema = z.object({
  summary: z
    .string()
    .describe(
      "Краткое резюме встречи: 1–3 предложения на языке расшифровки. Только факты и договорённости из текста, без вводных фраз и markdown.",
    ),
  tasks: z
    .array(
      z.object({
        title: z
          .string()
          .describe(
            "Короткое действие в инфинитиве, без имени ответственного и без срока. Например: «Подготовить макет».",
          ),
        assignee: z
          .string()
          .nullable()
          .describe(
            "Имя или роль ответственного, только если он явно назван для этой задачи в тексте. Иначе null.",
          ),
        deadline: z
          .string()
          .nullable()
          .describe(
            "Срок в формулировке встречи («до четверга», «к 20 декабря»), только если он явно относится к этой задаче. Не вычислять даты и не переносить сроки с других договорённостей. Иначе null.",
          ),
      }),
    )
    .describe(
      "Только явные поручения и обязательства из текста. Если задач не обсуждали — пустой массив.",
    ),
});

export type LlmMeetingResult = z.infer<typeof llmMeetingResultSchema>;

export const taskSchema = z.object({
  title: z.string().trim().min(1).max(300),
  assignee: z.string().trim().min(1).max(120).nullable(),
  deadline: z.string().trim().min(1).max(120).nullable(),
});

export const meetingResultSchema = z.object({
  summary: z.string().trim().min(1).max(1_500),
  tasks: z.array(taskSchema).max(MAX_TASKS),
});

export type MeetingTask = z.infer<typeof taskSchema>;
export type MeetingResult = z.infer<typeof meetingResultSchema>;

export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    retryable: z.boolean(),
    retryAfterSeconds: z.number().int().positive().optional(),
  }),
});

export type ApiErrorPayload = z.infer<typeof apiErrorSchema>;

function blankToNull(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 120) : null;
}

/**
 * Приводит ответ модели к строгому контракту API:
 * обрезает пробелы, превращает пустые строки в null, убирает пустые задачи.
 */
export function normalizeModelResult(
  raw: LlmMeetingResult,
): { success: true; data: MeetingResult } | { success: false } {
  const candidate = {
    summary: raw.summary.trim().slice(0, 1_500),
    tasks: raw.tasks
      .map((task) => ({
        title: task.title.trim().slice(0, 300),
        assignee: blankToNull(task.assignee),
        deadline: blankToNull(task.deadline),
      }))
      .filter((task) => task.title.length > 0)
      .slice(0, MAX_TASKS),
  };

  const parsed = meetingResultSchema.safeParse(candidate);
  return parsed.success ? { success: true, data: parsed.data } : { success: false };
}
