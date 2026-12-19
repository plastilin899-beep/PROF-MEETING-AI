/**
 * R5.5 проверка «семи нулей» по финальным результатам Фазы 1 (без API).
 *
 * evaluateMeeting из ab-evaluate.ts (те же критерии, что в R2–R5.1)
 * прогоняется по baseResult и по финальному result каждого прогона
 * r55-results/<RUN>/ — агрегат по категориям дефектов.
 *
 * Запуск: npx tsx scripts/r55-finalcheck.ts --runs=R55A[,R55B]
 */
import { readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";

import { FIXTURES, FIXTURES_K, FIXTURES_L } from "./ab-fixtures";
import { evaluateMeeting, type MeetingVerdict, type RecordAlike } from "./ab-evaluate";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT_DIR = path.join(ROOT, "docs", "llm-research", "r55-results");
/** Каталоги записей прошлых прогонов — для базовой линии сравнения. */
const LEGACY_DIRS = [
  path.join(ROOT, "docs", "llm-research", "r55-results"),
  path.join(ROOT, "docs", "llm-research", "r53-results"),
  path.join(ROOT, "docs", "llm-research", "r52-results"),
];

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

function main() {
  const runsArg = process.argv.find((a) => a.startsWith("--runs="))?.slice(7);
  if (!runsArg) {
    console.error("Использование: tsx scripts/r55-finalcheck.ts --runs=R55A[,R55B]");
    process.exit(1);
  }
  const runs = runsArg.split(",");
  const fixtureByN = new Map(FIXTURES.concat(FIXTURES_K, FIXTURES_L).map((f) => [f.n, f]));

  const out: Record<string, { base: Record<Cat, number>; final: Record<Cat, number>; meetings: number; finalOk: number }> = {};
  const details: Array<{ run: string; n: string; base: Array<string>; final: Array<string> }> = [];

  for (const run of runs) {
    const dir = LEGACY_DIRS.map((base) => path.join(base, run)).find((p) => existsSync(p));
    if (!dir) {
      console.error(`Каталог не найден для прогона: ${run}`);
      process.exit(1);
    }
    const base = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Cat, number>;
    const fin = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Cat, number>;
    let meetings = 0;
    let finalOk = 0;

    for (const file of readdirSync(dir).filter((f) => /^(\d+|[HKL]\d+)\.json$/.test(f)).sort()) {
      const rec = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
      if (!rec.ok || !rec.result?.tasks) continue;
      // в записях прошлых прогонов нет baseResult — результат является
      // и базой, и финалом (чистая базовая линия без конвейера)
      rec.baseResult = rec.baseResult ?? rec.result;
      const fixture = fixtureByN.get(String(rec.n));
      if (!fixture) continue;
      meetings += 1;
      // finishReasons в записях R55 нет: при structured outputs обрезанный
      // ответ не проходит JSON-схему и уходит в ретрай, поэтому «length»
      // не мог дать валидную запись; truncation-проверка получает [].
      const asRecord = (r: object): RecordAlike => ({ finishReasons: [], ...r } as unknown as RecordAlike);
      const vb = evaluateMeeting(fixture, asRecord({ ...rec, result: rec.baseResult }));
      const vf = evaluateMeeting(fixture, asRecord({ ...rec, result: rec.result }));
      for (const cat of CATEGORIES) {
        base[cat] += countOf(vb, cat);
        fin[cat] += countOf(vf, cat);
      }
      const problems = (v: MeetingVerdict): string[] =>
        CATEGORIES.filter((c) => countOf(v, c) > 0).map((c) => `${c}=${countOf(v, c)}`);
      const pb = problems(vb);
      const pf = problems(vf);
      if (pf.length === 0) finalOk += 1;
      if (pb.length > 0 || pf.length > 0) details.push({ run, n: String(rec.n), base: pb, final: pf });
    }
    out[run] = { base, final: fin, meetings, finalOk };
  }

  console.log("Категория               | " + runs.map((r) => `${r} base→final`).join(" | "));
  console.log("-".repeat(24 + runs.length * 16));
  let allZero = true;
  for (const cat of CATEGORIES) {
    const cells = runs.map((r) => {
      const v = out[r];
      return `${v.base[cat]}→${v.final[cat]}`;
    });
    if (runs.some((r) => out[r].final[cat] > 0)) allZero = false;
    console.log(`${cat.padEnd(24)}| ${cells.join(" | ")}`);
  }
  for (const r of runs) {
    console.log(`${r}: встреч ${out[r].meetings}, финалов без дефектов: ${out[r].finalOk}`);
  }
  for (const d of details) {
    console.log(`  ${d.run}/${d.n}: base[${d.base.join(", ") || "—"}] → final[${d.final.join(", ") || "—"}]`);
  }
  console.log(allZero ? "\nСЕМЬ НУЛЕЙ: выполнено на всех финальных результатах" : "\nСЕМЬ НУЛЕЙ: НЕ выполнено (см. final>0)");

  mkdirSync(OUT_DIR, { recursive: true });
  const outFile = path.join(OUT_DIR, `finalcheck-${runs.join("_")}.json`);
  writeFileSync(outFile, JSON.stringify({ runs, out, details, allZero }, null, 2));
  console.log(`Детали: ${outFile}`);
}

main();
