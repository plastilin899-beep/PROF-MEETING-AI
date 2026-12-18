import { describe, expect, it } from "vitest";

import { formatCount, formatResultForCopy } from "@/lib/format";

describe("formatResultForCopy", () => {
  it("включает резюме и задачи с необязательными полями", () => {
    const text = formatResultForCopy({
      summary: "Команда договорилась выпустить первую версию в пятницу.",
      tasks: [
        { title: "Подготовить макет", assignee: "Аня", deadline: null },
        { title: "Согласовать бюджет", assignee: "Александр", deadline: "До четверга" },
        { title: "Проверить форму", assignee: null, deadline: null },
      ],
    });

    expect(text).toBe(
      [
        "Резюме встречи",
        "Команда договорилась выпустить первую версию в пятницу.",
        "",
        "Задачи",
        "1. Подготовить макет (ответственный: Аня)",
        "2. Согласовать бюджет (ответственный: Александр, срок: До четверга)",
        "3. Проверить форму",
      ].join("\n"),
    );
  });

  it("прямо сообщает об отсутствии задач", () => {
    const text = formatResultForCopy({ summary: "Обсудили планы.", tasks: [] });
    expect(text).toContain("На встрече не обсуждали задачи.");
  });
});

describe("formatCount", () => {
  it("разделяет разряды пробелом", () => {
    expect(formatCount(10000)).toBe("10 000");
    expect(formatCount(125)).toBe("125");
  });
});
