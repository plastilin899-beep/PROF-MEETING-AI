/**
 * R5.6 Фаза 1: конвейер «база ∥ экстракция → coverage → валидатор R5.5»
 * на корпусе 38 встреч, 2 независимых прогона, режим C.
 *
 * Режим C: coverage только помечает расхождения (LOST_TASK,
 * HALLUCINATION_SUSPECT, полнота) — результат не меняется, маршрут
 * приложения не затронут. Базовый вызов и экстракция обязательств идут
 * параллельно (оба зависят только от транскрипта): фактическая
 * дополнительная задержка = max(0, parallelMs − baseLatency) + detMs
 * (детерминированный matcher), замеряется по каждой встрече.
 * Валидатор R5.5 (Tier 1 + Tier 2 repair, 1 попытка) сохранён без изменений.
 *
 * Запуск:
 *   npx tsx scripts/r56-experiment.ts [--out=R56A] [--budget=3.5] [--dry] [номера встреч]
 * Результаты: docs/llm-research/r56-results/<out>/<n>.json
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { z } from "zod";

import { SYSTEM_PROMPT } from "../lib/prompt";
import {
  llmMeetingResultSchema,
  normalizeModelResult,
  type MeetingResult,
} from "../lib/schemas";
import { REPAIR_PROMPT, repairUserMessage } from "../lib/repair";
import { runValidation, type RepairFn, type ValidationOutcome } from "../lib/validation";
import { validateMeetingResult } from "../lib/validate";
import { EXTRACT_PROMPT, extractUserMessage, normalizeObligations, obligationsSchema, type Obligation } from "../lib/extract";
import { matchCoverage, type CoverageFlag } from "../lib/coverage";

const API_URL = "https://routerai.ru/api/v1/chat/completions";
const MODEL = "deepseek/deepseek-v4.1-flash-1214";
/** Цены RouterAI ₽ за 1M токенов (каталог 19.12.2026): [вход, выход]. */
const PRICE_RUB: [number, number] = [5.31, 33.35];
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 700;

const ROOT = path.resolve(import.meta.dirname, "..");
const CORPUS_FILES = [
  path.join(ROOT, "docs", "llm-research", "CORPUS.md"),
  path.join(ROOT, "docs", "llm-research", "CORPUS-K.md"),
  path.join(ROOT, "docs", "llm-research", "CORPUS-L.md"),
];
const OUT_BASE = path.join(ROOT, "docs", "llm-research", "r56-results");

/* --- Аргументы --- */

type Args = { out: string; budget: number; dry: boolean; reuseExtract: string | null; meetings: string[] };

function parseArgs(): Args {
  const args: Args = { out: "R56A", budget: 3.5, dry: false, reuseExtract: null, meetings: [] };
  for (const raw of process.argv.slice(2)) {
    const a = raw.startsWith("--") ? raw.slice(2) : raw;
    if (!raw.startsWith("--")) {
      args.meetings.push(raw);
      continue;
    }
    if (a === "dry") args.dry = true;
    else if (a.startsWith("out=")) args.out = a.slice(4);
    else if (a.startsWith("budget=")) args.budget = Number(a.slice(7));
    else if (a.startsWith("reuse-extract=")) args.reuseExtract = a.slice(14);
    else throw new Error(`Неизвестный аргумент: ${raw}`);
  }
  return args;
}

function getApiKey(): string {
  const fromEnv = process.env.ROUTERAI_API_KEY;
  if (fromEnv) return fromEnv;
  return execFileSync("security", ["find-generic-password", "-s", "prof/routerai", "-w"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

type Meeting = { n: string; title: string; text: string };

function parseCorpus(paths: string[]): Meeting[] {
  const meetings: Meeting[] = [];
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
      meetings.push({ n, title: match[3].trim(), text: body.trim() });
    }
  }
  return meetings;
}

/* --- JSON Schema strict: та же логика, что lib/llm.ts (makeStrict) --- */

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
    out.items = out.items.map((value) =>
      value && typeof value === "object" ? makeStrict(value as JsonObject) : value,
    );
  } else if (out.items && typeof out.items === "object") {
    out.items = makeStrict(out.items as JsonObject);
  }
  for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"] as const) {
    if (Array.isArray(out[key])) {
      out[key] = (out[key] as unknown[]).map((v) =>
        v && typeof v === "object" ? makeStrict(v as JsonObject) : v,
      );
    }
  }
  for (const key of ["$defs", "definitions"] as const) {
    if (out[key] && typeof out[key] === "object" && !Array.isArray(out[key])) {
      out[key] = makeStrict(out[key] as JsonObject);
    }
  }
  return out;
}

const RESULT_SCHEMA = makeStrict(z.toJSONSchema(llmMeetingResultSchema) as JsonObject);
const EXTRACT_SCHEMA = makeStrict(z.toJSONSchema(obligationsSchema) as JsonObject);

/* --- Вызов модели (тот же клиент, что в r55-experiment.ts) --- */

class FatalError extends Error {}

let totalCost = 0;

function costOf(promptTokens: number, completionTokens: number): number {
  const [pIn, pOut] = PRICE_RUB;
  return (promptTokens / 1e6) * pIn + (completionTokens / 1e6) * pOut;
}

type CallMeta = {
  attempts: number;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
};

interface RawCallSpec {
  system: string;
  user: string;
  schemaName: string;
  schema: JsonObject;
  maxTokens: number;
  parse: (content: string) => { ok: true; data: unknown } | { ok: false; error: string };
}

/** Универсальный вызов с ретраями и таймаутом как в приложении. */
async function chatWithRetry(
  apiKey: string,
  spec: RawCallSpec,
  budget: number,
): Promise<{ data: unknown; meta: CallMeta }> {
  const meta: CallMeta = { attempts: 0, promptTokens: 0, completionTokens: 0, latencyMs: 0 };
  const body = {
    model: MODEL,
    max_tokens: spec.maxTokens,
    messages: [
      { role: "system", content: spec.system },
      { role: "user", content: spec.user },
    ],
    response_format: {
      type: "json_schema",
      json_schema: { name: spec.schemaName, strict: true, schema: spec.schema },
    },
  };
  let lastError: string | null = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (totalCost >= budget) {
      throw new FatalError(
        `Бюджет исчерпан: ${totalCost.toFixed(4)} ₽ из ${budget} ₽ — остановка до следующего вызова`,
      );
    }
    meta.attempts = attempt;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const started = Date.now();
    try {
      const response = await fetch(API_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const status = response.status;
        const respBody = (await response.text()).slice(0, 300);
        meta.latencyMs += Date.now() - started;
        if (status === 400 || status === 401 || status === 403 || status === 404) {
          throw new FatalError(`HTTP ${status}: ${respBody}`);
        }
        lastError = `HTTP ${status}: ${respBody}`;
        continue;
      }
      const payload = (await response.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      meta.latencyMs += Date.now() - started;
      const pt = payload.usage?.prompt_tokens ?? 0;
      const ct = payload.usage?.completion_tokens ?? 0;
      meta.promptTokens += pt;
      meta.completionTokens += ct;
      totalCost += costOf(pt, ct);

      const content = payload.choices?.[0]?.message?.content;
      if (typeof content !== "string" || content.trim() === "") {
        lastError = "Пустой content";
        continue;
      }
      const parsed = spec.parse(content);
      if (!parsed.ok) {
        lastError = parsed.error;
        continue;
      }
      return { data: parsed.data, meta };
    } catch (error) {
      if (error instanceof FatalError) throw error;
      lastError =
        error instanceof Error && error.name === "AbortError"
          ? `Таймаут ${REQUEST_TIMEOUT_MS} мс`
          : String(error).slice(0, 200);
    } finally {
      clearTimeout(timer);
    }
    if (attempt < MAX_ATTEMPTS) {
      const pause = RETRY_DELAY_MS * attempt;
      await new Promise((r) => setTimeout(r, pause));
      meta.latencyMs += pause;
    }
  }
  throw new Error(`Не удалось получить валидный ответ за ${MAX_ATTEMPTS} попытки: ${lastError}`);
}

/* --- Tier 2: точечная коррекция, 1 попытка, расход учитывается --- */

export type RepairMeta = {
  attempted: boolean;
  ok: boolean;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  costRub: number;
};

function makeInstrumentedRepair(apiKey: string): { repair: RepairFn; meta: RepairMeta } {
  const meta: RepairMeta = {
    attempted: false,
    ok: false,
    latencyMs: 0,
    promptTokens: 0,
    completionTokens: 0,
    costRub: 0,
  };
  const repair: RepairFn = async (transcript, result, issues) => {
    meta.attempted = true;
    const started = Date.now();
    try {
      const response = await fetch(API_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: MODEL,
          max_tokens: 8_000,
          messages: [
            { role: "system", content: REPAIR_PROMPT },
            { role: "user", content: repairUserMessage(transcript, result, issues) },
          ],
          response_format: {
            type: "json_schema",
            json_schema: { name: "meeting_result", strict: true, schema: RESULT_SCHEMA },
          },
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      meta.latencyMs = Date.now() - started;
      if (!response.ok) return null;
      const payload = (await response.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      meta.promptTokens = payload.usage?.prompt_tokens ?? 0;
      meta.completionTokens = payload.usage?.completion_tokens ?? 0;
      meta.costRub = costOf(meta.promptTokens, meta.completionTokens);
      totalCost += meta.costRub;
      const content = payload.choices?.[0]?.message?.content;
      if (typeof content !== "string") return null;
      const parsed = llmMeetingResultSchema.safeParse(JSON.parse(content));
      if (!parsed.success) return null;
      const normalized = normalizeModelResult(parsed.data);
      if (!normalized.success) return null;
      meta.ok = true;
      return normalized.data;
    } catch {
      meta.latencyMs = Date.now() - started;
      return null;
    }
  };
  return { repair, meta };
}

/* --- Основной прогон --- */

type ExtractInfo = {
  ok: boolean;
  error?: string;
  obligations?: Obligation[];
  meta?: CallMeta;
  costRub: number;
  /** Замороженное извлечение из другого прогона (без вызова API). */
  reused?: string;
};

type CoverageInfo = {
  kept: number;
  dropped: number;
  flags: CoverageFlag[];
  detMs: number;
};

type R56Record = {
  n: string;
  title: string;
  ok: boolean;
  error?: string;
  model: string;
  baseMeta?: CallMeta;
  baseCostRub: number;
  baseResult?: MeetingResult;
  extract?: ExtractInfo;
  /** Число C2-issues валидатора на baseResult (вход dedupe coverage). */
  issuesPreCount?: number;
  coverage?: CoverageInfo;
  validation?: {
    status: ValidationOutcome["status"];
    initialIssues: number;
    remainingIssues: number;
    deterministicFixes: number;
    repairAttempted: boolean;
    repairRejectedReason?: string;
  };
  repairMeta?: RepairMeta;
  result?: MeetingResult;
  /** Задержка «база без coverage» — база API-времени для сравнения. */
  basePipelineMs?: number;
  /** Фактическая дополнительная задержка coverage: max(0, parallel−base) + detMs. */
  addedLatencyMs?: number;
  costRub: number;
  totalMs: number;
};

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

async function runMeeting(
  apiKey: string,
  meeting: Meeting,
  budget: number,
  reuse: { obligations: Obligation[]; label: string } | null,
): Promise<R56Record> {
  const started = Date.now();
  const baseSpec: RawCallSpec = {
    system: SYSTEM_PROMPT,
    user: meeting.text,
    schemaName: "meeting_result",
    schema: RESULT_SCHEMA,
    maxTokens: 8_000,
    parse: (content) => {
      const parsed = llmMeetingResultSchema.safeParse(JSON.parse(content));
      if (!parsed.success) return { ok: false, error: `Не прошёл Zod-схему: ${parsed.error.issues[0]?.path.join(".")}` };
      const normalized = normalizeModelResult(parsed.data);
      if (!normalized.success) return { ok: false, error: "Не прошёл нормализацию (защитные максимумы)" };
      return { ok: true, data: normalized.data };
    },
  };
  const extractSpec: RawCallSpec = {
    system: EXTRACT_PROMPT,
    user: extractUserMessage(meeting.text),
    schemaName: "obligations",
    schema: EXTRACT_SCHEMA,
    maxTokens: 4_000,
    parse: (content) => {
      const parsed = obligationsSchema.safeParse(JSON.parse(content));
      if (!parsed.success) return { ok: false, error: `Не прошёл Zod-схему: ${parsed.error.issues[0]?.path.join(".")}` };
      return { ok: true, data: parsed.data.obligations };
    },
  };

  const { repair, meta: repairMeta } = makeInstrumentedRepair(apiKey);

  /* База и экстракция параллельно (или замороженное извлечение — без вызова) */
  const parallelStarted = Date.now();
  const extractTask: Promise<{ data: unknown; meta: CallMeta }> | null = reuse
    ? Promise.resolve({ data: reuse.obligations, meta: { attempts: 0, promptTokens: 0, completionTokens: 0, latencyMs: 0 } })
    : chatWithRetry(apiKey, extractSpec, budget);
  const results = await Promise.allSettled([
    chatWithRetry(apiKey, baseSpec, budget),
    extractTask,
  ]);
  const parallelMs = Date.now() - parallelStarted;

  const baseSettled = results[0];
  const extractSettled = results[1];

  const record: R56Record = {
    n: meeting.n,
    title: meeting.title,
    ok: false,
    model: MODEL,
    baseCostRub: 0,
    costRub: 0,
    totalMs: 0,
  };

  if (baseSettled.status !== "fulfilled") {
    record.error = String(baseSettled.reason).slice(0, 200);
    record.extract =
      extractSettled.status === "fulfilled"
        ? {
            ok: true,
            obligations: extractSettled.value.data as Obligation[],
            meta: extractSettled.value.meta,
            costRub: costOf(extractSettled.value.meta.promptTokens, extractSettled.value.meta.completionTokens),
            reused: reuse?.label,
          }
        : { ok: false, error: String(extractSettled.reason).slice(0, 200), costRub: 0 };
    record.totalMs = Date.now() - started;
    return record;
  }

  const base = baseSettled.value;
  record.ok = true;
  record.baseMeta = base.meta;
  record.baseCostRub = costOf(base.meta.promptTokens, base.meta.completionTokens);
  record.baseResult = base.data as MeetingResult;

  record.extract =
    extractSettled.status === "fulfilled"
      ? {
          ok: true,
          obligations: extractSettled.value.data as Obligation[],
          meta: extractSettled.value.meta,
          costRub: costOf(extractSettled.value.meta.promptTokens, extractSettled.value.meta.completionTokens),
          reused: reuse?.label,
        }
      : {
          ok: false,
          error: String(extractSettled.reason).slice(0, 200),
          costRub: 0,
        };

  /* Coverage (детерминированный, режим C) — на baseResult с C2-dedupe */
  let addedLatencyMs = Math.max(0, parallelMs - base.meta.latencyMs);
  if (record.extract.ok && record.extract.obligations) {
    const tDet = Date.now();
    const issues = validateMeetingResult(meeting.text, record.baseResult).issues;
    record.issuesPreCount = issues.length;
    const coverage = matchCoverage(record.extract.obligations, record.baseResult, meeting.text, issues);
    const detMs = Date.now() - tDet;
    addedLatencyMs += detMs;
    record.coverage = {
      kept: coverage.kept.length,
      dropped: coverage.dropped.length,
      flags: coverage.flags,
      detMs,
    };
  }

  /* Валидатор R5.5 — без изменений (Tier 1 + Tier 2, 1 попытка) */
  const validation = await runValidation(meeting.text, record.baseResult, { repair });
  record.validation = {
    status: validation.status,
    initialIssues: validation.initialIssues.length,
    remainingIssues: validation.remainingIssues.length,
    deterministicFixes: validation.deterministicFixes,
    repairAttempted: validation.repairAttempted,
    repairRejectedReason: validation.repairRejectedReason,
  };
  record.repairMeta = repairMeta;
  record.result = validation.result;

  record.totalMs = Date.now() - started;
  record.basePipelineMs = base.meta.latencyMs + repairMeta.latencyMs;
  record.addedLatencyMs = addedLatencyMs;
  record.costRub =
    record.baseCostRub + record.extract.costRub + repairMeta.costRub;
  return record;
}

function summarize(records: R56Record[], out: string): void {
  const okCount = records.filter((r) => r.ok).length;
  const totalCost = records.reduce((s, r) => s + r.costRub, 0);
  const baseCost = records.reduce((s, r) => s + r.baseCostRub, 0);
  const extractCost = records.reduce((s, r) => s + (r.extract?.costRub ?? 0), 0);
  const repairCost = records.reduce((s, r) => s + (r.repairMeta?.costRub ?? 0), 0);
  const statuses = records.reduce<Record<string, number>>((acc, r) => {
    const s = r.validation?.status ?? "error";
    acc[s] = (acc[s] ?? 0) + 1;
    return acc;
  }, {});
  const added = records.filter((r) => r.addedLatencyMs !== undefined).map((r) => r.addedLatencyMs!).sort((a, b) => a - b);
  const baseOnly = records.filter((r) => r.basePipelineMs !== undefined).map((r) => r.basePipelineMs!).sort((a, b) => a - b);
  const flagsByCode = records
    .flatMap((r) => r.coverage?.flags ?? [])
    .reduce<Record<string, number>>((acc, f) => {
      const key = `${f.code}/${f.severity}`;
      acc[key] = (acc[key] ?? 0) + 1;
      return acc;
    }, {});
  const dropped = records.reduce((s, r) => s + (r.coverage?.dropped ?? 0), 0);
  const kept = records.reduce((s, r) => s + (r.coverage?.kept ?? 0), 0);
  const flaggedMeetings = records.filter((r) => (r.coverage?.flags.length ?? 0) > 0).length;

  console.log(`\n=== ${out}: готово ${okCount}/${records.length}, стоимость ${totalCost.toFixed(4)} ₽ ` +
    `(база ${baseCost.toFixed(4)} + экстракция ${extractCost.toFixed(4)} + repair ${repairCost.toFixed(4)})`);
  console.log(`Статусы валидации: ${JSON.stringify(statuses)}`);
  if (added.length > 0) {
    console.log(
      `Доп. задержка coverage: медиана ${percentile(added, 50)} мс, p95 ${percentile(added, 95)} мс ` +
        `(база без coverage: медиана ${percentile(baseOnly, 50)} мс, p95 ${percentile(baseOnly, 95)} мс)`,
    );
  }
  console.log(`Обязательства: прошло grounding ${kept}, отброшено ${dropped}; встреч с флагами ${flaggedMeetings}`);
  console.log(`Флаги: ${JSON.stringify(flagsByCode)}`);
}

async function main() {
  const args = parseArgs();
  const all = parseCorpus(CORPUS_FILES);
  const meetings = args.meetings.length > 0
    ? all.filter((m) => args.meetings.includes(m.n))
    : all;
  if (meetings.length === 0) {
    console.error("Корпус пуст или номера не найдены");
    process.exit(1);
  }
  const outDir = path.join(OUT_BASE, args.out);
  mkdirSync(outDir, { recursive: true });
  const apiKey = getApiKey();

  /* Замороженное извлечение: из прогона experiment или из extracted/ (Фаза 0б) */
  let reuseMap: Map<string, { obligations: Obligation[]; label: string }> | null = null;
  if (args.reuseExtract) {
    reuseMap = new Map();
    if (args.reuseExtract === "extracted") {
      const srcDir = path.join(OUT_BASE, "extracted");
      if (!existsSync(srcDir)) {
        console.error(`Каталог замороженной экстракции не найден: ${srcDir}`);
        process.exit(1);
      }
      for (const file of readdirSync(srcDir).filter((f) => f.endsWith(".json"))) {
        const rec = JSON.parse(readFileSync(path.join(srcDir, file), "utf8")) as {
          n: string;
          ok: boolean;
          obligations?: Obligation[];
        };
        if (rec.ok && rec.obligations) {
          reuseMap.set(rec.n, { obligations: rec.obligations, label: "extracted" });
        }
      }
    } else {
      const srcDir = path.join(OUT_BASE, args.reuseExtract);
      if (!existsSync(srcDir)) {
        console.error(`Каталог для reuse-extract не найден: ${srcDir}`);
        process.exit(1);
      }
      for (const file of readdirSync(srcDir).filter((f) => f.endsWith(".json"))) {
        const rec = JSON.parse(readFileSync(path.join(srcDir, file), "utf8")) as R56Record;
        if (rec.extract?.ok && rec.extract.obligations) {
          reuseMap.set(rec.n, { obligations: rec.extract.obligations, label: args.reuseExtract });
        }
      }
    }
    console.log(`Режим reuse: извлечение из ${args.reuseExtract} (${reuseMap.size} встреч)`);
  }

  let spent = 0;
  const records: R56Record[] = [];
  const startedAll = Date.now();

  for (const meeting of meetings) {
    const outPath = path.join(outDir, `${meeting.n}.json`);
    if (existsSync(outPath)) {
      const prev = JSON.parse(readFileSync(outPath, "utf8")) as R56Record;
      records.push(prev);
      spent += prev.costRub;
      totalCost = Math.max(totalCost, spent);
      continue;
    }
    if (totalCost >= args.budget) {
      console.error(
        `Бюджет исчерпан: ${totalCost.toFixed(4)} ₽ из ${args.budget} ₽ — остановка на встрече ${meeting.n}`,
      );
      break;
    }
    const rec = await runMeeting(apiKey, meeting, args.budget, reuseMap?.get(meeting.n) ?? null);
    writeFileSync(outPath, JSON.stringify(rec, null, 2));
    records.push(rec);
    spent += rec.costRub;
    console.log(
      `  ${meeting.n}: ${rec.ok ? rec.validation?.status ?? "ok" : "ОШИБКА: " + rec.error}, ` +
        `${rec.costRub.toFixed(4)} ₽, всего ${rec.totalMs} мс` +
        (rec.addedLatencyMs !== undefined ? `, доп. ${rec.addedLatencyMs} мс` : "") +
        (rec.coverage ? `, флагов ${rec.coverage.flags.length}` : ""),
    );
  }

  summarize(records, args.out);
  console.log(`Время прогона: ${Math.round((Date.now() - startedAll) / 1000)} с`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
