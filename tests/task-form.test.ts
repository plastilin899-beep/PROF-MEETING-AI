import { describe, expect, it } from "vitest";

import {
  buildAssignPatch,
  buildEditPatch,
  canSubmitAssign,
  canSubmitEdit,
  isIsoDate,
  type AssignFormValues,
  type EditFormValues,
} from "@/lib/task-form";
import type { MeetingTask } from "@/lib/schemas";

const TASK: MeetingTask = {
  title: "Отправить отчёт клиенту",
  description: "Сводка по итогам месяца.",
  requirements: ["Формат PDF", "Копия руководителю"],
  assignee: null,
  deadline: "2026-12-25",
};

/** Задача с текстовой формулировкой срока, как назван на встрече. */
const TEXTUAL: MeetingTask = {
  ...TASK,
  deadline: "До четверга",
};

const assign = (values: Partial<AssignFormValues>): AssignFormValues => ({
  title: TASK.title,
  assignee: "",
  deadline: "",
  deadlineTouched: false,
  ...values,
});

const edit = (values: Partial<EditFormValues>): EditFormValues => ({
  title: TASK.title,
  description: TASK.description,
  requirements: TASK.requirements.join("\n"),
  formulation: "",
  deadline: "",
  deadlineTouched: false,
  formulationTouched: false,
  ...values,
});

describe("buildAssignPatch — сценарий «Распределить задачу»", () => {
  it("назначение исполнителя без срока даёт патч только с исполнителем", () => {
    const patch = buildAssignPatch(TASK, assign({ assignee: "Борис" }));
    expect(patch).toEqual({ assignee: "Борис" });
  });

  it("пустой ответственный не попадает в патч — назначение невозможно", () => {
    expect(buildAssignPatch(TASK, assign({})).assignee).toBeUndefined();
  });

  it("уточнённое название попадает в патч вместе с исполнителем", () => {
    const patch = buildAssignPatch(
      TASK,
      assign({ title: "Отправить отчёт клиенту до конца недели", assignee: "Борис" }),
    );
    expect(patch.title).toBe("Отправить отчёт клиенту до конца недели");
    expect(patch.assignee).toBe("Борис");
  });

  it("выбранная дата заменяет исходный срок", () => {
    const patch = buildAssignPatch(
      TASK,
      assign({ assignee: "Борис", deadline: "2026-12-30", deadlineTouched: true }),
    );
    expect(patch.deadline).toBe("2026-12-30");
  });

  it("очищенная дата явным null убирает срок (R5.22)", () => {
    const patch = buildAssignPatch(
      TASK,
      assign({ assignee: "Борис", deadline: "", deadlineTouched: true }),
    );
    expect(patch.deadline).toBeNull();
  });

  it("нетронутый срок формы с предзаполненной датой не меняется", () => {
    const patch = buildAssignPatch(TASK, assign({ assignee: "Борис" }));
    expect(patch.deadline).toBeUndefined();
  });

  it("текстовая формулировка встречи не затирается пустым полем даты", () => {
    const patch = buildAssignPatch(TEXTUAL, assign({ assignee: "Борис" }));
    expect(patch.deadline).toBeUndefined();
  });
});

describe("buildEditPatch — сценарий «Изменить» (содержание)", () => {
  it("правка описания и условий не трогает исполнителя и статус", () => {
    const patch = buildEditPatch(
      TASK,
      edit({
        description: "Сводка по итогам квартала.",
        requirements: "Формат PDF\nКопия финансовому отделу",
      }),
    );
    expect(patch).toEqual({
      description: "Сводка по итогам квартала.",
      requirements: ["Формат PDF", "Копия финансовому отделу"],
    });
    expect(patch.assignee).toBeUndefined();
  });

  it("правка только названия — минимальный патч", () => {
    expect(buildEditPatch(TASK, edit({ title: "Отправить отчёт за декабрь" }))).toEqual({
      title: "Отправить отчёт за декабрь",
    });
  });

  it("каждая строка поля условий — отдельное условие, пустые строки отброшены", () => {
    const patch = buildEditPatch(
      TASK,
      edit({ requirements: "  Формат PDF  \n\nКопия руководителю\n" }),
    );
    expect(patch.requirements).toBeUndefined(); // совпало с исходником
    const changed = buildEditPatch(TASK, edit({ requirements: "\nФормат PDF\n\n" }));
    expect(changed.requirements).toEqual(["Формат PDF"]);
  });

  it("очистка описания и условий — явная замена, а не сохранение исходника", () => {
    const patch = buildEditPatch(TASK, edit({ description: "  ", requirements: "" }));
    expect(patch.description).toBe("");
    expect(patch.requirements).toEqual([]);
  });

  it("текстовая формулировка срока правится и сохраняется как есть", () => {
    const changed = buildEditPatch(
      TEXTUAL,
      edit({ formulation: "До конца недели", formulationTouched: true }),
    );
    expect(changed.deadline).toBe("До конца недели");
    // Пустая формулировка при явной правке — срок убрали.
    const cleared = buildEditPatch(TEXTUAL, edit({ formulation: "", formulationTouched: true }));
    expect(cleared.deadline).toBeNull();
    // Нетронутая формулировка не создаёт патч.
    expect(buildEditPatch(TEXTUAL, edit({})).deadline).toBeUndefined();
  });

  it("дата приоритетнее формулировки, если заполнены оба поля", () => {
    const patch = buildEditPatch(
      TEXTUAL,
      edit({ formulation: "До конца недели", deadline: "2026-12-31", deadlineTouched: true }),
    );
    expect(patch.deadline).toBe("2026-12-31");
  });

  it("введённая формулировка сильнее нетронутой предзаполненной даты", () => {
    const patch = buildEditPatch(
      TASK, // ISO-срок: дата предзаполнена в календаре, формулировка пустая
      edit({ formulation: "к утру 24 декабря", formulationTouched: true }),
    );
    expect(patch.deadline).toBe("к утру 24 декабря");
  });

  it("дата заменяет ISO-срок; очистка даты без формулировки убирает срок", () => {
    const replaced = buildEditPatch(TASK, edit({ deadline: "2026-12-29", deadlineTouched: true }));
    expect(replaced.deadline).toBe("2026-12-29");
    const cleared = buildEditPatch(TASK, edit({ deadline: "", deadlineTouched: true }));
    expect(cleared.deadline).toBeNull();
  });
});

describe("canSubmit — независимость двух сценариев", () => {
  it("назначение невозможно без ответственного даже при готовом сроке", () => {
    expect(canSubmitAssign(assign({ deadline: "2026-12-30", deadlineTouched: true }))).toBe(false);
    expect(canSubmitAssign(assign({ assignee: "  " }))).toBe(false);
    expect(canSubmitAssign(assign({ assignee: "Борис" }))).toBe(true);
  });

  it("назначение невозможно без названия", () => {
    expect(canSubmitAssign(assign({ title: "  ", assignee: "Борис" }))).toBe(false);
  });

  it("правка без изменения содержания не отправляется, с изменением — отправляется", () => {
    expect(canSubmitEdit(edit({}), false)).toBe(false);
    expect(canSubmitEdit(edit({ description: "Другое описание." }), true)).toBe(true);
    expect(canSubmitEdit(edit({ title: " " }), true)).toBe(false);
  });
});

describe("isIsoDate", () => {
  it("различает дату календаря и формулировку встречи", () => {
    expect(isIsoDate("2026-12-25")).toBe(true);
    expect(isIsoDate("До четверга")).toBe(false);
    expect(isIsoDate(null)).toBe(false);
  });
});
