/**
 * R5.22 — чистая логика патчей двух независимых форм задачи.
 *
 * Формы разделены по назначению (решение владельца по итогам приёмки):
 *  - «Распределить задачу»: название + обязательный ответственный + срок.
 *    Назначение — единственное место, где появляется исполнитель.
 *  - «Изменить»: содержание задачи (название, описание, условия, формулировка
 *    срока, дата срока). Форма не содержит поля исполнителя, поэтому
 *    редактирование не назначает исполнителя и не меняет статус распределения.
 *
 * Патч — дифф относительно исходного ответа модели: только реально
 * изменившиеся поля. «Тронутость» срока отличает «очистил поле» от
 * «не трогал»: нетронутая формулировка встречи («до четверга») при
 * сохранении не удаляется.
 */

import type { TaskFormPatch } from "./protocol";
import type { MeetingTask } from "./schemas";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Значения формы распределения: срок — ISO-дата из календаря, "" если не выбран. */
export interface AssignFormValues {
  title: string;
  assignee: string;
  deadline: string;
  deadlineTouched: boolean;
}

/** Значения формы редактирования содержания. */
export interface EditFormValues {
  title: string;
  description: string;
  /** Каждая строка textarea — отдельное условие. */
  requirements: string;
  /** Текстовая формулировка срока, как назван на встрече («до четверга»). */
  formulation: string;
  /** Дата срока из календаря; приоритетнее формулировки. */
  deadline: string;
  deadlineTouched: boolean;
  formulationTouched: boolean;
}

/** Патч формы распределения. Ответственный обязателен — вызов гарантирует это до onSave. */
export function buildAssignPatch(original: MeetingTask, values: AssignFormValues): TaskFormPatch {
  const patch: TaskFormPatch = {};
  const title = values.title.trim();
  if (title.length > 0 && title !== original.title) patch.title = title;
  const assignee = values.assignee.trim();
  if (assignee.length > 0 && assignee !== original.assignee) patch.assignee = assignee;
  if (values.deadlineTouched) {
    const value = values.deadline.length > 0 ? values.deadline : null;
    if (value !== original.deadline) patch.deadline = value;
  }
  return patch;
}

/** Патч формы редактирования: содержание и срок, без исполнителя. */
export function buildEditPatch(original: MeetingTask, values: EditFormValues): TaskFormPatch {
  const patch: TaskFormPatch = {};
  const title = values.title.trim();
  if (title.length > 0 && title !== original.title) patch.title = title;
  const description = values.description.trim();
  if (description !== original.description) patch.description = description;
  const requirements = values.requirements
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (requirements.join("\n") !== original.requirements.join("\n")) {
    patch.requirements = requirements;
  }
  // Срок трогаем только если пользователь работал с полями срока. Приоритет
  // по действию: явный выбор даты в календаре сильнее текста; введённая
  // формулировка сильнее нетронутой предзаполненной даты; очищенные оба
  // поля — срок убрали.
  if (values.deadlineTouched && values.deadline.length > 0) {
    if (values.deadline !== original.deadline) patch.deadline = values.deadline;
  } else if (values.formulationTouched) {
    const formulation = values.formulation.trim();
    const value = formulation.length > 0 ? formulation : null;
    if (value !== original.deadline) patch.deadline = value;
  } else if (values.deadlineTouched) {
    if (original.deadline !== null) patch.deadline = null;
  }
  return patch;
}

/** Формулировка встречи («до четверга») не предзаполняет поле даты. */
export function isIsoDate(value: string | null): boolean {
  return value !== null && ISO_DATE.test(value);
}

/** Назначение требует название и ответственного (срок — по желанию). */
export function canSubmitAssign(values: AssignFormValues): boolean {
  return values.title.trim().length > 0 && values.assignee.trim().length > 0;
}

/** Правка требует название и хотя бы одно реальное изменение содержания. */
export function canSubmitEdit(values: EditFormValues, hasPatch: boolean): boolean {
  return values.title.trim().length > 0 && hasPatch;
}
