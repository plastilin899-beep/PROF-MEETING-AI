import { describe, expect, it } from "vitest";

import {
  buildTaskPatch,
  canSubmitTaskForm,
  isIsoDate,
  type TaskFormValues,
} from "@/lib/task-form";
import type { MeetingTask } from "@/lib/schemas";

const TASK: MeetingTask = {
  title: "Отправить отчёт клиенту",
  description: "Сводка по итогам месяца.",
  requirements: ["Формат PDF"],
  assignee: null,
  deadline: "2026-12-25",
};

/** Задача с текстовой формулировкой срока, как назван на встрече. */
const TEXTUAL: MeetingTask = {
  ...TASK,
  deadline: "До конца недели",
};

/** Задача, у которой исполнитель назван на встрече. */
const ASSIGNED: MeetingTask = {
  ...TASK,
  assignee: "Аня",
};

/** Значения формы «как открылась» — ничего не тронуто, патч пустой. */
function values(overrides: Partial<TaskFormValues> = {}): TaskFormValues {
  return {
    title: TASK.title,
    assignee: "",
    assigneeTouched: false,
    description: TASK.description,
    requirements: TASK.requirements.join("\n"),
    deadline: "",
    deadlineTouched: false,
    ...overrides,
  };
}

describe("buildTaskPatch — название", () => {
  it("изменённое название попадает в патч", () => {
    const patch = buildTaskPatch(TASK, values({ title: "Отправить отчёт за декабрь" }));
    expect(patch.title).toBe("Отправить отчёт за декабрь");
  });

  it("нетронутое название не в патче", () => {
    expect(buildTaskPatch(TASK, values()).title).toBeUndefined();
  });

  it("пустое название не затирает исходное", () => {
    expect(buildTaskPatch(TASK, values({ title: "   " })).title).toBeUndefined();
  });
});

describe("buildTaskPatch — исполнитель необязателен", () => {
  it("указанный исполнитель назначает задачу", () => {
    const patch = buildTaskPatch(TASK, values({ assignee: "Борис", assigneeTouched: true }));
    expect(patch.assignee).toBe("Борис");
  });

  it("очищенное поле исполнителя снимает назначение", () => {
    const patch = buildTaskPatch(ASSIGNED, values({ assignee: "", assigneeTouched: true }));
    expect(patch.assignee).toBeNull();
  });

  it("очистка вручную назначенного исполнителя даёт явный null — возврат в нераспределённые", () => {
    // Актуальное состояние после прошлой правки: исполнитель выставлен формой,
    // хотя у исходника модели его не было. Очистка поля обязана дать патч.
    const current: MeetingTask = { ...TASK, assignee: "Борис" };
    const patch = buildTaskPatch(current, values({ assignee: "", assigneeTouched: true }));
    expect(patch.assignee).toBeNull();
  });

  it("нетронутый исполнитель сохраняется (не сбрасывается)", () => {
    expect(buildTaskPatch(ASSIGNED, values()).assignee).toBeUndefined();
  });

  it("тронутое поле без изменения значения не даёт патч", () => {
    const patch = buildTaskPatch(ASSIGNED, values({ assignee: "Аня", assigneeTouched: true }));
    expect(patch.assignee).toBeUndefined();
  });

  it("пробелы обрезаются", () => {
    const patch = buildTaskPatch(TASK, values({ assignee: "  Борис  ", assigneeTouched: true }));
    expect(patch.assignee).toBe("Борис");
  });

  it("исполнитель без срока — задача всё равно назначается", () => {
    const patch = buildTaskPatch(
      { ...TASK, deadline: null },
      values({ assignee: "Борис", assigneeTouched: true }),
    );
    expect(patch.assignee).toBe("Борис");
    expect(patch.deadline).toBeUndefined();
  });
});

describe("buildTaskPatch — срок", () => {
  it("нетронутая дата сохраняет текстовую формулировку встречи", () => {
    const patch = buildTaskPatch(TEXTUAL, values());
    expect(patch.deadline).toBeUndefined();
  });

  it("нетронутая дата сохраняет исходную ISO-дату", () => {
    expect(buildTaskPatch(TASK, values()).deadline).toBeUndefined();
  });

  it("явная дата заменяет текстовую формулировку", () => {
    const patch = buildTaskPatch(
      TEXTUAL,
      values({ deadline: "2026-12-26", deadlineTouched: true }),
    );
    expect(patch.deadline).toBe("2026-12-26");
  });

  it("та же дата не даёт патч", () => {
    const patch = buildTaskPatch(
      TASK,
      values({ deadline: TASK.deadline ?? "", deadlineTouched: true }),
    );
    expect(patch.deadline).toBeUndefined();
  });

  it("очищенное поле даты убирает срок (явный null)", () => {
    const patch = buildTaskPatch(TASK, values({ deadline: "", deadlineTouched: true }));
    expect(patch.deadline).toBeNull();
  });

  it("очищенное поле даты убирает текстовую формулировку", () => {
    const patch = buildTaskPatch(TEXTUAL, values({ deadline: "", deadlineTouched: true }));
    expect(patch.deadline).toBeNull();
  });
});

describe("buildTaskPatch — содержание", () => {
  it("изменённое описание попадает в патч", () => {
    const patch = buildTaskPatch(TASK, values({ description: "Обновлённая сводка." }));
    expect(patch.description).toBe("Обновлённая сводка.");
  });

  it("очистка описания — явная замена пустой строкой", () => {
    const patch = buildTaskPatch(TASK, values({ description: "  " }));
    expect(patch.description).toBe("");
  });

  it("условия разбиваются по строкам", () => {
    const patch = buildTaskPatch(
      TASK,
      values({ requirements: "Формат PDF\nПодпись руководителя" }),
    );
    expect(patch.requirements).toEqual(["Формат PDF", "Подпись руководителя"]);
  });

  it("пустые строки и пробелы в условиях отбрасываются", () => {
    const patch = buildTaskPatch(TASK, values({ requirements: "  Формат PDF\n\n \nПодпись" }));
    expect(patch.requirements).toEqual(["Формат PDF", "Подпись"]);
  });

  it("очистка условий — явный пустой список", () => {
    const patch = buildTaskPatch(TASK, values({ requirements: " \n " }));
    expect(patch.requirements).toEqual([]);
  });

  it("без реальных изменений патч пустой", () => {
    expect(buildTaskPatch(TASK, values())).toEqual({});
  });

  it("правка содержания не трогает исполнителя", () => {
    const patch = buildTaskPatch(ASSIGNED, values({ description: "Другое описание." }));
    expect(patch.assignee).toBeUndefined();
    expect(patch.description).toBe("Другое описание.");
  });
});

describe("canSubmitTaskForm", () => {
  it("пустое название — нельзя сохранить", () => {
    expect(canSubmitTaskForm(values({ title: "" }), true)).toBe(false);
  });

  it("без изменений — нельзя сохранить", () => {
    expect(canSubmitTaskForm(values(), false)).toBe(false);
  });

  it("только исполнитель изменён — можно сохранить", () => {
    expect(
      canSubmitTaskForm(values({ assignee: "Борис", assigneeTouched: true }), true),
    ).toBe(true);
  });

  it("есть изменения и название — можно сохранить", () => {
    expect(canSubmitTaskForm(values({ description: "Новое." }), true)).toBe(true);
  });
});

describe("isIsoDate", () => {
  it("ISO-дата распознаётся", () => {
    expect(isIsoDate("2026-12-25")).toBe(true);
  });

  it("текстовая формулировка — не ISO", () => {
    expect(isIsoDate("До конца недели")).toBe(false);
  });

  it("null — не ISO", () => {
    expect(isIsoDate(null)).toBe(false);
  });
});
