import { describe, expect, it } from "vitest";

import { formatCount, formatResultForCopy, formatResultForMarkdown } from "@/lib/format";
import type { MeetingResult } from "@/lib/schemas";

const RESULT: MeetingResult = {
  summary: "Команда договорилась выпустить первую версию в пятницу.",
  tasks: [
    {
      title: "Подготовить макет",
      description: "Главную страницу и карточку тарифа в новом стиле.",
      requirements: ["Использовать новый шрифт", "Показать три состояния кнопки"],
      assignee: "Аня",
      deadline: "До четверга",
    },
    {
      title: "Проверить форму",
      description: "",
      requirements: [],
      assignee: null,
      deadline: null,
    },
  ],
};

describe("formatResultForCopy", () => {
  it("включает название, описание, условия, ответственного и срок", () => {
    const text = formatResultForCopy(RESULT);

    expect(text).toBe(
      [
        "Резюме встречи",
        "Команда договорилась выпустить первую версию в пятницу.",
        "",
        "Задачи",
        "1. Подготовить макет",
        "   Главную страницу и карточку тарифа в новом стиле.",
        "   Условие: Использовать новый шрифт",
        "   Условие: Показать три состояния кнопки",
        "   ответственный: Аня, срок: До четверга",
        "2. Проверить форму",
      ].join("\n"),
    );
  });

  it("прямо сообщает об отсутствии задач", () => {
    const text = formatResultForCopy({ summary: "Обсудили планы.", tasks: [] });
    expect(text).toContain("На встрече не обсуждали задачи.");
  });
});

describe("formatResultForMarkdown", () => {
  it("сохраняет структуру: заголовки задач, описания и список условий", () => {
    const md = formatResultForMarkdown(RESULT);

    expect(md).toBe(
      [
        "Резюме встречи",
        "Команда договорилась выпустить первую версию в пятницу.",
        "",
        "Задачи",
        "",
        "### 1. Подготовить макет",
        "Главную страницу и карточку тарифа в новом стиле.",
        "- Условие: Использовать новый шрифт",
        "- Условие: Показать три состояния кнопки",
        "Ответственный: Аня · Срок: До четверга",
        "",
        "### 2. Проверить форму",
      ].join("\n"),
    );
  });

  it("для встречи без задач оставляет только резюме и пометку", () => {
    const md = formatResultForMarkdown({ summary: "Обсудили планы.", tasks: [] });
    expect(md).toContain("Резюме встречи");
    expect(md).toContain("На встрече не обсуждали задачи.");
    expect(md).not.toContain("###");
  });
});

describe("formatCount", () => {
  it("разделяет разряды пробелом", () => {
    expect(formatCount(10000)).toBe("10 000");
    expect(formatCount(125)).toBe("125");
  });
});

describe("блок «Требует проверки»", () => {
  const FLAGGED: MeetingResult = {
    ...RESULT,
    reviewFlags: [
      {
        taskIndex: 1,
        title: "Проверить форму",
        assignee: null,
        reasons: [
          "Исполнитель не назван",
          "Другие задачи ссылаются на неё как на условие",
        ],
        dependentTasks: ["Подготовить макет"],
      },
    ],
  };

  it("простой текст: помеченные задачи с причинами идут после списка задач", () => {
    const text = formatResultForCopy(FLAGGED);

    expect(text).toBe(
      [
        "Резюме встречи",
        "Команда договорилась выпустить первую версию в пятницу.",
        "",
        "Задачи",
        "1. Подготовить макет",
        "   Главную страницу и карточку тарифа в новом стиле.",
        "   Условие: Использовать новый шрифт",
        "   Условие: Показать три состояния кнопки",
        "   ответственный: Аня, срок: До четверга",
        "2. Проверить форму",
        "",
        "Требует проверки",
        "- Проверить форму — возможно, это условие или договорённость, а не поручение.",
        "   · Исполнитель не назван",
        "   · Другие задачи ссылаются на неё как на условие",
        "   · Связанные задачи: Подготовить макет",
      ].join("\n"),
    );
  });

  it("Markdown: блок с вложенными причинами после списка задач", () => {
    const md = formatResultForMarkdown(FLAGGED);

    expect(md).toContain("## Требует проверки");
    expect(md).toContain(
      "- **Проверить форму** — возможно, это условие или договорённость, а не поручение.",
    );
    expect(md).toContain("  - Исполнитель не назван");
    expect(md).toContain("  - Связанные задачи: Подготовить макет");
    expect(md.indexOf("### 2. Проверить форму")).toBeLessThan(md.indexOf("## Требует проверки"));
  });

  it("без флагов блок не появляется", () => {
    const text = formatResultForCopy(RESULT);
    const md = formatResultForMarkdown(RESULT);
    expect(text).not.toContain("Требует проверки");
    expect(md).not.toContain("Требует проверки");
  });

  it("указанный исполнитель попадает в пометку", () => {
    const text = formatResultForCopy({
      ...RESULT,
      reviewFlags: [
        {
          taskIndex: 0,
          title: "Подготовить макет",
          assignee: "Аня",
          reasons: ["Другие задачи ссылаются на неё как на условие"],
          dependentTasks: [],
        },
      ],
    });
    expect(text).toContain("- Подготовить макет (исполнитель: Аня) — возможно,");
  });
});
