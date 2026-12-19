/**
 * R5.9 / вариант Б — точечный арбитраж на Claude Sonnet 5.5.
 *
 * Согласованный объём (владелец, 19.12.2026): 5 флагов на 4 встречах —
 *   K4  (2 флага: D-A2 условие-в-сроке, D-A3 дробление — merge),
 *   4   (1 флаг: deadline-condition — проверка отклонения FP),
 *   L7  (1 флаг: deadline-to-requirement — проверка отклонения FP),
 *   K2  (1 флаг: deadline-set — проверка отклонения FP).
 * Автоматическое добавление поручений (task-add) запрещено и отфильтровано.
 * Остальные встречи не арбитражируются; база A и DeepSeek-гибрид R5.8
 * не меняются. Основная модель продукта остаётся DeepSeek.
 *
 * Бюджет: отдельный ledger r59-results/ledger.jsonl, страж 4 ₽ с учётом
 * ретраев (решение владельца). Sonnet: [216,96 / 1084,80] ₽/1M.
 *
 * Запуск: npx tsx scripts/r59-arbiter-b.ts [--budget=4]
 */
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { z } from "zod";

import { validateMeetingResult } from "../lib/validate";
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
const MODEL = "anthropic/claude-sonnet-5.5";
const PRICE_RUB: [number, number] = [216.96, 1084.8];
const REQUEST_TIMEOUT_MS = 90_000;
const MAX_ATTEMPTS = 3;
const R58 = path.join(ROOT, "docs", "llm-research", "r58-results");
const R56 = path.join(ROOT, "docs", "llm-research", "r56-results");
const AB_A = path.join(ROOT, "docs", "llm-research", "ab-results", "A");
const OUT = path.join(ROOT, "docs", "llm-research", "r59-results");
const LEDGER = path.join(OUT, "ledger.jsonl");

/** Согласованный объём: встречи и только флаги не-task-add. */
const SCOPE_MEETINGS = new Set(["K4", "4", "L7", "K2"]);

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

/* --- Корпус и замороженные результаты (0 ₽, без перегенерации) ---------- */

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

function loadBaseA(): Map<string, HybridResult> {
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
      const rec = JSON.parse(readFileSync(path.join(r56dir, f), "utf8")) as { n: string; ok?: boolean; baseResult?: { summary?: string; tasks?: unknown } | null };
      if (rec.ok !== false && rec.baseResult) put(rec.n, rec.baseResult.tasks, rec.baseResult.summary);
    }
  }
  if (existsSync(AB_A)) {
    for (const f of readdirSync(AB_A).filter((x) => /^(\d+|[HKL]\d+)\.json$/.test(x))) {
      const rec = JSON.parse(readFileSync(path.join(AB_A, f), "utf8")) as { n: string; ok?: boolean; result?: { summary?: string; tasks?: unknown } | null };
      if (rec.ok !== false && rec.result) put(rec.n, rec.result.tasks, rec.result.summary);
    }
  }
  const fillDir = path.join(R58, "a-fill");
  if (existsSync(fillDir)) {
    for (const f of readdirSync(fillDir).filter((x) => /^([HKL]\d+)\.json$/.test(x))) {
      const rec = JSON.parse(readFileSync(path.join(fillDir, f), "utf8")) as { n: string; ok?: boolean; result?: { summary?: string; tasks?: Array<Record<string, unknown>> } | null };
      if (rec.ok && rec.result) put(rec.n, rec.result.tasks, rec.result.summary);
    }
  }
  return byN;
}

function loadObligations(): Map<string, Obligation[]> {
  const byN = new Map<string, Obligation[]>();
  const dir = path.join(R56, "extracted");
  if (!existsSync(dir)) return byN;
  for (const f of readdirSync(dir).filter((x) => /^(\d+|[HKL]\d+)\.json$/.test(x))) {
    const rec = JSON.parse(readFileSync(path.join(dir, f), "utf8")) as { n?: string; ok?: boolean; obligations?: Obligation[] };
    if (rec.ok !== false && Array.isArray(rec.obligations)) byN.set(rec.n ?? f.replace(".json", ""), rec.obligations);
  }
  return byN;
}

/* --- Детерминированный слой R5.5 (fix LOST_DEADLINE) -------------------- */

function applyValidatorLayer(result: HybridResult, transcript: string): { fixed: HybridResult; fixApplied: Array<{ taskIndex: number; deadline: string }> } {
  const report = validateMeetingResult(transcript, { summary: result.summary, tasks: result.tasks });
  const tasks = result.tasks.map((t) => ({ ...t, requirements: [...t.requirements] }));
  const fixApplied: Array<{ taskIndex: number; deadline: string }> = [];
  for (const issue of report.issues) {
    if (issue.code === "LOST_DEADLINE" && issue.fix) {
      const t = tasks[issue.fix.taskIndex];
      if (t && !t.deadline) {
        t.deadline = issue.fix.deadline;
        fixApplied.push({ taskIndex: issue.fix.taskIndex, deadline: issue.fix.deadline });
      }
    }
  }
  return { fixed: { summary: result.summary, tasks }, fixApplied };
}

/* --- Ledger и вызовы Sonnet (ledger-first страж, 4 ₽) ------------------- */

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
const ESTIMATE: Record<string, [number, number]> = { arbitrate: [1200, 350] };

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
  const est = OBSERVED[op] ?? ESTIMATE[op]!;
  const decision = checkBudget(totalCost, {
    budgetRub: budget,
    estimateNextRub: costOf(est[0], est[1]),
    inflightLocal: inflight,
  });
  if (!decision.ok) throw new FatalError(decision.reason);

  const ledgerId = randomUUID();
  inflight += 1;
  appendLedger({ ts: Date.now(), id: ledgerId, meeting, op, attempt, phase: "START" });
  const started = Date.now();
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
      appendLedger({ ts: Date.now(), id: ledgerId, meeting, op, attempt, phase: "END", costRub: 0, error: `HTTP ${status}` });
      if (status === 400 || status === 401 || status === 403 || status === 404) {
        throw new FatalError(`HTTP ${status}: ${(await response.text()).slice(0, 300)}`);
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
    const msg = String(e).slice(0, 120);
    const cost = costOf(est[0], est[1]);
    totalCost += cost;
    appendLedger({ ts: Date.now(), id: ledgerId, meeting, op, attempt, phase: "END", costRub: cost, estimated: true, error: msg });
    return { ok: false, attempt: { attempt, ok: false, error: msg, costRub: cost, costEstimated: true } };
  } finally {
    inflight -= 1;
  }
}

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

function recoverLedger(): void {
  const rows = loadLedger();
  const forfeit = forfeitUnfinished(rows);
  for (const f of forfeit) appendLedger(f);
  if (forfeit.length > 0) {
    console.log(`Аварийный перезапуск: FORFEIT ${forfeit.length} попыток на ${(forfeit.length * 0.6).toFixed(2)} ₽ (оценка Sonnet)`);
    for (const f of forfeit) totalCost += f.costRub ?? 0;
  }
  const st = parseLedger(loadLedger());
  totalCost += st.totalCost;
  if (totalCost > 0) console.log(`Ledger r59: учтено ${totalCost.toFixed(4)} ₽ прошлых запусков`);
}

/* --- Арбитраж согласованного объёма ------------------------------------- */

function proposalText(flag: HybridFlag): string {
  switch (flag.proposal.type) {
    case "deadline-to-requirement":
      return "Поле deadline содержит условие, а не срок: перенести его в requirements, deadline обнулить. Если в транскрипте это фактически срок (событие-триггер, обещание к моменту) — отклони правку (resolution reject).";
    case "merge":
      return flag.kind === "split-candidate"
        ? "Задача — под-действие другого поручения: слить её в родительскую задачу (укажи mergeIntoTitle — дословный заголовок родителя из списка)."
        : "Задача — дубликат другой задачи: слить (укажи mergeIntoTitle — дословный заголовок задачи, которую оставить).";
    case "deadline-set":
      return `В задаче потерян срок. Укажи deadline дословно из транскрипта, если он там есть (префикс: «${flag.proposal.deadline}»). Если у задачи уже корректный срок или упоминание не является сроком этого поручения — reject.`;
    default:
      throw new Error(`Тип ${flag.proposal.type} не входит в согласованный объём`);
  }
}

interface SonnetRecord {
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

async function main() {
  const argv = process.argv.slice(2);
  const budget = Number(argv.find((a) => a.startsWith("--budget="))?.slice("--budget=".length) ?? "4");
  recoverLedger();
  const apiKey = getApiKey();
  const corpus = parseCorpus();
  const baseA = loadBaseA();
  const obligationsByN = loadObligations();
  const outDir = path.join(OUT, "hybrid-sonnet");
  mkdirSync(outDir, { recursive: true });

  let planned = 0;
  for (const n of SCOPE_MEETINGS) {
    const rec = baseA.get(n);
    const transcript = corpus.get(n);
    if (!rec || !transcript) {
      console.log(`${n}: нет базы или транскрипта — пропуск`);
      continue;
    }
    const outPath = path.join(outDir, `${n}.json`);
    if (existsSync(outPath) && (JSON.parse(readFileSync(outPath, "utf8")) as { ok?: boolean }).ok) continue;

    const { fixed, fixApplied } = applyValidatorLayer(rec, transcript);
    // task-add запрещён владельцем — флаги с добавлением исключаются.
    const flags = detectFlags(fixed, transcript, obligationsByN.get(n) ?? []).filter((f) => f.proposal.type !== "task-add");
    planned += flags.length;

    const pairs: Array<{ flag: HybridFlag; verdict: ArbiterVerdict }> = [];
    const attemptsAll: AttemptRecord[] = [];
    let failed = false;
    try {
      for (const flag of flags) {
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
          "r59_arbiter", ARBITER_SCHEMA, 1500,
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
        console.log(`${n} ${flag.flagId} ${flag.kind} → ${(data as ArbiterVerdict).resolution}`);
      }
    } catch (e) {
      if (e instanceof FatalError) {
        console.log(`Страж: ${e.message} — остановка на ${n}`);
        break;
      }
      writeFileSync(outPath, JSON.stringify({ n, ok: false, error: String(e).slice(0, 300) }, null, 1));
      console.log(`${n}: ошибка арбитража — ${String(e).slice(0, 150)}`);
      failed = true;
    }
    if (failed) continue;

    const outcome = applyVerdicts(fixed, pairs, transcript);
    const record: SonnetRecord = {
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
    writeFileSync(outPath, JSON.stringify(record, null, 1));
    console.log(`${n}: fix R5.5 ${fixApplied.length}, флагов ${flags.length}, apply ${outcome.applied}, reject ${outcome.rejected}, unresolved ${outcome.unresolvedFlags.length}`);
  }

  console.log(`\n=== r59 Sonnet: согласовано флагов ${planned}, расходы ${totalCost.toFixed(4)} ₽ из ${budget} ₽`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
