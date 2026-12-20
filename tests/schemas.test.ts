import { describe, expect, it } from "vitest";

import {
  MAX_INPUT_CHARS,
  MAX_TASKS,
  meetingInputSchema,
  meetingResultSchema,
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

  // R5.16: единый лимит 50 000 символов — проверка границ по обе стороны.
  describe("границы лимита 50 000 (R5.16)", () => {
    const accepted = [9_999, 10_000, 10_001, 25_000, 49_999, 50_000];
    const rejected = [50_001];

    it.each(accepted)("принимает %d символов", (n) => {
      const parsed = meetingInputSchema.safeParse({ text: "а".repeat(n) });
      expect(parsed.success).toBe(true);
    });

    it.each(rejected)("отклоняет %d символов", (n) => {
      const parsed = meetingInputSchema.safeParse({ text: "а".repeat(n) });
      expect(parsed.success).toBe(false);
    });

    it("сообщение об ошибке называет актуальный лимит", () => {
      const parsed = meetingInputSchema.safeParse({ text: "а".repeat(MAX_INPUT_CHARS + 1) });
      expect(parsed.success).toBe(false);
      if (parsed.success) return;
      expect(JSON.stringify(parsed.error.issues)).toMatch(/50\s000/);
    });
  });

  it("отклоняет лишние поля", () => {
    expect(meetingInputSchema.safeParse({ text: "Встреча", admin: true }).success).toBe(false);
  });
});

describe("normalizeModelResult", () => {
  it("приводит поля к контракту: пробелы, пустые строки → null, условия чистятся", () => {
    const result = normalizeModelResult({
      summary: "  Команда договорилась о релизе.  ",
      tasks: [
        {
          title: "  Подготовить макет ",
          description: "  Главную страницу и карточку тарифа.  ",
          requirements: ["  Использовать новый шрифт ", "", "  Три состояния кнопки  "],
          assignee: " Аня ",
          deadline: "  ",
        },
        {
          title: "Проверить форму",
          description: "Пустое описание после trim.",
          requirements: [],
          assignee: "",
          deadline: null,
        },
      ],
    });

    expect(result).toEqual({
      success: true,
      data: {
        summary: "Команда договорилась о релизе.",
        tasks: [
          {
            title: "Подготовить макет",
            description: "Главную страницу и карточку тарифа.",
            requirements: ["Использовать новый шрифт", "Три состояния кнопки"],
            assignee: "Аня",
            deadline: null,
          },
          {
            title: "Проверить форму",
            description: "Пустое описание после trim.",
            requirements: [],
            assignee: null,
            deadline: null,
          },
        ],
      },
    });
  });

  it("срезает ведущий префикс «Условие:» от модели (R5.21, двойной рендер)", () => {
    const result = normalizeModelResult({
      summary: "Итог.",
      tasks: [
        {
          title: "Показать макет",
          description: "Три состояния.",
          requirements: [
            "Условие: после утверждения макета",
            "условие: после утверждения макета",
            "Условие: условие: после утверждения макета",
            "Условия договора согласованы",
            "условия-кандидаты на проверке",
          ],
          assignee: null,
          deadline: null,
        },
      ],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.tasks[0].requirements).toEqual([
      "после утверждения макета",
      "после утверждения макета",
      "после утверждения макета",
      "Условия договора согласованы",
      "условия-кандидаты на проверке",
    ]);
  });

  it("удаляет задачи с пустым названием", () => {
    const result = normalizeModelResult({
      summary: "Итог.",
      tasks: [
        {
          title: "   ",
          description: "Без названия задача не проходит.",
          requirements: [],
          assignee: "Аня",
          deadline: null,
        },
      ],
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.tasks).toEqual([]);
  });

  it("не принимает пустое резюме", () => {
    expect(
      normalizeModelResult({
        summary: "   ",
        tasks: [
          { title: "Задача", description: "Описание.", requirements: [], assignee: null, deadline: null },
        ],
      }).success,
    ).toBe(false);
  });

  it("НЕ обрезает длинные строки молча — превышение лимита отклоняет результат", () => {
    // 300 символов названия (лимит 200): раньше slice(0,300) обрезал бы посреди слова.
    const longTitle = "р".repeat(201);
    const result = normalizeModelResult({
      summary: "Итог.",
      tasks: [
        {
          title: longTitle,
          description: "Описание.",
          requirements: [],
          assignee: null,
          deadline: null,
        },
      ],
    });
    expect(result.success).toBe(false);

    const longSummary = "с".repeat(2_001);
    expect(
      normalizeModelResult({
        summary: longSummary,
        tasks: [
          { title: "Задача", description: "Описание.", requirements: [], assignee: null, deadline: null },
        ],
      }).success,
    ).toBe(false);

    const longRequirement = "у".repeat(301);
    expect(
      normalizeModelResult({
        summary: "Итог.",
        tasks: [
          {
            title: "Задача",
            description: "Описание.",
            requirements: [longRequirement],
            assignee: null,
            deadline: null,
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("принимает строки ровно на границах лимитов", () => {
    const result = normalizeModelResult({
      summary: "с".repeat(2_000),
      tasks: [
        {
          title: "р".repeat(200),
          description: "о".repeat(2_000),
          requirements: ["у".repeat(300)],
          assignee: "а".repeat(120),
          deadline: "д".repeat(120),
        },
      ],
    });
    expect(result.success).toBe(true);
  });

  it("превышение числа задач не проходит валидацию (без молчаливого отсечения)", () => {
    const tasks = Array.from({ length: MAX_TASKS + 1 }, (_, i) => ({
      title: `Задача ${i + 1}`,
      description: "Описание.",
      requirements: [],
      assignee: null,
      deadline: null,
    }));
    expect(normalizeModelResult({ summary: "Итог.", tasks }).success).toBe(false);
  });
});

describe("meetingResultSchema.reviewFlags", () => {
  const flag = {
    taskIndex: 0,
    title: "Согласовать смету",
    assignee: null,
    reasons: ["Исполнитель не назван"],
    dependentTasks: ["Провести выплаты"],
  };

  it("принимает корректные флаги", () => {
    const parsed = meetingResultSchema.safeParse({
      summary: "Итог.",
      tasks: [],
      reviewFlags: [flag],
    });
    expect(parsed.success).toBe(true);
  });

  it("reviewFlags необязательны (ответ модели без них валиден)", () => {
    expect(
      meetingResultSchema.safeParse({ summary: "Итог.", tasks: [] }).success,
    ).toBe(true);
  });

  it("отклоняет флаг с отрицательным taskIndex", () => {
    expect(
      meetingResultSchema.safeParse({
        summary: "Итог.",
        tasks: [],
        reviewFlags: [{ ...flag, taskIndex: -1 }],
      }).success,
    ).toBe(false);
  });

  it("отклоняет пустую причину и превышение числа задач в dependentTasks", () => {
    expect(
      meetingResultSchema.safeParse({
        summary: "Итог.",
        tasks: [],
        reviewFlags: [{ ...flag, reasons: ["  "] }],
      }).success,
    ).toBe(false);
    const tooMany = Array.from({ length: MAX_TASKS + 1 }, (_, i) => `Задача ${i}`);
    expect(
      meetingResultSchema.safeParse({
        summary: "Итог.",
        tasks: [],
        reviewFlags: [{ ...flag, dependentTasks: tooMany }],
      }).success,
    ).toBe(false);
  });
});
