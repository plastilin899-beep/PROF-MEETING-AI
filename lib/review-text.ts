/**
 * R5.12 — сборка флагов «Требует проверки» для API и UI.
 *
 * Технические признаки детектора (стем-совпадения, маркеры) остаются внутри
 * исследований; в продукт уходят только человекочитаемые формулировки.
 * Задачи при этом не удаляются и не изменяются — только пометка для ревью.
 */

import { detectDepTasks, type DetectorTask } from "./dep-task-detector";
import type { ReviewFlag } from "./schemas";

/** Причина «нет-поручения» простыми словами. */
function taskReason(sign: string): string {
  if (sign === "assignee:null") return "Исполнитель не назван";
  if (sign === "assignee:составной") {
    return "Ответственных несколько — неясно, кто выполняет";
  }
  if (sign.startsWith("безличная форма:")) {
    const words = sign
      .slice("безличная форма:".length)
      .split(",")
      .map((w) => `«${w.trim()}»`)
      .join(", ");
    return `Похоже на обещание без конкретного исполнителя (${words})`;
  }
  return sign;
}

/** Причина «подтверждение зависимости» простыми словами. */
function depReason(sign: string): string {
  if (sign.startsWith("условная ссылка")) {
    return "Другие задачи ссылаются на неё как на условие";
  }
  if (sign.startsWith("безличное предложение")) {
    return "В тексте встречи об этом сказано без указания исполнителя";
  }
  return sign;
}

/**
 * Прогоняет детектор по задачам результата и собирает флаги для ответа API:
 * те же пометки, что у детектора, но с формулировками для человека.
 */
export function buildReviewFlags(
  tasks: DetectorTask[],
  transcript: string,
): ReviewFlag[] {
  return detectDepTasks(tasks, transcript).map((flag) => ({
    taskIndex: flag.taskIndex,
    title: flag.title,
    assignee: flag.assignee,
    reasons: [
      ...flag.taskSigns.map(taskReason),
      ...flag.depSigns.map(depReason),
    ].slice(0, 6),
    dependentTasks: flag.dependentTasks,
  }));
}
