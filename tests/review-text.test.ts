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
    // R5.21: отсутствие исполнителя — недостаточное основание для предупреждения,
    // причина «Исполнитель не назван» из детектора больше не формируется.
    expect(flag.reasons).not.toContain("Исполнитель не назван");
    expect(flag.reasons).toContain(
      "Похоже на обещание без конкретного исполнителя («обещали»)",
    );
    expect(flag.reasons).toContain(
      "Является условием выполнения одной другой задачи",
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

  it("три ссылки на условие — одна группированная причина и уникальный список задач (R5.17)", () => {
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
        description: "Выплатить бонусы после согласования сметы.",
        requirements: [],
        assignee: "Аня",
        deadline: null,
      },
      {
        title: "Запустить новую рекламную кампанию",
        description: "Запуск кампании после согласования сметы.",
        requirements: [],
        assignee: "Борис",
        deadline: null,
      },
      {
        title: "Обновить финансовый прогноз",
        description: "Прогноз пересчитать после согласования сметы.",
        requirements: [],
        assignee: "Мария",
        deadline: null,
      },
    ];
    const transcript =
      "С сервера обещали выгрузить базу клиентов для сверки. " +
      "Аня выплатит бонусы после согласования сметы. " +
      "Борис запустит кампанию после согласования сметы. " +
      "Мария обновит прогноз после согласования сметы.";

    const flags = buildReviewFlags(tasks, transcript);

    expect(flags).toHaveLength(1);
    const linkReasons = flags[0].reasons.filter((reason) =>
      reason.startsWith("Является условием выполнения"),
    );
    expect(linkReasons).toEqual(["Является условием выполнения трёх других задач"]);
    expect(flags[0].dependentTasks).toHaveLength(3);
    expect(new Set(flags[0].dependentTasks).size).toBe(3);
  });

  it("десять связанных задач — причина с числительным «десяти» (R5.17)", () => {
    const base = {
      title: "Согласовать смету с подрядчиком",
      description: "Обещали прислать смету до конца недели — остаётся согласовать.",
      requirements: [],
      assignee: null,
      deadline: null,
    };
    const departments = [
      "Продажи",
      "Маркетинг",
      "Поддержка",
      "Финансы",
      "Логистика",
      "Персонал",
      "Юристы",
      "ИТ",
      "Закупки",
      "Безопасность",
    ];
    const tasks = [
      base,
      ...departments.map((department) => ({
        title: `Составить план найма для отдела ${department}`,
        description: `Составить план найма после согласования сметы, отдел ${department}.`,
        requirements: [],
        assignee: "Мария",
        deadline: null,
      })),
    ];
    const transcript =
      "С сервера обещали выгрузить базу клиентов для сверки. " +
      departments
        .map((d) => `Мария составит план найма после согласования сметы, ${d}.`)
        .join(" ");

    const flags = buildReviewFlags(tasks, transcript);

    expect(flags).toHaveLength(1);
    expect(flags[0].reasons).toContain(
      "Является условием выполнения десяти других задач",
    );
    expect(flags[0].dependentTasks).toHaveLength(10);
  });

  it("без зависимых задач группированная причина не выводится (R5.17)", () => {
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
    expect(
      flags[0].reasons.some((reason) => reason.startsWith("Является условием")),
    ).toBe(false);
    expect(flags[0].dependentTasks).toEqual([]);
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
