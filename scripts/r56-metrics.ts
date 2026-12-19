/**
 * R5.6 Фаза 1 (офлайн, 0 ₽): метрики прогонов r56-results/<run>.
 *
 * Потребляет записи r56-experiment.ts (флаги coverage уже посчитаны
 * выбранными порогами и сохранены в записях). Ground truth — те же
 * машинные эталоны (evaluateMeeting) на baseResult записи.
 *
 * Требования владельца:
 *   - отдельно: обнаруженные / пропущенные / ложные срабатывания
 *     по поручениям, исполнителям, срокам и условиям;
 *   - фактическая дополнительная задержка (addedLatencyMs записи);
 *   - валидатор R5.5 без регрессии (категории base→final не растут).
 *
 * Запуск: npx tsx scripts/r56-metrics.ts --runs=R56A[,R56B]
 * Итог: r56-results/metrics-<runs>.json
 */
import { readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { FIXTURES, FIXTURES_K, FIXTURES_L } from "./ab-fixtures";
import { evaluateMeeting, type MeetingVerdict, type RecordAlike } from "./ab-evaluate";

const ROOT = path.resolve(import.meta.dirname, "..");
const BASE = path.join(ROOT, "docs", "llm-research", "r56-results");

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

function countOf(v: MeetingVerdict, cat: Cat): number {
  const value = v[cat];
  return Array.isArray(value) ? value.length : value ? 1 : 0;
}

type ClassStats = { gt: number; tp: number; fn: number; fp: number; fpHigh: number };

function emptyStats(): ClassStats {
  return { gt: 0, tp: 0, fn: 0, fp: 0, fpHigh: 0 };
}

interface R56Rec {
  n: string;
  ok: boolean;
  error?: string;
  baseResult?: { tasks: unknown[] };
  result?: { tasks: unknown[] };
  coverage?: { flags: Array<{ code: string; severity: string; taskIndex: number | null; obligationId: string | null }>; dropped?: number; kept?: number };
  addedLatencyMs?: number;
  basePipelineMs?: number;
  totalMs?: number;
  baseCostRub?: number;
  costRub?: number;
  extract?: { costRub?: number; reused?: string };
  repairMeta?: { costRub?: number };
  validation?: { status?: string };
}

function main() {
  const runsArg = process.argv.find((a) => a.startsWith("--runs="))?.slice(7);
  if (!runsArg) {
    console.error("Использование: tsx scripts/r56-metrics.ts --runs=R56A[,R56B]");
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

    const stats: Record<string, ClassStats> = {
      lost: emptyStats(),
      hall: emptyStats(),
      assignee: emptyStats(),
      deadline: emptyStats(),
      condition: emptyStats(),
    };
    const missedLists: Record<string, string[]> = { lost: [], hall: [], assignee: [], deadline: [], condition: [] };
    const falseLists: Record<string, string[]> = { lost: [], hall: [], assignee: [], deadline: [], condition: [] };
    const catBase = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Cat, number>;
    const catFinal = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Cat, number>;
    const regressions: string[] = [];
    const addedLat: number[] = [];
    const baseLat: number[] = [];
    let cost = { total: 0, base: 0, extract: 0, repair: 0 };
    let flagged = 0;
    let meetings = 0;
    let cleanBase = 0;
    let cleanFinal = 0;

    for (const file of readdirSync(dir).filter((f) => /^(\d+|[HKL]\d+)\.json$/.test(f)).sort()) {
      const rec = JSON.parse(readFileSync(path.join(dir, file), "utf8")) as R56Rec;
      if (!rec.ok || !rec.baseResult || !rec.result) continue;
      const fixture = fixtureByN.get(rec.n);
      if (!fixture) continue;
      meetings += 1;
      const asRecord = (r: object) =>
        evaluateMeeting(fixture, { finishReasons: [], ...r } as unknown as RecordAlike);
      const vb = asRecord({ ...rec, result: rec.baseResult });
      const vf = asRecord({ ...rec, result: rec.result });
      for (const cat of CATEGORIES) {
        catBase[cat] += countOf(vb, cat);
        catFinal[cat] += countOf(vf, cat);
        if (countOf(vf, cat) > countOf(vb, cat)) {
          regressions.push(`${rec.n}/${cat}: ${countOf(vb, cat)}→${countOf(vf, cat)}`);
        }
      }
      if (CATEGORIES.every((c) => countOf(vb, c) === 0)) cleanBase += 1;
      if (CATEGORIES.every((c) => countOf(vf, c) === 0)) cleanFinal += 1;

      const flags = rec.coverage?.flags ?? [];
      if (flags.length > 0) flagged += 1;
      const has = (code: string, severity?: string) =>
        flags.some((f) => f.code === code && (severity === undefined || f.severity === severity));
      const hallIdx = flags.filter((f) => f.code === "HALLUCINATION_SUSPECT").map((f) => f.taskIndex ?? -1);
      const gtHall = [...new Set(vb.hallucinated.map((h) => /№(\d+)/.exec(h)?.[1]).filter((x): x is string => !!x).map((x) => Number(x) - 1))];

      const gtLost = vb.lostTasks > 0;
      if (gtLost) {
        stats.lost.gt += 1;
        if (has("LOST_TASK")) stats.lost.tp += 1;
        else {
          stats.lost.fn += 1;
          missedLists.lost.push(rec.n);
        }
      } else {
        if (has("LOST_TASK")) {
          stats.lost.fp += 1;
          falseLists.lost.push(rec.n);
        }
        if (has("LOST_TASK", "high")) stats.lost.fpHigh += 1;
      }

      stats.hall.gt += gtHall.length;
      for (const i of gtHall) {
        if (hallIdx.includes(i)) stats.hall.tp += 1;
        else {
          stats.hall.fn += 1;
          missedLists.hall.push(`${rec.n}/задача${i + 1}`);
        }
      }
      for (const i of hallIdx) {
        if (!gtHall.includes(i)) {
          stats.hall.fp += 1;
          falseLists.hall.push(`${rec.n}/задача${i + 1}`);
        }
      }

      const pairs: Array<[string, keyof typeof stats, boolean, () => boolean]> = [
        ["исполнители", "assignee", vb.assigneeErrors.length > 0, () => has("LOST_ASSIGNEE")],
        ["сроки", "deadline", vb.deadlineErrors.length > 0, () => has("LOST_DEADLINE_COVERAGE")],
        ["условия", "condition", vb.lostConditions.length > 0, () => has("LOST_CONDITION")],
      ];
      for (const [, key, gt, flagFn] of pairs) {
        if (gt) {
          stats[key].gt += 1;
          if (flagFn()) stats[key].tp += 1;
          else {
            stats[key].fn += 1;
            missedLists[key].push(rec.n);
          }
        } else if (flagFn()) {
          stats[key].fp += 1;
          falseLists[key].push(rec.n);
        }
      }

      if (rec.addedLatencyMs !== undefined) addedLat.push(rec.addedLatencyMs);
      if (rec.basePipelineMs !== undefined) baseLat.push(rec.basePipelineMs);
      cost.total += rec.costRub ?? 0;
      cost.base += rec.baseCostRub ?? 0;
      cost.extract += rec.extract?.costRub ?? 0;
      cost.repair += rec.repairMeta?.costRub ?? 0;
    }

    const pct = (arr: number[], p: number): number =>
      arr.length === 0 ? 0 : arr.slice().sort((a, b) => a - b)[Math.max(0, Math.min(arr.length - 1, Math.ceil((p / 100) * arr.length) - 1))];

    console.log(`\n=== ${run}: встреч ${meetings}, флаги у ${flagged}`);
    console.log(`Стоимость: всего ${cost.total.toFixed(4)} ₽ (база ${cost.base.toFixed(4)}, экстракция ${cost.extract.toFixed(4)}, repair ${cost.repair.toFixed(4)})`);
    if (addedLat.length > 0 && addedLat.some((v) => v > 0)) {
      console.log(
        `Доп. задержка coverage: медиана ${pct(addedLat, 50)} мс, p95 ${pct(addedLat, 95)} мс (база без coverage: медиана ${pct(baseLat, 50)} мс, p95 ${pct(baseLat, 95)} мс)`,
      );
    } else {
      console.log(`Доп. задержка coverage: reuse-прогон (вызов экстракции не выполнялся)`);
    }
    for (const [label, key] of [["LOST_TASK", "lost"], ["HALLUCINATION_SUSPECT", "hall"], ["LOST_ASSIGNEE", "assignee"], ["LOST_DEADLINE_COVERAGE", "deadline"], ["LOST_CONDITION", "condition"]] as Array<[string, keyof typeof stats]>) {
      const st = stats[key];
      const recall = st.gt > 0 ? (st.tp / st.gt) * 100 : 100;
      console.log(`${label}: GT ${st.gt}, TP ${st.tp}, FN ${st.fn}, FP ${st.fp} (high ${st.fpHigh}), recall ${recall.toFixed(0)}%`);
      if (missedLists[key].length > 0) console.log(`  пропущено: ${missedLists[key].join(", ")}`);
      if (falseLists[key].length > 0) console.log(`  ложные: ${falseLists[key].join(", ")}`);
    }
    console.log(`Валидатор R5.5, base→final: ${regressions.length === 0 ? "0 регрессий категорий" : "РЕГРЕССИИ: " + regressions.join("; ")}`);
    console.log(`Полностью чистых встреч (все категории): base ${cleanBase}, final ${cleanFinal}`);

    report[run] = {
      meetings,
      flagged,
      cost,
      latency: {
        addedMedianMs: pct(addedLat, 50),
        addedP95Ms: pct(addedLat, 95),
        baseMedianMs: pct(baseLat, 50),
        baseP95Ms: pct(baseLat, 95),
      },
      stats,
      missed: missedLists,
      falseFlags: falseLists,
      categoriesBase: catBase,
      categoriesFinal: catFinal,
      regressions,
      cleanBase,
      cleanFinal,
    };
  }

  mkdirSync(BASE, { recursive: true });
  const out = path.join(BASE, `metrics-${runs.join("_")}.json`);
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`\nСохранено: ${out}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
