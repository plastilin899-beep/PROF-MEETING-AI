import { z } from "zod";

/** Единый лимит для поля ввода, сервера и счётчика. */
export const MAX_INPUT_CHARS = 50_000;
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
      "Краткое резюме встречи: 1–4 предложения на языке расшифровки: ключевые решения, показатели, риски. Только факты из текста, без вводных фраз и markdown.",
    ),
  tasks: z
    .array(
      z.object({
        title: z
          .string()
          .describe(
            "Короткое название действия в инфинитиве, без имени ответственного и без срока. Например: «Подготовить макет». Детали и условия — не здесь.",
          ),
        description: z
          .string()
          .describe(
            "Полное описание поручения по тексту встречи: что именно сделать, в каком объёме, с какими деталями и обстоятельствами. Одно-два предложения обычным текстом.",
          ),
        requirements: z
          .array(z.string())
          .describe(
            "Существенные условия выполнения: критерии выполнения, состав отчётности, количественные показатели, ограничения. Каждое условие — отдельная короткая строка. Если условий нет — пустой массив.",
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
      "Только явные поручения и обязательства из текста; уточнения одного поручения объединены в одной задаче. Если задач не обсуждали — пустой массив.",
    ),
});

export type LlmMeetingResult = z.infer<typeof llmMeetingResultSchema>;

/**
 * Защитные максимумы контракта API. Это НЕ инструмент обрезки: строка длиннее
 * максимума не урезается, а не проходит валидацию — модель отвечает повторно.
 * Молчаливое обрезание информации запрещено.
 */
export const taskSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2_000),
  requirements: z.array(z.string().trim().min(1).max(300)).max(10),
  assignee: z.string().trim().min(1).max(120).nullable(),
  deadline: z.string().trim().min(1).max(120).nullable(),
});

/**
 * Флаг «требует проверки» (детектор R5.11): задача похожа на условие,
 * событие или внешнюю зависимость, а не на поручение конкретному участнику.
 * Флаг только помечает задачу — задачи не удаляются и не изменяются.
 */
export const reviewFlagSchema = z.object({
  taskIndex: z.number().int().min(0),
  title: z.string().trim().min(1).max(200),
  assignee: z.string().trim().min(1).max(120).nullable(),
  /** Человекочитаемые причины пометки: для блока «Требует проверки». */
  reasons: z.array(z.string().trim().min(1).max(240)).max(6),
  /** Задачи, которые ссылаются на помеченную как на условие. */
  dependentTasks: z.array(z.string().trim().min(1).max(200)).max(MAX_TASKS),
});

export const meetingResultSchema = z.object({
  summary: z.string().trim().min(1).max(2_000),
  tasks: z.array(taskSchema).max(MAX_TASKS),
  reviewFlags: z.array(reviewFlagSchema).max(MAX_TASKS).optional(),
});

export type MeetingTask = z.infer<typeof taskSchema>;
export type MeetingResult = z.infer<typeof meetingResultSchema>;
export type ReviewFlag = z.infer<typeof reviewFlagSchema>;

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
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Срезает ведущий префикс «Условие: …» из подробностей (R5.21): рендеры
 * добавляют его сами, поэтому префикс от модели приводит к двойному
 * «Условие: условие:». Срезается повторно — на случай нескольких префиксов.
 * Разделитель — двоеточие или тире; содержательные фразы вроде
 * «условия договора:» (после слова идёт текст, а не разделитель) не трогаются.
 */
function stripConditionPrefix(item: string): string {
  let current = item;
  for (;;) {
    // Двоеточие — любой следующий текст; тире — только с пробелами вокруг,
    // чтобы не срезать дефисные слова («условия-кандидаты»).
    const next = current.replace(/^услови[ея](\s*:|\s+[—–-]\s)\s*/i, "");
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * Приводит ответ модели к строгому контракту API: обрезает пробелы,
 * превращает пустые строки в null, убирает задачи без названия,
 * срезает двойной префикс условия.
 * Ничего не режет по длине: превышение лимитов отсекает валидация.
 */
export function normalizeModelResult(
  raw: LlmMeetingResult,
): { success: true; data: MeetingResult } | { success: false } {
  const candidate = {
    summary: raw.summary.trim(),
    tasks: raw.tasks
      .map((task) => ({
        title: task.title.trim(),
        description: task.description.trim(),
        requirements: task.requirements
          .map((item) => stripConditionPrefix(item.trim()))
          .filter((item) => item.length > 0),
        assignee: blankToNull(task.assignee),
        deadline: blankToNull(task.deadline),
      }))
      .filter((task) => task.title.length > 0),
  };

  const parsed = meetingResultSchema.safeParse(candidate);
  return parsed.success ? { success: true, data: parsed.data } : { success: false };
}
