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
  it("распределяет по наличию ответственного и срока", () => {
    const { assigned, unassigned, excluded } = partitionTasks(RESULT, {});
    expect(assigned.map((entry) => entry.index)).toEqual([0]);
    expect(unassigned.map((entry) => entry.index)).toEqual([1, 2]);
    expect(excluded).toEqual([]);
  });

  it("переносит задачу в основной список после ручного распределения", () => {
    const edits: ManualEdits = { 1: { assignee: "Борис", deadline: "2026-12-25" } };
    const { assigned, unassigned } = partitionTasks(RESULT, edits);
    expect(assigned.map((entry) => entry.index)).toEqual([0, 1]);
    expect(unassigned.map((entry) => entry.index)).toEqual([2]);
    const boris = assigned.find((entry) => entry.index === 1);
    expect(boris?.task.assignee).toBe("Борис");
    expect(boris?.task.deadline).toBe("2026-12-25");
  });

  it("исключённые задачи не попадают ни в один список", () => {
    const edits: ManualEdits = { 1: { excluded: true } };
    const { assigned, unassigned, excluded } = partitionTasks(RESULT, edits);
    expect(assigned.map((entry) => entry.index)).toEqual([0]);
    expect(unassigned.map((entry) => entry.index)).toEqual([2]);
    expect(excluded.map((entry) => entry.index)).toEqual([1]);
  });

  it("помечает спорные задачи из reviewFlags", () => {
    const { unassigned } = partitionTasks(RESULT, {});
    expect(unassigned.find((entry) => entry.index === 1)?.flagged).toBe(true);
    expect(unassigned.find((entry) => entry.index === 2)?.flagged).toBe(false);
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
    expect(assigned.map((entry) => entry.index)).toEqual([]);
    expect(unassigned.map((entry) => entry.index)).toEqual([0, 1, 2]);
    const text = buildProtocolText(RESULT, edits);
    expect(text).toContain("Распределённых задач пока нет.");
  });

  it("уборка срока делает задачу нераспределённой с сохранением имени", () => {
    const edits: ManualEdits = { 0: { deadline: null } };
    const { unassigned } = partitionTasks(RESULT, edits);
    const entry = unassigned.find((item) => item.index === 0);
    expect(entry?.task.assignee).toBe("Аня");
    expect(missingFields(entry!.task)).toEqual(["не указан срок"]);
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
        "",
        "Требуют распределения",
        "1. Проверить форму",
        "   · не назначен ответственный; не указан срок.",
        "2. Согласовать бюджет",
        "   Бюджет релиза.",
        "   ответственный: Александр",
        "   · не указан срок.",
        "",
        "Требует проверки",
        "- Проверить форму — возможно, это условие или договорённость, а не поручение.",
        "   · Исполнитель не назван",
      ].join("\n"),
    );
  });

  it("распределённая задача попадает в основной список с ответственным и сроком", () => {
    const edits: ManualEdits = { 1: { assignee: "Борис", deadline: "2026-12-25" } };
    const text = buildProtocolText(RESULT, edits);
    expect(text).toContain("1. Подготовить макет");
    expect(text).toContain("   ответственный: Аня, срок: До четверга");
    expect(text).toContain("2. Проверить форму");
    expect(text).toContain("   ответственный: Борис, срок: 25.12.2026");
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
