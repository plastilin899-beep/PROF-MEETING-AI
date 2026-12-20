/**
 * R5.19 — ручное распределение задач и сборка протокола.
 *
 * Все правки пользователя живут на клиенте и применяются поверх результата
 * модели. Исходный ответ модели не изменяется: ManualEdits хранит только
 * уточнения по индексу задачи, поэтому «уточнено человеком» отличается от
 * «извлечено AI», а при новом анализе правки сбрасываются вместе с результатом.
 *
 * Отсутствие ответственного — не ошибка модели, а нормальное состояние:
 * такие задачи попадают в блок «Требуют распределения». Срок необязателен:
 * задача с исполнителем без срока считается распределённой (R5.22).
 */

import type { MeetingResult, MeetingTask, ReviewFlag } from "./schemas";

export type EditedField = "title" | "assignee" | "deadline" | "description" | "requirements";

/** Уточнения одной задачи по её индексу в result.tasks. */
export interface TaskManualEdit {
  title?: string;
  /** null — пользователь убрал ответственного. */
  assignee?: string | null;
  /** null — пользователь убрал срок. Строка — ISO-дата или формулировка встречи. */
  deadline?: string | null;
  /** R5.22: уточнённое описание содержания. */
  description?: string;
  /** R5.22: уточнённые условия выполнения (каждая строка — отдельное условие). */
  requirements?: string[];
  /** Исключена пользователем (только вручную; в протокол не попадает). */
  excluded?: boolean;
  /** Спорная задача (reviewFlags) подтверждена пользователем. */
  confirmed?: boolean;
  /** Поля, уточнённые пользователем, — для пометки «уточнено». */
  editedFields?: EditedField[];
}

/** Патч единой формы задачи (R5.23): только поля, реально изменившиеся у модели. */
export type TaskFormPatch = Partial<
  Pick<TaskManualEdit, "title" | "assignee" | "deadline" | "description" | "requirements">
>;

export type ManualEdits = Record<number, TaskManualEdit>;

/** Задача вместе с её позицией в исходном результате. */
export interface IndexedTask {
  index: number;
  task: MeetingTask;
  flagged: boolean;
  edit: TaskManualEdit | undefined;
}

/** ISO-дата из календаря (yyyy-mm-dd) → 20.12.2026; остальные строки как есть. */
export function formatDeadline(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return value;
  return `${match[3]}.${match[2]}.${match[1]}`;
}

/** Эффективная задача: исходная + уточнения пользователя (undefined — не тронуто, null — убрано). */
export function applyManualEdit(task: MeetingTask, edit: TaskManualEdit | undefined): MeetingTask {
  if (!edit) return task;
  return {
    title: edit.title ?? task.title,
    description: edit.description ?? task.description,
    requirements: edit.requirements ?? task.requirements,
    assignee: edit.assignee !== undefined ? edit.assignee : task.assignee,
    deadline: edit.deadline !== undefined ? edit.deadline : task.deadline,
  };
}

/**
 * R5.22 — задача распределена, когда назван исполнитель; срок необязателен:
 * его отсутствие не мешает работе по задаче, а «придумывать» дату нельзя.
 */
export function isDistributed(task: MeetingTask): boolean {
  return task.assignee !== null;
}

/** Раздел задач по состоянию с учётом правок: распределённые, нераспределённые, исключённые. */
export function partitionTasks(
  result: MeetingResult,
  edits: ManualEdits,
): { assigned: IndexedTask[]; unassigned: IndexedTask[]; excluded: IndexedTask[] } {
  const flaggedIndexes = new Set((result.reviewFlags ?? []).map((flag) => flag.taskIndex));
  const assigned: IndexedTask[] = [];
  const unassigned: IndexedTask[] = [];
  const excluded: IndexedTask[] = [];

  result.tasks.forEach((task, index) => {
    const edit = edits[index];
    const entry: IndexedTask = {
      index,
      task: applyManualEdit(task, edit),
      flagged: flaggedIndexes.has(index),
      edit,
    };
    if (edit?.excluded) {
      excluded.push(entry);
    } else if (isDistributed(entry.task)) {
      assigned.push(entry);
    } else {
      unassigned.push(entry);
    }
  });

  return { assigned, unassigned, excluded };
}

/**
 * Участники, явно упомянутые в результатах встречи: ответственные из задач
 * (исходные значения модели и уточнения пользователя), по порядку появления,
 * без повторов. Никаких имён из воздуха.
 */
export function collectParticipants(result: MeetingResult, edits: ManualEdits): string[] {
  const participants: string[] = [];
  result.tasks.forEach((task, index) => {
    const merged = applyManualEdit(task, edits[index]);
    const name = merged.assignee;
    if (name && !participants.includes(name)) participants.push(name);
  });
  return participants;
}

/** Чего не хватает для переноса в основной список — человеческими словами. */
export function missingFields(task: MeetingTask): string[] {
  const missing: string[] = [];
  if (!task.assignee) missing.push("не назначен ответственный");
  if (!task.deadline) missing.push("не указан срок");
  return missing;
}

/**
 * Причины проверки, касающиеся неясного исполнителя (формулировки
 * lib/review-text.ts). Ручное назначение исполнителя разрешает именно их;
 * причины-условия («является условием выполнения …») от этого не зависят.
 */
const ASSIGNEE_REASON_PREFIXES = [
  "Исполнитель не назван",
  "Ответственных несколько",
  "Похоже на обещание",
  "В тексте встречи об этом сказано без указания исполнителя",
];

/**
 * Причины флага с учётом ручных уточнений. Причины о неясном исполнителе
 * снимаются только когда пользователь сам назначил ответственного
 * (editedFields содержит assignee) и поле не пусто; значение, найденное
 * моделью, причины детектора не отменяет. Остальные причины остаются.
 */
export function unresolvedFlagReasons(
  flag: ReviewFlag,
  task: MeetingTask,
  edit: TaskManualEdit | undefined,
): string[] {
  const manuallyAssigned =
    task.assignee !== null && edit?.editedFields?.includes("assignee") === true;
  if (!manuallyAssigned) return flag.reasons;
  return flag.reasons.filter(
    (reason) => !ASSIGNEE_REASON_PREFIXES.some((prefix) => reason.startsWith(prefix)),
  );
}

/** Названия связанных задач с учётом переименований пользователем. */
export function actualizedDependentTitles(
  result: MeetingResult,
  edits: ManualEdits,
  titles: string[],
): string[] {
  const originalTitles = new Map(result.tasks.map((task, index) => [task.title, index]));
  return titles.map((title) => {
    const index = originalTitles.get(title);
    if (index === undefined) return title;
    return applyManualEdit(result.tasks[index], edits[index]).title;
  });
}

export type ProtocolBlock =
  | { kind: "heading"; text: string }
  | { kind: "paragraph"; text: string }
  | {
      kind: "task";
      number: number;
      title: string;
      description: string;
      requirements: string[];
      assignee: string | null;
      deadline: string | null;
    }
  | { kind: "note"; text: string }
  | {
      kind: "flag";
      title: string;
      assignee: string | null;
      reasons: string[];
      dependentTasks: string[];
    };

/**
 * Полный актуальный протокол: резюме, распределённые задачи с ответственными
 * и сроками, оставшиеся уточнения — задачи без ответственного
 * («Требуют распределения») и неподтверждённые пометки детектора
 * («Требует проверки»). Исключённые пользователем задачи не включаются.
 */
export function buildProtocolBlocks(result: MeetingResult, edits: ManualEdits): ProtocolBlock[] {
  const { assigned, unassigned } = partitionTasks(result, edits);
  const blocks: ProtocolBlock[] = [];

  blocks.push({ kind: "heading", text: "Резюме встречи" });
  blocks.push({ kind: "paragraph", text: result.summary });

  if (result.tasks.length === 0) {
    blocks.push({ kind: "heading", text: "Задачи" });
    blocks.push({ kind: "paragraph", text: "По итогам встречи новые задачи не назначены." });
  } else {
    blocks.push({ kind: "heading", text: "Задачи" });
    if (assigned.length === 0) {
      blocks.push({ kind: "note", text: "Распределённых задач пока нет." });
    }
    assigned.forEach((entry, position) => {
      blocks.push({
        kind: "task",
        number: position + 1,
        title: entry.task.title,
        description: entry.task.description,
        requirements: entry.task.requirements,
        assignee: entry.task.assignee,
        deadline: entry.task.deadline,
      });
    });
  }

  if (unassigned.length > 0) {
    blocks.push({ kind: "heading", text: "Требуют распределения" });
    unassigned.forEach((entry, position) => {
      blocks.push({
        kind: "task",
        number: position + 1,
        title: entry.task.title,
        description: entry.task.description,
        requirements: entry.task.requirements,
        assignee: entry.task.assignee,
        deadline: entry.task.deadline,
      });
      blocks.push({ kind: "note", text: `   · ${missingFields(entry.task).join("; ")}.` });
    });
  }

  /**
   * Открытые пометки с учётом уточнений: подтверждённые и исключённые задачи
   * не попадают в раздел; причины, разрешённые ручным назначением исполнителя,
   * убираются, остальные остаются; название и исполнитель берутся из
   * актуальной задачи, а не из снимка детектора. Если неразрешённых причин
   * не осталось, пометка в протокол не включается — в списке задач она уже есть.
   */
  const openFlags = (result.reviewFlags ?? []).flatMap((flag) => {
    const edit = edits[flag.taskIndex];
    if (edit?.confirmed || edit?.excluded) return [];
    const task = applyManualEdit(result.tasks[flag.taskIndex], edit);
    const reasons = unresolvedFlagReasons(flag, task, edit);
    if (reasons.length === 0) return [];
    return [
      {
        title: task.title,
        assignee: task.assignee,
        reasons,
        dependentTasks: actualizedDependentTitles(result, edits, flag.dependentTasks),
      },
    ];
  });
  if (openFlags.length > 0) {
    blocks.push({ kind: "heading", text: "Требует проверки" });
    for (const flag of openFlags) {
      blocks.push({ kind: "flag", ...flag });
    }
  }

  return blocks;
}

/** Протокол простым текстом — для кнопки «Скопировать итоги» и резервного поля. */
export function buildProtocolText(result: MeetingResult, edits: ManualEdits): string {
  const lines: string[] = [];

  for (const block of buildProtocolBlocks(result, edits)) {
    switch (block.kind) {
      case "heading":
        if (lines.length > 0) lines.push("");
        lines.push(block.text);
        break;
      case "paragraph":
        lines.push(block.text);
        break;
      case "task": {
        const details = [
          block.assignee ? `ответственный: ${block.assignee}` : null,
          block.deadline ? `срок: ${formatDeadline(block.deadline)}` : null,
        ].filter(Boolean);
        lines.push(`${block.number}. ${block.title}`);
        if (block.description) lines.push(`   ${block.description}`);
        for (const requirement of block.requirements) lines.push(`   Условие: ${requirement}`);
        if (details.length > 0) lines.push(`   ${details.join(", ")}`);
        break;
      }
      case "note":
        lines.push(block.text);
        break;
      case "flag": {
        const who = block.assignee ? ` (исполнитель: ${block.assignee})` : "";
        lines.push(`- ${block.title}${who} — возможно, это условие или договорённость, а не поручение.`);
        for (const reason of block.reasons) lines.push(`   · ${reason}`);
        if (block.dependentTasks.length > 0) {
          lines.push(`   Затрагивает задачи: ${block.dependentTasks.join("; ")}.`);
        }
        break;
      }
    }
  }

  return lines.join("\n");
}
