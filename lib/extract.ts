/**
 * R5.6 SEMANTIC COVERAGE CONTROL — извлечение обязательств из транскрипта.
 *
 * Независимый от генератора результата слой: отдельный вызов LLM (DeepSeek)
 * со строгой JSON-схемой возвращает атомарные обязательства, каждое — с
 * дословной цитатой из транскрипта (подтверждение). Извлечение посегментное:
 * обязательство привязано к одной реплике, объединение действий из разных
 * предложений запрещено — против слияний типа K6.
 *
 * Универсальные правила «что не задача» перенесены из правок промпта
 * r5.1/r5.2 (события без поручения, непринятые предложения, планы
 * «вернуться позже») — здесь они применяются к извлечению, не к генерации.
 *
 * v2 (экономика): выход модели — главная статья стоимости (33,35 ₽/1M против
 * 5,31 ₽/1M вход), поэтому цитата ограничена 120 символами (дословность и
 * проверяемость сохраняются), action — 90, поле speaker исключено из схемы
 * (matcher его не использует), отсутствующие поля — пустая строка вместо
 * null (плоская схема без anyOf дешевле и стабильнее в strict-режиме).
 * normalizeObligations возвращает null-семантику клиенту.
 * Модуль не содержит имён встреч, номеров сценариев и эталонных ключей.
 */

import { z } from "zod";

export const OBLIGATION_KINDS = ["task", "event", "info"] as const;
export type ObligationKind = (typeof OBLIGATION_KINDS)[number];

export const obligationSchema = z.object({
  id: z.string().min(1).max(16),
  kind: z.enum(OBLIGATION_KINDS),
  /**
   * Короткая формулировка действия. Верхняя граница схемы широкая:
   * DeepSeek strict не enforcing maxLength — модель выдаёт длиннее,
   * и жёсткая граница роняет валидный ответ в ретрай (№15); обрезка
   * выполняется на клиенте в normalizeObligations.
   */
  action: z.string().min(2).max(400),
  /** Дословный непрерывный фрагмент транскрипта — подтверждение (клиент режет до 140). */
  sourceQuote: z.string().min(2).max(600),
  /** Имя/роль исполнителя дословно из транскрипта; "" если не назван. */
  assigneeMention: z.string().max(200),
  /** Дословный фрагмент про срок; "" если срока нет. */
  deadlineMention: z.string().max(200),
  /** Дословный фрагмент условия («если…», «после…»); "" если безусловное. */
  condition: z.string().max(200),
});
export type ObligationRaw = z.infer<typeof obligationSchema>;

/** Клиентская нормализация: "" → null, трим, обрезка до целевых максимумов. */
export function normalizeObligations(raw: ObligationRaw[]): Obligation[] {
  const clean = (s: string, max: number): string | null => {
    const t = s.trim().slice(0, max);
    return t === "" ? null : t;
  };
  return raw.map((ob) => ({
    id: ob.id,
    kind: ob.kind,
    action: ob.action.trim().slice(0, 90),
    sourceQuote: ob.sourceQuote.trim().slice(0, 140),
    assigneeMention: clean(ob.assigneeMention, 60),
    deadlineMention: clean(ob.deadlineMention, 90),
    condition: clean(ob.condition, 120),
  }));
}

export interface Obligation {
  id: string;
  kind: ObligationKind;
  action: string;
  sourceQuote: string;
  assigneeMention: string | null;
  deadlineMention: string | null;
  condition: string | null;
}

export const obligationsSchema = z.object({
  obligations: z.array(obligationSchema).max(24),
});
export type ObligationsResult = z.infer<typeof obligationsSchema>;

export const EXTRACT_PROMPT = `Ты извлекаешь обязательства из транскриптов рабочих встреч. Верни только JSON по заданной схеме.

Обязательство — конкретное действие, принятое или взятое на встрече: поручение, обещание от первого лица, договорённость, требование в адрес конкретного лица.

Правила:
1. Посегментность: одно обязательство — одна реплика и одно предложение. Объединять несколько действий в одно запрещено.
2. sourceQuote — дословный непрерывный фрагмент транскрипта (до 120 символов), подтверждающий обязательство. Пересказ запрещён.
3. kind: "task" — поручение, обещание, договорённость о действии; "event" — запланированное событие (встреча, созвон, показ, вебинар) без поручения его организовать; "info" — сообщение о сделанном, статус, справка без будущего действия.
4. Не включай как task: предложения, по которым решение не принято; планы «вернуться к вопросу позже»; обсуждения без решения. Организацию события («забронирую», «приглашу», «пришлю приглашения») помечай как task.
5. assigneeMention — имя или роль исполнителя дословно из транскрипта; если не назван — "".
6. deadlineMention — дословный фрагмент про срок (дата, день недели, время, «до X», «после Y»); если срока нет — "".
7. condition — дословный фрагмент условия («если…», «в случае…», «после…», «как только…»); если действие безусловное — "".
8. id — короткая метка o1, o2, … по порядку.`;

export function extractUserMessage(transcript: string): string {
  return `<transcript>\n${transcript}\n</transcript>`;
}
