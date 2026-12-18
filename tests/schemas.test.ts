import { describe, expect, it } from "vitest";

import {
  MAX_INPUT_CHARS,
  MAX_TASKS,
  meetingInputSchema,
  normalizeModelResult,
} from "@/lib/schemas";

describe("meetingInputSchema", () => {
  it("обрезает пробелы по краям и принимает текст", () => {
    const parsed = meetingInputSchema.safeParse({ text: "  Аня подготовит макет.  " });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.text).toBe("Аня подготовит макет.");
  });

  it("отклоняет пустой текст и одни пробелы", () => {
    expect(meetingInputSchema.safeParse({ text: "" }).success).toBe(false);
    expect(meetingInputSchema.safeParse({ text: "   \n\t " }).success).toBe(false);
  });

  it("отклоняет текст длиннее лимита", () => {
    const parsed = meetingInputSchema.safeParse({ text: "а".repeat(MAX_INPUT_CHARS + 1) });
    expect(parsed.success).toBe(false);
  });

  it("принимает текст ровно на границе лимита", () => {
    expect(meetingInputSchema.safeParse({ text: "а".repeat(MAX_INPUT_CHARS) }).success).toBe(true);
  });

  it("отклоняет лишние поля", () => {
    expect(meetingInputSchema.safeParse({ text: "Встреча", admin: true }).success).toBe(false);
  });
});

describe("normalizeModelResult", () => {
  it("превращает пустые строки в null и обрезает пробелы", () => {
    const result = normalizeModelResult({
      summary: "  Команда договорилась о релизе.  ",
      tasks: [
        { title: "  Подготовить макет ", assignee: " Аня ", deadline: "  " },
        { title: "Проверить форму", assignee: "", deadline: null },
      ],
    });

    expect(result).toEqual({
      success: true,
      data: {
        summary: "Команда договорилась о релизе.",
        tasks: [
          { title: "Подготовить макет", assignee: "Аня", deadline: null },
          { title: "Проверить форму", assignee: null, deadline: null },
        ],
      },
    });
  });

  it("удаляет задачи с пустым названием", () => {
    const result = normalizeModelResult({
      summary: "Итог.",
      tasks: [{ title: "   ", assignee: "Аня", deadline: null }],
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.tasks).toEqual([]);
  });

  it("не принимает пустое резюме", () => {
    expect(normalizeModelResult({ summary: "   ", tasks: [] }).success).toBe(false);
  });

  it("ограничивает число задач", () => {
    const tasks = Array.from({ length: MAX_TASKS + 5 }, (_, i) => ({
      title: `Задача ${i + 1}`,
      assignee: null,
      deadline: null,
    }));
    const result = normalizeModelResult({ summary: "Итог.", tasks });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.tasks).toHaveLength(MAX_TASKS);
  });
});
