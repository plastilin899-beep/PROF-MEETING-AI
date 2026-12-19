/**
 * R5.12 — сборка флагов «Требует проверки» для API и UI.
 *
 * Технические признаки детектора (стем-совпадения, маркеры) остаются внутри
 * исследований; в продукт уходят только человекочитаемые формулировки.
 * Задачи при этом не удаляются и не изменяются — только пометка для ревью.
 *
 * R5.17 — причины группируются по смысловому типу: детектор пушит «условную
 * ссылку» на каждую зависимую задачу, человекочитаемая причина — одна,
 * с числом уникальных связанных задач и согласованными склонениями.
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

/**
 * Числительные в родительном падеже: «условием выполнения трёх других задач».
 * Свыше десяти — цифрой (лимит задач — 20, поэтому длинных чисел почти не бывает).
 */
const GENITIVE_NUMERALS = [
  "одной",
  "двух",
  "трёх",
  "четырёх",
  "пяти",
  "шести",
  "семи",
  "восьми",
  "девяти",
  "десяти",
] as const;

function linkedTasksPhrase(count: number): string {
  if (count === 1) return "Является условием выполнения одной другой задачи";
  const numeral =
    count <= GENITIVE_NUMERALS.length ? GENITIVE_NUMERALS[count - 1] : String(count);
  return `Является условием выполнения ${numeral} других задач`;
}

/** Уникальные названия задач: без дублей по регистру и лишним пробелам. */
function uniqueTitles(titles: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const title of titles) {
    const key = title.replace(/\s+/g, " ").trim().toLowerCase();
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    result.push(title.trim());
  }
  return result;
}

/**
 * Прогоняет детектор по задачам результата и собирает флаги для ответа API:
 * те же пометки, что у детектора, но с формулировками для человека.
 */
export function buildReviewFlags(
  tasks: DetectorTask[],
  transcript: string,
): ReviewFlag[] {
  return detectDepTasks(tasks, transcript).map((flag) => {
    // Одна группированная причина на все «условные ссылки»: количество берём
    // из уникальных связанных задач, а если список пуст — из самих ссылок.
    const linkedCount =
      uniqueTitles(flag.dependentTasks).length ||
      flag.depSigns.filter((sign) => sign.startsWith("условная ссылка")).length;

    const reasons = [
      ...flag.taskSigns.map(taskReason),
      ...(linkedCount > 0 ? [linkedTasksPhrase(linkedCount)] : []),
      ...(flag.depSigns.some((sign) => sign.startsWith("безличное предложение"))
        ? ["В тексте встречи об этом сказано без указания исполнителя"]
        : []),
    ];

    return {
      taskIndex: flag.taskIndex,
      title: flag.title,
      assignee: flag.assignee,
      reasons: Array.from(new Set(reasons)).slice(0, 6),
      dependentTasks: uniqueTitles(flag.dependentTasks),
    };
  });
}
