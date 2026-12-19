/**
 * R5.5 Фаза 1: полный конвейер приложения (базовый вызов → поствалидация
 * Tier 1/Tier 2) на корпусе 38 встреч, 2 независимых прогона.
 *
 * Базовый вызов повторяет поведение приложения (lib/llm.ts): те же промпт,
 * схема, ретраи и таймаут; параметры сэмплирования не задаются.
 * Поствалидация — runValidation из lib/validation.ts с точечной LLM-коррекцией
 * (REPAIR_PROMPT из lib/repair.ts, ровно 1 попытка, как repairWithLlm),
 * расход Tier 2 учитывается отдельно.
 *
 * Запуск:
 *   npx tsx scripts/r55-experiment.ts [--out=R55A] [--budget=3.4] [--dry] [номера встреч]
 * Результаты: docs/llm-research/r55-results/<out>/<n>.json
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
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
const OUT_BASE = path.join(ROOT, "docs", "llm-research", "r55-results");

/* --- Аргументы --- */

type Args = { out: string; budget: number; dry: boolean; meetings: string[] };

function parseArgs(): Args {
  const args: Args = { out: "R55A", budget: 3.4, dry: false, meetings: [] };
  for (const raw of process.argv.slice(2)) {
    const a = raw.startsWith("--") ? raw.slice(2) : raw;
    if (!raw.startsWith("--")) {
      args.meetings.push(raw);
      continue;
    }
    if (a === "dry") args.dry = true;
    else if (a.startsWith("out=")) args.out = a.slice(4);
    else if (a.startsWith("budget=")) args.budget = Number(a.slice(7));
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

/* --- Вызов модели --- */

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

/** Базовый вызов: ретраи и таймаут как в приложении. */
async function chatWithRetry(
  apiKey: string,
  messages: Array<{ role: string; content: string }>,
): Promise<{ result: MeetingResult; meta: CallMeta }> {
  const meta: CallMeta = { attempts: 0, promptTokens: 0, completionTokens: 0, latencyMs: 0 };
  const body = {
    model: MODEL,
    max_tokens: 8_000,
    messages,
    response_format: {
      type: "json_schema",
      json_schema: { name: "meeting_result", strict: true, schema: RESULT_SCHEMA },
    },
  };
  let lastError: string | null = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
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
      let raw: unknown;
      try {
        raw = JSON.parse(content);
      } catch {
        lastError = "Content не JSON";
        continue;
      }
      const parsed = llmMeetingResultSchema.safeParse(raw);
      if (!parsed.success) {
        lastError = `Не прошёл Zod-схему: ${parsed.error.issues[0]?.path.join(".")}`;
        continue;
      }
      const normalized = normalizeModelResult(parsed.data);
      if (!normalized.success) {
        lastError = "Не прошёл нормализацию (защитные максимумы)";
        continue;
      }
      return { result: normalized.data, meta };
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

/** Зеркало repairWithLlm (lib/llm.ts): 1 попытка, любая ошибка → null. */
function makeInstrumentedRepair(): { repair: RepairFn; meta: RepairMeta } {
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
    const apiKey = getApiKey();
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

type R55Record = {
  n: string;
  title: string;
  ok: boolean;
  error?: string;
  model: string;
  baseMeta: CallMeta;
  baseCostRub: number;
  baseResult: MeetingResult | null;
  validation: {
    status: ValidationOutcome["status"];
    initialIssues: ValidationOutcome["initialIssues"];
    remainingIssues: ValidationOutcome["remainingIssues"];
    deterministicFixes: number;
    repairAttempted: boolean;
    repairRejectedReason?: string;
  } | null;
  repairMeta: RepairMeta | null;
  result: MeetingResult | null;
  costRub: number;
  totalMs: number;
};

async function main() {
  const args = parseArgs();
  const all = parseCorpus(CORPUS_FILES);
  const meetings = args.meetings.length > 0 ? all.filter((m) => args.meetings.includes(m.n)) : all;
  if (meetings.length === 0) throw new Error("Корпус не распознан или фильтр пуст");
  const outDir = path.join(OUT_BASE, args.out);
  if (args.dry) {
    for (const m of meetings) console.log(`${m.n}: ${m.title} — ${m.text.length} симв.`);
    console.log(`Итого встреч: ${meetings.length} (dry, без вызовов API) → ${outDir}`);
    return;
  }
  mkdirSync(outDir, { recursive: true });

  const apiKey = getApiKey();
  console.log(
    `R5.5 Фаза 1 · модель ${MODEL}; встреч ${meetings.length}; бюджет сеанса ${args.budget}₽` +
      ` (общий лимит этапа 7₽, уже потрачено в этом сеансе ${totalCost.toFixed(4)}₽)`,
  );

  const records: R55Record[] = [];

  for (const meeting of meetings) {
    const file = path.join(outDir, `${meeting.n}.json`);
    if (existsSync(file)) {
      console.log(`№${meeting.n}: уже есть, пропускаю (докачка)`);
      const rec = JSON.parse(readFileSync(file, "utf8")) as R55Record;
      records.push(rec);
      totalCost += rec.costRub;
      continue;
    }
    const transcript = `<transcript>\n${meeting.text}\n</transcript>`;
    const startedAt = Date.now();
    try {
      const { result: baseResult, meta: baseMeta } = await chatWithRetry(apiKey, [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: transcript },
      ]);
      const { repair, meta: repairMeta } = makeInstrumentedRepair();
      const outcome = await runValidation(meeting.text, baseResult, { repair });
      const rec: R55Record = {
        n: meeting.n,
        title: meeting.title,
        ok: true,
        model: MODEL,
        baseMeta,
        baseCostRub: costOf(baseMeta.promptTokens, baseMeta.completionTokens),
        baseResult,
        validation: {
          status: outcome.status,
          initialIssues: outcome.initialIssues,
          remainingIssues: outcome.remainingIssues,
          deterministicFixes: outcome.deterministicFixes,
          repairAttempted: outcome.repairAttempted,
          repairRejectedReason: outcome.repairRejectedReason,
        },
        repairMeta,
        result: outcome.result,
        costRub: costOf(baseMeta.promptTokens, baseMeta.completionTokens) + repairMeta.costRub,
        totalMs: Date.now() - startedAt,
      };
      records.push(rec);
      writeFileSync(file, JSON.stringify(rec, null, 2));
      const marks: string[] = [outcome.status];
      if (outcome.deterministicFixes > 0) marks.push(`tier1=${outcome.deterministicFixes}`);
      if (outcome.repairAttempted) marks.push(outcome.repairRejectedReason ? "tier2=отклонён" : "tier2=ok");
      console.log(
        `№${meeting.n}: ${marks.join(", ")}, ${(rec.totalMs / 1000).toFixed(1)} с` +
          `, ${rec.costRub.toFixed(4)}₽ (всего ${totalCost.toFixed(4)}₽)`,
      );
    } catch (error) {
      const rec: R55Record = {
        n: meeting.n,
        title: meeting.title,
        ok: false,
        error: String(error).slice(0, 300),
        model: MODEL,
        baseMeta: { attempts: MAX_ATTEMPTS, promptTokens: 0, completionTokens: 0, latencyMs: 0 },
        baseCostRub: 0,
        baseResult: null,
        validation: null,
        repairMeta: null,
        result: null,
        costRub: 0,
        totalMs: Date.now() - startedAt,
      };
      records.push(rec);
      writeFileSync(file, JSON.stringify(rec, null, 2));
      console.log(`№${meeting.n}: ОШИБКА — ${rec.error}`);
    }
    if (totalCost > args.budget) {
      console.error(`ПРЕВЫШЕН БЮДЖЕТ ${args.budget}₽ — прогон остановлен`);
      break;
    }
  }

  const okRecs = records.filter((r) => r.ok);
  const statuses = { clean: 0, fixed: 0, unresolved: 0 } as Record<string, number>;
  let tier1 = 0;
  let tier2 = 0;
  let tier2Rejected = 0;
  for (const r of okRecs) {
    if (r.validation) statuses[r.validation.status] += 1;
    tier1 += r.validation?.deterministicFixes ?? 0;
    if (r.repairMeta?.attempted) {
      if (r.repairMeta.ok && r.validation?.status !== "unresolved") tier2 += 1;
      if (r.validation?.repairRejectedReason) tier2Rejected += 1;
    }
  }
  const lat = okRecs.map((r) => r.totalMs).sort((a, b) => a - b);
  const p = (q: number) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(q * lat.length))] : 0) / 1000;
  console.log(
    `\nГотово: ${okRecs.length}/${records.length}. Статусы: clean=${statuses.clean}, fixed=${statuses.fixed}, unresolved=${statuses.unresolved}` +
      `\nTier 1 правок: ${tier1}; Tier 2 принят: ${tier2}, отклонён guard: ${tier2Rejected}` +
      `\nЛатентность: медиана ${p(0.5).toFixed(1)} с, p95 ${p(0.95).toFixed(1)} с` +
      `\nРасходы сеанса: ${totalCost.toFixed(4)}₽`,
  );
}

// запуск только при прямом вызове (не при импорте из других скриптов)
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
