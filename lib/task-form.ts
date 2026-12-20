/**
 * R5.23 — единая форма управления задачей (решение владельца по итогам
 * приёмки R5.22: две кнопки с похожими формами запутали пользователя).
 *
 * Одна кнопка «Изменить» и одна форма: название, ответственный, срок,
 * описание, условия. Исполнитель и срок необязательны:
 *  - исполнитель указан — задача переходит в распределённые;
 *  - исполнитель не указан (или очищен) — остаётся/возвращается в
 *    «Требуют распределения».
 *
 * Патч — дифф относительно актуального состояния задачи: только реально
 * изменившиеся поля. «Тронутость» полей отличает «очистил поле» от
 * «не трогал»: нетронутая формулировка встречи («до четверга») и
 * нетронутый исполнитель при сохранении не сбрасываются. Отмена форму
 * просто закрывает — данные не меняются.
 */

import type { TaskFormPatch } from "./protocol";
import type { MeetingTask } from "./schemas";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Значения единой формы задачи. */
export interface TaskFormValues {
  title: string;
  /** Ответственный; "" если поле пустое. */
  assignee: string;
  assigneeTouched: boolean;
  description: string;
  /** Каждая строка textarea — отдельное условие. */
  requirements: string;
  /** Дата срока из календаря; "" если не выбрана. */
  deadline: string;
  deadlineTouched: boolean;
}

/**
 * Патч единой формы. Дифф относительно актуального состояния задачи
 * (с прошлыми правками): любое видимое изменение формы даёт ключ патча, в
 * том числе очистка вручную назначенного исполнителя (patch.assignee = null)
 * и откат текста к исходнику. Пометки «уточнено» считает saveForm — дифф
 * слитого результата с исходником модели. Исполнитель и срок необязательны:
 * тронутость решает, попадает ли пустое значение в патч как явная очистка.
 */
export function buildTaskPatch(current: MeetingTask, values: TaskFormValues): TaskFormPatch {
  const patch: TaskFormPatch = {};
  const title = values.title.trim();
  if (title.length > 0 && title !== current.title) patch.title = title;
  if (values.assigneeTouched) {
    const assignee = values.assignee.trim();
    const value = assignee.length > 0 ? assignee : null;
    if (value !== current.assignee) patch.assignee = value;
  }
  const description = values.description.trim();
  if (description !== current.description) patch.description = description;
  const requirements = values.requirements
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (requirements.join("\n") !== current.requirements.join("\n")) {
    patch.requirements = requirements;
  }
  // Срок: только по действию пользователя с полем срока. Нетронутая
  // формулировка встречи («до четверга») сохраняется; явная дата сильнее;
  // очищенное поле даты — срок убран.
  if (values.deadlineTouched) {
    const value = values.deadline.length > 0 ? values.deadline : null;
    if (value !== current.deadline) patch.deadline = value;
  }
  return patch;
}

/** Формулировка встречи («до четверга») не предзаполняет поле даты. */
export function isIsoDate(value: string | null): boolean {
  return value !== null && ISO_DATE.test(value);
}

/** Сохранение требует название и хотя бы одно реальное изменение. */
export function canSubmitTaskForm(values: TaskFormValues, hasPatch: boolean): boolean {
  return values.title.trim().length > 0 && hasPatch;
}
