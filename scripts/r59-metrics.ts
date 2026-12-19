/**
 * R5.9 метрики (0 ₽): Sonnet-арбитраж vs DeepSeek-арбитраж vs A на
 * согласованных 4 встречах (K4, 4, L7, K2).
 *
 *  1. Машинные эталоны (evaluateMeeting): ошибки A / DeepSeek-гибрида /
 *     Sonnet-гибрида по встречам; новые ошибки и регрессии Sonnet.
 *  2. Известные дефекты D-A2/D-A3, отклонение FP, сохранение требований.
 *  3. Таблица вердиктов Sonnet vs DeepSeek по 5 флагам, цитатная валидность.
 *  4. Экономика и время из ledger r59.
 *
 * Запуск: npx tsx scripts/r59-metrics.ts
 * Итог: r59-results/metrics.json + консоль.
 */
import { readFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { FIXTURES, FIXTURES_K, FIXTURES_L } from "./ab-fixtures";
import { evaluateMeeting, type MeetingVerdict, type RecordAlike } from "./ab-evaluate";
import { normText } from "../lib/decompose";
import { quoteGrounded, type HybridTask } from "../lib/hybrid";

const ROOT = path.resolve(import.meta.dirname, "..");
const R58 = path.join(ROOT, "docs", "llm-research", "r58-results");
const OUT = path.join(ROOT, "docs", "llm-research", "r59-results");
const MEETINGS = ["K4", "4", "L7", "K2"] as const;

const CATEGORIES = [
  "lostTasks", "lostConditions", "lostDeps", "assigneeErrors",
  "deadlineErrors", "hallucinated", "duplicates", "splitParts", "truncationByFinishReason",
] as const;
type Cat = (typeof CATEGORIES)[number];
const countOf = (v: MeetingVerdict, cat: Cat): number => {
  const value = v[cat];
  return Array.isArray(value) ? value.length : value ? 1 : 0;
};

interface ArbRec {
  n: string;
  ok: boolean;
  flags: Array<{ flagId: string; kind: string; taskIndex: number | null; proposal: { type: string } }>;
  pairs: Array<{ flag: { flagId: string; kind: string; proposal: { type: string } }; verdict: { resolution: string; quote: string | null; reason: string | null; deadline: string | null; requirement: string | null; mergeIntoTitle: string | null } }>;
  traces: Array<{ kind: string; taskIndex: number | null; before: string; after: string; verdictQuote: string | null }>;
  final: { summary: string; tasks: HybridTask[] };
  attemptSummary: { total: number; retries: number; costRub: number };
}

function parseCorpus(): Map<string, string> {
  const byN = new Map<string, string>();
  const files = [
    path.join(ROOT, "docs", "llm-research", "CORPUS.md"),
    path.join(ROOT, "docs", "llm-research", "CORPUS-K.md"),
    path.join(ROOT, "docs", "llm-research", "CORPUS-L.md"),
  ];
  const re = /^## (?:Встреча (\d+)|([HKL]\d+)) — /gm;
  for (const f of files) {
    const raw = readFileSync(f, "utf8");
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      const n = m[1] ?? m[2];
      const start = m.index + m[0].length;
      const next = raw.indexOf("\n## ", start);
      let body = raw.slice(start, next === -1 ? raw.length : next);
      body = body.replace(/^[\s\S]*?Проверяет:[^\n]*\n/, "");
      const exp = body.indexOf("**Ожидание");
      if (exp !== -1) body = body.slice(0, exp);
      byN.set(n, body.trim());
    }
  }
  return byN;
}

function loadA(): Map<string, HybridTask[]> {
  const byN = new Map<string, HybridTask[]>();
  const dirs: Array<[string, "baseResult" | "result"]> = [
    [path.join(ROOT, "docs", "llm-research", "r56-results", "R56A"), "baseResult"],
    [path.join(ROOT, "docs", "llm-research", "ab-results", "A"), "result"],
    [path.join(R58, "a-fill"), "result"],
  ];
  for (const [dir, key] of dirs) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((x: string) => /^(\d+|[HKL]\d+)\.json$/.test(x))) {
      const rec = JSON.parse(readFileSync(path.join(dir, f), "utf8")) as { n: string; ok?: boolean } & Record<string, { tasks?: HybridTask[] } | null | undefined>;
      const res = rec[key];
      if (rec.ok !== false && res?.tasks && !byN.has(rec.n)) byN.set(rec.n, res.tasks);
    }
  }
  return byN;
}

function loadArb(dir: string): Map<string, ArbRec> {
  const byN = new Map<string, ArbRec>();
  if (!existsSync(dir)) return byN;
  for (const f of readdirSync(dir).filter((x: string) => /^([HKL]\d+|\d+)\.json$/.test(x))) {
    const rec = JSON.parse(readFileSync(path.join(dir, f), "utf8")) as ArbRec;
    if (rec.ok) byN.set(rec.n, rec);
  }
  return byN;
}

function evaluate(n: string, fixtureByN: Map<string, unknown>, tasks: HybridTask[]): MeetingVerdict {
  const fixture = fixtureByN.get(n) as Parameters<typeof evaluateMeeting>[0] | undefined;
  if (!fixture) throw new Error(`нет фикстуры ${n}`);
  const rec = {
    ok: true, attempts: 1, latencyMs: 0, promptTokens: 0, completionTokens: 0, costRub: 0,
    finishReasons: [] as Array<string | null>,
    result: { summary: "", tasks: tasks.map((t) => ({ ...t, requirements: t.requirements ?? [] })) },
  } as unknown as RecordAlike;
  return evaluateMeeting(fixture, rec);
}

function main() {
  const fixtureByN = new Map<string, unknown>(FIXTURES.concat(FIXTURES_K, FIXTURES_L).map((f) => [f.n, f]));
  const corpus = parseCorpus();
  const baseA = loadA();
  const ds = loadArb(path.join(R58, "hybrid"));
  const sn = loadArb(path.join(OUT, "hybrid-sonnet"));
  const lines: string[] = [];
  const report: Record<string, unknown> = {};

  // --- 1. Ошибки по встречам: A / DeepSeek / Sonnet ------------------------
  lines.push("=== Ошибки машинных эталонов (A / DeepSeek-гибрид / Sonnet-гибрид) ===");
  const perMeeting: Array<Record<string, unknown>> = [];
  let regressions = 0;
  for (const n of MEETINGS) {
    const aTasks = baseA.get(n)!;
    const dsTasks = ds.get(n)?.final.tasks ?? aTasks;
    const snTasks = sn.get(n)?.final.tasks ?? aTasks;
    const va = evaluate(n, fixtureByN, aTasks);
    const vd = evaluate(n, fixtureByN, dsTasks);
    const vs = evaluate(n, fixtureByN, snTasks);
    const fmt = (v: MeetingVerdict): string => {
      const bad = CATEGORIES.filter((c) => countOf(v, c) > 0).map((c) => `${c}=${countOf(v, c)}`);
      return bad.length === 0 ? "чисто" : bad.join(",");
    };
    const worse = CATEGORIES.filter((c) => countOf(vs, c) > countOf(va, c));
    if (worse.length > 0) regressions += 1;
    lines.push(`${n}: A[${fmt(va)}] | DS[${fmt(vd)}] | SN[${fmt(vs)}]${worse.length > 0 ? "  ← РЕГРЕССИЯ SONNET" : ""}`);
    perMeeting.push({ n, a: fmt(va), deepseek: fmt(vd), sonnet: fmt(vs), sonnetWorseThanA: worse });
  }

  // --- 2. Известные дефекты -------------------------------------------------
  const k4 = sn.get("K4")!.final.tasks;
  const k4check = k4.find((t) => normText(t.title).includes(normText("Проверить справочники")));
  const dA2 = k4check !== undefined && k4check.deadline === null && k4check.requirements.some((r) => normText(r).includes(normText("интеграц")));
  const dA3 = !k4.some((t) => normText(t.title).includes(normText("Включить список расхождений")));
  lines.push(`\nD-A2 (K4 условие→требования): ${dA2 ? "✅ исправлен" : "❌"}; D-A3 (K4 merge): ${dA3 ? "✅" : "❌ арбитр отклонил merge (как DeepSeek)"}`);

  // --- 3. FP-отклонение ------------------------------------------------------
  const fp = {
    "4": sn.get("4")!.pairs[0]?.verdict.resolution,
    L7: sn.get("L7")!.pairs[0]?.verdict.resolution,
    K2: sn.get("K2")!.pairs[0]?.verdict.resolution,
  };
  const fpOk = fp["4"] === "reject" && fp.L7 === "reject" && fp.K2 === "reject";
  lines.push(`FP-отклонение: встреча 4 ${fp["4"]} ${fp["4"] === "reject" ? "✅" : "❌"}, L7 ${fp.L7} ${fp.L7 === "reject" ? "✅" : "❌"}, K2 ${fp.K2} ${fp.K2 === "reject" ? "✅" : "❌"} → ${fpOk ? "все ✅" : "не все"}`);

  // --- 4. Сохранение требований и условий -----------------------------------
  const reqDrop: string[] = [];
  for (const n of MEETINGS) {
    const before = baseA.get(n)!.flatMap((t) => t.requirements).map(normText);
    const after = new Set((sn.get(n)!.final.tasks).flatMap((t) => t.requirements).map(normText));
    for (const r of before) if (!after.has(r)) reqDrop.push(`${n}: «${r.slice(0, 60)}»`);
  }
  lines.push(`Потерянные требования/условия: ${reqDrop.length === 0 ? "0 ✅" : reqDrop.join("; ")}`);

  // --- 5. Вердикты Sonnet vs DeepSeek + цитаты --------------------------------
  lines.push("\n=== Вердикты по 5 флагам ===");
  const flagsReport: Array<Record<string, unknown>> = [];
  let quotes = 0;
  let quotesOk = 0;
  for (const n of MEETINGS) {
    const s = sn.get(n)!;
    const d = ds.get(n);
    for (const p of s.pairs) {
      const dPair = d?.pairs.find((x) => x.flag.kind === p.flag.kind && x.flag.proposal.type === p.flag.proposal.type);
      const qOk = p.verdict.quote !== null && quoteGrounded(p.verdict.quote, corpus.get(n) ?? "");
      quotes += 1;
      if (qOk) quotesOk += 1;
      lines.push(`${n} ${p.flag.flagId} ${p.flag.kind}: Sonnet=${p.verdict.resolution}${qOk ? " (цитата ✅)" : " (цитата ❌)"} | DeepSeek=${dPair?.verdict.resolution ?? "—"}`);
      flagsReport.push({
        n, flagId: p.flag.flagId, kind: p.flag.kind,
        sonnet: p.verdict.resolution, quoteOk: qOk,
        deepseek: dPair?.verdict.resolution ?? null,
        sonnetReason: p.verdict.reason, deepseekReason: dPair?.verdict.reason ?? null,
      });
    }
  }
  lines.push(`Цитатная валидность Sonnet: ${quotesOk}/${quotes}`);

  // --- 6. Экономика и время ----------------------------------------------------
  const ledgerPath = path.join(OUT, "ledger.jsonl");
  const rows = existsSync(ledgerPath)
    ? (readFileSync(ledgerPath, "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as { ts: number; meeting: string; phase: string; costRub?: number; attempt: number; estimated?: boolean }))
    : [];
  const spent = rows.filter((r) => r.phase === "END").reduce((s, r) => s + (r.costRub ?? 0), 0);
  const wall = rows.length > 0 ? (rows[rows.length - 1]!.ts - rows[0]!.ts) / 1000 : 0;
  const attempts = rows.filter((r) => r.phase === "START").length;
  const retries = rows.filter((r) => r.phase === "END" && r.attempt > 1).length;
  lines.push(`\nLedger r59: ${spent.toFixed(4)} ₽ (страж 15 ₽), попыток ${attempts} (ретраев ${retries}), окно обработки ${(wall).toFixed(0)} с`);
  lines.push(`Для сравнения: DeepSeek-арбитраж 34 флага — 0,7785 ₽ (≈0,023 ₽/вызов); Sonnet 5 флагов — ${spent.toFixed(2)} ₽ (≈${(spent / attempts).toFixed(2)} ₽/вызов)`);

  const criteria = {
    knownDefectsBothFixed: dA2 && dA3,
    fpAllRejected: fpOk,
    zeroRegressions: regressions === 0,
    requirementsPreserved: reqDrop.length === 0,
    quotesValid: quotesOk === quotes && quotes > 0,
  };
  const pass = Object.values(criteria).every(Boolean);
  lines.push(`\n=== КРИТЕРИИ ВЛАДЕЛЬЦА: ${pass ? "PASS ✅" : "FAIL ❌"} ===`);
  for (const [k, v] of Object.entries(criteria)) lines.push(`  ${v ? "✅" : "❌"} ${k}`);

  report.perMeeting = perMeeting;
  report.dA2 = dA2;
  report.dA3 = dA3;
  report.fp = fp;
  report.reqDrops = reqDrop;
  report.flags = flagsReport;
  report.economics = { spent, attempts, retries, wallSec: wall };
  report.criteria = criteria;
  report.verdict = pass ? "PASS" : "FAIL";
  const outPath = path.join(OUT, "metrics.json");
  writeFileSync(outPath, JSON.stringify(report, null, 1));
  console.log(lines.join("\n"));
  console.log(`\nСохранено: ${outPath}`);
}

main();
