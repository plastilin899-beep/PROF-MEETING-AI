/**
 * R5.8 HYBRID ARCHITECTURE — runner эксперимента.
 *
 * Режимы:
 *  --detect    (0 ₽, этап 0б) детекторы на замороженных результатах A:
 *              флаги, детерминированный fix R5.5, сводка по классам и FP.
 *  --fill-a    (платно, этап 1) добор базовой линии A на встречах без
 *              замороженных записей (K6–K10, L1–L10), ledger-страж.
 *  --arbitrate (платно, этап 1) арбитраж флагов (LLM-вызовы) + patch;
 *              прогон на всех результатах A (замороженные + добор).
 *  --repeat    (платно, этап 1) повторный независимый арбитраж тех же
 *              флагов для метрики стабильности.
 *
 * Бюджет: ledger-first (lib/budget-guard) — append-only r58-results/
 * ledger.jsonl, строка на каждую попытку (START/END), FORFEIT закрывает
 * незавершённые попытки прошлых процессов; страж резервирует
 * (полётные + 1) × оценка перед каждым вызовом.
 *
 * Результаты A не перегенерируются: гибрид — детекторы (0 ₽) + точечный
 * арбитраж (только flagged-поля) + patch с аудит-следом.
 */
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { z } from "zod";

import { llmMeetingResultSchema, normalizeModelResult } from "../lib/schemas";
import { validateMeetingResult } from "../lib/validate";
import { SYSTEM_PROMPT } from "../lib/prompt";
import {
  ARBITER_PROMPT,
  applyVerdicts,
  arbiterUserMessage,
  detectFlags,
  normalizeArbiterVerdict,
  type ArbiterRequest,
  type ArbiterVerdict,
  type HybridFlag,
  type HybridResult,
  type HybridTask,
} from "../lib/hybrid";
import type { Obligation } from "../lib/extract";
import { checkBudget, forfeitUnfinished, parseLedger, type LedgerRow } from "../lib/budget-guard";

const ROOT = path.resolve(import.meta.dirname, "..");
const API_URL = "https://routerai.ru/api/v1/chat/completions";
const MODEL = "deepseek/deepseek-v4.1-flash-1214";
const PRICE_RUB: [number, number] = [5.31, 33.35];
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 3;
const MAX_FLAGS_PER_MEETING = 6;
const OUT = path.join(ROOT, "docs", "llm-research", "r58-results");
const LEDGER = path.join(OUT, "ledger.jsonl");
const R56 = path.join(ROOT, "docs", "llm-research", "r56-results");
const AB_A = path.join(ROOT, "docs", "llm-research", "ab-results", "A");

type JsonObject = { [key: string]: unknown };

function makeStrict(schema: JsonObject): JsonObject {
  const out: JsonObject = { ...schema };
  if (out.type === "object") {
    out.additionalProperties = false;
    const props = out.properties;
    if (props && typeof props === "object" && !Array.isArray(props)) {
      const next: JsonObject = {};
      for (const [key, value] of Object.entries(props)) {
        next[key] = value && typeof value === "object" ? makeStrict(value as JsonObject) : value;
      }
      out.properties = next;
    }
  }
  if (Array.isArray(out.items)) {
    out.items = out.items.map((v) => (v && typeof v === "object" ? makeStrict(v as JsonObject) : v));
  } else if (out.items && typeof out.items === "object") {
    out.items = makeStrict(out.items as JsonObject);
  }
  for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"] as const) {
    if (Array.isArray(out[key])) {
      out[key] = (out[key] as unknown[]).map((v) => (v && typeof v === "object" ? makeStrict(v as JsonObject) : v));
    }
  }
  return out;
}

const ARBITER_SCHEMA = makeStrict(
  z.toJSONSchema(
    z.object({
      resolution: z.enum(["apply", "reject", "none"]),
      mergeIntoTitle: z.string().max(200),
      deadline: z.string().max(90),
      requirement: z.string().max(200),
      assignee: z.string().max(60),
      quote: z.string().max(200),
      reason: z.string().max(250),
    }),
  ) as JsonObject,
);

/* --- Корпус и замороженные результаты A -------------------------------- */

function parseCorpus(): Map<string, string> {
  const byN = new Map<string, string>();
  const files = [
    path.join(ROOT, "docs", "llm-research", "CORPUS.md"),
    path.join(ROOT, "docs", "llm-research", "CORPUS-K.md"),
    path.join(ROOT, "docs", "llm-research", "CORPUS-L.md"),
  ];
  const re = /^## (?:Встреча (\d+)|([HKL]\d+)) — /gm;
  for (const f of files) {
    const raw = readFileSync(f, "utf8");
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      const n = m[1] ?? m[2];
      const start = m.index + m[0].length;
      const next = raw.indexOf("\n## ", start);
      let body = raw.slice(start, next === -1 ? raw.length : next);
      body = body.replace(/^[\s\S]*?Проверяет:[^\n]*\n/, "");
      const exp = body.indexOf("**Ожидание");
      if (exp !== -1) body = body.slice(0, exp);
      byN.set(n, body.trim());
    }
  }
  return byN;
}

function toTask(t: Record<string, unknown>): HybridTask {
  return {
    title: String(t.title ?? ""),
    description: String(t.description ?? ""),
    requirements: Array.isArray(t.requirements) ? (t.requirements as string[]) : [],
    assignee: (t.assignee as string | null) ?? null,
    deadline: (t.deadline as string | null) ?? null,
  };
}

/** Замороженные результаты A: приоритет R56A baseResult, затем ab-results/A. */
function loadFrozenA(): Map<string, HybridResult> {
  const byN = new Map<string, HybridResult>();
  const put = (nRaw: unknown, tasks: unknown, summary?: unknown): void => {
    const n = String(nRaw);
    if (byN.has(n) || !Array.isArray(tasks)) return;
    byN.set(n, {
      summary: typeof summary === "string" ? summary : "",
      tasks: (tasks as Array<Record<string, unknown>>).map(toTask),
    });
  };
  const r56dir = path.join(R56, "R56A");
  if (existsSync(r56dir)) {
    for (const f of readdirSync(r56dir).filter((x) => /^(\d+|[HKL]\d+)\.json$/.test(x))) {
      const rec = JSON.parse(readFileSync(path.join(r56dir, f), "utf8")) as {
        n: string; ok?: boolean; baseResult?: { summary?: string; tasks?: unknown } | null;
      };
      if (rec.ok !== false && rec.baseResult) put(rec.n, rec.baseResult.tasks, rec.baseResult.summary);
    }
  }
  if (existsSync(AB_A)) {
    for (const f of readdirSync(AB_A).filter((x) => /^(\d+|[HKL]\d+)\.json$/.test(x))) {
      const rec = JSON.parse(readFileSync(path.join(AB_A, f), "utf8")) as {
        n: string; ok?: boolean; result?: { summary?: string; tasks?: unknown } | null;
      };
      if (rec.ok !== false && rec.result) put(rec.n, rec.result.tasks, rec.result.summary);
    }
  }
  return byN;
}

/** Замороженные обязательства R5.6 v2 (второе мнение для coverage, 0 ₽). */
function loadObligations(): Map<string, Obligation[]> {
  const byN = new Map<string, Obligation[]>();
  const dir = path.join(R56, "extracted");
  if (!existsSync(dir)) return byN;
  for (const f of readdirSync(dir).filter((x) => /^(\d+|[HKL]\d+)\.json$/.test(x))) {
    const rec = JSON.parse(readFileSync(path.join(dir, f), "utf8")) as {
      n?: string; ok?: boolean; obligations?: Obligation[];
    };
    if (rec.ok !== false && Array.isArray(rec.obligations)) {
      byN.set(rec.n ?? f.replace(".json", ""), rec.obligations);
    }
  }
  return byN;
}

/** Встречи без замороженного A (для добора базовой линии). */
function missingA(corpus: Map<string, string>, frozen: Map<string, HybridResult>): string[] {
  const nums: string[] = [];
  for (let i = 1; i <= 10; i += 1) nums.push(`K${i}`);
  for (let i = 1; i <= 10; i += 1) nums.push(`L${i}`);
  return nums.filter((n) => corpus.has(n) && !frozen.has(n));
}

/* --- Слой R5.5: валидатор + детерминированный fix LOST_DEADLINE -------- */

interface ValidatorIssueView {
  code: string;
  taskIndex: number | null;
  message: string;
  fix?: { taskIndex: number; deadline: string };
}

/** Детерминированный fix R5.5 применяется слоем продукта (не арбитром). */
function applyValidatorLayer(result: HybridResult, transcript: string): {
  issues: ValidatorIssueView[];
  fixed: HybridResult;
  fixApplied: Array<{ taskIndex: number; deadline: string }>;
} {
  const report = validateMeetingResult(transcript, { summary: result.summary, tasks: result.tasks });
  const issues: ValidatorIssueView[] = report.issues.map((i) => ({
    code: i.code,
    taskIndex: i.taskIndex,
    message: i.message,
    fix: i.fix,
  }));
  const tasks = result.tasks.map((t) => ({ ...t, requirements: [...t.requirements] }));
  const fixApplied: Array<{ taskIndex: number; deadline: string }> = [];
  for (const issue of issues) {
    if (issue.code === "LOST_DEADLINE" && issue.fix) {
      const t = tasks[issue.fix.taskIndex];
      if (t && !t.deadline) {
        t.deadline = issue.fix.deadline;
        fixApplied.push({ taskIndex: issue.fix.taskIndex, deadline: issue.fix.deadline });
      }
    }
  }
  return { issues, fixed: { summary: result.summary, tasks }, fixApplied };
}

/* --- Ledger и платные вызовы (ledger-first страж) ----------------------- */

class FatalError extends Error {}

function getApiKey(): string {
  const fromEnv = process.env.ROUTERAI_API_KEY;
  if (fromEnv) return fromEnv;
  return execFileSync("security", ["find-generic-password", "-s", "prof/routerai", "-w"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

function appendLedger(row: LedgerRow): void {
  mkdirSync(OUT, { recursive: true });
  appendFileSync(LEDGER, JSON.stringify(row) + "\n");
}

function loadLedger(): LedgerRow[] {
  if (!existsSync(LEDGER)) return [];
  return readFileSync(LEDGER, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as LedgerRow);
}

let totalCost = 0;
let inflight = 0;
const OBSERVED: Record<string, [number, number]> = {};
const ESTIMATE: Record<string, [number, number]> = {
  base: [2334, 1318],
  arbitrate: [3000, 400],
};

function costOf(pt: number, ct: number): number {
  return (pt / 1e6) * PRICE_RUB[0] + (ct / 1e6) * PRICE_RUB[1];
}

interface AttemptRecord {
  attempt: number;
  ok: boolean;
  error?: string;
  promptTokens?: number;
  completionTokens?: number;
  costRub: number;
  costEstimated: boolean;
}

/**
 * Одна попытка: страж → START → запрос → END. Аварийное прерывание процесса
 * оставляет START без END — следующий запуск закрывает его как FORFEIT
 * (консервативная оценка), см. recoverLedger. Сетевая ошибка/таймаут после
 * отправки запроса тарифицируется консервативно оценкой (токены могли
 * быть сгенерированы на стороне провайдера).
 */
async function callOnce(
  apiKey: string,
  meeting: string,
  op: string,
  attempt: number,
  budget: number,
  system: string,
  user: string,
  schemaName: string,
  schema: JsonObject,
  maxTokens: number,
): Promise<{ ok: boolean; content?: string; attempt: AttemptRecord }> {
  const est = OBSERVED[op] ?? ESTIMATE[op] ?? [2000, 500];
  const decision = checkBudget(totalCost, {
    budgetRub: budget,
    estimateNextRub: costOf(est[0], est[1]),
    inflightLocal: inflight,
  });
  if (!decision.ok) throw new FatalError(decision.reason);

  const ledgerId = randomUUID();
  inflight += 1;
  appendLedger({ ts: Date.now(), id: ledgerId, meeting, op, attempt, phase: "START" });
  try {
    const response = await fetch(API_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: maxTokens,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        response_format: { type: "json_schema", json_schema: { name: schemaName, strict: true, schema } },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      const status = response.status;
      // Запрос отклонён до генерации — биллинга нет.
      appendLedger({ ts: Date.now(), id: ledgerId, meeting, op, attempt, phase: "END", costRub: 0, error: `HTTP ${status}` });
      if (status === 400 || status === 401 || status === 403 || status === 404) {
        throw new FatalError(`HTTP ${status}: ${(await response.text()).slice(0, 200)}`);
      }
      return { ok: false, attempt: { attempt, ok: false, error: `HTTP ${status}`, costRub: 0, costEstimated: false } };
    }
    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string | null } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const content = payload.choices?.[0]?.message?.content;
    const pt = payload.usage?.prompt_tokens;
    const ct = payload.usage?.completion_tokens;
    let cost: number;
    let estimated: boolean;
    if (typeof pt === "number" && typeof ct === "number") {
      cost = costOf(pt, ct);
      estimated = false;
      const prev = OBSERVED[op] ?? est;
      OBSERVED[op] = [Math.round(prev[0] * 0.6 + pt * 0.4), Math.round(prev[1] * 0.6 + ct * 0.4)];
    } else {
      cost = costOf(est[0], est[1]);
      estimated = true;
    }
    totalCost += cost;
    appendLedger({
      ts: Date.now(), id: ledgerId, meeting, op, attempt, phase: "END",
      promptTokens: typeof pt === "number" ? pt : undefined,
      completionTokens: typeof ct === "number" ? ct : undefined,
      costRub: cost, estimated,
      error: typeof content === "string" && content.trim() !== "" ? undefined : "empty content",
    });
    if (typeof content !== "string" || content.trim() === "") {
      return { ok: false, attempt: { attempt, ok: false, error: "empty content", costRub: cost, costEstimated: estimated } };
    }
    return {
      ok: true, content,
      attempt: { attempt, ok: true, promptTokens: pt, completionTokens: ct, costRub: cost, costEstimated: estimated },
    };
  } catch (e) {
    if (e instanceof FatalError) throw e;
    // Таймаут/сетевой сбой после отправки: консервативная оценка стоимости.
    const msg = String(e).slice(0, 120);
    const cost = costOf(est[0], est[1]);
    totalCost += cost;
    appendLedger({ ts: Date.now(), id: ledgerId, meeting, op, attempt, phase: "END", costRub: cost, estimated: true, error: msg });
    return { ok: false, attempt: { attempt, ok: false, error: msg, costRub: cost, costEstimated: true } };
  } finally {
    inflight -= 1;
  }
}

/** Вызов с ретраями: все попытки в ledger и в бюджете. */
async function callWithRetry(
  apiKey: string,
  meeting: string,
  op: string,
  budget: number,
  system: string,
  user: string,
  schemaName: string,
  schema: JsonObject,
  maxTokens: number,
  parse: (content: string) => { ok: true; data: unknown } | { ok: false; error: string },
): Promise<{ data: unknown; attempts: AttemptRecord[] }> {
  const attempts: AttemptRecord[] = [];
  let lastError: string | null = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const res = await callOnce(apiKey, meeting, op, attempt, budget, system, user, schemaName, schema, maxTokens);
    attempts.push(res.attempt);
    if (!res.ok) {
      lastError = res.attempt.error ?? "unknown";
      continue;
    }
    let parsed: { ok: true; data: unknown } | { ok: false; error: string };
    try {
      parsed = parse(res.content!);
    } catch (e) {
      parsed = { ok: false, error: `parse: ${String(e).slice(0, 120)}` };
    }
    if (!parsed.ok) {
      lastError = parsed.error;
      continue;
    }
    return { data: parsed.data, attempts };
  }
  throw new Error(`Операция ${op} не удалась после ${MAX_ATTEMPTS} попыток: ${lastError}`);
}

/** Корректировка после аварийного перезапуска: FORFEIT за незакрытые START. */
function recoverLedger(): void {
  const rows = loadLedger();
  const forfeit = forfeitUnfinished(rows);
  for (const f of forfeit) {
    appendLedger(f);
  }
  if (forfeit.length > 0) {
    console.log(`Аварийный перезапуск: закрыто FORFEIT ${forfeit.length} попыток на ${(forfeit.length * 0.06).toFixed(2)} ₽ (оценка)`);
  }
  const st = parseLedger(loadLedger());
  totalCost += st.totalCost;
  if (totalCost > 0) console.log(`Ledger: учтено ${totalCost.toFixed(4)} ₽ прошлых запусков`);
}

/* --- Режим --detect (0 ₽) ---------------------------------------------- */

interface DetectRecord {
  n: string;
  validatorIssues: Array<{ code: string; taskIndex: number | null; message: string; fixApplied: boolean }>;
  flags: HybridFlag[];
  fixApplied: Array<{ taskIndex: number; deadline: string }>;
  flagCounts: Record<string, number>;
}

function detectMode(): void {
  const corpus = parseCorpus();
  const frozen = loadFrozenA();
  const obligationsByN = loadObligations();
  const outDir = path.join(OUT, "flags");
  mkdirSync(outDir, { recursive: true });

  const counts: Record<string, number> = {};
  const byMeeting: string[] = [];
  let meetings = 0;
  let totalFlags = 0;
  let fixTotal = 0;

  for (const n of [...frozen.keys()].sort()) {
    const transcript = corpus.get(n);
    if (!transcript) continue;
    meetings += 1;
    const resultA = frozen.get(n)!;

    const { issues, fixed, fixApplied } = applyValidatorLayer(resultA, transcript);
    fixTotal += fixApplied.length;

    const flags = detectFlags(fixed, transcript, obligationsByN.get(n) ?? []);
    for (const f of flags) counts[f.kind] = (counts[f.kind] ?? 0) + 1;
    totalFlags += flags.length;
    if (flags.length > 0 || fixApplied.length > 0) {
      byMeeting.push(`${n}: fix ${fixApplied.length}, флаги ${flags.map((f) => f.kind).join(", ") || "—"}`);
    }

    const fixedIdx = new Set(fixApplied.map((f) => f.taskIndex));
    const rec: DetectRecord = {
      n,
      validatorIssues: issues.map((i) => ({
        code: i.code,
        taskIndex: i.taskIndex,
        message: i.message,
        fixApplied: i.code === "LOST_DEADLINE" && i.fix !== undefined && fixedIdx.has(i.fix.taskIndex),
      })),
      flags,
      fixApplied,
      flagCounts: flags.reduce<Record<string, number>>((acc, f) => ({ ...acc, [f.kind]: (acc[f.kind] ?? 0) + 1 }), {}),
    };
    writeFileSync(path.join(outDir, `${n}.json`), JSON.stringify(rec, null, 1));
  }

  console.log(`\n=== --detect: встреч ${meetings}, флагов ${totalFlags}, детерминированных fix R5.5: ${fixTotal}`);
  console.log(`Флаги по видам: ${JSON.stringify(counts)}`);
  if (byMeeting.length > 0) console.log(byMeeting.join("\n"));
  console.log(`\nСохранено: ${outDir}/<n>.json`);
}

/* --- Режим --fill-a (платно): добор базовой линии A --------------------- */

async function fillAMode(budget: number): Promise<void> {
  recoverLedger();
  const apiKey = getApiKey();
  const corpus = parseCorpus();
  const frozen = loadFrozenA();
  const outDir = path.join(OUT, "a-fill");
  mkdirSync(outDir, { recursive: true });
  const todo = missingA(corpus, frozen).filter((n) => {
    const p = path.join(outDir, `${n}.json`);
    return !existsSync(p) || !(JSON.parse(readFileSync(p, "utf8")) as { ok?: boolean }).ok;
  });
  console.log(`Добор A: встреч к заполнению ${todo.length} (страж ${budget} ₽)`);
  const schema = makeStrict(z.toJSONSchema(llmMeetingResultSchema) as JsonObject);
  for (const n of todo) {
    const transcript = corpus.get(n)!;
    try {
      const { data, attempts } = await callWithRetry(
        apiKey, n, "base", budget,
        SYSTEM_PROMPT,
        `<transcript>\n${transcript}\n</transcript>`,
        "meeting_result", schema, 3600,
        (content) => {
          const parsed = llmMeetingResultSchema.safeParse(JSON.parse(content));
          if (!parsed.success) return { ok: false as const, error: `schema: ${parsed.error.issues[0]?.path.join(".") ?? "?"}` };
          const normalized = normalizeModelResult(parsed.data);
          return normalized.success
            ? { ok: true as const, data: normalized.data }
            : { ok: false as const, error: "normalize fail" };
        },
      );
      writeFileSync(path.join(outDir, `${n}.json`), JSON.stringify({ n, ok: true, result: data, attempts }, null, 1));
      console.log(`${n}: ok, задач ${(data as { tasks?: unknown[] }).tasks?.length ?? "?"}, всего ${totalCost.toFixed(4)} ₽`);
    } catch (e) {
      if (e instanceof FatalError) {
        console.log(`Страж: ${e.message} — остановка на ${n}`);
        break;
      }
      writeFileSync(path.join(outDir, `${n}.json`), JSON.stringify({ n, ok: false, error: String(e).slice(0, 200) }, null, 1));
      console.log(`${n}: ошибка — ${String(e).slice(0, 120)}`);
    }
  }
  console.log(`\nДобор A завершён, суммарные расходы ${totalCost.toFixed(4)} ₽`);
}

/* --- Арбитраж (платно) -------------------------------------------------- */

interface HybridRecord {
  n: string;
  ok: boolean;
  error?: string;
  flags: HybridFlag[];
  pairs: Array<{ flag: HybridFlag; verdict: ArbiterVerdict }>;
  traces: unknown[];
  unresolvedFlags: string[];
  applied: number;
  rejected: number;
  final: HybridResult;
  attemptSummary: { total: number; retries: number; costRub: number };
}

function loadAllA(): Map<string, HybridResult> {
  const all = loadFrozenA();
  const fillDir = path.join(OUT, "a-fill");
  if (existsSync(fillDir)) {
    for (const f of readdirSync(fillDir).filter((x) => /^([HKL]\d+)\.json$/.test(x))) {
      const rec = JSON.parse(readFileSync(path.join(fillDir, f), "utf8")) as {
        n: string; ok?: boolean; result?: { summary?: string; tasks?: Array<Record<string, unknown>> } | null;
      };
      if (rec.ok && rec.result) {
        all.set(String(rec.n), {
          summary: rec.result.summary ?? "",
          tasks: (rec.result.tasks ?? []).map(toTask),
        });
      }
    }
  }
  return all;
}

function proposalText(flag: HybridFlag): string {
  switch (flag.proposal.type) {
    case "deadline-to-requirement":
      return "Поле deadline содержит условие, а не срок: перенести его в requirements, deadline обнулить.";
    case "merge":
      return flag.kind === "split-candidate"
        ? "Задача — под-действие другого поручения: слить её в родительскую задачу (укажи mergeIntoTitle — дословный заголовок родителя из списка)."
        : "Задача — дубликат другой задачи: слить (укажи mergeIntoTitle — дословный заголовок задачи, которую оставить).";
    case "task-remove":
      return "Задача не является поручением (событие / уже сделанное / отменённое): удали её (resolution apply) ИЛИ подтверди, что это корректное поручение (reject).";
    case "task-add":
      return `Добавить потерянное поручение отдельной задачей: «${flag.proposal.task.title}» (resolution reject, если оно уже покрыто существующей задачей).`;
    case "deadline-set":
      return `В задаче потерян срок. Укажи deadline дословно из транскрипта, если он там есть (префикс: «${flag.proposal.deadline}»).`;
    case "assignee-set":
      return `В задаче потерян исполнитель. Укажи assignee дословно из транскрипта (префикс: «${flag.proposal.assignee}»).`;
    case "requirement-add":
      return `В задаче потеряно условие/требование: «${flag.proposal.requirement}». Подтверди добавление дословным фрагментом (requirement).`;
  }
}

async function arbitrateMode(budget: number, tag: "hybrid" | "hybrid-repeat"): Promise<void> {
  recoverLedger();
  const corpus = parseCorpus();
  const all = loadAllA();
  const obligationsByN = loadObligations();
  const outDir = path.join(OUT, tag);
  mkdirSync(outDir, { recursive: true });
  const apiKey = getApiKey();

  let meetings = 0;
  let appliedTotal = 0;
  let rejectedTotal = 0;
  let unresolvedTotal = 0;
  let attemptCount = 0;
  let retryCount = 0;

  for (const [n, resultA] of [...all.entries()].sort()) {
    const outPath = path.join(outDir, `${n}.json`);
    if (existsSync(outPath) && (JSON.parse(readFileSync(outPath, "utf8")) as { ok?: boolean }).ok) continue;
    const transcript = corpus.get(n);
    if (!transcript) continue;
    meetings += 1;

    const { fixApplied, fixed } = applyValidatorLayer(resultA, transcript);
    const flags = detectFlags(fixed, transcript, obligationsByN.get(n) ?? []);

    const pairs: Array<{ flag: HybridFlag; verdict: ArbiterVerdict }> = [];
    const attemptsAll: AttemptRecord[] = [];
    let failed = false;
    try {
      for (const flag of flags.slice(0, MAX_FLAGS_PER_MEETING)) {
        const req: ArbiterRequest = {
          flagId: flag.flagId,
          taskTitles: fixed.tasks.map((t) => t.title),
          taskIndex: flag.taskIndex,
          proposalText: proposalText(flag),
          evidence: flag.evidence,
        };
        const { data, attempts } = await callWithRetry(
          apiKey, n, "arbitrate", budget,
          ARBITER_PROMPT, arbiterUserMessage(transcript, fixed.tasks, req),
          "r58_arbiter", ARBITER_SCHEMA, 1500,
          (content) => {
            const parsed = z.object({
              resolution: z.string(),
              mergeIntoTitle: z.string().optional(),
              deadline: z.string().optional(),
              requirement: z.string().optional(),
              assignee: z.string().optional(),
              quote: z.string().optional(),
              reason: z.string().optional(),
            }).safeParse(JSON.parse(content));
            if (!parsed.success) return { ok: false as const, error: "arbiter schema" };
            return { ok: true as const, data: normalizeArbiterVerdict(parsed.data) };
          },
        );
        attemptsAll.push(...attempts);
        pairs.push({ flag, verdict: data as ArbiterVerdict });
      }
    } catch (e) {
      if (e instanceof FatalError) {
        console.log(`Страж: ${e.message} — остановка на ${n}`);
        break;
      }
      writeFileSync(outPath, JSON.stringify({ n, ok: false, error: String(e).slice(0, 200) }, null, 1));
      console.log(`${n}: ошибка арбитража — ${String(e).slice(0, 120)}`);
      failed = true;
    }
    if (failed) continue;

    const outcome = applyVerdicts(fixed, pairs, transcript);
    attemptCount += attemptsAll.length;
    retryCount += attemptsAll.filter((a) => a.attempt > 1).length;
    appliedTotal += outcome.applied;
    rejectedTotal += outcome.rejected;
    unresolvedTotal += outcome.unresolvedFlags.length;

    const rec: HybridRecord = {
      n,
      ok: true,
      flags,
      pairs,
      traces: outcome.traces,
      unresolvedFlags: outcome.unresolvedFlags,
      applied: outcome.applied,
      rejected: outcome.rejected,
      final: outcome.result,
      attemptSummary: {
        total: attemptsAll.length,
        retries: attemptsAll.filter((a) => a.attempt > 1).length,
        costRub: attemptsAll.reduce((s, a) => s + a.costRub, 0),
      },
    };
    writeFileSync(outPath, JSON.stringify(rec, null, 1));
    console.log(
      `${n}: флагов ${flags.length} (fix R5.5 ${fixApplied.length}), apply ${outcome.applied}, reject ${outcome.rejected}, unresolved ${outcome.unresolvedFlags.length}, задач ${outcome.result.tasks.length}`,
    );
  }

  console.log(`\n=== ${tag}: встреч ${meetings}, apply ${appliedTotal}, reject ${rejectedTotal}, unresolved ${unresolvedTotal}, попыток ${attemptCount} (ретраев ${retryCount}), расходы ${totalCost.toFixed(4)} ₽`);
}

/* --- main --------------------------------------------------------------- */

async function main() {
  const argv = process.argv.slice(2);
  const budget = Number(argv.find((a) => a.startsWith("--budget="))?.slice("--budget=".length) ?? "4");

  if (argv.includes("--detect")) {
    detectMode();
    return;
  }
  if (argv.includes("--fill-a")) {
    await fillAMode(budget);
    return;
  }
  if (argv.includes("--arbitrate")) {
    await arbitrateMode(budget, "hybrid");
    return;
  }
  if (argv.includes("--repeat")) {
    await arbitrateMode(budget, "hybrid-repeat");
    return;
  }
  console.log("Режимы: --detect | --fill-a | --arbitrate | --repeat [--budget=4]");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
