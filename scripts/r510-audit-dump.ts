/**
 * R5.10 GROUND TRUTH AUDIT — бесплатная выгрузка для аудита эталонов.
 * По каждой из 38 встреч: эталон (fixtures) → задачи; ответ A → задачи;
 * машинные ошибки A (evaluateMeeting). Никаких LLM-вызовов.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURES, FIXTURES_K, FIXTURES_L } from "./ab-fixtures";
import { evaluateMeeting } from "./ab-evaluate";

const truncA = (s: string | null | undefined, k = 70): string =>
  s ? (s.length > k ? s.slice(0, k) + "…" : s) : "—";

const ROOT = "docs/llm-research";
const ALL = [...FIXTURES, ...FIXTURES_K, ...FIXTURES_L];
const A_DIRS = [join(ROOT, "r56-results/R56A"), join(ROOT, "r58-results/a-fill")];

function loadA(n: string): unknown | null {
  for (const dir of A_DIRS) {
    const p = join(dir, `${n}.json`);
    try {
      return JSON.parse(readFileSync(p, "utf8"));
    } catch {
      /* next */
    }
  }
  return null;
}

const trunc = (s: string | null, k = 70): string =>
  s ? (s.length > k ? s.slice(0, k) + "…" : s) : "—";

for (const exp of ALL) {
  const a = loadA(exp.n) as
    | { result?: { tasks?: { assignee?: string | null; title?: string; deadline?: string | null; requirements?: string[] }[] } }
    | null;
  const tasks = a?.result?.tasks ?? [];
  const errs = a ? evaluateMeeting(exp, {
    ok: true, attempts: 1, latencyMs: 0, promptTokens: 0, completionTokens: 0,
    costRub: 0, finishReasons: [], result: { summary: "", tasks: tasks as never },
  }) : null;
  console.log(`\n### ${exp.n} — эталон ${exp.tasks.length} задач${exp.taskCountMax ? `, max ${exp.taskCountMax}` : ""}`);
  for (const t of exp.tasks) {
    const dl = t.deadline === null
      ? `null${t.deadlineNullOk ? ` (доп: ${JSON.stringify(t.deadlineNullOk)})` : ""}`
      : JSON.stringify(t.deadline) + (t.deadlineOk ? ` ok:${JSON.stringify(t.deadlineOk)}` : "") + (t.deadlineForbidden ? ` FORBID:${JSON.stringify(t.deadlineForbidden)}` : "");
    console.log(`  Э[${t.id}${t.optional ? "~opt" : ""}] ${t.assignee ?? "null"} «${t.id}» dl=${dl}${t.reqs ? ` reqs:${t.reqs.length}` : ""}${t.deps ? ` deps:${JSON.stringify(t.deps)}` : ""}${t.mergeableWith ? ` merge→${t.mergeableWith}` : ""}${t.note ? ` // ${t.note}` : ""}`);
  }
  if (exp.forbiddenTaskKeys?.length) console.log(`  FORBIDDEN-task: ${JSON.stringify(exp.forbiddenTaskKeys)}`);
  if (exp.summaryMust?.length) console.log(`  summaryMust: ${exp.summaryMust.length}`);
  console.log(`  A: ${a ? tasks.length + " задач" : "нет записи"}`);
  if (a) {
    for (const t of tasks) {
      console.log(`  A→ ${t.assignee ?? "null"} «${truncA(t.title)}» dl=${truncA(t.deadline)}${t.requirements?.length ? ` reqs:${t.requirements.length}` : ""}`);
    }
  }
  if (errs) {
    const errKeys = ["lostTasks", "lostConditions", "lostDeps", "assigneeErrors", "deadlineErrors", "hallucinated", "duplicates", "splitParts", "truncationByFinishReason"] as const;
    const flat: string[] = [];
    for (const k of errKeys) {
      const v = (errs as Record<string, unknown>)[k];
      const cnt = typeof v === "number" ? v : Array.isArray(v) ? v.length : 0;
      if (cnt) flat.push(`${k}=${cnt}`);
    }
    console.log(`  ERR A: ${flat.length ? flat.join(", ") : "чисто"}`);
  }
}
