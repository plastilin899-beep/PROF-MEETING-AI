import { describe, expect, it } from "vitest";

import { buildReviewFlags } from "@/lib/review-text";
import { meetingResultSchema } from "@/lib/schemas";

describe("buildReviewFlags", () => {
  it("флаг для задачи-зависимости: человекочитаемые причины, задачи на входе не важны", () => {
    const tasks = [
      {
        title: "Согласовать смету с подрядчиком",
        description: "Обещали прислать смету до конца недели — остаётся согласовать.",
        requirements: [],
        assignee: null,
        deadline: null,
      },
      {
        title: "Выплатить квартальные бонусы",
        description: "Выплатить после согласования сметы.",
        requirements: [],
        assignee: "Аня",
        deadline: null,
      },
    ];
    const transcript =
      "С сервера обещали выгрузить базу клиентов для сверки. Аня выплатит бонусы после согласования сметы.";

    const flags = buildReviewFlags(tasks, transcript);

    expect(flags).toHaveLength(1);
    const flag = flags[0];
    expect(flag.taskIndex).toBe(0);
    expect(flag.title).toBe("Согласовать смету с подрядчиком");
    expect(flag.assignee).toBeNull();
    expect(flag.reasons).toContain("Исполнитель не назван");
    expect(flag.reasons).toContain(
      "Похоже на обещание без конкретного исполнителя («обещали»)",
    );
    expect(flag.reasons).toContain(
      "Другие задачи ссылаются на неё как на условие",
    );
    expect(flag.dependentTasks).toEqual(["Выплатить квартальные бонусы"]);

    // Флаги проходят контракт API без дополнительных преобразований.
    expect(
      meetingResultSchema.safeParse({
        summary: "Итог встречи.",
        tasks: tasks.map((t) => ({ ...t, requirements: t.requirements })),
        reviewFlags: flags,
      }).success,
    ).toBe(true);
  });

  it("легитимная задача без исполнителя не помечается", () => {
    const tasks = [
      {
        title: "Обновить презентацию продукта",
        description: "Взяли в работу, обновим к следующему разу.",
        requirements: [],
        assignee: null,
        deadline: null,
      },
    ];
    expect(buildReviewFlags(tasks, "Взяли обновление презентации в работу.")).toEqual([]);
  });

  it("составной исполнитель с условной ссылкой помечается понятной формулировкой", () => {
    const tasks = [
      {
        title: "Выгрузить базу клиентов из CRM",
        description: "",
        requirements: [],
        assignee: "Игорь и Пётр",
        deadline: null,
      },
      {
        title: "Обновить отчёт по клиентам",
        description: "Обновить отчёт после выгрузки базы клиентов.",
        requirements: [],
        assignee: "Мария",
        deadline: null,
      },
    ];
    const flags = buildReviewFlags(
      tasks,
      "Игорь и Пётр выгрузят базу клиентов. Мария обновит отчёт после выгрузки базы.",
    );

    expect(flags).toHaveLength(1);
    expect(flags[0].reasons).toContain(
      "Ответственных несколько — неясно, кто выполняет",
    );
  });

  it("подтверждение из транскрипта даёт формулировку без указания исполнителя", () => {
    const tasks = [
      {
        title: "Подписать договор на пилот",
        description: "",
        requirements: [],
        assignee: null,
        deadline: null,
      },
    ];
    const flags = buildReviewFlags(
      tasks,
      "Юристы контрагента сказали, что подпишем договор на пилот после праздников.",
    );

    expect(flags).toHaveLength(1);
    expect(flags[0].reasons).toContain(
      "В тексте встречи об этом сказано без указания исполнителя",
    );
    expect(flags[0].dependentTasks).toEqual([]);
  });
});
