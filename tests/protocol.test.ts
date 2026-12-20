import { describe, expect, it } from "vitest";

import {
  actualizedDependentTitles,
  applyManualEdit,
  buildProtocolText,
  collectParticipants,
  formatDeadline,
  missingFields,
  partitionTasks,
  unresolvedFlagReasons,
  type ManualEdits,
} from "@/lib/protocol";
import type { MeetingResult } from "@/lib/schemas";

const RESULT: MeetingResult = {
  summary: "Команда договорилась выпустить первую версию в пятницу.",
  tasks: [
    {
      title: "Подготовить макет",
      description: "Главную страницу в новом стиле.",
      requirements: ["Показать три состояния"],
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
    {
      title: "Согласовать бюджет",
      description: "Бюджет релиза.",
      requirements: [],
      assignee: "Александр",
      deadline: null,
    },
  ],
  reviewFlags: [
    {
      taskIndex: 1,
      title: "Проверить форму",
      assignee: null,
      reasons: ["Исполнитель не назван"],
      dependentTasks: [],
    },
  ],
};

describe("partitionTasks", () => {
  it("распределяет по наличию ответственного; срок необязателен (R5.22)", () => {
    const { assigned, unassigned, excluded } = partitionTasks(RESULT, {});
    expect(assigned.map((entry) => entry.index)).toEqual([0, 2]);
    expect(unassigned.map((entry) => entry.index)).toEqual([1]);
    expect(excluded).toEqual([]);
  });

  it("переносит задачу в основной список после ручного распределения", () => {
    const edits: ManualEdits = { 1: { assignee: "Борис", deadline: "2026-12-25" } };
    const { assigned, unassigned } = partitionTasks(RESULT, edits);
    expect(assigned.map((entry) => entry.index)).toEqual([0, 1, 2]);
    expect(unassigned.map((entry) => entry.index)).toEqual([]);
    const boris = assigned.find((entry) => entry.index === 1);
    expect(boris?.task.assignee).toBe("Борис");
    expect(boris?.task.deadline).toBe("2026-12-25");
  });

  it("исключённые задачи не попадают ни в один список", () => {
    const edits: ManualEdits = { 1: { excluded: true } };
    const { assigned, unassigned, excluded } = partitionTasks(RESULT, edits);
    expect(assigned.map((entry) => entry.index)).toEqual([0, 2]);
    expect(unassigned.map((entry) => entry.index)).toEqual([]);
    expect(excluded.map((entry) => entry.index)).toEqual([1]);
  });

  it("помечает спорные задачи из reviewFlags в любом списке", () => {
    const { assigned, unassigned } = partitionTasks(RESULT, {});
    // Спорная задача без исполнителя — в «Требуют распределения»…
    expect(unassigned.find((entry) => entry.index === 1)?.flagged).toBe(true);
    // …а после назначения исполнителя спорность сохраняется в основном списке.
    const assignedFlag = partitionTasks(RESULT, {
      1: { assignee: "Борис", editedFields: ["assignee"] },
    }).assigned.find((entry) => entry.index === 1);
    expect(assignedFlag?.flagged).toBe(true);
  });
});

describe("applyManualEdit", () => {
  it("исходная задача не изменяется без правок", () => {
    expect(applyManualEdit(RESULT.tasks[0], undefined)).toEqual(RESULT.tasks[0]);
  });

  it("не тронутые в патче поля остаются от модели", () => {
    const merged = applyManualEdit(RESULT.tasks[0], { deadline: "2026-12-24" });
    expect(merged.assignee).toBe("Аня");
    expect(merged.deadline).toBe("2026-12-24");
  });

  it("явный null убирает ответственного, а не возвращает исходного", () => {
    const merged = applyManualEdit(RESULT.tasks[0], { assignee: null });
    expect(merged.assignee).toBeNull();
    expect(merged.deadline).toBe("До четверга");
  });
});

describe("ручное распределение как в форме (TaskFormPatch)", () => {
  it("уборка ответственного возвращает задачу в «Требуют распределения»", () => {
    const edits: ManualEdits = { 0: { assignee: null } };
    const { assigned, unassigned } = partitionTasks(RESULT, edits);
    expect(assigned.map((entry) => entry.index)).toEqual([2]);
    expect(unassigned.map((entry) => entry.index)).toEqual([0, 1]);
    const text = buildProtocolText(RESULT, edits);
    expect(text).toContain("Требуют распределения");
    expect(text).toContain("не назначен ответственный");
    expect(text).toContain("ответственный: Александр");
  });

  it("уборка срока не меняет статус распределения и не теряет исполнителя (R5.22)", () => {
    const edits: ManualEdits = { 0: { deadline: null } };
    const { assigned, unassigned } = partitionTasks(RESULT, edits);
    expect(unassigned.map((item) => item.index)).toEqual([1]);
    const entry = assigned.find((item) => item.index === 0);
    expect(entry?.task.assignee).toBe("Аня");
    expect(entry?.task.deadline).toBeNull();
  });

  it("полный патч формы переносит задачу в основной список и в протокол", () => {
    // Как это делает TaskForm: patch только по изменённым относительно модели полям.
    const patch = { assignee: "Мария", deadline: "2027-01-08" };
    const edits: ManualEdits = { 2: patch };
    const { assigned, unassigned } = partitionTasks(RESULT, edits);
    expect(assigned.map((entry) => entry.index)).toEqual([0, 2]);
    expect(unassigned.map((entry) => entry.index)).toEqual([1]);
    const text = buildProtocolText(RESULT, edits);
    expect(text).toContain("2. Согласовать бюджет");
    expect(text).toContain("   ответственный: Мария, срок: 08.01.2027");
    expect(text).not.toContain("ответственный: Александр");
  });
});

describe("collectParticipants", () => {
  it("собирает уникальных ответственных по порядку появления", () => {
    expect(collectParticipants(RESULT, {})).toEqual(["Аня", "Александр"]);
  });

  it("включает уточнённое пользователем имя", () => {
    const edits: ManualEdits = { 1: { assignee: "Борис" } };
    expect(collectParticipants(RESULT, edits)).toEqual(["Аня", "Борис", "Александр"]);
  });
});

describe("missingFields", () => {
  it("называет только недостающие поля", () => {
    expect(missingFields(RESULT.tasks[1])).toEqual(["не назначен ответственный", "не указан срок"]);
    expect(missingFields(RESULT.tasks[2])).toEqual(["не указан срок"]);
    expect(missingFields(RESULT.tasks[0])).toEqual([]);
  });
});

describe("formatDeadline", () => {
  it("дату из календаря печатает в формате дд.мм.гггг", () => {
    expect(formatDeadline("2026-12-25")).toBe("25.12.2026");
  });
  it("формулировку встречи оставляет как есть", () => {
    expect(formatDeadline("До четверга")).toBe("До четверга");
  });
});

describe("buildProtocolText", () => {
  it("полный протокол: резюме, распределённые задачи, уточнения и пометки", () => {
    const text = buildProtocolText(RESULT, {});
    expect(text).toBe(
      [
        "Резюме встречи",
        "Команда договорилась выпустить первую версию в пятницу.",
        "",
        "Задачи",
        "1. Подготовить макет",
        "   Главную страницу в новом стиле.",
        "   Условие: Показать три состояния",
        "   ответственный: Аня, срок: До четверга",
        "2. Согласовать бюджет",
        "   Бюджет релиза.",
        "   ответственный: Александр",
        "",
        "Требуют распределения",
        "1. Проверить форму",
        "   · не назначен ответственный; не указан срок.",
        "",
        "Требует проверки",
        "- Проверить форму — возможно, это условие или договорённость, а не поручение.",
        "   · Исполнитель не назван",
      ].join("\n"),
    );
  });

  it("распределённая задача без срока попадает в протокол с исполнителем (R5.22)", () => {
    const edits: ManualEdits = { 1: { assignee: "Борис" } };
    const text = buildProtocolText(RESULT, edits);
    expect(text).toContain("2. Проверить форму");
    expect(text).toContain("   ответственный: Борис");
    expect(text).not.toContain("срок: null");
    expect(text).not.toContain("Требуют распределения");
  });

  it("распределённая задача попадает в основной список с ответственным и сроком", () => {
    const edits: ManualEdits = { 1: { assignee: "Борис", deadline: "2026-12-25" } };
    const text = buildProtocolText(RESULT, edits);
    expect(text).toContain("1. Подготовить макет");
    expect(text).toContain("   ответственный: Аня, срок: До четверга");
    expect(text).toContain("2. Проверить форму");
    expect(text).toContain("   ответственный: Борис, срок: 25.12.2026");
    expect(text).toContain("3. Согласовать бюджет");
    expect(text).not.toContain("Распределённых задач пока нет.");
  });

  it("исключённые задачи не включаются в протокол", () => {
    const edits: ManualEdits = { 1: { excluded: true } };
    const text = buildProtocolText(RESULT, edits);
    expect(text).not.toContain("Проверить форму");
    expect(text).not.toContain("Требует проверки");
  });

  it("подтверждённая спорная задача исчезает из «Требует проверки»", () => {
    const edits: ManualEdits = { 1: { confirmed: true } };
    const text = buildProtocolText(RESULT, edits);
    expect(text).not.toContain("Требует проверки");
    expect(text).toContain("1. Проверить форму");
  });

  it("исправленное название попадает в протокол", () => {
    const edits: ManualEdits = { 1: { title: "Проверить форму обратной связи" } };
    const text = buildProtocolText(RESULT, edits);
    expect(text).toContain("Проверить форму обратной связи");
  });

  it("прямо сообщает об отсутствии задач", () => {
    const text = buildProtocolText({ summary: "Обсудили планы.", tasks: [] }, {});
    expect(text).toContain("По итогам встречи новые задачи не назначены.");
  });
});

/** Фикстура с причинами обоих типов и связанной задачей. */
const FLAGGED: MeetingResult = {
  summary: "Итоги.",
  tasks: [
    {
      title: "Обновить сайт",
      description: "",
      requirements: [],
      assignee: null,
      deadline: null,
    },
    {
      title: "Запустить рекламу",
      description: "",
      requirements: [],
      assignee: "Лена",
      deadline: "2026-12-30",
    },
  ],
  reviewFlags: [
    {
      taskIndex: 0,
      title: "Обновить сайт",
      assignee: null,
      reasons: [
        "Исполнитель не назван",
        "Является условием выполнения одной другой задачи",
      ],
      dependentTasks: ["Запустить рекламу"],
    },
  ],
};

describe("unresolvedFlagReasons — актуальность причин после уточнений", () => {
  it("без правок причины не трогаются", () => {
    expect(unresolvedFlagReasons(FLAGGED.reviewFlags![0], FLAGGED.tasks[0], undefined)).toEqual(
      FLAGGED.reviewFlags![0].reasons,
    );
  });

  it("ручное назначение снимает причины об исполнителе, но не причину-условие", () => {
    const edit = { assignee: "Павел", editedFields: ["assignee" as const] };
    const task = applyManualEdit(FLAGGED.tasks[0], edit);
    expect(unresolvedFlagReasons(FLAGGED.reviewFlags![0], task, edit)).toEqual([
      "Является условием выполнения одной другой задачи",
    ]);
  });

  it("имя, найденное моделью, причины детектора не отменяет", () => {
    // Задача с assignee от модели и правкой только срока — причины остаются.
    const flaggedModelAssignee: MeetingResult = {
      ...FLAGGED,
      tasks: [{ ...FLAGGED.tasks[0], assignee: "Лена" }],
    };
    const edit = { deadline: "2026-12-29", editedFields: ["deadline" as const] };
    const task = applyManualEdit(flaggedModelAssignee.tasks[0], edit);
    expect(unresolvedFlagReasons(FLAGGED.reviewFlags![0], task, edit)).toEqual(
      FLAGGED.reviewFlags![0].reasons,
    );
  });

  it("очистка исполнителя возвращает причины", () => {
    const edit = { assignee: null, editedFields: ["assignee" as const] };
    const task = applyManualEdit(FLAGGED.tasks[0], edit);
    expect(unresolvedFlagReasons(FLAGGED.reviewFlags![0], task, edit)).toEqual(
      FLAGGED.reviewFlags![0].reasons,
    );
  });
});

describe("актуализация пометок в протоколе", () => {
  it("раздел «Требует проверки» показывает актуальное название задачи", () => {
    const edits: ManualEdits = { 0: { title: "Обновить сайт компании", editedFields: ["title"] } };
    const text = buildProtocolText(FLAGGED, edits);
    expect(text).toContain("- Обновить сайт компании — возможно,");
    expect(text).not.toContain("- Обновить сайт — возможно,");
  });

  it("назначенный вручную исполнитель виден в пометке и гасит причины об исполнителе", () => {
    const edits: ManualEdits = { 0: { assignee: "Павел", editedFields: ["assignee"] } };
    const text = buildProtocolText(FLAGGED, edits);
    expect(text).toContain("- Обновить сайт (исполнитель: Павел)");
    expect(text).toContain("Является условием выполнения одной другой задачи");
    expect(text).not.toContain("Исполнитель не назван");
  });

  it("флаг без неразрешённых причин не попадает в раздел «Требует проверки»", () => {
    const flaggedOnlyAssignee: MeetingResult = {
      summary: "Итоги.",
      tasks: [{ ...FLAGGED.tasks[0] }],
      reviewFlags: [
        {
          taskIndex: 0,
          title: "Обновить сайт",
          assignee: null,
          reasons: ["Исполнитель не назван"],
          dependentTasks: [],
        },
      ],
    };
    const edits: ManualEdits = { 0: { assignee: "Павел", editedFields: ["assignee"] } };
    const text = buildProtocolText(flaggedOnlyAssignee, edits);
    expect(text).not.toContain("Требует проверки");
    expect(text).toContain("Павел");
  });

  it("зависимые задачи в пометке отражают переименование", () => {
    const edits: ManualEdits = {
      1: { title: "Запустить рекламную кампанию", editedFields: ["title"] },
    };
    expect(
      actualizedDependentTitles(FLAGGED, edits, FLAGGED.reviewFlags![0].dependentTasks),
    ).toEqual(["Запустить рекламную кампанию"]);
    const text = buildProtocolText(FLAGGED, edits);
    expect(text).toContain("Затрагивает задачи: Запустить рекламную кампанию.");
  });
});

describe("R5.22 — редактирование содержания без смены статуса", () => {
  it("уточнение описания и условий не назначает исполнителя и не меняет статус", () => {
    const edits: ManualEdits = {
      1: {
        description: "Проверить все поля формы обратной связи.",
        requirements: ["Скриншоты до и после"],
        editedFields: ["description", "requirements"],
      },
    };
    const { assigned, unassigned } = partitionTasks(RESULT, edits);
    expect(unassigned.map((entry) => entry.index)).toEqual([1]);
    expect(assigned.map((entry) => entry.index)).toEqual([0, 2]);
    const entry = unassigned.find((item) => item.index === 1)!;
    expect(entry.task.assignee).toBeNull();
    expect(entry.task.description).toContain("все поля");
    expect(entry.task.requirements).toEqual(["Скриншоты до и после"]);
    const text = buildProtocolText(RESULT, edits);
    expect(text).toContain("Проверить все поля формы обратной связи.");
    expect(text).toContain("Условие: Скриншоты до и после");
  });

  it("уточнение содержания распределённой задачи сохраняет исполнителя и срок", () => {
    const edits: ManualEdits = {
      0: { description: "Макет главной страницы в новом стиле.", editedFields: ["description"] },
    };
    const entry = partitionTasks(RESULT, edits).assigned.find((item) => item.index === 0)!;
    expect(entry.task.assignee).toBe("Аня");
    expect(entry.task.deadline).toBe("До четверга");
    expect(entry.task.requirements).toEqual(["Показать три состояния"]);
  });

  it("назначение исполнителя сохраняет исходные описание и условия", () => {
    const edits: ManualEdits = { 1: { assignee: "Борис", editedFields: ["assignee"] } };
    const entry = partitionTasks(RESULT, edits).assigned.find((item) => item.index === 1)!;
    expect(entry.task.description).toBe("");
    expect(entry.task.requirements).toEqual([]);
    expect(entry.task.deadline).toBeNull();
  });

  it("каждая задача попадает ровно в один список — дубли исключены", () => {
    const edits: ManualEdits = {
      0: { assignee: "Аня" },
      1: { excluded: true },
      2: { title: "Согласовать бюджет релиза" },
    };
    const { assigned, unassigned, excluded } = partitionTasks(RESULT, edits);
    const indexes = [...assigned, ...unassigned, ...excluded].map((entry) => entry.index);
    expect(new Set(indexes).size).toBe(indexes.length);
    expect([...indexes].sort((a, b) => a - b)).toEqual([0, 1, 2]);
    const assignedTitles = assigned.map((entry) => entry.task.title);
    const unassignedTitles = unassigned.map((entry) => entry.task.title);
    for (const title of assignedTitles) expect(unassignedTitles).not.toContain(title);
  });
});
