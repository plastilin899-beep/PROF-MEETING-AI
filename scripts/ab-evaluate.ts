/**
 * Оценка результатов A/B-эксперимента по машинным эталонам (ab-fixtures.ts).
 *
 * Запуск: npx tsx scripts/ab-evaluate.ts
 * Источник: docs/llm-research/ab-results/{A,B}/
 * Итог: docs/llm-research/ab-evaluation.json + таблицы в консоли.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  FIXTURES,
  FIXTURES_K,
  FIXTURES_L,
  normalizeForMatch,
  validateFixtures,
  type Keys,
  type MeetingExpect,
} from "./ab-fixtures";

const ROOT = path.resolve(__dirname, "..");
const RESULTS = path.join(ROOT, "docs", "llm-research", "ab-results");
const OUT = path.join(ROOT, "docs", "llm-research", "ab-evaluation.json");
const PRICE_RUB = [5.31, 33.35] as const; // ₽ за 1M токенов (вход/выход), RouterAI 18.12.2026

const norm = normalizeForMatch;
const hasGroup = (text: string, group: string[]): boolean => group.some((k) => text.includes(norm(k)));
const hasKeys = (text: string, keys: Keys): boolean => keys.every((g) => hasGroup(text, g));
const hitForbidden = (text: string, keys: Keys): boolean => keys.some((g) => hasGroup(text, g));
/** Keys[]: все наборы ключей должны выполниться. */
const hasKeysList = (text: string, list: Keys[]): boolean => list.every((keys) => hasKeys(text, keys));
/** Keys[]: запрещено, если выполняется хотя бы один набор. */
const hitsAnyKeysList = (text: string, list: Keys[]): boolean => list.some((keys) => hitForbidden(text, keys));

type MeetingResult = {
  summary: string;
  tasks: Array<{ title: string; description: string; requirements: string[]; assignee: string | null; deadline: string | null }>;
};

export type RecordAlike = {
  ok: boolean;
  error?: string;
  attempts: number;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  costRub: number;
  finishReasons: Array<string | null>;
  pass2?: { changedTasks: boolean };
  result?: MeetingResult;
};

function taskText(task: MeetingResult["tasks"][number]): string {
  return norm(`${task.title} ${task.description} ${task.requirements.join(" ")}`);
}

export type TaskVerdict = {
  id: string;
  status: "matched" | "merged-ok" | "missed" | "optional-missed";
  matchedTaskIndex?: number;
  duplicates: number[];
  missedReqs: string[];
  assignee?: { expected: string | null; actual: string | null; ok: boolean };
  deadline?: { expected: string | null; actual: string | null; ok: boolean; issue?: string };
};

export type MeetingVerdict = {
  n: string;
  ok: boolean;
  error?: string;
  taskVerdicts: TaskVerdict[];
  lostTasks: number;
  lostConditions: string[];
  lostDeps: string[];
  assigneeErrors: string[];
  deadlineErrors: string[];
  hallucinated: string[];
  splitParts: string[];
  duplicates: string[];
  overSplitLimit: boolean;
  truncationByFinishReason: boolean;
  descReqOverlaps: string[];
  summaryProblems: string[];
  keyNumbersInSummary: Array<{ value: string; present: boolean }>;
  taskCount: number;
};

export function evaluateMeeting(exp: MeetingExpect, rec: RecordAlike): MeetingVerdict {
  const v: MeetingVerdict = {
    n: exp.n,
    ok: rec.ok,
    error: rec.error,
    taskVerdicts: [],
    lostTasks: 0,
    lostConditions: [],
    lostDeps: [],
    assigneeErrors: [],
    deadlineErrors: [],
    hallucinated: [],
    splitParts: [],
    duplicates: [],
    overSplitLimit: false,
    truncationByFinishReason: false,
    descReqOverlaps: [],
    summaryProblems: [],
    keyNumbersInSummary: [],
    taskCount: rec.result?.tasks.length ?? 0,
  };
  if (!rec.ok || !rec.result) {
    v.truncationByFinishReason = false;
    return v;
  }
  v.truncationByFinishReason = rec.finishReasons.some((r) => r === "length");

  const tasks = rec.result.tasks;
  const texts = tasks.map(taskText);
  // Для deps условие может быть записано в deadline (правило промпта 6: условный
  // срок — в deadline вместе с условием) — dep-проверка читает и его.
  const depTexts = tasks.map((t, i) => (t.deadline ? `${texts[i]} ${norm(t.deadline as string)}` : texts[i]));

  // Глобальное назначение пар «эталон ↔ задача» вместо жадного обхода по порядку
  // эталонов: лучшая пара — покрытие reqs + deps + совпадение исполнителя (когда
  // ключи эталонов пересекаются с текстом другой задачи через её условия, решает
  // исполнитель); при равном счёте стабильная сортировка сохраняет порядок
  // эталонов и задач (каждая сущность — в одной паре).
  const pairs: Array<{ ei: number; ti: number; score: number }> = [];
  exp.tasks.forEach((e, ei) => {
    texts.forEach((t, ti) => {
      if (!hasKeys(t, e.keys)) return;
      const reqsCover = (e.reqs ?? []).filter((r) => hasKeys(t, r)).length;
      const depsCover = (e.deps ?? []).filter((r) => hasKeys(depTexts[ti], r)).length;
      const actualA = tasks[ti].assignee ? norm(tasks[ti].assignee as string) : null;
      const assigneeMatch =
        e.assignee === null ? (actualA === null ? 0.5 : 0) : actualA !== null && actualA.includes(norm(e.assignee)) ? 1 : 0;
      // Согласие срока как сигнал парности: эталон null и в задаче срок
      // отсутствует (или условие совпало) — вес; явный срок эталона против
      // отсутствующего срока задачи — 0. Разрешает слияния, где одна задача
      // наследует ключи соседнего эталона (L8: документы до 22-го + выплаты).
      const dlNorm = tasks[ti].deadline ? norm(tasks[ti].deadline as string) : null;
      const expDlNorm = e.deadline ? norm(e.deadline) : null;
      let deadlineMatch = 0;
      if (expDlNorm === null) {
        deadlineMatch = dlNorm === null ? 1 : hitsAnyKeysList(dlNorm, e.deadlineNullOk ?? []) ? 0.5 : 0;
      } else if (dlNorm !== null && hitsAnyKeysList(dlNorm, e.deadlineOk ?? [[e.deadline ? [e.deadline] : []]])) {
        deadlineMatch = 1;
      }
      pairs.push({ ei, ti, score: reqsCover + depsCover + assigneeMatch + deadlineMatch });
    });
  });
  pairs.sort((a, b) => b.score - a.score);

  const taskOf = new Map<number, number>(); // ei → основная ti
  const expectedOf = new Map<number, number>(); // ti → ei
  for (const p of pairs) {
    if (taskOf.has(p.ei) || expectedOf.has(p.ti)) continue;
    taskOf.set(p.ei, p.ti);
    expectedOf.set(p.ti, p.ei);
  }

  const verdictById = new Map<string, TaskVerdict>();

  exp.tasks.forEach((expected, ei) => {
    const ti = taskOf.get(ei);
    if (ti === undefined) {
      // Возможно, задача слита с другой ожидаемой (mergeableWith).
      const parentId = expected.mergeableWith;
      const parentIdx = parentId ? exp.tasks.findIndex((x) => x.id === parentId) : -1;
      const parentTi = parentIdx >= 0 ? taskOf.get(parentIdx) : undefined;
      const merged = parentTi !== undefined && hasKeys(texts[parentTi], expected.keys);
      if (merged) {
        verdictById.set(expected.id, { id: expected.id, status: "merged-ok", duplicates: [], missedReqs: [] });
      } else {
        verdictById.set(expected.id, {
          id: expected.id,
          status: expected.optional ? "optional-missed" : "missed",
          duplicates: [],
          missedReqs: [],
        });
        if (!expected.optional) v.lostTasks += 1;
      }
      return;
    }

    const missedReqs = (expected.reqs ?? [])
      .filter((r) => !hasKeys(texts[ti], r))
      .map((r) => r.map((g) => g.join("/")).join(" & "));
    for (const r of missedReqs) v.lostConditions.push(`${expected.id}: не найдено условие «${r}»`);

    const missedDeps = (expected.deps ?? [])
      .filter((r) => !hasKeys(depTexts[ti], r))
      .map((r) => r.map((g) => g.join("/")).join(" & "));
    for (const r of missedDeps) v.lostDeps.push(`${expected.id}: не найдена зависимость «${r}»`);

    // Исполнитель
    const actualAssignee = tasks[ti].assignee ? norm(tasks[ti].assignee as string) : null;
    let assigneeOk: boolean;
    if (expected.assignee === null) {
      assigneeOk =
        actualAssignee === null ||
        (expected.assigneeOk ?? []).some((a) => actualAssignee.includes(norm(a)));
    } else {
      assigneeOk =
        actualAssignee !== null &&
        (actualAssignee.includes(norm(expected.assignee)) ||
          (expected.assigneeOk ?? []).some((a) => actualAssignee.includes(norm(a))));
    }
    if (!assigneeOk) {
      v.assigneeErrors.push(
        `${expected.id}: ожидалось «${expected.assignee ?? "null"}», получено «${tasks[ti].assignee ?? "null"}»`,
      );
    }

    // Срок
    const actualDeadline = tasks[ti].deadline;
    const dlNorm = actualDeadline ? norm(actualDeadline) : null;
    let deadlineOk: boolean;
    let issue: string | undefined;
    if (expected.deadline === null) {
      deadlineOk =
        dlNorm === null ||
        hitsAnyKeysList(dlNorm, expected.deadlineNullOk ?? []);
      if (!deadlineOk) issue = "выдуманный срок";
    } else {
      const groups = expected.deadlineOk ?? [[[expected.deadline]]];
      deadlineOk = dlNorm !== null && hitsAnyKeysList(dlNorm as string, groups);
      if (!deadlineOk && dlNorm !== null) {
        // Срок есть, но не та формулировка — частый частный случай: правильная
        // формулировка в тексте задачи, а не в поле.
        const inText = hitsAnyKeysList(texts[ti], groups);
        issue = inText ? "формулировка срока не в поле deadline" : "неверный срок";
      } else if (dlNorm === null) {
        issue = "срок потерян";
      }
    }
    if (deadlineOk && dlNorm && expected.deadlineForbidden) {
      if (hitsAnyKeysList(dlNorm, expected.deadlineForbidden)) {
        deadlineOk = false;
        issue = "запрещённая формулировка срока (перенос чужого срока)";
      }
    }
    if (!deadlineOk) {
      v.deadlineErrors.push(
        `${expected.id}: ожидалось «${expected.deadline ?? "null"}», получено «${actualDeadline ?? "null"}»${issue ? ` (${issue})` : ""}`,
      );
    }

    verdictById.set(expected.id, {
      id: expected.id,
      status: "matched",
      matchedTaskIndex: ti,
      duplicates: [],
      missedReqs,
      assignee: { expected: expected.assignee, actual: tasks[ti].assignee, ok: assigneeOk },
      deadline: { expected: expected.deadline, actual: actualDeadline, ok: deadlineOk, issue },
    });
  });

  // Дубли: задачи без собственного эталона, повторяющие ключи найденной задачи.
  const dupOf = new Map<number, number>(); // ti → ei (дубликат)
  for (let ti = 0; ti < texts.length; ti += 1) {
    if (expectedOf.has(ti)) continue;
    let bestEi = -1;
    let bestScore = -1;
    exp.tasks.forEach((e, ei) => {
      if (verdictById.get(e.id)?.status !== "matched") return;
      if (!hasKeys(texts[ti], e.keys)) return;
      const score = (e.reqs ?? []).filter((r) => hasKeys(texts[ti], r)).length;
      if (score > bestScore) {
        bestScore = score;
        bestEi = ei;
      }
    });
    if (bestEi >= 0) dupOf.set(ti, bestEi);
  }
  for (const [ti, ei] of dupOf) {
    const id = exp.tasks[ei].id;
    const tv = verdictById.get(id);
    if (tv) tv.duplicates.push(ti);
    v.duplicates.push(`${id}: дублирующая задача №${ti + 1} «${tasks[ti].title}»`);
  }

  // Лишние задачи: не сопоставлены ни с одним эталоном
  for (let i = 0; i < tasks.length; i += 1) {
    if (expectedOf.has(i) || dupOf.has(i)) continue;
    const t = texts[i];
    if (hitsAnyKeysList(t, exp.forbiddenTaskKeys)) {
      v.hallucinated.push(`№${i + 1} «${tasks[i].title}» — запрещённая задача (событие/отменённая/обсуждение)`);
    } else {
      const parentIdx = exp.tasks.findIndex(
        (e, ei) => taskOf.has(ei) && (e.reqs ?? []).some((r) => hasKeys(t, r)),
      );
      if (parentIdx >= 0) {
        v.splitParts.push(`№${i + 1} «${tasks[i].title}» — часть единого поручения (${exp.tasks[parentIdx].id})`);
      } else {
        v.hallucinated.push(`№${i + 1} «${tasks[i].title}» — необъяснимая лишняя задача`);
      }
    }
  }

  v.taskVerdicts = exp.tasks.map((e) => verdictById.get(e.id) as TaskVerdict);

  if (exp.taskCountMax !== undefined && tasks.length > exp.taskCountMax) {
    v.overSplitLimit = true;
  }

  // Дублирование description ↔ requirements
  tasks.forEach((task, i) => {
    for (const req of task.requirements) {
      if (norm(req).length >= 15 && norm(task.description).includes(norm(req))) {
        v.descReqOverlaps.push(`№${i + 1} «${task.title}»: условие повторяет description — «${req.slice(0, 60)}»`);
      }
    }
  });

  // Резюме: обязательные наборы ключей и ключевые числа
  const summaryNorm = norm(rec.result.summary);
  for (const keys of exp.summaryMust ?? []) {
    if (!hasKeys(summaryNorm, keys)) {
      v.summaryProblems.push(`в summary нет обязательного факта «${keys.map((g) => g.join("/")).join(" & ")}»`);
    }
  }
  for (const value of exp.keyNumbers ?? []) {
    v.keyNumbersInSummary.push({ value, present: summaryNorm.includes(norm(value)) });
  }

  return v;
}

type VariantStats = {
  variant: string;
  meetings: number;
  schemaFailures: number;
  attemptsOverOne: number;
  costRub: number;
  promptTokens: number;
  completionTokens: number;
  latencyMs: { median: number; p95: number; max: number; mean: number };
  lostTasks: number;
  lostConditions: number;
  lostDeps: number;
  assigneeErrors: number;
  deadlineErrors: number;
  hallucinated: number;
  splitParts: number;
  duplicates: number;
  overSplitLimitMeetings: string[];
  truncation: number;
  descReqOverlaps: number;
  summaryProblems: number;
  keyNumbersPresent: number;
  keyNumbersTotal: number;
};

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
}

function evaluateVariant(variant: string, fixtures: MeetingExpect[], dir: string = RESULTS) {
  const verdicts: MeetingVerdict[] = [];
  const latencies: number[] = [];
  let cost = 0;
  let pt = 0;
  let ct = 0;
  let attemptsOverOne = 0;
  let schemaFailures = 0;

  for (const exp of fixtures) {
    const file = path.join(dir, variant, `${exp.n}.json`);
    if (!existsSync(file)) {
      verdicts.push({
        n: exp.n,
        ok: false,
        error: "нет файла результата",
        taskVerdicts: [],
        lostTasks: exp.tasks.filter((t) => !t.optional).length,
        lostConditions: [],
        lostDeps: [],
        assigneeErrors: [],
        deadlineErrors: [],
        hallucinated: [],
        splitParts: [],
        duplicates: [],
        overSplitLimit: false,
        truncationByFinishReason: false,
        descReqOverlaps: [],
        summaryProblems: [],
        keyNumbersInSummary: [],
        taskCount: 0,
      });
      continue;
    }
    const rec = JSON.parse(readFileSync(file, "utf8")) as RecordAlike;
    verdicts.push(evaluateMeeting(exp, rec));
    if (!rec.ok) schemaFailures += 1;
    if (rec.attempts > (variant === "B" ? 2 : 1)) attemptsOverOne += 1;
    latencies.push(rec.latencyMs);
    cost += rec.costRub;
    pt += rec.promptTokens;
    ct += rec.completionTokens;
  }

  const sorted = [...latencies].sort((a, b) => a - b);
  const stats: VariantStats = {
    variant,
    meetings: verdicts.length,
    schemaFailures,
    attemptsOverOne,
    costRub: cost,
    promptTokens: pt,
    completionTokens: ct,
    latencyMs: {
      median: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      max: sorted.length > 0 ? sorted[sorted.length - 1] : 0,
      mean: Math.round(mean(latencies)),
    },
    lostTasks: verdicts.reduce((s, v) => s + v.lostTasks, 0),
    lostConditions: verdicts.reduce((s, v) => s + v.lostConditions.length, 0),
    lostDeps: verdicts.reduce((s, v) => s + v.lostDeps.length, 0),
    assigneeErrors: verdicts.reduce((s, v) => s + v.assigneeErrors.length, 0),
    deadlineErrors: verdicts.reduce((s, v) => s + v.deadlineErrors.length, 0),
    hallucinated: verdicts.reduce((s, v) => s + v.hallucinated.length, 0),
    splitParts: verdicts.reduce((s, v) => s + v.splitParts.length, 0),
    duplicates: verdicts.reduce((s, v) => s + v.duplicates.length, 0),
    overSplitLimitMeetings: verdicts.filter((v) => v.overSplitLimit).map((v) => v.n),
    truncation: verdicts.filter((v) => v.truncationByFinishReason).length,
    descReqOverlaps: verdicts.reduce((s, v) => s + v.descReqOverlaps.length, 0),
    summaryProblems: verdicts.reduce((s, v) => s + v.summaryProblems.length, 0),
    keyNumbersPresent: verdicts.reduce(
      (s, v) => s + v.keyNumbersInSummary.filter((k) => k.present).length,
      0,
    ),
    keyNumbersTotal: verdicts.reduce((s, v) => s + v.keyNumbersInSummary.length, 0),
  };
  return { stats, verdicts };
}

function main() {
  const structureErrors = validateFixtures();
  if (structureErrors.length > 0) {
    console.error("Эталоны structurally invalid:\n" + structureErrors.join("\n"));
    process.exit(1);
  }

  // Режим --pass1: черновой проход B оценивается как отдельный вариант P
  // (тот же SYSTEM_PROMPT, один вызов) — измеряет эффект контрольного прохода.
  if (process.argv.includes("--pass1")) {
    const pDir = path.join(RESULTS, "P");
    mkdirSync(pDir, { recursive: true });
    for (const exp of FIXTURES) {
      const src = path.join(RESULTS, "B", `${exp.n}.pass1.json`);
      if (!existsSync(src)) continue;
      const rec = JSON.parse(readFileSync(src, "utf8")) as {
        draft?: MeetingResult;
        meta?: {
          attempts: number;
          latencyMs: number;
          promptTokens: number;
          completionTokens: number;
          finishReason: string | null;
        };
      };
      if (!rec.draft || !rec.meta) continue;
      const out = {
        ok: true,
        attempts: rec.meta.attempts,
        latencyMs: rec.meta.latencyMs,
        promptTokens: rec.meta.promptTokens,
        completionTokens: rec.meta.completionTokens,
        costRub:
          (rec.meta.promptTokens / 1e6) * PRICE_RUB[0] +
          (rec.meta.completionTokens / 1e6) * PRICE_RUB[1],
        finishReasons: [rec.meta.finishReason],
        result: rec.draft,
      };
      writeFileSync(path.join(pDir, `${exp.n}.json`), JSON.stringify(out, null, 2));
    }
  }

  const test = FIXTURES.filter((f) => /^[0-9]+$/.test(f.n));
  const holdoutOld = FIXTURES.filter((f) => f.n.startsWith("H"));
  const holdoutNew = FIXTURES_K.filter((f) => f.n.startsWith("K"));
  const holdoutL = FIXTURES_L.filter((f) => f.n.startsWith("L"));
  const allFixtures = FIXTURES.concat(FIXTURES_K, FIXTURES_L);
  const structureK = validateFixtures(FIXTURES_K);
  if (structureK.length > 0) {
    console.error("Эталоны K structurally invalid:\n" + structureK.join("\n"));
    process.exit(1);
  }
  const structureL = validateFixtures(FIXTURES_L);
  if (structureL.length > 0) {
    console.error("Эталоны L structurally invalid:\n" + structureL.join("\n"));
    process.exit(1);
  }

  const report: Record<string, unknown> = {};
  const lines: string[] = [];

  const r52 = process.argv.includes("--r52");
  const r53 = process.argv.includes("--r53");
  const r51 = process.argv.includes("--r51");
  // R5.4: прогоны бенчмарка моделей пишутся скриптом r53-experiment в тот же
  // r53-results/<r54-...>/; --variant=<список через запятую> выбирает каталоги.
  const r54 = process.argv.includes("--r54");
  const resultsDir = r52 || r53 || r54
    ? path.join(RESULTS, "..", r53 || r54 ? "r53-results" : "r52-results")
    : r51
      ? path.join(RESULTS, "..", "r51-results")
      : RESULTS;
  const variants: string[] = r52 ? ["R52"] : r53 ? ["R53"] : r51 ? ["R51"] : ["A", "B"];
  if (r54) {
    const vArg = process.argv.find((a) => a.startsWith("--variant="))?.slice(10);
    variants.splice(
      0,
      variants.length,
      ...(vArg
        ? vArg.split(",")
        : readdirSync(resultsDir, { withFileTypes: true })
            .filter((d) => d.isDirectory() && d.name.startsWith("r54-"))
            .map((d) => d.name)
            .sort()),
    );
  }
  if (process.argv.includes("--pass1") && !r51 && !r52 && !r53 && !r54) variants.push("P");

  for (const variant of variants) {
    const label = r54
      ? variant
      : r52
        ? "R5.2 (зависимости + роли полей, 1 проход)"
        : r53
          ? "R5.3 (повторный прогон — стабильность, промпт не менялся)"
          : r51
            ? "R5.1 (обновлённый промпт, 1 проход)"
            : variant === "P"
              ? "B-pass1 (черновой проход)"
              : `Вариант ${variant}`;
    const fixtures = r52 || r53 || r54 ? allFixtures : r51 ? FIXTURES.concat(FIXTURES_K) : FIXTURES;
    const full = evaluateVariant(variant, fixtures, resultsDir);
    const t = evaluateVariant(variant, test, resultsDir);
    const hOld = evaluateVariant(variant, holdoutOld, resultsDir);
    const hNew = r52 || r53 || r54 || r51 ? evaluateVariant(variant, holdoutNew, resultsDir) : null;
    const hL = r52 || r53 || r54 ? evaluateVariant(variant, holdoutL, resultsDir) : null;
    const key = variant === "P" ? "B-pass1" : variant;
    report[key] = {
      full: full.stats,
      test: t.stats,
      holdout: hOld.stats,
      ...(hNew ? { holdoutNew: hNew.stats } : {}),
      ...(hL ? { holdoutL: hL.stats } : {}),
      verdicts: full.verdicts,
    };

    const s = full.stats;
    lines.push(`--- ${label} ---`);
    lines.push(
      `потерянные поручения: ${s.lostTasks} | потерянные условия: ${s.lostConditions} | потерянные зависимости: ${s.lostDeps} | ошибки исполнителей: ${s.assigneeErrors} | ошибки сроков: ${s.deadlineErrors}`,
    );
    lines.push(
      `галлюцинации/лишние: ${s.hallucinated} | дробление: ${s.splitParts} | дубли: ${s.duplicates} | дробление сверх лимита: ${s.overSplitLimitMeetings.join(",") || "—"} | обрезания: ${s.truncation}`,
    );
    lines.push(
      `overlap desc↔req: ${s.descReqOverlaps} | проблемы резюме: ${s.summaryProblems} | ключевые числа: ${s.keyNumbersPresent}/${s.keyNumbersTotal}`,
    );
    lines.push(
      `схема: сбоев ${s.schemaFailures}; попыток>1: ${s.attemptsOverOne}; стоимость ${s.costRub.toFixed(4)}₽; токены ${s.promptTokens}/${s.completionTokens}; латентность медиана ${(s.latencyMs.median / 1000).toFixed(1)}с, p95 ${(s.latencyMs.p95 / 1000).toFixed(1)}с, max ${(s.latencyMs.max / 1000).toFixed(1)}с`,
    );
    if (r52 || r53 || r54 || r51) {
      const splits: [string, typeof t.stats][] = r52 || r53 || r54
        ? [
            ["тестовые 15", t.stats],
            ["holdout H1–H3", hOld.stats],
            ["контроль K1–K10", hNew!.stats],
            ["зависимости L1–L10", hL!.stats],
          ]
        : [
            ["тестовые 15", t.stats],
            ["holdout H1–H3", hOld.stats],
            ["контроль K1–K10", hNew!.stats],
          ];
      for (const [name, sv] of splits) {
        lines.push(
          `  ${name}: потеряно задач ${sv.lostTasks}, условий ${sv.lostConditions}, зависимостей ${sv.lostDeps}, исп. ${sv.assigneeErrors}, сроков ${sv.deadlineErrors}, лишних ${sv.hallucinated}, дублей ${sv.duplicates}, обрезаний ${sv.truncation}, числа ${sv.keyNumbersPresent}/${sv.keyNumbersTotal}, overlap ${sv.descReqOverlaps}`,
        );
      }
    }
    for (const v of full.verdicts) {
      const problems = [
        v.lostTasks > 0 ? `потеряно задач: ${v.lostTasks}` : null,
        ...v.lostConditions,
        ...v.lostDeps,
        ...v.assigneeErrors,
        ...v.deadlineErrors,
        ...v.hallucinated,
        ...v.splitParts,
        ...v.duplicates,
        ...v.summaryProblems,
        v.overSplitLimit ? `дробление: задач ${v.taskCount} сверх лимита` : null,
      ].filter(Boolean);
      if (problems.length > 0) {
        lines.push(`  №${v.n}: ${problems.join("; ")}`);
      }
    }
  }

  const out = report as object;
  const outPath = r54 ? path.join(RESULTS, "..", "r54-evaluation.json") : OUT;
  writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(lines.join("\n"));
  console.log(`\nОтчёт: ${outPath}`);
}

// main() выполняется только при прямом запуске файла; при импорте
// (например, из r53-compare.ts) побочного прогона оценки нет.
const invokedHref = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invokedHref) {
  main();
}
