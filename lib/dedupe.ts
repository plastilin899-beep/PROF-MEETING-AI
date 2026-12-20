/**
 * R5.17 — детерминированная дедупликация подробностей задачи.
 *
 * Убирает только подтверждённые повторы: дословное равенство и полное
 * вхождение пункта подробностей в описание или название. Приблизительное
 * текстовое
 * сходство (перифраз, стемминг) не используется — полезное не удаляется.
 * Описание не трогается никогда; пустой список подробностей — валидный
 * результат, UI и копирование его не отображают.
 */

/** Минимальная длина пункта для проверки вхождения — короче сравниваем только на точное равенство. */
const MIN_CONTAINMENT_LENGTH = 12;

export interface TaskDetailsLike {
  title: string;
  description: string;
  requirements: string[];
  assignee: string | null;
  deadline: string | null;
}

/** Форма сравнения: без лишних пробелов, кавычек и хвостовой пунктуации, строчными, ё→е. */
function comparable(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[«"'"([-]+/, "")
    .replace(/[»"'.)!,:;?–-]+$/, "")
    .toLowerCase()
    .replace(/ё/g, "е");
}

function isDuplicateRequirement(
  requirement: string,
  context: { title: string; description: string; assignee: string | null; deadline: string | null },
): boolean {
  const norm = comparable(requirement);
  if (norm.length === 0) return true;

  // Пункт дословно повторяет название, описание или уже показанное поле
  // (ответственный/срок вынесены в отдельные столбцы таблицы).
  if (norm === context.title) return true;
  if (norm === context.description) return true;
  if (context.assignee !== null && norm === context.assignee) return true;
  if (context.deadline !== null && norm === context.deadline) return true;

  // Пункт полностью содержится в описании — новой информации в нём нет.
  // Обратное вхождение (описание короче пункта) повтором не считается:
  // в пункте может быть дополнительная информация.
  if (
    context.description.length > 0 &&
    norm.length >= MIN_CONTAINMENT_LENGTH &&
    context.description.includes(norm)
  ) {
    return true;
  }

  // Пункт полностью содержится в названии (R5.21) — например, «проверить
  // форму» внутри названия «Проверить форму заявки и ответить клиенту».
  // Обратное вхождение (название короче пункта) повтором не считается.
  if (context.title.length > 0 && norm.length >= MIN_CONTAINMENT_LENGTH) {
    if (context.title.includes(norm)) return true;
  }

  return false;
}

/** Убирает повторы из списка подробностей одной задачи. Порядок сохраняется. */
function dedupeRequirements(task: TaskDetailsLike): string[] {
  const context = {
    title: comparable(task.title),
    description: comparable(task.description),
    assignee: task.assignee === null ? null : comparable(task.assignee),
    deadline: task.deadline === null ? null : comparable(task.deadline),
  };

  const seen = new Set<string>();
  const result: string[] = [];
  for (const requirement of task.requirements) {
    if (isDuplicateRequirement(requirement, context)) continue;
    const norm = comparable(requirement);
    if (seen.has(norm)) continue;
    seen.add(norm);
    result.push(requirement);
  }
  return result;
}

/** Задача без дословных повторов между описанием и подробностями. */
export function dedupeTaskDetails<T extends TaskDetailsLike>(task: T): T {
  return { ...task, requirements: dedupeRequirements(task) };
}
