import { describe, expect, it } from "vitest";

import {
  checkBudget,
  forfeitUnfinished,
  parseLedger,
  type LedgerRow,
} from "../lib/budget-guard";

const row = (over: Partial<LedgerRow>): LedgerRow => ({
  ts: 1,
  id: "x",
  meeting: "1",
  op: "base",
  attempt: 1,
  phase: "END",
  costRub: 0.01,
  ...over,
});

describe("budget-guard: parseLedger", () => {
  it("суммирует только закрытые попытки (END/FORFEIT)", () => {
    const st = parseLedger([
      row({ id: "a", phase: "START" }),
      row({ id: "a", phase: "END", costRub: 0.03 }),
      row({ id: "b", phase: "START" }),
      row({ id: "b", phase: "END", costRub: 0.02, attempt: 2 }),
      row({ id: "c", phase: "START" }),
    ]);
    expect(st.totalCost).toBeCloseTo(0.05, 6);
    expect(st.attempts).toBe(2);
    expect(st.retries).toBe(1);
    expect(st.inflight).toHaveLength(1);
    expect(st.inflight[0]?.id).toBe("c");
  });

  it("FORFEIT учитывается в стоимости как оценка", () => {
    const st = parseLedger([
      row({ id: "a", phase: "END", costRub: 0.01 }),
      row({ id: "z", phase: "FORFEIT", costRub: 0.06, estimated: true }),
    ]);
    expect(st.totalCost).toBeCloseTo(0.07, 6);
    expect(st.estimatedCost).toBeCloseTo(0.06, 6);
  });
});

describe("budget-guard: аварийный перезапуск (FORFEIT)", () => {
  it("незакрытые START закрываются консервативной оценкой", () => {
    const rows: LedgerRow[] = [
      row({ id: "done", phase: "START" }),
      row({ id: "done", phase: "END", costRub: 0.02 }),
      row({ id: "lost1", phase: "START", op: "arbitrate" }),
      row({ id: "lost2", phase: "START", op: "arbitrate" }),
    ];
    const forfeit = forfeitUnfinished(rows);
    expect(forfeit).toHaveLength(2);
    expect(forfeit.every((f) => f.phase === "FORFEIT" && f.estimated === true)).toBe(true);
    // После дописывания FORFEIT-строк inflight пуст, стоимость учтена.
    const st = parseLedger([...rows, ...forfeit]);
    expect(st.inflight).toHaveLength(0);
    expect(st.totalCost).toBeCloseTo(0.02 + 0.12, 6);
  });
});

describe("budget-guard: checkBudget (параллельные и ретраи)", () => {
  const opts = { budgetRub: 1, estimateNextRub: 0.1 };

  it("разрешает вызов, когда есть запас с учётом резерва", () => {
    expect(checkBudget(0.5, { ...opts, inflightLocal: 3 }).ok).toBe(true);
  });

  it("блокирует, когда резерв за параллельные незавершённые переполняет бюджет", () => {
    const d = checkBudget(0.8, { ...opts, inflightLocal: 3 });
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.reason).toContain("резерв");
  });

  it("блокирует ровно на границе (total + (inflight+1)*est > budget)", () => {
    // 0.9 + 1*0.1 = 1.0 — не превышает (граница включена как «<=» по вызову)
    expect(checkBudget(0.9, { ...opts, inflightLocal: 0 }).ok).toBe(true);
    // 0.9 + 2*0.1 = 1.1 > 1.0
    expect(checkBudget(0.9, { ...opts, inflightLocal: 1 }).ok).toBe(false);
  });

  it("каждая попытка ретрая резервируется отдельно до её старта", () => {
    // Три попытки подряд: перед 3-й total = 0.2 (две по 0.1 оплачены)
    expect(checkBudget(0.2, { ...opts, inflightLocal: 0 }).ok).toBe(true);
    expect(checkBudget(0.95, { ...opts, inflightLocal: 0 }).ok).toBe(false);
  });

  it("NaN в бюджете или оценке блокирует, а не разрешает всё", () => {
    const nan = Number("=4"); // как в уроке slice(8) у --budget=
    expect(checkBudget(0, { budgetRub: nan, estimateNextRub: 0.1 }).ok).toBe(false);
    expect(checkBudget(0, { budgetRub: 1, estimateNextRub: nan }).ok).toBe(false);
  });
});
