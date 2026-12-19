/**
 * R5.7 Фаза 2 (офлайн, 0 ₽): сравнение архитектуры D (декомпозиция)
 * с архитектурой A (единая экстракция) и стабильность двух прогонов D.
 *
 *  1. A vs D: A — замороженные результаты (R56A baseResult + ab-results/A),
 *     D — финалы r57-results/<runs>; обе стороны против одних машинных
 *     эталонов (evaluateMeeting). Никаких новых платных вызовов.
 *  2. Стабильность D1↔D2 по пересечению встреч: матчинг задач по цитатам
 *     (description = дословная цитата), согласие исполнителя/срока.
 *
 * Запуск: npx tsx scripts/r57-compare.ts --runs=D1,D2
 * Итог: r57-results/compare-<runs>.json
 */
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";

import { FIXTURES, FIXTURES_K, FIXTURES_L } from "./ab-fixtures";
import { evaluateMeeting, type MeetingVerdict, type RecordAlike } from "./ab-evaluate";
import { mentionMatches, quotesSimilar } from "../lib/decompose";

const ROOT = path.resolve(import.meta.dirname, "..");
const BASE = path.join(ROOT, "docs", "llm-research", "r57-results");
const R56_BASE = path.join(ROOT, "docs", "llm-research", "r56-results");
const AB_A = path.join(ROOT, "docs", "llm-research", "ab-results", "A");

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

interface ARec {
  n: string;
  ok?: boolean;
  baseResult?: { tasks: Array<{ title: string; description: string; requirements?: string[]; assignee: string | null; deadline: string | null }> } | null;
  result?: ARec["baseResult"];
  latencyMs?: number;
  costRub?: number;
}

interface DRec {
  n: string;
  ok?: boolean;
  isPartial?: boolean;
  finalResult?: { tasks: Array<{ title: string; description: string; requirements: string[]; assignee: string | null; deadline: string | null }> } | null;
  costRub?: number;
  wallMs?: number;
}

type Tasks = NonNullable<ARec["baseResult"]>["tasks"];

function evaluateTasks(
  fixture: Parameters<typeof evaluateMeeting>[0],
  tasks: Tasks,
): { verdict: MeetingVerdict; clean: boolean } {
  const rec = {
    ok: true,
    attempts: 1,
    latencyMs: 0,
    promptTokens: 0,
    completionTokens: 0,
    costRub: 0,
    finishReasons: [] as Array<string | null>,
    result: { summary: "", tasks: tasks.map((t) => ({ ...t, requirements: t.requirements ?? [] })) },
  } as unknown as RecordAlike;
  const verdict = evaluateMeeting(fixture, rec);
  const clean = CATEGORIES.every((c) => countOf(verdict, c) === 0);
  return { verdict, clean };
}

function aggregate(
  byN: Map<string, Tasks>,
  fixtureByN: Map<string, Parameters<typeof evaluateMeeting>[0]>,
): Record<string, unknown> {
  const cat = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Cat, number>;
  const clean: string[] = [];
  const problems: Array<{ n: string; cats: string[] }> = [];
  for (const [n, tasks] of byN) {
    const fixture = fixtureByN.get(n);
    if (!fixture) continue;
    const { verdict, clean: c } = evaluateTasks(fixture, tasks);
    const bad: string[] = [];
    for (const category of CATEGORIES) {
      cat[category] += countOf(verdict, category);
      if (countOf(verdict, category) > 0) bad.push(`${category}=${countOf(verdict, category)}`);
    }
    if (c) clean.push(n);
    else problems.push({ n, cats: bad });
  }
  return { meetings: byN.size, categories: cat, cleanMeetings: clean.length, cleanList: clean, problems };
}

/** Замороженные результаты архитектуры A: R56A baseResult + ab-results/A. */
function loadA(): Map<string, Tasks> {
  const byN = new Map<string, Tasks>();
  const readInto = (dir: string, pick: (rec: ARec) => Tasks | null | undefined, okFilter: (rec: ARec) => boolean) => {
    if (!existsSync(dir)) return;
    for (const f of readdirSync(dir).filter((x) => /^(\d+|[HKL]\d+)\.json$/.test(x))) {
      const rec = JSON.parse(readFileSync(path.join(dir, f), "utf8")) as ARec;
      if (!okFilter(rec)) continue;
      const tasks = pick(rec);
      if (tasks && tasks.length >= 0) byN.set(rec.n, tasks);
    }
  };
  // Приоритет: baseResult из R56A (полный прогон A на тех же встречах),
  // затем ab-results/A (R5.2) для встреч, которых в R56A нет.
  const r56dir = path.join(R56_BASE, "R56A");
  const seen = new Set<string>();
  if (existsSync(r56dir)) {
    for (const f of readdirSync(r56dir).filter((x) => /^(\d+|[HKL]\d+)\.json$/.test(x))) {
      const rec = JSON.parse(readFileSync(path.join(r56dir, f), "utf8")) as ARec;
      if (rec.ok && rec.baseResult) {
        byN.set(rec.n, rec.baseResult.tasks);
        seen.add(rec.n);
      }
    }
  }
  readInto(
    AB_A,
    (rec) => rec.result?.tasks,
    (rec) => rec.ok !== false && !seen.has(rec.n),
  );
  return byN;
}

function loadD(dir: string): Map<string, DRec> {
  const byN = new Map<string, DRec>();
  if (!existsSync(dir)) return byN;
  for (const f of readdirSync(dir).filter((x) => /^(\d+|[HKL]\d+)\.json$/.test(x))) {
    const rec = JSON.parse(readFileSync(path.join(dir, f), "utf8")) as DRec;
    if (rec.ok && rec.finalResult) byN.set(rec.n, rec);
  }
  return byN;
}

function main() {
  const runsArg = process.argv.find((a) => a.startsWith("--runs="))?.slice(7) ?? "D1,D2";
  const runs = runsArg.split(",");
  const fixtureByN = new Map(FIXTURES.concat(FIXTURES_K, FIXTURES_L).map((f) => [f.n, f]));

  const report: Record<string, unknown> = {};
  const consoleLines: string[] = [];

  // --- A vs D ---
  const a = loadA();
  const aAgg = aggregate(a, fixtureByN);
  consoleLines.push(`=== Архитектура A (замороженные, ${aAgg.meetings} встреч) ===`);
  consoleLines.push(JSON.stringify(aAgg.categories));
  consoleLines.push(`Чистых встреч: ${aAgg.cleanMeetings}/${aAgg.meetings}`);
  report["A"] = aAgg;

  const dTasks: Array<{ run: string; dir: string }> = runs.map((r) => ({ run: r, dir: path.join(BASE, r) }));
  for (const { run, dir } of dTasks) {
    const byN = new Map<string, Tasks>();
    for (const [n, rec] of loadD(dir)) byN.set(n, rec.finalResult!.tasks);
    const agg = aggregate(byN, fixtureByN);
    consoleLines.push(`=== ${run} (финалы, ${agg.meetings} встреч) ===`);
    consoleLines.push(JSON.stringify(agg.categories));
    consoleLines.push(`Чистых встреч: ${agg.cleanMeetings}/${agg.meetings}`);
    report[run] = agg;
  }

  // Пересечение A∩D: прямое сравнение на общих встречах.
  const firstD = loadD(dTasks[0].dir);
  const shared = [...a.keys()].filter((n) => firstD.has(n) && fixtureByN.has(n));
  let aWins = 0;
  let dWins = 0;
  const sharedDetail: Array<{ n: string; aBad: number; dBad: number }> = [];
  for (const n of shared) {
    const fixture = fixtureByN.get(n)!;
    const va = evaluateTasks(fixture, a.get(n)!);
    const vd = evaluateTasks(fixture, firstD.get(n)!.finalResult!.tasks);
    const badA = CATEGORIES.reduce((s, c) => s + countOf(va.verdict, c), 0);
    const badD = CATEGORIES.reduce((s, c) => s + countOf(vd.verdict, c), 0);
    sharedDetail.push({ n, aBad: badA, dBad: badD });
    if (badD < badA) dWins += 1;
    else if (badA < badD) aWins += 1;
  }
  consoleLines.push(`=== A∩D: ${shared.length} общих встреч: лучше A ${aWins}, лучше D ${dWins} ===`);
  report["sharedAD"] = { count: shared.length, aWins, dWins, detail: sharedDetail };

  // --- Стабильность D1↔D2 ---
  if (runs.length >= 2) {
    const [d1, d2] = runs.map((r) => loadD(path.join(BASE, r)));
    const common = [...d1.keys()].filter((n) => d2.has(n));
    const stability: Array<Record<string, unknown>> = [];
    let stableCount = 0;
    for (const n of common) {
      const t1 = d1.get(n)!.finalResult!.tasks;
      const t2 = d2.get(n)!.finalResult!.tasks;
      // Покрытие: доля задач D1, у которых есть похожая по цитате задача D2, и наоборот.
      const covered = (from: Tasks, to: Tasks): number => {
        if (from.length === 0) return 1;
        let hit = 0;
        for (const t of from) if (to.some((u) => quotesSimilar(t.description, u.description) || quotesSimilar(t.title, u.title))) hit += 1;
        return hit / from.length;
      };
      const cov12 = covered(t1, t2);
      const cov21 = covered(t2, t1);
      // Согласие атрибуции на парах похожих задач (обе стороны назвали и совпало).
      let pairs = 0;
      let assigneeAgree = 0;
      let deadlineAgree = 0;
      for (const t of t1) {
        const match = t2.find((u) => quotesSimilar(t.description, u.description) || quotesSimilar(t.title, u.title));
        if (!match) continue;
        pairs += 1;
        if (mentionMatches(t.assignee, match.assignee)) assigneeAgree += 1;
        if (mentionMatches(t.deadline, match.deadline)) deadlineAgree += 1;
      }
      const stable = cov12 >= 0.9 && cov21 >= 0.9 && Math.abs(t1.length - t2.length) <= 1;
      if (stable) stableCount += 1;
      stability.push({ n, tasks1: t1.length, tasks2: t2.length, cov12: Number(cov12.toFixed(2)), cov21: Number(cov21.toFixed(2)), pairs, assigneeAgree, deadlineAgree, stable });
    }
    const covList = stability.map((s) => Math.min(s.cov12 as number, s.cov21 as number)).sort((x, y) => x - y);
    const medCov = covList.length === 0 ? 0 : covList[Math.floor(covList.length / 2)];
    consoleLines.push(`=== Стабильность D1↔D2: ${common.length} общих встреч, стабильных ${stableCount} (медиана min-покрытия ${medCov}) ===`);
    report["stability"] = { common: common.length, stable: stableCount, medianMinCoverage: medCov, detail: stability };
  }

  console.log(consoleLines.join("\n"));
  const out = path.join(BASE, `compare-${runs.join("+")}.json`);
  writeFileSync(out, JSON.stringify(report, null, 1));
  console.log(`\nСохранено: ${out}`);
}

main();
