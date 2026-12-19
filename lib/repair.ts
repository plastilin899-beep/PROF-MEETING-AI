/**
 * Точечная LLM-коррекция результата (R5.5, C6/Tier 2) и guard-дифф.
 *
 * Требование владельца: «не допускать исправления правильных поручений» —
 * guard-дифф байт-в-байт защищает все поля, кроме задач, явно разрешённых
 * в списке проблем (allowedTaskIndices). Число задач и summary менять нельзя.
 * Правка выполняется той же моделью, не более одной попытки.
 */

import type { MeetingResult } from "./schemas";
import type { ValidationIssue } from "./validate";

export const REPAIR_PROMPT = `Ты — корректор результатов анализа встреч в сервисе PROF MEETING AI. Тебе дают расшифровку встречи, текущий результат анализа и список проверенных проблем. Твоя работа — минимальные точечные правки.

Правила:
1. Исправляй только перечисленные проблемы и только в задачах, помеченных как разрешённые к изменению. Остальные задачи, их поля, порядок задач и summary менять запрещено.
2. Никуда не добавляй и не удаляй задачи: общее число задач должно остаться прежним.
3. Каждый срок бери из текста встречи в его формулировке («до четверга», «к 20 декабря», «послезавтра в 16:00»). Даты не вычисляй и не переноси сроки с других договорённостей. Условный срок («если утвердят — до 16-го», «после аудита») записывай вместе с условием и не делай безусловным.
4. Исполнитель — только имя или роль, явно названные в тексте для этой задачи; групповые роли («команда», «финансовый отдел») допустимы. Если однозначно установить нельзя — null.
5. Не теряй и не переформулируй условия и зависимости: описание и условия задачи меняй только в объёме, необходимом для исправления конкретной проблемы.
6. Задачи, не указанные в списке проблем, могли быть проверены и признаны правильными — не «улучшай» их.
7. Верни полный результат целиком в том же JSON-формате: summary и tasks (title, description, requirements, assignee, deadline). Без markdown, списков и пояснений.`;

/** Сообщение пользователя для Tier 2: транскрипт + результат + проблемы. */
export function repairUserMessage(
  transcript: string,
  result: MeetingResult,
  issues: ValidationIssue[],
): string {
  const issuesForModel = issues.map((issue, idx) => ({
    id: idx + 1,
    problem: issue.code,
    severity: issue.severity,
    message: issue.message,
    quoteFromTranscript: issue.evidence,
    allowedTaskIndices:
      issue.allowedTaskIndices ??
      (issue.taskIndex !== null ? [issue.taskIndex] : []),
    suggestedFix: issue.fix ?? null,
  }));
  return [
    "<transcript>",
    transcript,
    "</transcript>",
    "",
    "<current_result>",
    JSON.stringify(result, null, 2),
    "</current_result>",
    "",
    "<issues>",
    JSON.stringify(issuesForModel, null, 2),
    "</issues>",
    "",
    "Исправь перечисленные проблемы по правилам системы. Верни полный результат в том же JSON-формате.",
  ].join("\n");
}

/**
 * Guard-дифф: сравнивает результат до и после коррекции.
 * Разрешено: изменение полей задач из allowedIndices (по индексу).
 * Запрещено (правка отклоняется): изменение числа задач, изменение summary,
 * любые изменения задач вне allowedIndices.
 */
export function guardDiff(
  before: MeetingResult,
  after: MeetingResult,
  allowedIndices: number[],
): { ok: true } | { ok: false; reason: string } {
  if (after.tasks.length !== before.tasks.length) {
    return { ok: false, reason: "изменилось число задач" };
  }
  if (after.summary !== before.summary) {
    return { ok: false, reason: "изменено summary" };
  }
  const allowed = new Set(allowedIndices);
  for (let i = 0; i < before.tasks.length; i += 1) {
    if (allowed.has(i)) continue;
    const a = before.tasks[i];
    const b = after.tasks[i];
    if (
      a.title !== b.title ||
      a.description !== b.description ||
      a.deadline !== b.deadline ||
      a.assignee !== b.assignee ||
      a.requirements.length !== b.requirements.length ||
      a.requirements.some((r, j) => r !== b.requirements[j])
    ) {
      return {
        ok: false,
        reason: `изменена задача ${i + 1}, не входившая в список проблем`,
      };
    }
  }
  return { ok: true };
}

/**
 * Tier 1: применение детерминированных правок (C5) без LLM.
 * Правка ставит срок только в задачу с пустым deadline и не трогает
 * остальное; формулировка срока — дословно из транскрипта.
 */
export function applyDeterministicFixes(
  result: MeetingResult,
  issues: ValidationIssue[],
): { result: MeetingResult; applied: number } {
  const fixes = issues
    .map((issue) => issue.fix)
    .filter((fix): fix is NonNullable<ValidationIssue["fix"]> => fix !== undefined)
    .filter((fix) => {
      const task = result.tasks[fix.taskIndex];
      return task !== undefined && task.deadline === null;
    });

  if (fixes.length === 0) return { result, applied: 0 };

  const tasks = result.tasks.map((task, i) => {
    const fix = fixes.find((f) => f.taskIndex === i);
    return fix ? { ...task, deadline: fix.deadline } : task;
  });
  return { result: { ...result, tasks }, applied: fixes.length };
}
