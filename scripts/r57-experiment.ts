/**
 * R5.7 TASK DECOMPOSITION — экспериментальный прогон (декомпозиция на
 * шесть LLM-операций + конфликт-верификация + детерминированная сборка).
 *
 * Требования владельца, зашитые здесь:
 *  - максимум параллелизма: шесть операций одной встречи выполняются
 *    одновременно (Promise.allSettled), встречи — последовательно;
 *  - статус partial (сбой операции после ретраев) не считается успешным
 *    полным анализом — фиксируется в записи и в метриках;
 *  - бюджет учитывает стоимость ВСЕХ запросов и ретраев; при недоступности
 *    usage стоимость оценивается по фактическим токенам той же операции
 *    в этом прогоне и помечается estimated;
 *  - страж бюджета проверяется перед каждым вызовом.
 *
 * Запуск: npx tsx scripts/r57-experiment.ts --run=D1 --budget=7 [--nums=1,2] [--dry]
 * Докачка: успешные встречи пропускаются, budget задаётся с запасом на лежащие.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

import { z } from "zod";

import {
  DECOMPOSE_PROMPTS,
  VERIFY_PROMPT,
  applyVerifyVerdicts,
  attributionPartSchema,
  decomposeUserMessage,
  decisionsPartSchema,
  eventsPartSchema,
  mergeDecomposed,
  metaSchema,
  normalizeAttributions,
  normalizeDecisions,
  normalizeEvents,
  normalizeMeta,
  normalizeSummary,
  normalizeTasks,
  normalizeVerdict,
  summarySchema,
  tasksPartSchema,
  verifySchema,
  verifyUserMessage,
  type DecomposeParts,
  type MergeOutcome,
  type VerifyRequest,
  type VerifyVerdict,
} from "../lib/decompose";
import { validateMeetingResult } from "../lib/validate";

const ROOT = path.resolve(import.meta.dirname, "..");
const API_URL = "https://routerai.ru/api/v1/chat/completions";
const MODEL = "deepseek/deepseek-v4.1-flash-1214";
const PRICE_RUB: [number, number] = [5.31, 33.35];
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 3;

type JsonObject = { [key: string]: unknown };

/* --- strict json schema (та же логика, что lib/llm.ts) --- */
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
  for (const key of ["$defs", "definitions"] as const) {
    if (out[key] && typeof out[key] === "object" && !Array.isArray(out[key])) {
      out[key] = makeStrict(out[key] as JsonObject);
    }
  }
  return out;
}

const OPS = ["meta", "summary", "tasks", "events", "decisions", "attribution"] as const;
type OpName = (typeof OPS)[number];

const OP_SCHEMAS: Record<OpName, JsonObject> = {
  meta: makeStrict(z.toJSONSchema(metaSchema) as JsonObject),
  summary: makeStrict(z.toJSONSchema(summarySchema) as JsonObject),
  tasks: makeStrict(z.toJSONSchema(tasksPartSchema) as JsonObject),
  events: makeStrict(z.toJSONSchema(eventsPartSchema) as JsonObject),
  decisions: makeStrict(z.toJSONSchema(decisionsPartSchema) as JsonObject),
  attribution: makeStrict(z.toJSONSchema(attributionPartSchema) as JsonObject),
};
const VERIFY_SCHEMA = makeStrict(z.toJSONSchema(verifySchema) as JsonObject);

/**
 * Максимум выходных токенов: широкие (strict не enforcing maxLength).
 * Урок первого куска D1 (12 встреч): reasoning DeepSeek тарифицируется
 * как выходные; потолки 600/1200/3600 резали рассуждение → empty content
 * / invalid JSON → платный ретрай (~20% стоимости). Расширены: verify
 * 600→1500, decisions 1200→2400, summary/events 1600→2400, tasks/
 * attribution 3600→4800, meta 600→800. На содержание ответов не влияет
 * (обрезка ≠ контент); разрыв 1–12 против 13+ зафиксирован для отчёта.
 */
const OP_MAX_TOKENS: Record<OpName, number> = {
  meta: 800,
  summary: 2400,
  tasks: 8000,
  events: 2400,
  decisions: 2400,
  attribution: 8000,
};
const VERIFY_MAX_TOKENS = 1500;

/** Дефолтная оценка токенов (факт R5.6) — для попыток без usage. */
const OP_ESTIMATE: Record<OpName, [number, number]> = {
  meta: [1100, 150],
  summary: [1100, 600],
  tasks: [1160, 2400],
  events: [1100, 400],
  decisions: [1100, 400],
  attribution: [1000, 2000],
};
const VERIFY_ESTIMATE: [number, number] = [1400, 300];

/* --- бюджет и счёт всех попыток --------------------------------------- */

class FatalError extends Error {}

let totalCost = 0;
let estimatedCost = 0;

function costOf(pt: number, ct: number): number {
  return (pt / 1e6) * PRICE_RUB[0] + (ct / 1e6) * PRICE_RUB[1];
}

interface AttemptRecord {
  op: string;
  attempt: number;
  ok: boolean;
  error?: string;
  promptTokens?: number;
  completionTokens?: number;
  costRub: number;
  costEstimated: boolean;
  latencyMs: number;
}

/** Вызов одной операции: ретраи, timeout, счёт каждой попытки. */
async function callOp(
  apiKey: string,
  op: OpName | "verify",
  system: string,
  user: string,
  schemaName: string,
  schema: JsonObject,
  maxTokens: number,
  budget: number,
  parse: (content: string) => { ok: true; data: unknown } | { ok: false; error: string },
  observed: Map<string, [number, number]>,
): Promise<{ data: unknown; attempts: AttemptRecord[]; latencyMs: number }> {
  const attempts: AttemptRecord[] = [];
  const body = {
    model: MODEL,
    max_tokens: maxTokens,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    response_format: {
      type: "json_schema",
      json_schema: { name: schemaName, strict: true, schema },
    },
  };
  let lastError: string | null = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (totalCost >= budget) {
      throw new FatalError(`Бюджет исчерпан: ${totalCost.toFixed(4)} ₽ из ${budget} ₽`);
    }
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let latency = 0;
    try {
      const response = await fetch(API_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      latency = Date.now() - started;
      if (!response.ok) {
        const status = response.status;
        const respBody = (await response.text()).slice(0, 300);
        if (status === 400 || status === 401 || status === 403 || status === 404) {
          attempts.push({ op, attempt, ok: false, error: `HTTP ${status}`, costRub: 0, costEstimated: false, latencyMs: latency });
          throw new FatalError(`HTTP ${status}: ${respBody}`);
        }
        attempts.push({ op, attempt, ok: false, error: `HTTP ${status}`, costRub: 0, costEstimated: false, latencyMs: latency });
        lastError = `HTTP ${status}`;
        continue;
      }
      const payload = (await response.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const content = payload.choices?.[0]?.message?.content;
      if (typeof content !== "string" || content.trim() === "") {
        attempts.push({ op, attempt, ok: false, error: "empty content", costRub: 0, costEstimated: false, latencyMs: latency });
        lastError = "empty content";
        continue;
      }
      let parsed: { ok: true; data: unknown } | { ok: false; error: string };
      try {
        parsed = parse(content);
      } catch (e) {
        parsed = { ok: false, error: `parse: ${String(e).slice(0, 120)}` };
      }
      const pt = payload.usage?.prompt_tokens;
      const ct = payload.usage?.completion_tokens;
      // Стоимость попытки: точная по usage, иначе оценка по наблюдаемым
      // токенам этой операции (требование: учитывать все запросы и ретраи).
      if (typeof pt === "number" && typeof ct === "number") {
        const cost = costOf(pt, ct);
        totalCost += cost;
        attempts.push({ op, attempt, ok: parsed.ok, error: parsed.ok ? undefined : parsed.error, promptTokens: pt, completionTokens: ct, costRub: cost, costEstimated: false, latencyMs: latency });
        const prev = observed.get(op);
        observed.set(op, [Math.round(((prev?.[0] ?? 0) * 0.6 + pt * 0.4)), Math.round((prev?.[1] ?? 0) * 0.6 + ct * 0.4)]);
      } else {
        const est = observed.get(op) ?? (op === "verify" ? VERIFY_ESTIMATE : OP_ESTIMATE[op as OpName]);
        const cost = costOf(est[0], est[1]);
        totalCost += cost;
        estimatedCost += cost;
        attempts.push({ op, attempt, ok: parsed.ok, error: parsed.ok ? undefined : parsed.error, costRub: cost, costEstimated: true, latencyMs: latency });
      }
      if (!parsed.ok) {
        lastError = parsed.error;
        continue;
      }
      return { data: parsed.data, attempts, latencyMs: latency };
    } catch (e) {
      clearTimeout(timer);
      if (e instanceof FatalError) throw e;
      if (e instanceof Error && e.name === "AbortError") {
        attempts.push({ op, attempt, ok: false, error: "timeout", costRub: 0, costEstimated: false, latencyMs: Date.now() - started });
        lastError = "timeout";
        continue;
      }
      // Сетевые сбои и невалидный ответ — тоже ретрай.
      attempts.push({ op, attempt, ok: false, error: String(e).slice(0, 120), costRub: 0, costEstimated: false, latencyMs: Date.now() - started });
      lastError = String(e).slice(0, 120);
      continue;
    } finally {
      clearTimeout(timer);
    }
  }
  // Сброс: попытки оплачены и должны попасть в запись даже при провале.
  const err = new Error(`Операция ${op} не удалась после ${MAX_ATTEMPTS} попыток: ${lastError}`);
  (err as Error & { attempts?: AttemptRecord[] }).attempts = attempts;
  throw err;
}

/* --- корпус ------------------------------------------------------------ */

function parseCorpus(): Map<string, string> {
  const byN = new Map<string, string>();
  const files = [
    path.join(ROOT, "docs", "llm-research", "CORPUS.md"),
    path.join(ROOT, "docs", "llm-research", "CORPUS-K.md"),
    path.join(ROOT, "docs", "llm-research", "CORPUS-L.md"),
  ];
  const re = /^## (?:Встреча (\d+)|([HKL]\d+)) — (.+)$/gm;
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

/** Прогон 2 — приоритет сложных встреч (нумерованные, K, L, затем H). */
function corpusOrder(): string[] {
  const nums: string[] = [];
  for (let i = 1; i <= 15; i += 1) nums.push(String(i));
  for (const p of ["H", "K", "L"]) {
    for (let i = 1; i <= 10; i += 1) nums.push(`${p}${i}`);
  }
  return nums.filter((n) => n !== "H4" && n !== "H5" && n !== "H6" && n !== "H7" && n !== "H8" && n !== "H9" && n !== "H10");
}

function priorityOrder(): string[] {
  const nums: string[] = [];
  for (let i = 1; i <= 15; i += 1) nums.push(String(i));
  for (let i = 1; i <= 10; i += 1) nums.push(`K${i}`);
  for (let i = 1; i <= 10; i += 1) nums.push(`L${i}`);
  for (let i = 1; i <= 3; i += 1) nums.push(`H${i}`);
  return nums;
}

/* --- нормализация ответов операций ------------------------------------- */

function parseOp(op: OpName, content: string): { ok: true; data: unknown } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return { ok: false, error: "invalid JSON" };
  }
  const fail = (msg: string) => ({ ok: false as const, error: msg });
  try {
    switch (op) {
      case "meta": {
        const p = metaSchema.safeParse(raw);
        return p.success ? { ok: true, data: normalizeMeta(p.data) } : fail(`meta schema: ${p.error.issues[0]?.path.join(".") ?? "?"}`);
      }
      case "summary": {
        const p = summarySchema.safeParse(raw);
        return p.success ? { ok: true, data: normalizeSummary(p.data) } : fail(`summary schema: ${p.error.issues[0]?.path.join(".") ?? "?"}`);
      }
      case "tasks": {
        const p = tasksPartSchema.safeParse(raw);
        return p.success ? { ok: true, data: normalizeTasks(p.data) } : fail(`tasks schema: ${p.error.issues[0]?.path.join(".") ?? "?"}`);
      }
      case "events": {
        const p = eventsPartSchema.safeParse(raw);
        return p.success ? { ok: true, data: normalizeEvents(p.data) } : fail(`events schema: ${p.error.issues[0]?.path.join(".") ?? "?"}`);
      }
      case "decisions": {
        const p = decisionsPartSchema.safeParse(raw);
        return p.success ? { ok: true, data: normalizeDecisions(p.data) } : fail(`decisions schema: ${p.error.issues[0]?.path.join(".") ?? "?"}`);
      }
      case "attribution": {
        const p = attributionPartSchema.safeParse(raw);
        return p.success ? { ok: true, data: normalizeAttributions(p.data) } : fail(`attribution schema: ${p.error.issues[0]?.path.join(".") ?? "?"}`);
      }
    }
  } catch (e) {
    return { ok: false, error: `normalize: ${String(e).slice(0, 120)}` };
  }
}

function parseVerify(content: string): { ok: true; data: unknown } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return { ok: false, error: "invalid JSON" };
  }
  const p = verifySchema.safeParse(raw);
  return p.success ? { ok: true, data: p.data } : { ok: false, error: `verify schema: ${p.error.issues[0]?.path.join(".") ?? "?"}` };
}

/* --- main --------------------------------------------------------------- */

interface FinalTaskJson {
  title: string;
  description: string;
  requirements: string[];
  assignee: string | null;
  deadline: string | null;
}

interface RunRecord {
  n: string;
  ok: boolean;
  error?: string;
  isPartial: boolean;
  partial: string[];
  parts: Partial<Record<OpName, unknown>>;
  finalResult: { summary: string; tasks: FinalTaskJson[] } | null;
  conflicts: MergeOutcome["conflicts"];
  unresolved: MergeOutcome["conflicts"];
  excluded: MergeOutcome["excluded"];
  trace: MergeOutcome["trace"];
  deduped: MergeOutcome["deduped"];
  tasksOverflow: number;
  validationIssues: number;
  validationCodes: string[];
  attempts: AttemptRecord[];
  verifyAttempts: AttemptRecord[];
  costRub: number;
  costEstimatedRub: number;
  wallMs: number;
  perOpLatencyMs: Partial<Record<OpName | "verify", number>>;
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = (name: string): string | undefined => {
    const i = argv.findIndex((a) => a.startsWith(`--${name}=`));
    return i >= 0 ? argv[i].slice(name.length + 3) : undefined;
  };
  const run = arg("run") ?? "D1";
  const dry = argv.includes("--dry");
  const budget = Number(arg("budget") ?? "7");
  const numsFilter = arg("nums")?.split(",").map((s) => s.trim());
  const noVerify = argv.includes("--no-verify");

  const transcripts = parseCorpus();
  let order = run === "D2" ? priorityOrder() : corpusOrder();
  if (numsFilter) order = order.filter((n) => numsFilter.includes(n));

  const outDir = path.join(ROOT, "docs", "llm-research", "r57-results", run);
  mkdirSync(outDir, { recursive: true });

  if (dry) {
    console.log(`[dry] прогон ${run}: встреч ${order.length}, бюджет ${budget} ₽`);
    const est = order.length * 0.19;
    console.log(`[dry] порядок: ${order.slice(0, 8).join(",")}…; оценка стоимости ≈${est.toFixed(1)} ₽ (по 0,19 ₽/встречу)`);
    return;
  }

  const apiKey = getApiKey();

  // Резюме лежащих записей (докачка): их стоимость входит в страж.
  for (const f of existsSync(outDir) ? readdirSync(outDir) : []) {
    if (!f.endsWith(".json")) continue;
    const rec = JSON.parse(readFileSync(path.join(outDir, f), "utf8")) as { ok?: boolean; costRub?: number };
    if (rec.ok) totalCost += rec.costRub ?? 0;
  }
  if (totalCost > 0) console.log(`Докачка: лежащие записи стоят ${totalCost.toFixed(4)} ₽ (учтено в страже ${budget})`);

  const observed = new Map<string, [number, number]>();
  let done = 0;

  for (const n of order) {
    const outPath = path.join(outDir, `${n}.json`);
    if (existsSync(outPath)) {
      const prev = JSON.parse(readFileSync(outPath, "utf8")) as { ok?: boolean };
      if (prev.ok) {
        done += 1;
        continue;
      }
    }
    const transcript = transcripts.get(n) ?? "";
    if (!transcript) {
      console.log(`${n}: транскрипт не найден — пропуск`);
      continue;
    }

    const started = Date.now();
    const record: RunRecord = {
      n,
      ok: false,
      isPartial: true,
      partial: [],
      parts: {},
      finalResult: null,
      conflicts: [],
      unresolved: [],
      excluded: [],
      trace: [],
      deduped: [],
      tasksOverflow: 0,
      validationIssues: 0,
      validationCodes: [],
      attempts: [],
      verifyAttempts: [],
      costRub: 0,
      costEstimatedRub: 0,
      wallMs: 0,
      perOpLatencyMs: {},
    };
    const userMsg = decomposeUserMessage(transcript);

    try {
      // Шесть операций параллельно; сбой после ретраев → fail-open + partial.
      const settled = await Promise.allSettled(
        OPS.map(async (op) => {
          const res = await callOp(apiKey, op, DECOMPOSE_PROMPTS[op], userMsg, `r57_${op}`, OP_SCHEMAS[op], OP_MAX_TOKENS[op], budget, (c) => parseOp(op, c), observed);
          return { op, ...res };
        }),
      );
      const parts: DecomposeParts = { meta: null, summary: null, tasks: null, events: null, decisions: null, attributions: null };
      for (const s of settled) {
        if (s.status === "fulfilled") {
          const { op, data, attempts, latencyMs } = s.value;
          const key = op === "attribution" ? "attributions" : op;
          parts[key] = data as never;
          record.attempts.push(...attempts);
          record.perOpLatencyMs[op] = latencyMs;
        } else {
          const msg = String(s.reason?.message ?? s.reason).slice(0, 200);
          const failed = (s.reason as Error & { attempts?: AttemptRecord[] })?.attempts;
          if (failed) record.attempts.push(...failed);
          if (msg.startsWith("Бюджет исчерпан")) throw s.reason;
        }
      }
      record.parts = parts as unknown as Partial<Record<OpName, unknown>>;

      // Сборка + конфликт-верификация.
      const draft = mergeDecomposed(parts, transcript);
      const verdicts: VerifyVerdict[] = [];
      if (!noVerify && draft.conflicts.length > 0) {
        const requests: VerifyRequest[] = draft.conflicts.map((c) => ({
          conflictId: c.conflictId,
          type: c.type,
          action: c.action,
          opinionA: c.opinionA,
          opinionB: c.opinionB,
        }));
        const settledVerify = await Promise.allSettled(
          requests.map(async (req) => {
            const res = await callOp(apiKey, "verify", VERIFY_PROMPT, verifyUserMessage(transcript, req), "r57_verify", VERIFY_SCHEMA, VERIFY_MAX_TOKENS, budget, parseVerify, observed);
            return { req, ...res };
          }),
        );
        for (const s of settledVerify) {
          if (s.status === "fulfilled") {
            const { req, data, attempts } = s.value;
            record.verifyAttempts.push(...attempts);
            verdicts.push(normalizeVerdict(data as never, req.conflictId));
          } else {
            const msg = String(s.reason?.message ?? s.reason);
            if (msg.startsWith("Бюджет исчерпан")) throw s.reason;
          }
        }
      }
      const final = applyVerifyVerdicts(draft, verdicts);
      const finalTasks: FinalTaskJson[] = final.result.tasks.map((t) => t.task);

      record.ok = true;
      record.isPartial = final.isPartial;
      record.partial = final.partial;
      record.finalResult = { summary: final.result.summary, tasks: finalTasks };
      record.conflicts = final.conflicts;
      record.unresolved = final.unresolved;
      record.excluded = final.excluded;
      record.trace = final.trace;
      record.deduped = final.deduped;
      record.tasksOverflow = final.tasksOverflow;
      const v = validateMeetingResult(transcript, {
        summary: final.result.summary,
        tasks: finalTasks,
      });
      record.validationIssues = v.issues.length;
      record.validationCodes = [...new Set(v.issues.map((i) => i.code))];
      record.wallMs = Date.now() - started;
      record.costRub = [...record.attempts, ...record.verifyAttempts].reduce((s, a) => s + a.costRub, 0);
      record.costEstimatedRub = [...record.attempts, ...record.verifyAttempts].reduce((s, a) => s + (a.costEstimated ? a.costRub : 0), 0);
      writeFileSync(outPath, JSON.stringify(record, null, 1));
      done += 1;
      const flags = `${record.isPartial ? "PARTIAL" : "full"}, конфликтов ${final.conflicts.length} (без вердикта ${final.unresolved.length}), задач ${finalTasks.length}`;
      console.log(`${n}: ${flags}, ${record.costRub.toFixed(4)} ₽${record.costEstimatedRub > 0 ? ` (оценка ${record.costEstimatedRub.toFixed(4)})` : ""}, всего ${record.wallMs} мс`);
    } catch (e) {
      if (e instanceof FatalError) {
        console.log(`Бюджет исчерпан: ${totalCost.toFixed(4)} ₽ из ${budget} ₽ — остановка на ${n}`);
        break;
      }
      record.error = String(e).slice(0, 200);
      writeFileSync(outPath, JSON.stringify(record, null, 1));
      console.log(`${n}: ошибка — ${record.error}`);
    }
  }

  console.log(`\n=== ${run}: готово ${done}/${order.length}, стоимость ${totalCost.toFixed(4)} ₽ (оценками ${estimatedCost.toFixed(4)} ₽)`);
  const recs = readdirSync(outDir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(path.join(outDir, f), "utf8")) as RunRecord);
  const okRecs = recs.filter((r) => r.ok);
  const partialRecs = okRecs.filter((r) => r.isPartial);
  console.log(`Полных анализов: ${okRecs.length - partialRecs.length}, partial: ${partialRecs.length}${partialRecs.length > 0 ? ` (${partialRecs.map((r) => r.n).join(", ")})` : ""}`);
  const costs = okRecs.reduce((s, r) => s + r.costRub, 0);
  console.log(`Стоимость встреч прогона: ${costs.toFixed(4)} ₽`);
  const walls = okRecs.map((r) => r.wallMs).sort((a, b) => a - b);
  if (walls.length > 0) {
    console.log(`Wall-clock встречи: медиана ${walls[Math.floor(walls.length / 2)]} мс, p95 ${walls[Math.min(walls.length - 1, Math.ceil(walls.length * 0.95) - 1)]} мс`);
  }
  const conflictsTotal = okRecs.reduce((s, r) => s + r.conflicts.length, 0);
  const unresolvedTotal = okRecs.reduce((s, r) => s + r.unresolved.length, 0);
  const excludedTotal = okRecs.reduce((s, r) => s + r.excluded.length, 0);
  console.log(`Конфликтов: ${conflictsTotal}, без вердикта: ${unresolvedTotal}, исключено вердиктом: ${excludedTotal}`);
}

function getApiKey(): string {
  const fromEnv = process.env.ROUTERAI_API_KEY;
  if (fromEnv) return fromEnv;
  return execFileSync("security", ["find-generic-password", "-s", "prof/routerai", "-w"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
