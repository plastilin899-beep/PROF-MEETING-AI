/**
 * R5.5 метрики дефектов (после Фазы 1, без вызовов API, 0 ₽).
 *
 * По каждому прогону r55-results/<RUN>/ сравнивает базовый результат
 * (baseResult) и финальный (result после поствалидации) с машинными эталонами
 * (scripts/ab-fixtures.ts) и с issues валидатора на базовом результате.
 *
 * Метрики на уровне класса дефекта и встречи (требование владельца):
 *   detected      — дефект был в базе, валидатор его поднял;
 *   fixed         — дефект был в базе, поднят и отсутствует в финале;
 *   flaggedNotFixed — поднят, но остался в финале;
 *   missed        — дефект был в базе, валидатор его не поднял;
 *   falseFixed    — в финале появился новый дефект класса, которого не было
 *                   в базе (повреждение правильного результата коррекцией).
 *
 * Запуск: npx tsx scripts/r55-metrics.ts --runs=R55A[,R55B]
 */
import { readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";

import { FIXTURES, FIXTURES_K, FIXTURES_L } from "./ab-fixtures";
import {
  computeDefects,
  norm,
  ISSUE_TO_CLASS,
  TARGET_CLASSES,
  type DefectClass,
} from "./r55-calibrate";
import type { IssueCode } from "../lib/validate";

/** Обратная карта: класс дефекта → код issue валидатора (скип — вне скоупа). */
const CLASS_TO_ISSUE = Object.fromEntries(
  Object.entries(ISSUE_TO_CLASS).map(([code, cls]) => [cls, code]),
) as Partial<Record<DefectClass, IssueCode>>;

const ROOT = path.resolve(import.meta.dirname, "..");
const CORPUS_FILES = [
  path.join(ROOT, "docs", "llm-research", "CORPUS.md"),
  path.join(ROOT, "docs", "llm-research", "CORPUS-K.md"),
  path.join(ROOT, "docs", "llm-research", "CORPUS-L.md"),
];
const OUT_DIR = path.join(ROOT, "docs", "llm-research", "r55-results");

/** Парсер транскриптов корпуса — тот же, что в r55-calibrate.ts. */
function parseCorpus(paths: string[]): Map<string, string> {
  const map = new Map<string, string>();
  const re = /^## (?:Встреча (\d+)|([HKL]\d+)) — (.+)$/gm;
  for (const corpusPath of paths) {
    const raw = readFileSync(corpusPath, "utf8");
    let match: RegExpExecArray | null;
    while ((match = re.exec(raw)) !== null) {
      const n = match[1] ?? match[2];
      const start = match.index + match[0].length;
      const nextHeading = raw.indexOf("\n## ", start);
      let body = raw.slice(start, nextHeading === -1 ? raw.length : nextHeading);
      body = body.replace(/^[\s\S]*?Проверяет:[^\n]*\n/, "");
      const expectationIdx = body.indexOf("**Ожидание");
      if (expectationIdx !== -1) body = body.slice(0, expectationIdx);
      map.set(n, body.trim());
    }
  }
  return map;
}

type ClassStats = {
  baseDefectMeetings: number;
  detected: number;
  fixed: number;
  flaggedNotFixed: number;
  missed: number;
  falseFixed: number;
};

function emptyStats(): ClassStats {
  return { baseDefectMeetings: 0, detected: 0, fixed: 0, flaggedNotFixed: 0, missed: 0, falseFixed: 0 };
}

function main() {
  const runsArg = process.argv.find((a) => a.startsWith("--runs="))?.slice(7);
  if (!runsArg) {
    console.error("Использование: tsx scripts/r55-metrics.ts --runs=R55A[,R55B]");
    process.exit(1);
  }
  const runs = runsArg.split(",");

  const corpus = parseCorpus(CORPUS_FILES);
  const fixtureByN = new Map(
    FIXTURES.concat(FIXTURES_K, FIXTURES_L).map((f) => [f.n, f]),
  );

  const statsByRun = new Map<string, Record<DefectClass, ClassStats>>();
  const totals: Record<string, number> = {
    meetings: 0, ok: 0, clean: 0, fixed: 0, unresolved: 0,
    tier1Meetings: 0, tier2Attempted: 0, tier2Accepted: 0, tier2Rejected: 0,
    damagedMeetings: 0, errorMeetings: 0,
  };
  const damageRows: Array<{ run: string; n: string; added: string[] }> = [];

  for (const run of runs) {
    const dir = path.join(OUT_DIR, run);
    if (!existsSync(dir)) {
      console.error(`Каталог не найден для прогона: ${run}`);
      process.exit(1);
    }
    const stats = Object.fromEntries(TARGET_CLASSES.concat(["ASSIGNEE_MISSING", "ASSIGNEE_WRONG", "DL_FOREIGN", "EXTRA_TASK"] as DefectClass[]).map((c) => [c, emptyStats()])) as Record<DefectClass, ClassStats>;
    statsByRun.set(run, stats);

    for (const file of readdirSync(dir).filter((f) => /^(\d+|[HKL]\d+)\.json$/.test(f)).sort()) {
      const rec = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
      totals.meetings += 1;
      if (!rec.ok || !rec.baseResult?.tasks || !rec.result?.tasks) {
        totals.errorMeetings += 1;
        continue;
      }
      totals.ok += 1;
      if (rec.validation) {
        totals[rec.validation.status] = (totals[rec.validation.status] ?? 0) + 1;
        if (rec.validation.deterministicFixes > 0) totals.tier1Meetings += 1;
        if (rec.repairMeta?.attempted) {
          totals.tier2Attempted += 1;
          if (rec.repairMeta.ok && !rec.validation.repairRejectedReason) totals.tier2Accepted += 1;
          if (rec.validation.repairRejectedReason) totals.tier2Rejected += 1;
        }
      }

      const n = String(rec.n);
      const transcript = corpus.get(n);
      const fixture = fixtureByN.get(n);
      if (!transcript || !fixture) {
        console.error(`Эталон/транскрипт не найден: ${run}/${n}`);
        continue;
      }
      const transcriptNorm = norm(transcript);
      const baseDefects = computeDefects(fixture, rec.baseResult, transcriptNorm);
      const finalDefects = computeDefects(fixture, rec.result, transcriptNorm);
      const issuedClasses = new Set<DefectClass>(
        (rec.validation?.initialIssues ?? []).map((i: { code: IssueCode }) => ISSUE_TO_CLASS[i.code]),
      );

      const baseByClass = new Map<DefectClass, number>();
      for (const d of baseDefects) baseByClass.set(d.class, (baseByClass.get(d.class) ?? 0) + 1);
      const finalByClass = new Map<DefectClass, number>();
      for (const d of finalDefects) finalByClass.set(d.class, (finalByClass.get(d.class) ?? 0) + 1);

      let damaged = false;
      for (const cls of Object.keys(stats) as DefectClass[]) {
        const baseHas = (baseByClass.get(cls) ?? 0) > 0;
        const finalHas = (finalByClass.get(cls) ?? 0) > 0;
        if (!baseHas && !finalHas) continue;
        if (baseHas) stats[cls].baseDefectMeetings += 1;
        const inScope = CLASS_TO_ISSUE[cls] !== undefined;
        if (!inScope) continue; // вне скоупа валидатора: только подсчёт дефектов
        if (baseHas) {
          if (issuedClasses.has(cls)) {
            stats[cls].detected += 1;
            if (!finalHas) stats[cls].fixed += 1;
            else stats[cls].flaggedNotFixed += 1;
          } else {
            stats[cls].missed += 1;
          }
        }
        if (finalHas && !baseHas) {
          stats[cls].falseFixed += 1;
          damaged = true;
        }
      }
      // повреждение по классам вне скоупа тоже считаем (repair мог задеть)
      for (const cls of ["ASSIGNEE_MISSING", "ASSIGNEE_WRONG", "DL_FOREIGN", "EXTRA_TASK"] as DefectClass[]) {
        if ((finalByClass.get(cls) ?? 0) > (baseByClass.get(cls) ?? 0)) damaged = true;
      }
      if (damaged) {
        totals.damagedMeetings += 1;
        const added = (Object.keys(stats) as DefectClass[]).filter(
          (cls) => (finalByClass.get(cls) ?? 0) > (baseByClass.get(cls) ?? 0),
        );
        damageRows.push({ run, n, added });
      }
    }
  }

  for (const [run, stats] of statsByRun) {
    console.log(`\n=== ${run} ===`);
    console.log(
      "Класс               | Дефектов | Detected | Fixed | FlaggedNotFixed | Missed | FalseFixed",
    );
    console.log("-".repeat(92));
    for (const cls of TARGET_CLASSES) {
      const s = stats[cls];
      console.log(
        `${cls.padEnd(20)}| ${String(s.baseDefectMeetings).padStart(8)} | ${String(s.detected).padStart(8)} | ${String(s.fixed).padStart(5)} | ${String(s.flaggedNotFixed).padStart(15)} | ${String(s.missed).padStart(6)} | ${String(s.falseFixed).padStart(10)}`,
      );
    }
    const outOfScope = (["ASSIGNEE_MISSING", "ASSIGNEE_WRONG", "DL_FOREIGN", "EXTRA_TASK"] as DefectClass[])
      .map((cls) => `${cls}=${stats[cls].baseDefectMeetings}`)
      .join(", ");
    console.log(`Вне скоупа (дефектов в базе): ${outOfScope}`);
  }

  console.log(
    `\nВсего: встреч ${totals.meetings} (ok ${totals.ok}, ошибок ${totals.errorMeetings}); ` +
      `статусы clean/fixed/unresolved: ${totals.clean}/${totals.fixed}/${totals.unresolved}`,
  );
  console.log(
    `Встреч с Tier 1: ${totals.tier1Meetings}; Tier 2: попыток ${totals.tier2Attempted}, принято ${totals.tier2Accepted}, отклонено guard ${totals.tier2Rejected}`,
  );
  console.log(`Повреждённых встреч (новые дефекты после коррекции): ${totals.damagedMeetings}`);
  for (const row of damageRows) console.log(`  DAMAGE ${row.run}/${row.n}: +${row.added.join(", ")}`);

  mkdirSync(OUT_DIR, { recursive: true });
  const outFile = path.join(OUT_DIR, `metrics-${runs.join("_")}.json`);
  writeFileSync(
    outFile,
    JSON.stringify(
      { runs, totals, statsByRun: Object.fromEntries(statsByRun), damageRows },
      null,
      2,
    ),
  );
  console.log(`\nДетали: ${outFile}`);
}

main();
