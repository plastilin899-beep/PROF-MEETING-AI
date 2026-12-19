/**
 * R5.7 Фаза 2 (офлайн, 0 ₽): метрики прогонов r57-results/<run>.
 *
 * Требования владельца, реализованные здесь:
 *  - отдельно измеряется качество каждой специализированной операции
 *    (D3 изолированно против эталонов; D2/D4/D5 — grounding цитат;
 *    D6 — согласие с D3 и доля сматченных атрибуций; VERIFY — вердикты);
 *  - статус partial не считается успешным полным анализом;
 *  - первоначальные критерии не снижаются (те же машинные эталоны
 *    evaluateMeeting, что в R5.2–R5.6).
 *
 * Запуск: npx tsx scripts/r57-metrics.ts --run=D1[,D2]
 * Итог: r57-results/metrics-<runs>.json
 */
import { readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";

import { FIXTURES, FIXTURES_K, FIXTURES_L } from "./ab-fixtures";
import { evaluateMeeting, type MeetingVerdict, type RecordAlike } from "./ab-evaluate";
import {
  normText,
  quotesOverlap,
  tokenCoverage,
  contentTokens,
  mentionMatches,
  type DecomposedTask,
  type Attribution,
} from "../lib/decompose";

const ROOT = path.resolve(import.meta.dirname, "..");
const BASE = path.join(ROOT, "docs", "llm-research", "r57-results");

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

interface AttemptJson {
  op: string;
  attempt: number;
  ok: boolean;
  costRub: number;
  costEstimated: boolean;
  promptTokens?: number;
  completionTokens?: number;
}

interface TraceJson {
  finalId: string;
  sourceObId: string;
  quoteGrounded: boolean;
  assigneeSource: string;
  deadlineSource: string;
}

interface R57Rec {
  n: string;
  ok: boolean;
  error?: string;
  isPartial?: boolean;
  partial?: string[];
  parts?: {
    summary?: Array<{ text: string; sourceQuote: string }>;
    tasks?: DecomposedTask[];
    events?: Array<{ description: string; sourceQuote: string; logistics: string[] }>;
    decisions?: Array<{ text: string; sourceQuote: string }>;
    attributions?: Attribution[];
  };
  finalResult?: { tasks: Array<{ title: string; description: string; requirements: string[]; assignee: string | null; deadline: string | null }> } | null;
  conflicts?: Array<{ type: string; verdict: { resolution: string } | null; applied: boolean }>;
  unresolved?: unknown[];
  excluded?: unknown[];
  trace?: TraceJson[];
  deduped?: unknown[];
  tasksOverflow?: number;
  validationIssues?: number;
  validationCodes?: string[];
  attempts?: AttemptJson[];
  verifyAttempts?: AttemptJson[];
  costRub?: number;
  costEstimatedRub?: number;
  wallMs?: number;
}

/** Пересчёт матча D6↔D3 (та же логика, что в mergeDecomposed). */
function attrMatch(ob: DecomposedTask, attributions: Attribution[] | undefined): Attribution | null {
  let best: Attribution | null = null;
  let bestScore = 0;
  for (const a of attributions ?? []) {
    if (!quotesOverlap(ob.sourceQuote, a.sourceQuote)) continue;
    const score = tokenCoverage(contentTokens(ob.action, 4), new Set(contentTokens(a.actionCore, 4)));
    if (score > bestScore) {
      best = a;
      bestScore = score;
    }
  }
  return best;
}

/** Дословное подтверждение цитаты в транскрипте (или её 40-симв. ядра). */
function quoteGrounded(quote: string, nt: string): boolean {
  const nq = normText(quote);
  return nt.includes(nq) || nt.includes(nq.slice(0, 40));
}

function main() {
  const runsArg = process.argv.find((a) => a.startsWith("--run="))?.slice(6);
  if (!runsArg) {
    console.error("Использование: tsx scripts/r57-metrics.ts --run=D1[,D2]");
    process.exit(1);
  }
  const runs = runsArg.split(",");
  const fixtureByN = new Map(FIXTURES.concat(FIXTURES_K, FIXTURES_L).map((f) => [f.n, f]));

  const report: Record<string, unknown> = {};

  for (const run of runs) {
    const dir = path.join(BASE, run);
    if (!existsSync(dir)) {
      console.error(`Каталог не найден: ${dir}`);
      process.exit(1);
    }

    const catFinal = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Cat, number>;
    const catD3 = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Cat, number>;
    const missed: Partial<Record<Cat, string[]>> = {};
    const cleanMeetings: string[] = [];
    const problemMeetings: string[] = [];
    let meetings = 0;
    let full = 0;
    let partial = 0;
    let cost = 0;
    let costEstimated = 0;
    let attemptsTotal = 0;
    let retries = 0;
    let conflictsByType: Record<string, number> = {};
    let verdictsByResolution: Record<string, number> = {};
    let unresolvedTotal = 0;
    let excludedTotal = 0;
    let dedupTotal = 0;
    let overflowTotal = 0;
    let traceTotal = 0;
    let traceGrounded = 0;
    const sourceCounts: Record<string, number> = {};
    let validationByCode: Record<string, number> = {};
    let validationMeetings = 0;
    const grounding: Record<string, [number, number]> = { summary: [0, 0], events: [0, 0], eventLogistics: [0, 0], decisions: [0, 0] };
    const d6 = { matched: 0, obligations: 0, assigneeConsent: 0, assigneeConflict: 0, deadlineConsent: 0, deadlineConflict: 0 };
    const walls: number[] = [];

    for (const file of readdirSync(dir).filter((f) => /^(\d+|[HKL]\d+)\.json$/.test(f)).sort()) {
      const rec = JSON.parse(readFileSync(path.join(dir, file), "utf8")) as R57Rec;
      if (!rec.ok || !rec.finalResult) continue;
      const fixture = fixtureByN.get(rec.n);
      if (!fixture) continue;
      meetings += 1;
      if (rec.isPartial) partial += 1;
      else full += 1;
      cost += rec.costRub ?? 0;
      costEstimated += rec.costEstimatedRub ?? 0;
      for (const a of [...(rec.attempts ?? []), ...(rec.verifyAttempts ?? [])]) {
        attemptsTotal += 1;
        if (a.attempt > 1) retries += 1;
      }
      if (typeof rec.wallMs === "number") walls.push(rec.wallMs);

      const transcript = recN(dir, rec.n);
      const pt = (rec.attempts ?? []).reduce((s, a) => s + (a.promptTokens ?? 0), 0);
      const ct = (rec.attempts ?? []).reduce((s, a) => s + (a.completionTokens ?? 0), 0);
      const asRecord = (tasks: { tasks: NonNullable<R57Rec["finalResult"]>["tasks"] }): RecordAlike =>
        ({
          ok: true,
          attempts: 1,
          latencyMs: rec.wallMs ?? 0,
          promptTokens: pt,
          completionTokens: ct,
          costRub: rec.costRub ?? 0,
          finishReasons: [],
          result: { summary: "", tasks: tasks.tasks },
        }) as unknown as RecordAlike;

      // Финал против эталонов.
      const vf = evaluateMeeting(fixture, asRecord(rec.finalResult));
      for (const cat of CATEGORIES) {
        catFinal[cat] += countOf(vf, cat);
        if (countOf(vf, cat) > 0) {
          (missed[cat] ??= []).push(`${rec.n}: ${cat}`);
        }
      }
      if (CATEGORIES.every((c) => countOf(vf, c) === 0)) cleanMeetings.push(rec.n);
      if (vf.lostTasks > 0 || vf.hallucinated.length > 0) problemMeetings.push(rec.n);

      // D3 изолированно: сырые поручения операции TASKS как результат.
      const d3Tasks = (rec.parts?.tasks ?? []).map((ob) => ({
        title: ob.action,
        description: ob.sourceQuote,
        requirements: ob.condition ? [ob.condition] : [],
        assignee: ob.assigneeMention,
        deadline: ob.deadlineMention,
      }));
      const vd3 = evaluateMeeting(fixture, asRecord({ tasks: d3Tasks }));
      for (const cat of CATEGORIES) catD3[cat] += countOf(vd3, cat);

      // D6: матчинг и согласие (пересчёт по сохранённым частям).
      const tasksRaw = rec.parts?.tasks ?? [];
      for (const ob of tasksRaw) {
        d6.obligations += 1;
        const attr = attrMatch(ob, rec.parts?.attributions);
        if (!attr) continue;
        d6.matched += 1;
        const aOk = mentionMatches(ob.assigneeMention, attr.assignee) && (ob.assigneeMention !== null || attr.assignee === null);
        const dOk = mentionMatches(ob.deadlineMention, attr.deadline) && (ob.deadlineMention !== null || attr.deadline === null);
        if (aOk) {
          if (ob.assigneeMention && attr.assignee) d6.assigneeConsent += 1;
        } else d6.assigneeConflict += 1;
        if (dOk) {
          if (ob.deadlineMention && attr.deadline) d6.deadlineConsent += 1;
        } else d6.deadlineConflict += 1;
      }

      // Grounding частей D2/D4/D5.
      if (transcript) {
        const nt = normText(transcript);
        for (const p of rec.parts?.summary ?? []) if (quoteGrounded(p.sourceQuote, nt)) grounding.summary[0] += 1;
        grounding.summary[1] += (rec.parts?.summary ?? []).length;
        for (const ev of rec.parts?.events ?? []) {
          if (quoteGrounded(ev.sourceQuote, nt)) grounding.events[0] += 1;
          grounding.events[1] += 1;
          for (const l of ev.logistics) {
            if (quoteGrounded(l, nt)) grounding.eventLogistics[0] += 1;
            grounding.eventLogistics[1] += 1;
          }
        }
        for (const d of rec.parts?.decisions ?? []) {
          if (quoteGrounded(d.sourceQuote, nt)) grounding.decisions[0] += 1;
          grounding.decisions[1] += 1;
        }
      }

      // VERIFY и сборка.
      for (const c of rec.conflicts ?? []) {
        conflictsByType[c.type] = (conflictsByType[c.type] ?? 0) + 1;
        if (c.verdict) verdictsByResolution[c.verdict.resolution] = (verdictsByResolution[c.verdict.resolution] ?? 0) + 1;
      }
      unresolvedTotal += rec.unresolved?.length ?? 0;
      excludedTotal += rec.excluded?.length ?? 0;
      dedupTotal += rec.deduped?.length ?? 0;
      overflowTotal += rec.tasksOverflow ?? 0;

      // Trace: трассируемость и источники атрибуции.
      for (const t of rec.trace ?? []) {
        traceTotal += 1;
        if (t.quoteGrounded) traceGrounded += 1;
        sourceCounts[`assignee:${t.assigneeSource}`] = (sourceCounts[`assignee:${t.assigneeSource}`] ?? 0) + 1;
        sourceCounts[`deadline:${t.deadlineSource}`] = (sourceCounts[`deadline:${t.deadlineSource}`] ?? 0) + 1;
      }

      // Валидатор R5.5 (детерминированный прогон в эксперименте).
      if ((rec.validationIssues ?? 0) > 0) validationMeetings += 1;
      for (const code of rec.validationCodes ?? []) validationByCode[code] = (validationByCode[code] ?? 0) + 1;
    }

    const wallsSorted = [...walls].sort((a, b) => a - b);
    const runReport = {
      meetings,
      full,
      partial,
      costRub: Number(cost.toFixed(4)),
      costEstimatedRub: Number(costEstimated.toFixed(4)),
      attemptsTotal,
      retries,
      categoriesFinal: catFinal,
      categoriesD3Only: catD3,
      cleanMeetings: cleanMeetings.length,
      cleanList: cleanMeetings,
      problemMeetings,
      missed,
      grounding: {
        summary: pct(grounding.summary!),
        events: pct(grounding.events!),
        eventLogistics: pct(grounding.eventLogistics!),
        decisions: pct(grounding.decisions!),
      },
      d6,
      verify: {
        conflictsByType,
        verdictsByResolution,
        unresolved: unresolvedTotal,
        excluded: excludedTotal,
      },
      assembly: { deduped: dedupTotal, tasksOverflow: overflowTotal },
      trace: {
        total: traceTotal,
        grounded: traceGrounded,
        groundedRate: traceTotal === 0 ? 1 : Number((traceGrounded / traceTotal).toFixed(3)),
        sources: sourceCounts,
      },
      validator: { meetingsWithIssues: validationMeetings, byCode: validationByCode },
      latency: {
        medianMs: wallsSorted.length === 0 ? 0 : wallsSorted[Math.floor(wallsSorted.length / 2)],
        p95Ms: wallsSorted.length === 0 ? 0 : wallsSorted[Math.min(wallsSorted.length - 1, Math.ceil(wallsSorted.length * 0.95) - 1)],
      },
    };
    report[run] = runReport;

    console.log(`\n=== ${run} ===`);
    console.log(`Встреч: ${meetings} (полных ${full}, partial ${partial}), стоимость ${cost.toFixed(4)} ₽ (оценками ${costEstimated.toFixed(4)}), попыток ${attemptsTotal} (ретраев ${retries})`);
    console.log(`Финал, семь нулей: lostTasks=${catFinal.lostTasks} hallucinated=${catFinal.hallucinated} assigneeErrors=${catFinal.assigneeErrors} deadlineErrors=${catFinal.deadlineErrors} lostConditions=${catFinal.lostConditions} duplicates=${catFinal.duplicates} splitParts=${catFinal.splitParts} lostDeps=${catFinal.lostDeps}`);
    console.log(`Чистых встреч (все нули): ${cleanMeetings.length}/${meetings}${problemMeetings.length > 0 ? `; проблемные: ${problemMeetings.join(", ")}` : ""}`);
    console.log(`D3 изолированно: lostTasks=${catD3.lostTasks} hallucinated=${catD3.hallucinated} assigneeErrors=${catD3.assigneeErrors} deadlineErrors=${catD3.deadlineErrors} lostConditions=${catD3.lostConditions}`);
    console.log(`Grounding: summary ${pct(grounding.summary!)}, events ${pct(grounding.events!)}, logistics ${pct(grounding.eventLogistics!)}, decisions ${pct(grounding.decisions!)}`);
    console.log(`D6: сматчено ${d6.matched}/${d6.obligations}, согласие исполн. ${d6.assigneeConsent}, конфликтов исполн. ${d6.assigneeConflict}, согласие сроков ${d6.deadlineConsent}, конфликтов сроков ${d6.deadlineConflict}`);
    console.log(`VERIFY: конфликты ${JSON.stringify(conflictsByType)}, вердикты ${JSON.stringify(verdictsByResolution)}, без вердикта ${unresolvedTotal}, исключено ${excludedTotal}`);
    console.log(`Trace: grounded ${traceGrounded}/${traceTotal} (${(traceGrounded / Math.max(1, traceTotal) * 100).toFixed(1)}%), источники ${JSON.stringify(sourceCounts)}`);
    console.log(`Валидатор R5.5: встреч с замечаниями ${validationMeetings}, коды ${JSON.stringify(validationByCode)}`);
    console.log(`Задержка: медиана ${wallsSorted.length === 0 ? 0 : wallsSorted[Math.floor(wallsSorted.length / 2)]} мс, p95 ${wallsSorted.length === 0 ? 0 : wallsSorted[Math.min(wallsSorted.length - 1, Math.ceil(wallsSorted.length * 0.95) - 1)]} мс`);
  }

  mkdirSync(BASE, { recursive: true });
  const out = path.join(BASE, `metrics-${runs.join("+")}.json`);
  writeFileSync(out, JSON.stringify(report, null, 1));
  console.log(`\nСохранено: ${out}`);
}

/** Транскрипт встречи из корпуса (для grounding-проверок). */
function recN(dir: string, n: string): string | null {
  void dir;
  const corpusFiles = [
    path.join(ROOT, "docs", "llm-research", "CORPUS.md"),
    path.join(ROOT, "docs", "llm-research", "CORPUS-K.md"),
    path.join(ROOT, "docs", "llm-research", "CORPUS-L.md"),
  ];
  const re = /^## (?:Встреча (\d+)|([HKL]\d+)) — /gm;
  for (const f of corpusFiles) {
    const raw = readFileSync(f, "utf8");
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      const key = m[1] ?? m[2];
      if (key !== n) continue;
      const start = m.index + m[0].length;
      const next = raw.indexOf("\n## ", start);
      let body = raw.slice(start, next === -1 ? raw.length : next);
      body = body.replace(/^[\s\S]*?Проверяет:[^\n]*\n/, "");
      const exp = body.indexOf("**Ожидание");
      if (exp !== -1) body = body.slice(0, exp);
      return body.trim();
    }
  }
  return null;
}

function pct(pair: [number, number]): string {
  return pair[1] === 0 ? "0/0" : `${pair[0]}/${pair[1]} (${(pair[0] / pair[1] * 100).toFixed(0)}%)`;
}

main();
