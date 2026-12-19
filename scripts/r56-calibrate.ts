/**
 * R5.6 Фаза 0б (офлайн, 0 ₽): калибровка порогов matchCoverage.
 *
 * Методика (зафиксирована в R56-PLAN.md §7, анти-подгонка):
 *   - экстракция заморожена заранее (r56-results/extracted/), пороги
 *     подбираются только офлайн, matcher и промпт не меняются;
 *   - тюнинг — на R52 (docs/llm-research/r52-results/R52), холдаут —
 *     на R53 и GLM (r53-results/R53, r53-results/r54-glm53-run1);
 *   - ground truth — evaluateMeeting (те же машинные эталоны, что в R2–R5.1);
 *     метрики на уровне встречи, потеря = verdict.lostTasks > 0,
 *     галлюцинация = индексы из verdict.hallucinated («№i «...»»);
 *   - правило выбора порогов: среди пар с recallHall ≥ 0.8 и FP high ≤ 5%
 *     по обоим классам — максимум recallLost; при равенстве — ближайшая
 *     к стартовым (0.4, 0.34). Затем заморозка и проверка на холдауте.
 *
 * Запуск: npx tsx scripts/r56-calibrate.ts
 * Итог: r56-results/calibration-tune.json, calibration-hold.json
 */
import { readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { FIXTURES, FIXTURES_K, FIXTURES_L, normalizeForMatch, type MeetingExpect } from "./ab-fixtures";
import { evaluateMeeting, type MeetingVerdict, type RecordAlike } from "./ab-evaluate";
import type { Obligation } from "../lib/extract";
import { matchCoverage, type MeetingResultLike } from "../lib/coverage";
import { validateMeetingResult, type ValidationIssue } from "../lib/validate";
import type { MeetingResult } from "../lib/schemas";

const ROOT = path.resolve(import.meta.dirname, "..");
const EXTRACT_DIR = path.join(ROOT, "docs", "llm-research", "r56-results", "extracted");
const OUT_DIR = path.join(ROOT, "docs", "llm-research", "r56-results");
const CORPUS_FILES = [
  path.join(ROOT, "docs", "llm-research", "CORPUS.md"),
  path.join(ROOT, "docs", "llm-research", "CORPUS-K.md"),
  path.join(ROOT, "docs", "llm-research", "CORPUS-L.md"),
];
const TUNE_DIRS: Array<[string, string]> = [["R52", path.join(ROOT, "docs", "llm-research", "r52-results", "R52")]];
const HOLD_DIRS: Array<[string, string]> = [
  ["R53", path.join(ROOT, "docs", "llm-research", "r53-results", "R53")],
  ["GLM", path.join(ROOT, "docs", "llm-research", "r53-results", "r54-glm53-run1")],
];

const DEFAULTS = { thetaLost: 0.4, thetaHall: 0.34 };
const THETAS_LOST = [0.3, 0.35, 0.4, 0.45, 0.5, 0.55];
const THETAS_HALL = [0.25, 0.3, 0.34, 0.4, 0.45];

/* --- Загрузка корпуса и эталонов (шаблон r55-finalcheck.ts) --- */

type Meeting = { n: string; title: string; text: string };

function parseCorpus(paths: string[]): Map<string, string> {
  const byN = new Map<string, string>();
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
      byN.set(n, body.trim());
    }
  }
  return byN;
}

type Sample = {
  n: string;
  source: string;
  transcript: string;
  obligations: Obligation[];
  result: MeetingResultLike;
  verdict: MeetingVerdict;
  issues: ValidationIssue[];
  fixture: MeetingExpect;
  /** Индексы задач (0-based) — GT галлюцинаций. */
  hallGt: number[];
  /** GT потерянных поручений (etalon ids со статусом missed). */
  lostGtIds: string[];
};

const norm = normalizeForMatch;

function loadSamples(dirs: Array<[string, string]>, label: string): Sample[] {
  const transcripts = parseCorpus(CORPUS_FILES);
  const fixtureByN = new Map(FIXTURES.concat(FIXTURES_K, FIXTURES_L).map((f) => [f.n, f]));
  const samples: Sample[] = [];
  for (const [source, dir] of dirs) {
    if (!existsSync(dir)) {
      console.error(`Каталог не найден (${label}): ${dir}`);
      process.exit(1);
    }
    for (const file of readdirSync(dir).filter((f) => /^(\d+|[HKL]\d+)\.json$/.test(f)).sort()) {
      const rec = JSON.parse(readFileSync(path.join(dir, file), "utf8")) as Record<string, unknown>;
      const n = String(rec.n);
      const transcript = transcripts.get(n);
      const fixture = fixtureByN.get(n);
      const extractPath = path.join(EXTRACT_DIR, `${n}.json`);
      if (!rec.ok || !rec.result || !transcript || !fixture || !existsSync(extractPath)) continue;
      const extracted = JSON.parse(readFileSync(extractPath, "utf8")) as { ok: boolean; obligations?: Obligation[] };
      if (!extracted.ok || !extracted.obligations) continue;
      // в записях прошлых прогонов нет finishReasons — см. r55-finalcheck.ts
      const asRecord = { finishReasons: [], ...rec } as unknown as RecordAlike;
      const result = rec.result as MeetingResultLike;
      const verdict = evaluateMeeting(fixture, asRecord);
      // C2-issues офлайн: тот же детерминированный валидатор, что в Фазе 1
      const issues = validateMeetingResult(transcript, result as unknown as MeetingResult).issues;
      samples.push({
        n,
        source,
        transcript,
        obligations: extracted.obligations,
        result,
        verdict,
        issues,
        fixture,
        hallGt: verdict.hallucinated
          .map((h) => /№(\d+)/.exec(h)?.[1])
          .filter((v): v is string => v !== undefined)
          .map((v) => Number(v) - 1),
        lostGtIds: verdict.taskVerdicts.filter((tv) => tv.status === "missed").map((tv) => tv.id),
      });
    }
  }
  return samples;
}

/* --- Метрики по паре порогов --- */

type ClassStats = {
  gtMeetings: number;
  tp: number;
  fn: number;
  fp: number;
  fpHigh: number;
};

type RowMetrics = {
  thetaLost: number;
  thetaHall: number;
  lost: ClassStats;
  hall: ClassStats;
  assignee: ClassStats;
  deadline: ClassStats;
  condition: ClassStats;
  droppedObligations: number;
  flagsTotal: number;
  recallLost: number;
  recallHall: number;
  fpLostHighRate: number;
  fpHallRate: number;
  perMeeting: Array<{
    n: string;
    source: string;
    gtLost: boolean;
    lostFlag: boolean;
    gtHall: number[];
    hallFlags: number[];
    codes: Array<{ code: string; severity: string }>;
  }>;
};

function emptyStats(): ClassStats {
  return { gtMeetings: 0, tp: 0, fn: 0, fp: 0, fpHigh: 0 };
}

function metrics(samples: Sample[], thetaLost: number, thetaHall: number): RowMetrics {
  const lost = emptyStats();
  const hall = emptyStats();
  const assignee = emptyStats();
  const deadline = emptyStats();
  const condition = emptyStats();
  let droppedObligations = 0;
  let flagsTotal = 0;
  const perMeeting: RowMetrics["perMeeting"] = [];

  for (const s of samples) {
    const { flags, dropped } = matchCoverage(s.obligations, s.result, s.transcript, s.issues, {
      thetaLost,
      thetaHall,
    });
    droppedObligations += dropped.length;
    flagsTotal += flags.length;

    const has = (code: string, severity?: string) =>
      flags.some((f) => f.code === code && (severity === undefined || f.severity === severity));
    const idxsOf = (code: string) =>
      flags.filter((f) => f.code === code).map((f) => f.taskIndex ?? -1);

    // Потерянные поручения (GT: lostTasks > 0)
    const gtLost = s.verdict.lostTasks > 0;
    const lostFlag = has("LOST_TASK");
    if (gtLost) {
      lost.gtMeetings += 1;
      if (lostFlag) lost.tp += 1;
      else lost.fn += 1;
    } else {
      if (lostFlag) lost.fp += 1;
      if (has("LOST_TASK", "high")) lost.fpHigh += 1;
    }

    // Галлюцинации (GT: индексы задач из verdict.hallucinated)
    const hallFlags = idxsOf("HALLUCINATION_SUSPECT");
    const gtHall = [...new Set(s.hallGt)];
    hall.gtMeetings += gtHall.length;
    hall.tp += gtHall.filter((i) => hallFlags.includes(i)).length;
    hall.fn += gtHall.filter((i) => !hallFlags.includes(i)).length;
    if (gtHall.length === 0 && hallFlags.length > 0) {
      hall.fp += 1;
      hall.fpHigh += 1;
    }

    // Полнота: исполнитель / срок / условие
    const gtAssignee = s.verdict.assigneeErrors.length > 0;
    if (gtAssignee) {
      assignee.gtMeetings += 1;
      if (has("LOST_ASSIGNEE")) assignee.tp += 1;
      else assignee.fn += 1;
    } else if (has("LOST_ASSIGNEE")) assignee.fp += 1;

    const gtDeadline = s.verdict.deadlineErrors.length > 0;
    if (gtDeadline) {
      deadline.gtMeetings += 1;
      if (has("LOST_DEADLINE_COVERAGE")) deadline.tp += 1;
      else deadline.fn += 1;
    } else if (has("LOST_DEADLINE_COVERAGE")) deadline.fp += 1;

    const gtCondition = s.verdict.lostConditions.length > 0;
    if (gtCondition) {
      condition.gtMeetings += 1;
      if (has("LOST_CONDITION")) condition.tp += 1;
      else condition.fn += 1;
    } else if (has("LOST_CONDITION")) condition.fp += 1;

    perMeeting.push({
      n: s.n,
      source: s.source,
      gtLost,
      lostFlag,
      gtHall,
      hallFlags,
      codes: flags.map((f) => ({ code: f.code, severity: f.severity })),
    });
  }

  const cleanLost = samples.length - lost.gtMeetings;
  const cleanHallMeetings = samples.filter((s) => s.hallGt.length === 0).length;
  return {
    thetaLost,
    thetaHall,
    lost,
    hall,
    assignee,
    deadline,
    condition,
    droppedObligations,
    flagsTotal,
    recallLost: lost.gtMeetings > 0 ? lost.tp / lost.gtMeetings : 1,
    recallHall: hall.gtMeetings > 0 ? hall.tp / hall.gtMeetings : 1,
    fpLostHighRate: cleanLost > 0 ? lost.fpHigh / cleanLost : 0,
    fpHallRate: cleanHallMeetings > 0 ? hall.fpHigh / cleanHallMeetings : 0,
    perMeeting,
  };
}

/* --- Выравнивание флагов с эталонами (диагностика) --- */

function missedEtalonAlign(sample: Sample, thetaLost: number, thetaHall: number): boolean {
  const missed = sample.verdict.taskVerdicts.filter((tv) => tv.status === "missed");
  if (missed.length === 0) return false;
  const { flags } = matchCoverage(sample.obligations, sample.result, sample.transcript, sample.issues, {
    thetaLost,
    thetaHall,
  });
  const lostFlags = flags.filter((f) => f.code === "LOST_TASK");
  return missed.some((tv) => {
    const etalon = sample.fixture.tasks.find((t) => t.id === tv.id);
    if (!etalon) return false;
    return lostFlags.some((f) => {
      const ob = sample.obligations.find((o) => o.id === f.obligationId);
      const text = norm(`${ob?.action ?? ""} ${f.evidence}`);
      return etalon.keys.every((group) => group.some((k) => text.includes(norm(k))));
    });
  });
}

/* --- Вывод --- */

function fmtStats(name: string, st: ClassStats, rate: number): string {
  return `${name}: GT ${st.gtMeetings}, TP ${st.tp}, FN ${st.fn}, FP ${st.fp} (high ${st.fpHigh}, ${(rate * 100).toFixed(1)}%)`;
}

function main() {
  if (!existsSync(EXTRACT_DIR)) {
    console.error(`Нет замороженной экстракции: ${EXTRACT_DIR} — сначала r56-extract.ts`);
    process.exit(1);
  }
  const tune = loadSamples(TUNE_DIRS, "tune");
  const hold = loadSamples(HOLD_DIRS, "hold");
  console.log(`Тюнинг: ${tune.length} встреч (R52); холдаут: ${hold.length} встреч (R53 + GLM)`);

  /* Сетка порогов на тюнинге */
  const grid = THETAS_LOST.flatMap((tl) => THETAS_HALL.map((th) => metrics(tune, tl, th)));
  console.log(
    "\nСетка (tune): tl — θ_lost, th — θ_hall | recallLost / recallHall / FP-high lost / FP hall",
  );
  for (const row of grid) {
    console.log(
      `tl=${row.thetaLost.toFixed(2)} th=${row.thetaHall.toFixed(2)} | ` +
        `${(row.recallLost * 100).toFixed(0)}% / ${(row.recallHall * 100).toFixed(0)}% / ` +
        `${(row.fpLostHighRate * 100).toFixed(1)}% / ${(row.fpHallRate * 100).toFixed(1)}% | ` +
        `flags ${row.flagsTotal}, dropped ${row.droppedObligations}`,
    );
  }

  /* Правило выбора — зафиксировано до эксперимента (R56-PLAN §7) */
  const qualifying = grid.filter(
    (r) => r.recallHall >= 0.8 && r.fpLostHighRate <= 0.05 && r.fpHallRate <= 0.05,
  );
  const pool = qualifying.length > 0 ? qualifying : grid;
  const chosen = pool.reduce((best, r) => {
    const dBest = Math.abs(best.thetaLost - DEFAULTS.thetaLost) + Math.abs(best.thetaHall - DEFAULTS.thetaHall);
    const dRow = Math.abs(r.thetaLost - DEFAULTS.thetaLost) + Math.abs(r.thetaHall - DEFAULTS.thetaHall);
    if (r.recallLost !== best.recallLost) return r.recallLost > best.recallLost ? r : best;
    return dRow < dBest ? r : best;
  });
  console.log(
    `\nВыбрано: θ_lost=${chosen.thetaLost}, θ_hall=${chosen.thetaHall}` +
      (qualifying.length === 0 ? " (ни одна пара не прошла критерии — взят максимум recallLost)" : ""),
  );

  /* Метрики выбранной пары: детали на тюнинге и холдауте */
  for (const [label, samples] of [["tune", tune], ["hold", hold]] as Array<[string, Sample[]]>) {
    const row = metrics(samples, chosen.thetaLost, chosen.thetaHall);
    const alignTp = row.perMeeting.filter((m) => {
      const s = samples.find((x) => x.n === m.n && x.source === m.source);
      return m.gtLost && m.lostFlag && s !== undefined && missedEtalonAlign(s, chosen.thetaLost, chosen.thetaHall);
    }).length;
    console.log(`\n${label} @ выбранная пара (встреч ${samples.length}):`);
    console.log(`  ${fmtStats("LOST_TASK", row.lost, row.fpLostHighRate)} | recall ${(row.recallLost * 100).toFixed(0)}%`);
    console.log(`  ${fmtStats("HALLUCINATION", row.hall, row.fpHallRate)} | recall ${(row.recallHall * 100).toFixed(0)}%`);
    console.log(`  LOST_ASSIGNEE: GT ${row.assignee.gtMeetings}, TP ${row.assignee.tp}, FN ${row.assignee.fn}, FP ${row.assignee.fp}`);
    console.log(`  LOST_DEADLINE_COVERAGE: GT ${row.deadline.gtMeetings}, TP ${row.deadline.tp}, FN ${row.deadline.fn}, FP ${row.deadline.fp}`);
    console.log(`  LOST_CONDITION: GT ${row.condition.gtMeetings}, TP ${row.condition.tp}, FN ${row.condition.fn}, FP ${row.condition.fp}`);
    console.log(`  dropped (неогрундированные обязательства): ${row.droppedObligations}; выравнивание TP с эталонами: ${alignTp}/${row.lost.tp}`);

    /* Требование владельца: отдельно — пропущенные и ложные */
    const missedLost = row.perMeeting.filter((m) => m.gtLost && !m.lostFlag).map((m) => m.n);
    const falseLost = row.perMeeting.filter((m) => !m.gtLost && m.lostFlag).map((m) => m.n);
    const missedHall = row.perMeeting.flatMap((m) => m.gtHall.filter((i) => !m.hallFlags.includes(i)).map((i) => `${m.n}/задача${i + 1}`));
    const falseHall = row.perMeeting.flatMap((m) => m.hallFlags.filter((i) => !m.gtHall.includes(i)).map((i) => `${m.n}/задача${i + 1}`));
    if (missedLost.length > 0) console.log(`  пропущенные потери: ${missedLost.join(", ")}`);
    if (falseLost.length > 0) console.log(`  ложные LOST_TASK: ${falseLost.join(", ")}`);
    if (missedHall.length > 0) console.log(`  пропущенные галлюцинации: ${missedHall.join(", ")}`);
    if (falseHall.length > 0) console.log(`  ложные HALLUCINATION: ${falseHall.join(", ")}`);

    mkdirSync(OUT_DIR, { recursive: true });
    const out = label === "tune" ? "calibration-tune.json" : "calibration-hold.json";
    const payload = {
      chosen: { thetaLost: chosen.thetaLost, thetaHall: chosen.thetaHall },
      defaults: DEFAULTS,
      meetings: samples.length,
      metrics: {
        lost: row.lost,
        hall: row.hall,
        assignee: row.assignee,
        deadline: row.deadline,
        condition: row.condition,
        recallLost: row.recallLost,
        recallHall: row.recallHall,
        fpLostHighRate: row.fpLostHighRate,
        fpHallRate: row.fpHallRate,
        droppedObligations: row.droppedObligations,
        flagsTotal: row.flagsTotal,
      },
      perMeeting: row.perMeeting,
    };
    writeFileSync(path.join(OUT_DIR, out), JSON.stringify(payload, null, 2));
    console.log(`  сохранено: ${out}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
