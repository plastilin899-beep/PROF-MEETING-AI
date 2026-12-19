/**
 * R5.8 этап 2 (офлайн, 0 ₽): метрики гибрида по критериям §7 плана и
 * отчётные данные владельцу.
 *
 *  1. A vs Hybrid на всех встречах против машинных эталонов (evaluateMeeting):
 *     точность до/после, регрессии, исправленные, оставшиеся ошибки.
 *  2. Критерии §7: известные дефекты fixed без false-fixed, цитатная
 *     валидность, трассируемость, false removal, стабильность повторного
 *     арбитража ≥90 %, 0 регрессий валидатора R5.5, ledger-сверка бюджета,
 *     время обработки из ledger.
 *
 * Запуск: npx tsx scripts/r58-metrics.ts
 * Итог: r58-results/metrics.json + консольная сводка.
 */
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";

import { FIXTURES, FIXTURES_K, FIXTURES_L } from "./ab-fixtures";
import { evaluateMeeting, type MeetingVerdict, type RecordAlike } from "./ab-evaluate";
import { mentionMatches, normText } from "../lib/decompose";
import { validateMeetingResult } from "../lib/validate";
import { parseLedger } from "../lib/budget-guard";
import { quoteGrounded, type HybridTask } from "../lib/hybrid";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.join(ROOT, "docs", "llm-research", "r58-results");
const R56 = path.join(ROOT, "docs", "llm-research", "r56-results");
const AB_A = path.join(ROOT, "docs", "llm-research", "ab-results", "A");
const BUDGET_RUB = 4;

const CATEGORIES = [
  "lostTasks",
  "lostConditions",
  "lostDeps",
  "assigneeErrors",
  "deadlineErrors",
  "hallucinated",
  "duplicates",
  "splitParts",
  "truncationByFinishReason",
] as const;
type Cat = (typeof CATEGORIES)[number];

const countOf = (v: MeetingVerdict, cat: Cat): number => {
  const value = v[cat];
  return Array.isArray(value) ? value.length : value ? 1 : 0;
};
const badTotal = (v: MeetingVerdict): number => CATEGORIES.reduce((s, c) => s + countOf(v, c), 0);

interface TraceLike {
  patchId: string;
  flagId: string;
  taskIndex: number | null;
  kind: string;
  before: string;
  after: string;
  verdictQuote: string | null;
  arbiterReason: string;
  absorbedTask?: HybridTask;
}

interface HybridRec {
  n: string;
  ok: boolean;
  flags: Array<{ flagId: string; kind: string; taskIndex: number | null; proposal: { type: string; deadline?: string; requirement?: string; assignee?: string; task?: { title: string } } }>;
  pairs: Array<{ flag: { flagId: string; kind: string; taskIndex: number | null; proposal: { type: string } }; verdict: { resolution: string; mergeIntoTitle: string | null; deadline: string | null; requirement: string | null; assignee: string | null } }>;
  traces: TraceLike[];
  unresolvedFlags: string[];
  applied: number;
  rejected: number;
  final: { summary: string; tasks: HybridTask[] };
}

type Tasks = HybridTask[];

/* --- Загрузка ----------------------------------------------------------- */

function loadBaseA(): Map<string, Tasks> {
  const byN = new Map<string, Tasks>();
  const put = (n: string, tasks: Tasks | null | undefined): void => {
    if (tasks && tasks.length >= 0 && !byN.has(n)) byN.set(n, tasks);
  };
  const r56dir = path.join(R56, "R56A");
  if (existsSync(r56dir)) {
    for (const f of readdirSync(r56dir).filter((x) => /^(\d+|[HKL]\d+)\.json$/.test(x))) {
      const rec = JSON.parse(readFileSync(path.join(r56dir, f), "utf8")) as { n: string; ok?: boolean; baseResult?: { tasks?: Tasks } | null };
      if (rec.ok && rec.baseResult) put(rec.n, rec.baseResult.tasks);
    }
  }
  if (existsSync(AB_A)) {
    for (const f of readdirSync(AB_A).filter((x) => /^(\d+|[HKL]\d+)\.json$/.test(x))) {
      const rec = JSON.parse(readFileSync(path.join(AB_A, f), "utf8")) as { n: string; ok?: boolean; result?: { tasks?: Tasks } | null };
      if (rec.ok !== false && rec.result) put(rec.n, rec.result.tasks);
    }
  }
  const fillDir = path.join(OUT, "a-fill");
  if (existsSync(fillDir)) {
    for (const f of readdirSync(fillDir).filter((x) => /^([HKL]\d+)\.json$/.test(x))) {
      const rec = JSON.parse(readFileSync(path.join(fillDir, f), "utf8")) as { n: string; ok?: boolean; result?: { tasks?: Tasks } | null };
      if (rec.ok && rec.result) put(rec.n, rec.result.tasks);
    }
  }
  return byN;
}

function loadHybrid(dir: string): Map<string, HybridRec> {
  const byN = new Map<string, HybridRec>();
  if (!existsSync(dir)) return byN;
  for (const f of readdirSync(dir).filter((x) => /^(\d+|[HKL]\d+)\.json$/.test(x))) {
    const rec = JSON.parse(readFileSync(path.join(dir, f), "utf8")) as HybridRec;
    if (rec.ok) byN.set(rec.n, rec);
  }
  return byN;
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

function evaluateTasks(fixtureN: string, fixtureByN: Map<string, unknown>, tasks: Tasks, transcript: string): { verdict: MeetingVerdict; clean: boolean } {
  const fixture = fixtureByN.get(fixtureN) as Parameters<typeof evaluateMeeting>[0] | undefined;
  if (!fixture) return { verdict: { lostTasks: [], lostConditions: [], lostDeps: [], assigneeErrors: [], deadlineErrors: [], hallucinated: [], duplicates: [], splitParts: [], truncationByFinishReason: [] } as unknown as MeetingVerdict, clean: true };
  const rec = {
    ok: true, attempts: 1, latencyMs: 0, promptTokens: 0, completionTokens: 0, costRub: 0,
    finishReasons: [] as Array<string | null>,
    result: { summary: "", tasks: tasks.map((t) => ({ ...t, requirements: t.requirements ?? [] })) },
  } as unknown as RecordAlike;
  const verdict = evaluateMeeting(fixture, rec);
  const clean = CATEGORIES.every((c) => countOf(verdict, c) === 0);
  void transcript;
  return { verdict, clean };
}

/* --- Метрики ------------------------------------------------------------ */

function main() {
  const fixtureByN = new Map<string, unknown>(FIXTURES.concat(FIXTURES_K, FIXTURES_L).map((f) => [f.n, f]));
  const corpus = parseCorpus();
  const baseA = loadBaseA();
  const hybrid = loadHybrid(path.join(OUT, "hybrid"));
  const repeat = loadHybrid(path.join(OUT, "hybrid-repeat"));
  const report: Record<string, unknown> = {};
  const lines: string[] = [];

  const common = [...baseA.keys()].filter((n) => hybrid.has(n)).sort((a, b) => (a > b ? 1 : -1));

  // --- 1. A vs Hybrid: агрегаты и per-meeting diff ------------------------
  const agg = (src: Map<string, Tasks>, ns: string[]) => {
    const cat = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Cat, number>;
    let clean = 0;
    for (const n of ns) {
      const t = src.get(n)!;
      const { verdict } = evaluateTasks(n, fixtureByN, t, corpus.get(n) ?? "");
      for (const c of CATEGORIES) cat[c] += countOf(verdict, c);
      if (CATEGORIES.every((c) => countOf(verdict, c) === 0)) clean += 1;
    }
    return { meetings: ns.length, errors: CATEGORIES.reduce((s, c) => s + cat[c], 0), clean, cat };
  };
  const aggA = agg(baseA, common);
  const aggH = agg(new Map(common.map((n) => [n, hybrid.get(n)!.final.tasks])), common);
  lines.push(`=== A vs Hybrid (${common.length} встреч) ===`);
  lines.push(`A:      ошибок ${aggA.errors}, чистых ${aggA.clean}/${aggA.meetings} — ${JSON.stringify(aggA.cat)}`);
  lines.push(`Hybrid: ошибок ${aggH.errors}, чистых ${aggH.clean}/${aggH.meetings} — ${JSON.stringify(aggH.cat)}`);

  const regressions: Array<{ n: string; cats: string[] }> = [];
  const fixedMeetings: Array<{ n: string; from: number; to: number }> = [];
  const remaining: Array<{ n: string; cats: string[] }> = [];
  for (const n of common) {
    const va = evaluateTasks(n, fixtureByN, baseA.get(n)!, corpus.get(n) ?? "").verdict;
    const vh = evaluateTasks(n, fixtureByN, hybrid.get(n)!.final.tasks, corpus.get(n) ?? "").verdict;
    const worse = CATEGORIES.filter((c) => countOf(vh, c) > countOf(va, c));
    if (worse.length > 0) regressions.push({ n, cats: worse.map((c) => `${c}:${countOf(va, c)}→${countOf(vh, c)}`) });
    const badA = badTotal(va);
    const badH = badTotal(vh);
    if (badH < badA) fixedMeetings.push({ n, from: badA, to: badH });
    if (badH > 0) remaining.push({ n, cats: CATEGORIES.filter((c) => countOf(vh, c) > 0).map((c) => `${c}=${countOf(vh, c)}`) });
  }
  lines.push(`Регрессии: ${regressions.length === 0 ? "0 ✅" : JSON.stringify(regressions)}`);
  lines.push(`Исправлено встреч (ошибок стало меньше): ${fixedMeetings.length} — ${JSON.stringify(fixedMeetings)}`);
  lines.push(`Оставшиеся ошибки: ${remaining.length === 0 ? "0 ✅" : JSON.stringify(remaining)}`);

  // --- 2. Известные дефекты -----------------------------------------------
  const known: Record<string, unknown> = {};
  const t5 = hybrid.get("5")?.final.tasks ?? [];
  const dA1 = t5.some((t) => t.deadline !== null && normText(t.deadline).includes(normText("завтра в 16:00")));
  known["D-A1_встреча5_срок_восстановлен"] = dA1;
  const k4 = hybrid.get("K4")?.final.tasks ?? [];
  const k4check = k4.find((t) => normText(t.title).includes(normText("Проверить справочники")));
  const dA2 = k4check !== undefined && k4check.deadline === null && k4check.requirements.some((r) => normText(r).includes(normText("после того")));
  known["D-A2_K4_условие_в_требованиях"] = dA2;
  const k4splitGone = !k4.some((t) => normText(t.title).includes(normText("Включить список расхождений")));
  const k4merged = k4.some((t) => t.requirements.some((r) => normText(r).includes(normText("список расхождений"))));
  known["D-A3_K4_дробление_слито_без_потерь"] = k4splitGone && k4merged;
  // false-fixed: на встречах, где A был чист, гибрид должен остаться чист.
  const falseFixed = regressions;
  known["falseFixed_регрессии_на_чистых"] = falseFixed.length;
  lines.push(`Известные дефекты: D-A1 ${dA1 ? "✅" : "❌"}, D-A2 ${dA2 ? "✅" : "❌"}, D-A3 ${dA3Str(k4splitGone, k4merged)}`);

  // --- 3. Цитатная валидность и трассируемость -----------------------------
  let appliedTraces = 0;
  let quoteValid = 0;
  let valueGrounded = 0;
  let traceValid = 0;
  const invalid: string[] = [];
  const removals: Array<{ n: string; kind: string; title: string; absorbed: boolean }> = [];
  for (const [n, rec] of hybrid) {
    const transcript = corpus.get(n) ?? "";
    for (const tr of rec.traces) {
      if (tr.kind === "none") continue;
      appliedTraces += 1;
      const q = tr.verdictQuote;
      const qOk = q !== null && quoteGrounded(q, transcript);
      if (qOk) quoteValid += 1; else invalid.push(`${n}:${tr.patchId}:цитата`);
      const vOk = traceValueGrounded(tr, transcript);
      if (vOk) valueGrounded += 1; else invalid.push(`${n}:${tr.patchId}:значение`);
      const followOk = qOk && vOk && (tr.before !== "—" || tr.kind === "task-add") && tr.after !== "—";
      if (followOk) traceValid += 1; else invalid.push(`${n}:${tr.patchId}:след`);
      if (tr.kind === "task-remove" || tr.kind === "merge") {
        removals.push({ n, kind: tr.kind, title: tr.absorbedTask?.title ?? "?", absorbed: tr.absorbedTask !== undefined });
      }
    }
  }
  const quoteRate = pct(appliedTraces, quoteValid);
  const traceRate = pct(appliedTraces, traceValid);
  lines.push(`Цитатная валидность: ${quoteRate} (цитата+значение из транскрипта: ${pct(appliedTraces, valueGrounded)})`);
  lines.push(`Трассируемость (полный след у applied): ${traceRate}`);
  if (invalid.length > 0) lines.push(`Нарушения: ${JSON.stringify(invalid.slice(0, 20))}`);
  const falseRemoval = removals.filter((r) => !r.absorbed).length;
  lines.push(`Удаления задач: ${removals.length} (merge ${removals.filter((r) => r.kind === "merge").length}, remove ${removals.filter((r) => r.kind === "task-remove").length}), без сохранения содержимого: ${falseRemoval}`);

  // --- 4. Стабильность арбитража (hybrid vs hybrid-repeat) ------------------
  const effectKey = (pair: HybridRec["pairs"][number]): string => {
    const v = pair.verdict;
    const val =
      v.resolution === "apply"
        ? [normText(v.deadline ?? ""), normText(v.requirement ?? ""), normText(v.assignee ?? ""), normText(v.mergeIntoTitle ?? "")].join("|")
        : v.resolution;
    return `${pair.flag.flagId}:${pair.flag.proposal.type}:${val}`;
  };
  let flagPairs = 0;
  let stableFlags = 0;
  let resStable = 0;
  const unstable: string[] = [];
  for (const [n, rec] of hybrid) {
    const rep = repeat.get(n);
    if (!rep) continue;
    const keys1 = new Set(rec.pairs.map(effectKey));
    const keys2 = new Set(rep.pairs.map(effectKey));
    const res1 = new Map(rec.pairs.map((p) => [p.flag.flagId, p.verdict.resolution]));
    const res2 = new Map(rep.pairs.map((p) => [p.flag.flagId, p.verdict.resolution]));
    const all = new Set([...keys1, ...keys2]);
    for (const k of all) {
      flagPairs += 1;
      if (keys1.has(k) && keys2.has(k)) stableFlags += 1;
      else unstable.push(`${n}:${k.slice(0, 60)}`);
      const fid = k.split(":")[0]!;
      if (res1.get(fid) === res2.get(fid)) resStable += 1;
    }
  }
  const stability = pct(flagPairs, stableFlags);
  lines.push(`Стабильность арбитража (эффект-подписи verdict'ов): ${stability} из ${flagPairs} флагов; только resolution совпадает: ${pct(flagPairs, resStable)}`);
  if (unstable.length > 0) lines.push(`Нестабильные: ${JSON.stringify(unstable.slice(0, 15))}`);

  // --- 5. Валидатор R5.5: 0 регрессий --------------------------------------
  let validatorRegressions = 0;
  const validatorDetail: string[] = [];
  for (const n of common) {
    const transcript = corpus.get(n) ?? "";
    const toMr = (tasks: Tasks) => ({ summary: "", tasks: tasks.map((t) => ({ ...t, requirements: t.requirements ?? [] })) });
    const ia = validateMeetingResult(transcript, toMr(baseA.get(n)!)).issues.length;
    const ih = validateMeetingResult(transcript, toMr(hybrid.get(n)!.final.tasks)).issues.length;
    if (ih > ia) {
      validatorRegressions += 1;
      validatorDetail.push(`${n}:${ia}→${ih}`);
    }
  }
  lines.push(`Валидатор R5.5 регрессий: ${validatorRegressions === 0 ? "0 ✅" : JSON.stringify(validatorDetail)}`);

  // --- 6. Ledger: бюджет, попытки, время -----------------------------------
  const ledgerPath = path.join(OUT, "ledger.jsonl");
  const rows = existsSync(ledgerPath)
    ? (readFileSync(ledgerPath, "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as { ts: number; meeting: string; op: string; phase: string; costRub?: number; estimated?: boolean; attempt: number }))
    : [];
  const st = parseLedger(
    existsSync(ledgerPath)
      ? (readFileSync(ledgerPath, "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as never))
      : [],
  );
  const wallByMeeting = new Map<string, number>();
  const span = new Map<string, { min: number; max: number }>();
  for (const r of rows) {
    const key = `${r.meeting}:${r.op}`;
    const s = span.get(key) ?? { min: r.ts, max: r.ts };
    s.min = Math.min(s.min, r.ts);
    s.max = Math.max(s.max, r.ts);
    span.set(key, s);
  }
  for (const [key, s] of span) {
    const m = key.split(":")[0]!;
    wallByMeeting.set(m, (wallByMeeting.get(m) ?? 0) + (s.max - s.min));
  }
  const wallTotal = [...wallByMeeting.values()].reduce((a, b) => a + b, 0);
  const budgetOk = st.totalCost <= BUDGET_RUB;
  lines.push(`Ledger: ${st.totalCost.toFixed(4)} ₽ из стража ${BUDGET_RUB} ₽ ${budgetOk ? "✅" : "❌"}, попыток ${st.attempts} (ретраев ${st.retries}), FORFEIT ${rows.filter((r) => r.phase === "FORFEIT").length}, оценочных строк ${rows.filter((r) => r.estimated === true).length}`);
  lines.push(`Время обработки (платные вызовы, сумма окон попыток): ${(wallTotal / 1000).toFixed(0)} с (~${(wallTotal / 1000 / Math.max(common.length, 1)).toFixed(1)} с/встречу)`);

  // --- сводка критериев ------------------------------------------------------
  const criteria = {
    regressionsA: regressions.length === 0,
    knownDefectsFixed: dA1 && dA2 && k4splitGone && k4merged,
    quoteValidity100: quoteValid === appliedTraces && appliedTraces > 0,
    traceability100: traceValid === appliedTraces && appliedTraces > 0,
    falseRemoval0: falseRemoval === 0,
    stability90: flagPairs === 0 || stableFlags / flagPairs >= 0.9,
    validatorRegressions0: validatorRegressions === 0,
    budgetOk,
  };
  const pass = Object.values(criteria).every(Boolean);
  lines.push(`\n=== КРИТЕРИИ §7: ${pass ? "PASS ✅" : "FAIL ❌"} ===`);
  for (const [k, v] of Object.entries(criteria)) lines.push(`  ${v ? "✅" : "❌"} ${k}`);

  report.common = common;
  report.A = aggA;
  report.hybrid = aggH;
  report.regressions = regressions;
  report.fixedMeetings = fixedMeetings;
  report.remaining = remaining;
  report.known = known;
  report.quotes = { appliedTraces, quoteValid, valueGrounded, traceValid, quoteRate, traceRate, invalid: invalid.slice(0, 50) };
  report.removals = removals;
  report.stability = { flagPairs, stableFlags, rate: stability, unstable: unstable.slice(0, 30) };
  report.validator = { regressions: validatorRegressions, detail: validatorDetail };
  report.ledger = { totalCost: st.totalCost, attempts: st.attempts, retries: st.retries, budgetOk, wallMs: wallTotal };
  report.criteria = criteria;
  report.verdict = pass ? "PASS" : "FAIL";

  writeFileSync(path.join(OUT, "metrics.json"), JSON.stringify(report, null, 1));
  console.log(lines.join("\n"));
  console.log(`\nСохранено: ${path.join(OUT, "metrics.json")}`);
}

function dA3Str(gone: boolean, merged: boolean): string {
  return gone && merged ? "✅" : `❌ (задача убрана: ${gone ? "да" : "нет"}, содержимое сохранено: ${merged ? "да" : "нет"})`;
}

/** Значение правки (не только цитата) взято из транскрипта, а не выдумано. */
function traceValueGrounded(tr: TraceLike, transcript: string): boolean {
  const after = (() => {
    try {
      return JSON.parse(tr.after) as unknown;
    } catch {
      return tr.after;
    }
  })();
  const texts: string[] = [];
  if (typeof after === "string") texts.push(after);
  else if (after && typeof after === "object") {
    const o = after as Record<string, unknown>;
    for (const key of ["deadline", "addedRequirement", "assignee"]) {
      if (typeof o[key] === "string") texts.push(o[key] as string);
    }
    if (Array.isArray(o.addedRequirement)) texts.push(...(o.addedRequirement as string[]));
  }
  if (tr.kind === "merge" && tr.absorbedTask) {
    // Слитая задача сохранена полностью: заголовок и требования должны быть
    // из транскрипта (title приходит из готового списка задач A).
    texts.push(tr.absorbedTask.title, ...tr.absorbedTask.requirements);
  }
  if (tr.kind === "task-add") {
    // Новая задача: дословным должно быть описание (цитата), заголовок —
    // короткий ярлык (как у задач самой A, дословность не требуется).
    try {
      const t = JSON.parse(tr.after) as Record<string, unknown>;
      if (typeof t.description === "string" && t.description.trim() !== "") texts.push(t.description);
    } catch {
      // after не JSON — нечего проверять
    }
  }
  if (texts.length === 0) return true; // правка только удаляет/обнуляет
  return texts.every((t) => t.trim() === "" || quoteGrounded(t, transcript) || mentionMatches(t, transcript));
}

function pct(total: number, part: number): string {
  return total === 0 ? "0/0" : `${part}/${total} (${((part / total) * 100).toFixed(0)}%)`;
}

main();
