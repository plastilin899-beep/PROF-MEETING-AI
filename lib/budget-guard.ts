/**
 * R5.8 — бюджетный страж ledger-first (исправление урока R5.7).
 *
 * Урок R5.7: страж считал стоимость из ok-записей результатов; удалённые
 * частичные версии и попытки «в полёте» при аварийной остановке выпадали
 * из учёта → фактические расходы превысили страж (~+8%).
 *
 * Механика:
 *  - append-only журнал ledger.jsonl: строка на каждое событие;
 *      START  — попытка начата (id, meeting, op, attempt);
 *      END    — попытка завершена (id, pt/ct или оценка, costRub, error?);
 *      FORFEIT— попытка без END от предыдущего процесса (аварийный
 *               перезапуск): стоимость зачисляется по консервативной
 *               оценке, чтобы оплаченные «полётные» вызовы не забывались.
 *  - счётчик = Σ END + Σ FORFEIT; проверка перед КАЖДЫМ вызовом, включая
 *    резерв за параллельные незавершённые запросы (inflight).
 *  - flush после каждой строки: аварийный kill не теряет учтённое.
 *
 * Модуль чистый (файловый ввод-вывод — на вызывающей стороне).
 */

export interface LedgerRow {
  ts: number;
  id: string;
  meeting: string;
  op: string;
  attempt: number;
  phase: "START" | "END" | "FORFEIT";
  promptTokens?: number;
  completionTokens?: number;
  costRub?: number;
  estimated?: boolean;
  error?: string;
}

/** Консервативная оценка стоимости незавершённой попытки (₽). */
export const FORFEIT_ESTIMATE_RUB = 0.06;

export interface LedgerState {
  totalCost: number;
  estimatedCost: number;
  /** START без END и без FORFEIT — «полётные» попытки. */
  inflight: LedgerRow[];
  attempts: number;
  retries: number;
}

/**
 * Разбор журнала. Считает стоимость по END и FORFEIT; возвращает незакрытые
 * START (их стоимость при следующей корректировке уйдёт в FORFEIT).
 */
export function parseLedger(rows: LedgerRow[]): LedgerState {
  const ended = new Set(rows.filter((r) => r.phase !== "START").map((r) => r.id));
  const started = new Map(rows.filter((r) => r.phase === "START").map((r) => [r.id, r]));
  let totalCost = 0;
  let estimatedCost = 0;
  let attempts = 0;
  let retries = 0;
  for (const r of rows) {
    if (r.phase === "START") continue;
    totalCost += r.costRub ?? 0;
    if (r.estimated) estimatedCost += r.costRub ?? 0;
    if (r.phase === "END") {
      attempts += 1;
      if (r.attempt > 1) retries += 1;
    }
  }
  void started;
  const inflight = rows.filter((r) => r.phase === "START" && !ended.has(r.id));
  return { totalCost, estimatedCost, inflight, attempts, retries };
}

/**
 * FORFEIT-строки для незакрытых попыток (аварийный перезапуск):
 * каждая закрывается консервативной оценкой. Возвращает доплату,
 * которую надо учесть и дописать в журнал.
 */
export function forfeitUnfinished(rows: LedgerRow[]): Array<LedgerRow & { costRub: number }> {
  const ended = new Set(rows.filter((r) => r.phase !== "START").map((r) => r.id));
  return rows
    .filter((r) => r.phase === "START" && !ended.has(r.id))
    .map((r) => ({
      ...r,
      ts: Date.now(),
      phase: "FORFEIT" as const,
      costRub: FORFEIT_ESTIMATE_RUB,
      estimated: true,
      error: "unfinished from previous process",
    }));
}

export interface GuardOptions {
  budgetRub: number;
  /** Оценка стоимости следующей попытки (для резерва). */
  estimateNextRub: number;
  /** Число уже незавершённых попыток в этом процессе (параллельные). */
  inflightLocal?: number;
}

export type GuardDecision =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * Проверка перед вызовом: потрачено + резерв за каждую незавершённую
 * попытку (включая следующую) не должен превышать бюджет.
 * Резерв учитывает параллельные запросы и ретраи: каждая попытка
 * считается оплаченной сразу при старте.
 */
export function checkBudget(totalCost: number, opts: GuardOptions): GuardDecision {
  const inflight = opts.inflightLocal ?? 0;
  // Защита от NaN/undefined в бюджете: некорректный страж блокирует, а не
  // разрешает всё (сравнение с NaN всегда false — урок запуска fill-a).
  if (!Number.isFinite(opts.budgetRub) || !Number.isFinite(opts.estimateNextRub)) {
    return { ok: false, reason: "Страж: некорректный budgetRub/estimateNextRub (не число)" };
  }
  // Текущая попытка + все уже незавершённые — каждая может быть оплачена.
  const reserved = (inflight + 1) * opts.estimateNextRub;
  if (totalCost + reserved > opts.budgetRub) {
    return {
      ok: false,
      reason: `Бюджет: ${totalCost.toFixed(4)} ₽ + резерв ${(inflight + 1)}×${opts.estimateNextRub.toFixed(4)} ₽ превышает ${opts.budgetRub} ₽`,
    };
  }
  return { ok: true };
}
