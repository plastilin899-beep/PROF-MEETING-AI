/**
 * R5.10 — пересчёт машинных метрик на обновлённых эталонах (решения владельца
 * от 19.12.2026: K4 оба варианта, смягчение ключей K6/K7/L3/K4-dl; L8/L9/L10/K2 подтверждены).
 * Бесплатно, без LLM-вызовов.
 */
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { FIXTURES, FIXTURES_K, FIXTURES_L } from "./ab-fixtures";
import { evaluateMeeting, type MeetingVerdict, type RecordAlike } from "./ab-evaluate";

const ROOT = "docs/llm-research";
const ALL = [...FIXTURES, ...FIXTURES_K, ...FIXTURES_L];
type Task = { title?: string; description?: string; deadline?: string | null; assignee?: string | null; requirements?: string[] };

const errCount = (v: MeetingVerdict): number =>
  v.lostTasks + v.lostConditions.length + v.lostDeps.length + v.assigneeErrors.length +
  v.deadlineErrors.length + v.hallucinated.length + v.duplicates.length + v.splitParts.length;

const errKeys = (v: MeetingVerdict): string => {
  const parts = [
    v.lostTasks ? `lostTasks=${v.lostTasks}` : "",
    v.lostConditions.length ? `lostCond=${v.lostConditions.length}` : "",
    v.lostDeps.length ? `lostDeps=${v.lostDeps.length}` : "",
    v.assigneeErrors.length ? `asg=${v.assigneeErrors.length}` : "",
    v.deadlineErrors.length ? `dl=${v.deadlineErrors.length}` : "",
    v.hallucinated.length ? `hall=${v.hallucinated.length}` : "",
    v.duplicates.length ? `dup=${v.duplicates.length}` : "",
    v.splitParts.length ? `split=${v.splitParts.length}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(",") : "чисто";
};

const evalTasks = (exp: { n: string }, tasks: Task[]): MeetingVerdict =>
  evaluateMeeting(exp as never, {
    ok: true, attempts: 1, latencyMs: 0, promptTokens: 0, completionTokens: 0,
    costRub: 0, finishReasons: [], result: { summary: "", tasks: tasks as never },
  } as unknown as RecordAlike);

const readJson = (p: string): unknown => JSON.parse(readFileSync(p, "utf8"));

// A baseResult (23) → result финал (R56A) → AB_A → a-fill
function loadA(final: boolean): Map<string, Task[]> {
  const byN = new Map<string, Task[]>();
  const put = (n: string, tasks: Task[] | null | undefined): void => {
    if (tasks && !byN.has(n)) byN.set(n, tasks);
  };
  const r56dir = join(ROOT, "r56-results/R56A");
  for (const f of readdirSync(r56dir).filter((x) => /^(\d+|[HKL]\d+)\.json$/.test(x))) {
    const rec = readJson(join(r56dir, f)) as { n?: string; ok?: boolean; baseResult?: { tasks?: Task[] }; result?: { tasks?: Task[] } };
    const n = rec.n ?? f.replace(".json", "");
    if (final && rec.result) put(n, rec.result.tasks);
    if (!final && rec.ok && rec.baseResult) put(n, rec.baseResult.tasks);
  }
  const abA = "ab-results/A";
  for (const f of existsSync(abA) ? readdirSync(abA).filter((x) => /^(\d+|[HKL]\d+)\.json$/.test(x)) : []) {
    const rec = readJson(join(abA, f)) as { n?: string; ok?: boolean; result?: { tasks?: Task[] } };
    put(rec.n ?? f.replace(".json", ""), rec.ok !== false && rec.result ? rec.result.tasks : null);
  }
  const fillDir = join(ROOT, "r58-results/a-fill");
  for (const f of readdirSync(fillDir).filter((x) => /^([HKL]\d+)\.json$/.test(x))) {
    const rec = readJson(join(fillDir, f)) as { n?: string; ok?: boolean; result?: { tasks?: Task[] } };
    if (rec.ok && rec.result) put(rec.n ?? f.replace(".json", ""), rec.result.tasks);
  }
  return byN;
}

interface HybridRec { n: string; ok: boolean; final?: { tasks?: Task[] } }

const dsDir = join(ROOT, "r58-results/hybrid");
const snDir = join(ROOT, "r59-results/hybrid-sonnet");

function aggregate(src: Map<string, Task[]>, label: string, only?: Set<string>): void {
  let total = 0, clean = 0;
  const detail: string[] = [];
  for (const exp of ALL) {
    if (only && !only.has(exp.n)) continue;
    const tasks = src.get(exp.n);
    if (!tasks) continue;
    const v = evalTasks(exp, tasks);
    const e = errCount(v);
    total += e;
    if (!e) clean++;
    else detail.push(`${exp.n}[${errKeys(v)}]`);
  }
  console.log(`${label}: ошибок ${total}, чистых ${clean} — ${detail.join(" | ") || "—"}`);
}

const aBase = loadA(false);
const aFinal = loadA(true);
const ds = new Map<string, Task[]>(readdirSync(dsDir).filter((f) => f.endsWith(".json")).map((f) => {
  const rec = readJson(join(dsDir, f)) as HybridRec;
  return [rec.n, rec.ok ? rec.final?.tasks ?? [] : null] as [string, Task[] | null];
}).filter(([, t]) => t !== null) as [string, Task[]][]);
const snOnly = new Set(["K4", "4", "L7", "K2"]);
const sn = new Map<string, Task[]>(readdirSync(snDir).filter((f) => f.endsWith(".json")).map((f) => {
  const rec = readJson(join(snDir, f)) as HybridRec;
  return [rec.n, rec.ok ? rec.final?.tasks ?? [] : null] as [string, Task[] | null];
}).filter(([, t]) => t !== null) as [string, Task[]][]);

console.log("=== Пересчёт на обновлённых эталонах (решения владельца R5.10) ===");
aggregate(aBase, "A baseResult (38)");
aggregate(aFinal, "A финальный  (38)");
aggregate(ds, "DS-гибрид     (38)");
aggregate(sn, "SN-гибрид     (4)");

// per-meeting diff для ключевых встреч
console.log("\n=== Детали K4 на новых эталонах ===");
const k4exp = ALL.find((e) => e.n === "K4")!;
for (const [label, src] of [["A", aFinal], ["DS", ds], ["SN", sn]] as const) {
  const tasks = src.get("K4");
  if (!tasks) continue;
  const v = evalTasks(k4exp, tasks);
  console.log(`${label} K4: ${errKeys(v)} (задач ${tasks.length})`);
}
