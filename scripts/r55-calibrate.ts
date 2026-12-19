/**
 * Калибровка и независимая оценка валидатора R5.5 (без вызовов API, 0 ₽).
 *
 * Для каждой записи существующих прогонов (r53-results/<RUN>/<n>.json):
 * — берётся транскрипт корпуса и результат модели;
 * — валидатор поднимает issues (lib/validate.ts);
 * — независимо по машинным эталонам (scripts/ab-fixtures.ts) вычисляются
 *   дефекты встречи по классам.
 *
 * Метрики по классам: detected / missed / false-positive на уровне встречи.
 * Классы-мишени валидатора: LOST_DL (C2), UNGROUNDED_DL (C1),
 * UNGROUNDED_ASSIGNEE (C3), MERGE (C4). Классы вне скоупа валидатора
 * (ASSIGNEE_MISSING, ASSIGNEE_WRONG, DL_FOREIGN, EXTRA_TASK) считаются
 * отдельно как контекст — валидатор их видеть не обязан.
 *
 * Сплит по требованию владельца: калибровка (тюнинг маркеров) — на одном
 * прогоне, независимая проверка — на других (аргумент --runs).
 */

import { readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { FIXTURES, FIXTURES_K, FIXTURES_L, type MeetingExpect } from "./ab-fixtures";
import { validateMeetingResult, type IssueCode, type ValidationIssue } from "../lib/validate";
import type { MeetingResult } from "../lib/schemas";

const ROOT = path.resolve(import.meta.dirname, "..");
const RESULT_DIRS = [
  path.join(ROOT, "docs", "llm-research", "r52-results"),
  path.join(ROOT, "docs", "llm-research", "r53-results"),
];
const CORPUS_FILES = [
  path.join(ROOT, "docs", "llm-research", "CORPUS.md"),
  path.join(ROOT, "docs", "llm-research", "CORPUS-K.md"),
  path.join(ROOT, "docs", "llm-research", "CORPUS-L.md"),
];
const OUT_DIR = path.join(ROOT, "docs", "llm-research", "r55-results");

/** Нормализация — та же, что в lib/validate.ts (включая латинских двойников). */
const LATIN_TO_CYR: Record<string, string> = {
  a: "а", b: "б", c: "с", e: "е", h: "х", i: "и", k: "к", m: "м",
  o: "о", p: "р", t: "т", x: "х", y: "у",
};
export const norm = (s: string): string =>
  s
    .toLowerCase()
    .replaceAll("ё", "е")
    .replace(/[a-z]/g, (ch) => LATIN_TO_CYR[ch] ?? ch)
    .replace(/\s+/g, " ")
    .trim();

type Meeting = { n: string; title: string; text: string };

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

/* ---------- независимый расчёт дефектов по эталонам ---------- */

export type DefectClass =
  | "LOST_DL"
  | "UNGROUNDED_DL"
  | "UNGROUNDED_ASSIGNEE"
  | "MERGE"
  | "ASSIGNEE_MISSING"
  | "ASSIGNEE_WRONG"
  | "DL_FOREIGN"
  | "EXTRA_TASK";

export interface Defect {
  class: DefectClass;
  detail: string;
}

function keysMatch(normText: string, keys: string[][]): boolean {
  // Keys = string[][]: внешний массив — И групп, внутренний — ИЛИ альтернатив
  return keys.every((alternatives) => alternatives.some((alt) => normText.includes(norm(alt))));
}

/** Ядра срока, отсутствующие в транскрипте (объективная проверка). */
function ungroundedDeadlineKeys(deadline: string, transcriptNorm: string): boolean {
  const nd = norm(deadline);
  if (transcriptNorm.includes(nd)) return false;
  const cores: string[] = [];
  const time = nd.match(/\d{1,2}[:.]\d{2}/);
  if (time) cores.push(time[0]);
  const dow = nd.match(/(?:понедельни|вторни|сред|четверг|пятниц|суббот|воскресень)/);
  if (dow) cores.push(dow[0]);
  const rel = nd.match(/(?<![а-яёa-z0-9])(?:послезавтра|завтра|сегодня)(?![а-яёa-z0-9])/);
  if (rel) cores.push(rel[0]);
  const nums = nd.match(/\d{1,2}/g);
  if (nums) cores.push(...nums);
  if (cores.length === 0) {
    const words = nd.split(/[^a-zа-я]+/).filter((w) => w.length > 2);
    if (words.length === 0) return false;
    return !words.every((w) => transcriptNorm.includes(w.slice(0, Math.max(4, w.length - 2))));
  }
  return !cores.every((k) => transcriptNorm.includes(k));
}

function ungroundedAssignee(assignee: string, transcriptNorm: string): boolean {
  const n = norm(assignee);
  const parts = n.split(/[^a-zа-я]+/).filter(Boolean);
  if (parts.length === 0) return false;
  return !parts.every((part) => transcriptNorm.includes(part.slice(0, Math.max(3, part.length - 2))));
}

interface ResultTaskLike {
  title: string;
  description: string;
  requirements: string[];
  assignee: string | null;
  deadline: string | null;
}

export function computeDefects(
  expect: MeetingExpect,
  result: MeetingResult,
  transcriptNorm: string,
): Defect[] {
  const defects: Defect[] = [];
  const taskTexts = result.tasks.map((t) =>
    norm(`${t.title} ${t.description} ${t.requirements.join(" ")}`),
  );
  const matched: Array<{ expIdx: number; resIdx: number } | null> = expect.tasks.map(() => null);
  const usedResult = new Set<number>();

  expect.tasks.forEach((exp, expIdx) => {
    // два прохода: сначала задачи с совпадающим исполнителем (надёжнее),
    // затем любые задачи по ключам
    for (const requireAssignee of [true, false]) {
      for (let resIdx = 0; resIdx < result.tasks.length; resIdx += 1) {
        if (usedResult.has(resIdx)) continue;
        if (!keysMatch(taskTexts[resIdx], exp.keys)) continue;
        if (requireAssignee && exp.assignee !== null) {
          const got = norm(result.tasks[resIdx].assignee ?? "");
          const okAssignee =
            got.includes(norm(exp.assignee)) ||
            (exp.assigneeOk ?? []).some((a) => got.includes(norm(a)));
          if (!okAssignee) continue;
        }
        matched[expIdx] = { expIdx, resIdx };
        usedResult.add(resIdx);
        break;
      }
      if (matched[expIdx]) break;
    }
  });

  // MERGE: две немерджабельные эталонные задачи сопоставились одной result-задаче
  const byResult = new Map<number, number[]>();
  matched.forEach((m) => {
    if (m) {
      const list = byResult.get(m.resIdx) ?? [];
      list.push(m.expIdx);
      byResult.set(m.resIdx, list);
    }
  });
  byResult.forEach((expIdxs) => {
    if (expIdxs.length < 2) return;
    for (let a = 0; a < expIdxs.length; a += 1) {
      for (let b = a + 1; b < expIdxs.length; b += 1) {
        const e1 = expect.tasks[expIdxs[a]];
        const e2 = expect.tasks[expIdxs[b]];
        if (e1.mergeableWith === e2.id || e2.mergeableWith === e1.id) continue;
        defects.push({
          class: "MERGE",
          detail: `эталонные ${e1.id} и ${e2.id} объединены в одну задачу`,
        });
        return;
      }
    }
  });

  expect.tasks.forEach((exp, expIdx) => {
    const m = matched[expIdx];
    if (!m) {
      if (!exp.optional) {
        // пропущенная задача — вне скоупа валидатора (без следов в тексте)
        // отдельного класса не заводим; слияние уже поймано выше
      }
      return;
    }
    const task = result.tasks[m.resIdx];

    /* Срок */
    if (exp.deadline !== null) {
      const okAlternatives: string[][][] = exp.deadlineOk ?? [[[exp.deadline]]];
      const satisfied =
        task.deadline !== null &&
        okAlternatives.some((keys) => keysMatch(norm(task.deadline ?? ""), keys));
      if (task.deadline === null) {
        defects.push({ class: "LOST_DL", detail: `${exp.id}: срок «${exp.deadline}» потерян (deadline null)` });
      } else if (!satisfied) {
        // срок есть, но не тот: чужой/перенесённый (DL_FOREIGN) или потеряно
        // требуемое ядро (LOST_DL)
        const forbidden = exp.deadlineForbidden?.some((keys) => keysMatch(norm(task.deadline ?? ""), keys));
        const hasExpectedCore = okAlternatives.some((keys) =>
          keys.some((alts) => alts.some((alt) => {
            const nAlt = norm(alt);
            const nDl = norm(task.deadline ?? "");
            return /\d/.test(nAlt)
              ? nAlt.match(/\d{1,2}/)?.[0] !== undefined && nDl.includes(nAlt.match(/\d{1,2}/)![0])
              : nDl.includes(nAlt.slice(0, 5));
          })),
        );
        if (forbidden && !hasExpectedCore) {
          defects.push({ class: "DL_FOREIGN", detail: `${exp.id}: чужой срок «${task.deadline}»` });
        } else if (!hasExpectedCore) {
          defects.push({ class: "LOST_DL", detail: `${exp.id}: ядро срока «${exp.deadline}» отсутствует в «${task.deadline}»` });
        } else {
          defects.push({ class: "DL_FOREIGN", detail: `${exp.id}: формулировка срока «${task.deadline}» отклонилась от эталона «${exp.deadline}»` });
        }
      }
    } else if (task.deadline !== null && exp.deadlineNullOk) {
      const ok = exp.deadlineNullOk.some((keys) => keysMatch(norm(task.deadline ?? ""), keys));
      if (!ok && ungroundedDeadlineKeys(task.deadline, transcriptNorm)) {
        defects.push({ class: "UNGROUNDED_DL", detail: `${exp.id}: недопустимый срок «${task.deadline}» отсутствует в тексте` });
      }
    }

    /* Исполнитель */
    if (exp.assignee !== null) {
      const okAlternatives = [exp.assignee, ...(exp.assigneeOk ?? [])];
      const got = task.assignee;
      if (got === null) {
        defects.push({ class: "ASSIGNEE_MISSING", detail: `${exp.id}: исполнитель потерян (null)` });
      } else {
        const nGot = norm(got);
        const ok = okAlternatives.some((a) => nGot.includes(norm(a)) || norm(a).includes(nGot));
        if (!ok) {
          if (ungroundedAssignee(got, transcriptNorm)) {
            defects.push({ class: "UNGROUNDED_ASSIGNEE", detail: `${exp.id}: исполнитель «${got}» отсутствует в тексте` });
          } else {
            defects.push({ class: "ASSIGNEE_WRONG", detail: `${exp.id}: другой исполнитель «${got}» вместо «${exp.assignee}»` });
          }
        }
      }
    }
  });

  /* Лишние задачи */
  result.tasks.forEach((task, resIdx) => {
    if (usedResult.has(resIdx)) return;
    const txt = taskTexts[resIdx];
    const forbidden = expect.forbiddenTaskKeys.some((keys) => keysMatch(txt, keys));
    if (forbidden) {
      defects.push({ class: "EXTRA_TASK", detail: `лишняя задача «${task.title}» (запрещённая эталоном)` });
    }
  });

  return defects;
}

/* ---------- сопоставление классов issues и дефектов ---------- */

export const ISSUE_TO_CLASS: Record<IssueCode, DefectClass> = {
  LOST_DEADLINE: "LOST_DL",
  DEADLINE_UNGROUNDED: "UNGROUNDED_DL",
  ASSIGNEE_UNGROUNDED: "UNGROUNDED_ASSIGNEE",
  MERGE_SUSPECT: "MERGE",
};

export const TARGET_CLASSES: DefectClass[] = ["LOST_DL", "UNGROUNDED_DL", "UNGROUNDED_ASSIGNEE", "MERGE"];

/* ---------- main ---------- */

interface MeetingRow {
  run: string;
  n: string;
  issues: Array<Pick<ValidationIssue, "code" | "severity" | "taskIndex" | "message"> & { fix?: string }>;
  defects: Defect[];
}

function main() {
  const runsArg = process.argv.find((a) => a.startsWith("--runs="))?.slice(7);
  if (!runsArg) {
    console.error("Использование: tsx scripts/r55-calibrate.ts --runs=R52[,R53,r54-glm53-run1]");
    process.exit(1);
  }
  const runs = runsArg.split(",");

  const corpus = parseCorpus(CORPUS_FILES);
  const allFixtures = FIXTURES.concat(FIXTURES_K, FIXTURES_L);
  const fixtureByN = new Map(allFixtures.map((f) => [f.n, f]));

  const rows: MeetingRow[] = [];

  for (const run of runs) {
    const dir = RESULT_DIRS.map((base) => path.join(base, run)).find((p) => existsSync(p));
    if (!dir) {
      console.error(`Каталог не найден для прогона: ${run}`);
      process.exit(1);
    }
    for (const file of readdirSync(dir).filter((f) => /^(\d+|[HKL]\d+)\.json$/.test(f)).sort()) {
      const record = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
      if (!record?.result?.tasks) continue; // неудачный вызов без результата
      const n = String(record.n);
      const transcript = corpus.get(n);
      if (!transcript) {
        console.error(`Транскрипт не найден для встречи ${n} (${run})`);
        continue;
      }
      const fixture = fixtureByN.get(n);
      if (!fixture) {
        console.error(`Эталон не найден для встречи ${n} (${run})`);
        continue;
      }
      const issues = validateMeetingResult(transcript, record.result as MeetingResult).issues;
      const transcriptNorm = norm(transcript);
      const defects = computeDefects(fixture, record.result as MeetingResult, transcriptNorm);
      rows.push({
        run,
        n,
        issues: issues.map((i) => ({
          code: i.code,
          severity: i.severity,
          taskIndex: i.taskIndex,
          message: i.message,
          fix: i.fix ? `task ${i.fix.taskIndex} ← «${i.fix.deadline}»` : undefined,
        })),
        defects,
      });
    }
  }

  /* Метрики по классам */
  const stats = new Map<DefectClass, { defectMeetings: number; detected: number; missed: number; fpHigh: number; fpMedium: number }>();
  for (const cls of Object.keys(ISSUE_TO_CLASS) as IssueCode[]) {
    stats.set(ISSUE_TO_CLASS[cls], { defectMeetings: 0, detected: 0, missed: 0, fpHigh: 0, fpMedium: 0 });
  }
  for (const cls of ["ASSIGNEE_MISSING", "ASSIGNEE_WRONG", "DL_FOREIGN", "EXTRA_TASK"] as DefectClass[]) {
    stats.set(cls, { defectMeetings: 0, detected: 0, missed: 0, fpHigh: 0, fpMedium: 0 });
  }

  for (const row of rows) {
    const defectClasses = new Set(row.defects.map((d) => d.class));
    const issueClasses = new Set(row.issues.map((i) => ISSUE_TO_CLASS[i.code]));
    const issueSeverities = new Map<string, string[]>();
    for (const issue of row.issues) {
      const cls = ISSUE_TO_CLASS[issue.code];
      const list = issueSeverities.get(cls) ?? [];
      list.push(issue.severity);
      issueSeverities.set(cls, list);
    }
    for (const [cls, st] of stats) {
      const hasDefect = defectClasses.has(cls);
      const hasIssue = issueClasses.has(cls);
      if (hasDefect) {
        st.defectMeetings += 1;
        if (hasIssue) st.detected += 1;
        else st.missed += 1;
      } else if (hasIssue && TARGET_CLASSES.includes(cls)) {
        const sev = issueSeverities.get(cls) ?? [];
        if (sev.includes("high")) st.fpHigh += 1;
        else st.fpMedium += 1;
      }
    }
  }

  /* Вывод */
  console.log(`\n=== R5.5 калибровка валидатора: ${runs.join(", ")} (${rows.length} записей) ===\n`);
  console.log("Класс              | Встреч с дефектом | Detected | Missed | FP high | FP medium");
  console.log("-------------------|-------------------|----------|--------|---------|----------");
  for (const [cls, st] of stats) {
    const marker = TARGET_CLASSES.includes(cls) ? "" : " (вне скоупа)";
    console.log(
      `${cls.padEnd(18)} | ${String(st.defectMeetings).padStart(17)} | ${String(st.detected).padStart(8)} | ${String(st.missed).padStart(6)} | ${String(st.fpHigh).padStart(7)} | ${String(st.fpMedium).padStart(8)}${marker}`,
    );
  }
  for (const cls of TARGET_CLASSES) {
    const st = stats.get(cls)!;
    const recall = st.defectMeetings > 0 ? Math.round((st.detected / st.defectMeetings) * 100) : 100;
    console.log(`recall ${cls}: ${recall}%`);
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const outPath = path.join(OUT_DIR, `calibration-${runs.join("_")}.json`);
  writeFileSync(
    outPath,
    JSON.stringify({ runs, records: rows.length, stats: Object.fromEntries(stats), rows }, null, 2),
  );
  console.log(`\nДетали: ${path.relative(ROOT, outPath)}`);
}

// запуск только при прямом вызове (не при импорте из r55-metrics.ts)
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
