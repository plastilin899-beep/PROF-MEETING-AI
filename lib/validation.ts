/**
 * Конвейер поствалидации (R5.5): base-результат → validate → Tier 1
 * (детерминированные правки) → re-validate → Tier 2 (LLM-точечно, ≤1
 * попытка, guard-дифф) → ответ.
 *
 * Fail-safe: при любой неудачной коррекции возвращается исходный результат
 * со статусом "unresolved" — правильные поручения не исправляются, результат
 * не деградирует. LLM-коррекция инжектируется (server-only транспорт не
 * импортируется здесь), поэтому конвейер одинаково работает в приложении и
 * в экспериментальных скриптах.
 */

import type { MeetingResult } from "./schemas";
import {
  applyDeterministicFixes,
  guardDiff,
} from "./repair";
import {
  validateMeetingResult,
  type ValidationIssue,
} from "./validate";

export type ValidationStatus = "clean" | "fixed" | "unresolved";

export interface RepairFn {
  (transcript: string, result: MeetingResult, issues: ValidationIssue[]): Promise<MeetingResult | null>;
}

export interface ValidationOutcome {
  /** Итоговый результат (исходный, исправленный Tier 1 или Tier 2). */
  result: MeetingResult;
  status: ValidationStatus;
  /** Проблемы, оставшиеся в итоговом результате. */
  remainingIssues: ValidationIssue[];
  /** Все проблемы исходного результата. */
  initialIssues: ValidationIssue[];
  /** Число детерминированных правок Tier 1. */
  deterministicFixes: number;
  /** Была ли попытка LLM-коррекции. */
  repairAttempted: boolean;
  /** Причина отклонения правки Tier 2 (если отклонена). */
  repairRejectedReason?: string;
}

/** Выключатель валидатора через конфигурацию (env VALIDATION_DISABLED). */
export function isValidationEnabled(
  env: Partial<Record<string, string | undefined>> = process.env,
): boolean {
  const value = env.VALIDATION_DISABLED;
  return !(value === "1" || value?.toLowerCase() === "true");
}

export async function runValidation(
  transcript: string,
  baseResult: MeetingResult,
  options: { repair?: RepairFn } = {},
): Promise<ValidationOutcome> {
  const first = validateMeetingResult(transcript, baseResult);
  const initialIssues = first.issues;

  const highOf = (issues: ValidationIssue[]) => issues.filter((i) => i.severity === "high");

  /* Tier 1: детерминированные правки */
  const tier1 = applyDeterministicFixes(baseResult, initialIssues);
  let current = tier1.result;
  let currentIssues = validateMeetingResult(transcript, current).issues;

  /* Tier 2: LLM-точечная коррекция, ≤1 попытка, только при высоких проблемах */
  let repairAttempted = false;
  let repairRejectedReason: string | undefined;

  if (highOf(currentIssues).length > 0 && options.repair) {
    repairAttempted = true;
    const allowedIndices = [
      ...new Set(
        currentIssues.flatMap(
          (i) => i.allowedTaskIndices ?? (i.taskIndex !== null ? [i.taskIndex] : []),
        ),
      ),
    ];
    try {
      const repaired = await options.repair(transcript, current, currentIssues);
      if (repaired === null) {
        repairRejectedReason = "LLM-коррекция не вернула результат";
      } else {
        const guard = guardDiff(current, repaired, allowedIndices);
        if (!guard.ok) {
          repairRejectedReason = guard.reason;
        } else {
          const afterRepair = validateMeetingResult(transcript, repaired).issues;
          if (highOf(afterRepair).length < highOf(currentIssues).length) {
            current = repaired;
            currentIssues = afterRepair;
          } else {
            repairRejectedReason = "правка не уменьшила число высоких проблем";
          }
        }
      }
    } catch {
      repairRejectedReason = "LLM-коррекция завершилась ошибкой";
    }
  }

  const hasHigh = highOf(currentIssues).length > 0;
  const changed = current !== baseResult;
  const status: ValidationStatus = hasHigh
    ? "unresolved"
    : changed
      ? "fixed"
      : "clean";

  return {
    result: current,
    status,
    remainingIssues: currentIssues,
    initialIssues,
    deterministicFixes: tier1.applied,
    repairAttempted,
    repairRejectedReason,
  };
}

/** Компактное представление для ответа API и журналов. */
export function outcomeToApiField(outcome: ValidationOutcome) {
  return {
    status: outcome.status,
    issues: outcome.remainingIssues.map((i) => ({
      code: i.code,
      severity: i.severity,
      taskIndex: i.taskIndex,
      message: i.message,
    })),
  };
}
