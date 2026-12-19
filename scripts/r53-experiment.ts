/**
 * Прогон R5.3 (стабильность): повторный полный прогон 38 сценариев тем же
 * промптом и параметрами приложения (temperature/top_p/seed НЕ задаются —
 * как в lib/llm.ts), плюс параметризованные прогоны для исследования
 * детерминированности (--temp/--topp/--seed).
 *
 * Запуск:
 *   npx tsx scripts/r53-experiment.ts [--out=R53] [--temp=0] [--topp=0.9] [--seed=42] [--budget=2.5] [номера встреч] [--dry]
 * Результаты: docs/llm-research/r53-results/<out>/<n>.json (параметры записываются в каждый файл)
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

import { z } from "zod";

import { SYSTEM_PROMPT } from "../lib/prompt";
import {
  llmMeetingResultSchema,
  normalizeModelResult,
  type MeetingResult,
} from "../lib/schemas";

const API_URL = "https://routerai.ru/api/v1/chat/completions";
const MODEL = "deepseek/deepseek-v4.1-flash-1214";
/** Цены RouterAI ₽ за 1M токенов (каталог 19.12.2026): [вход, выход]. */
const PRICE_RUB: [number, number] = [5.31, 33.35];
/** Цены других моделей из каталога RouterAI (19.12.2026), ₽ за 1M [вход, выход]. */
const MODEL_PRICES: Record<string, [number, number]> = {
  "deepseek/deepseek-v4.1-flash-1214": [5.31, 33.35],
  "z-ai/glm-5.3": [10.6, 200.47],
  "z-ai/glm-5.4": [151.87, 477.31],
  // R5.4 preselection (каталог 19.12.2026)
  "anthropic/claude-haiku-5.5": [10.85, 54.24],
  "openai/gpt-4.1-mini": [43.39, 173.57],
  // R5.4 тест мощных (каталог 19.12.2026)
  "openai/gpt-6.2-sol": [216.96, 1084.8],
  "anthropic/claude-sonnet-5.5": [216.96, 1084.8],
};
function priceOf(model: string): [number, number] {
  return MODEL_PRICES[model] ?? PRICE_RUB;
}
/** Таймаут запроса как в приложении (lib/llm.ts). */
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 700;

const ROOT = path.resolve(__dirname, "..");
const CORPUS_FILES = [
  path.join(ROOT, "docs", "llm-research", "CORPUS.md"),
  path.join(ROOT, "docs", "llm-research", "CORPUS-K.md"),
  path.join(ROOT, "docs", "llm-research", "CORPUS-L.md"),
];

/* --- Аргументы --- */

type Args = {
  out: string;
  temp: number | null;
  topp: number | null;
  seed: number | null;
  model: string | null;
  budget: number;
  dry: boolean;
  meetings: string[];
};

function parseArgs(): Args {
  const args: Args = {
    out: "R53",
    temp: null,
    topp: null,
    seed: null,
    model: null,
    budget: 2.5,
    dry: false,
    meetings: [],
  };
  for (const raw of process.argv.slice(2)) {
    const a = raw.startsWith("--") ? raw.slice(2) : raw;
    if (!raw.startsWith("--")) {
      args.meetings.push(raw);
      continue;
    }
    if (a === "dry") args.dry = true;
    else if (a.startsWith("out=")) args.out = a.slice(4);
    else if (a.startsWith("temp=")) args.temp = Number(a.slice(5));
    else if (a.startsWith("topp=")) args.topp = Number(a.slice(5));
    else if (a.startsWith("seed=")) args.seed = Number(a.slice(5));
    else if (a.startsWith("model=")) args.model = a.slice(6);
    else if (a.startsWith("budget=")) args.budget = Number(a.slice(7));
    else throw new Error(`Неизвестный аргумент: ${raw}`);
  }
  if (args.temp !== null && !Number.isFinite(args.temp)) throw new Error("temp не число");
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

/* --- Вызов модели с ретраями как в приложении + фазы каждой попытки --- */

export type AttemptInfo = {
  ok: boolean;
  error?: string;
  latencyMs: number;
  headersMs: number | null;
  bodyMs: number | null;
  validateMs: number | null;
  finishReason: string | null;
  promptTokens: number;
  completionTokens: number;
};

export type CallMeta = {
  attempts: number;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  finishReason: string | null;
  attemptDetails: AttemptInfo[];
};

class FatalError extends Error {}

let totalCost = 0;

function costOf(promptTokens: number, completionTokens: number, model: string): number {
  const [pIn, pOut] = priceOf(model);
  return (promptTokens / 1e6) * pIn + (completionTokens / 1e6) * pOut;
}

function buildBody(
  messages: Array<{ role: string; content: string }>,
  sampling: { temp: number | null; topp: number | null; seed: number | null },
  model: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    max_tokens: 8_000,
    messages,
    response_format: {
      type: "json_schema",
      json_schema: { name: "meeting_result", strict: true, schema: RESULT_SCHEMA },
    },
  };
  // Параметры сэмплирования добавляются только если заданы: базовый прогон
  // воспроизводит поведение приложения (lib/llm.ts их не отправляет).
  if (sampling.temp !== null) body.temperature = sampling.temp;
  if (sampling.topp !== null) body.top_p = sampling.topp;
  if (sampling.seed !== null) body.seed = sampling.seed;
  return body;
}

async function chatWithRetry(
  apiKey: string,
  messages: Array<{ role: string; content: string }>,
  sampling: { temp: number | null; topp: number | null; seed: number | null },
  model: string = MODEL,
): Promise<{ result: MeetingResult; meta: CallMeta }> {
  const meta: CallMeta = {
    attempts: 0,
    promptTokens: 0,
    completionTokens: 0,
    latencyMs: 0,
    finishReason: null,
    attemptDetails: [],
  };
  let lastError: string | null = null;
  const body = buildBody(messages, sampling, model);

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      const pause = RETRY_DELAY_MS * (attempt - 1);
      await new Promise((r) => setTimeout(r, pause));
      meta.latencyMs += pause;
    }
    meta.attempts = attempt;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const started = Date.now();
    const info: AttemptInfo = {
      ok: false,
      latencyMs: 0,
      headersMs: null,
      bodyMs: null,
      validateMs: null,
      finishReason: null,
      promptTokens: 0,
      completionTokens: 0,
    };
    try {
      const response = await fetch(API_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      info.headersMs = Date.now() - started;

      if (!response.ok) {
        const status = response.status;
        const respBody = (await response.text()).slice(0, 300);
        info.latencyMs = Date.now() - started;
        info.bodyMs = info.latencyMs - (info.headersMs ?? 0);
        meta.latencyMs += info.latencyMs;
        if (status === 400 || status === 401 || status === 403 || status === 404) {
          info.error = `HTTP ${status}: ${respBody}`;
          meta.attemptDetails.push(info);
          throw new FatalError(info.error);
        }
        lastError = `HTTP ${status}: ${respBody}`;
        info.error = lastError;
        meta.attemptDetails.push(info);
        continue;
      }

      const validateStarted0 = Date.now();
      const payload = (await response.json()) as {
        choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
        seed?: number | null;
      };
      const bodyEnd = Date.now();
      info.bodyMs = bodyEnd - (started + (info.headersMs ?? 0));
      info.latencyMs = bodyEnd - started;
      info.finishReason = payload.choices?.[0]?.finish_reason ?? null;
      const pt = payload.usage?.prompt_tokens ?? 0;
      const ct = payload.usage?.completion_tokens ?? 0;
      info.promptTokens = pt;
      info.completionTokens = ct;
      meta.promptTokens += pt;
      meta.completionTokens += ct;
      meta.latencyMs += info.latencyMs;
      totalCost += costOf(pt, ct, model);
      void validateStarted0;

      const content = payload.choices?.[0]?.message?.content;
      if (typeof content !== "string" || content.trim() === "") {
        lastError = "Пустой content";
        info.error = lastError;
        meta.attemptDetails.push(info);
        continue;
      }
      let raw: unknown;
      const validateStarted = Date.now();
      try {
        raw = JSON.parse(content);
      } catch {
        lastError = "Content не JSON";
        info.error = lastError;
        info.validateMs = Date.now() - validateStarted;
        meta.attemptDetails.push(info);
        continue;
      }
      const parsed = llmMeetingResultSchema.safeParse(raw);
      if (!parsed.success) {
        lastError = `Не прошёл Zod-схему: ${parsed.error.issues[0]?.path.join(".")} — ${parsed.error.issues[0]?.message}`;
        info.error = lastError.slice(0, 200);
        info.validateMs = Date.now() - validateStarted;
        meta.attemptDetails.push(info);
        continue;
      }
      const normalized = normalizeModelResult(parsed.data);
      if (!normalized.success) {
        lastError = "Не прошёл нормализацию (превышены защитные максимумы)";
        info.error = lastError;
        info.validateMs = Date.now() - validateStarted;
        meta.attemptDetails.push(info);
        continue;
      }
      info.validateMs = Date.now() - validateStarted;
      info.ok = true;
      meta.finishReason = info.finishReason;
      meta.attemptDetails.push(info);
      return { result: normalized.data, meta };
    } catch (error) {
      if (info.latencyMs === 0) info.latencyMs = Date.now() - started;
      meta.latencyMs += info.latencyMs;
      if (!(error instanceof FatalError) && info.error === undefined) {
        info.error =
          error instanceof Error && error.name === "AbortError"
            ? `Таймаут ${REQUEST_TIMEOUT_MS} мс`
            : String(error).slice(0, 200);
      }
      if (!meta.attemptDetails.includes(info)) meta.attemptDetails.push(info);
      if (error instanceof FatalError) throw error;
      lastError = info.error ?? lastError;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`Не удалось получить валидный ответ за ${MAX_ATTEMPTS} попытки: ${lastError}`);
}

/* --- Основной прогон --- */

type R53Record = {
  n: string;
  title: string;
  ok: boolean;
  error?: string;
  model: string;
  params: { temperature: number | null; top_p: number | null; seed: number | null };
  attempts: number;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  costRub: number;
  finishReasons: Array<string | null>;
  attemptDetails: AttemptInfo[];
  result?: MeetingResult;
};

async function main() {
  const args = parseArgs();
  const all = parseCorpus(CORPUS_FILES);
  const meetings = args.meetings.length > 0 ? all.filter((m) => args.meetings.includes(m.n)) : all;
  if (meetings.length === 0) throw new Error("Корпус не распознан или фильтр пуст");
  const outDir = path.join(ROOT, "docs", "llm-research", "r53-results", args.out);
  if (args.dry) {
    for (const m of meetings) console.log(`${m.n}: ${m.title} — ${m.text.length} симв.`);
    console.log(`Итого встреч: ${meetings.length} (dry, без вызовов API) → ${outDir}`);
    return;
  }
  mkdirSync(outDir, { recursive: true });

  const apiKey = getApiKey();
  const sampling = { temp: args.temp, topp: args.topp, seed: args.seed };
  const model = args.model ?? MODEL;
  const paramsStr = JSON.stringify({
    temperature: sampling.temp,
    top_p: sampling.topp,
    seed: sampling.seed,
  });
  console.log(
    `R5.3 · модель ${model}; встреч ${meetings.length}; параметры ${paramsStr}; бюджет ${args.budget}₽`,
  );

  const records: R53Record[] = [];

  for (const meeting of meetings) {
    const file = path.join(outDir, `${meeting.n}.json`);
    if (existsSync(file)) {
      console.log(`№${meeting.n}: уже есть, пропускаю (докачка)`);
      records.push(JSON.parse(readFileSync(file, "utf8")) as R53Record);
      continue;
    }
    const transcript = `<transcript>\n${meeting.text}\n</transcript>`;
    try {
      const { result, meta } = await chatWithRetry(
        apiKey,
        [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: transcript },
        ],
        sampling,
        model,
      );
      const rec: R53Record = {
        n: meeting.n,
        title: meeting.title,
        ok: true,
        model,
        params: { temperature: sampling.temp, top_p: sampling.topp, seed: sampling.seed },
        attempts: meta.attempts,
        latencyMs: meta.latencyMs,
        promptTokens: meta.promptTokens,
        completionTokens: meta.completionTokens,
        costRub: costOf(meta.promptTokens, meta.completionTokens, model),
        finishReasons: meta.attemptDetails.filter((a) => a.ok).map((a) => a.finishReason),
        attemptDetails: meta.attemptDetails,
        result,
      };
      records.push(rec);
      writeFileSync(file, JSON.stringify(rec, null, 2));
      const retries = meta.attemptDetails.filter((a) => !a.ok);
      console.log(
        `№${meeting.n}: ok ${(meta.latencyMs / 1000).toFixed(2)} с, попыток ${meta.attempts}` +
          (retries.length > 0
            ? ` (неудачные: ${retries.map((a) => `${a.latencyMs}мс ${a.error}`).join("; ")})`
            : "") +
          `, ${rec.costRub.toFixed(4)}₽ (всего ${totalCost.toFixed(4)}₽)`,
      );
    } catch (error) {
      const rec: R53Record = {
        n: meeting.n,
        title: meeting.title,
        ok: false,
        error: String(error).slice(0, 300),
        model,
        params: { temperature: sampling.temp, top_p: sampling.topp, seed: sampling.seed },
        attempts: MAX_ATTEMPTS,
        latencyMs: 0,
        promptTokens: 0,
        completionTokens: 0,
        costRub: 0,
        finishReasons: [],
        attemptDetails: [],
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

  const okCount = records.filter((r) => r.ok).length;
  console.log(`\nГотово: ${okCount}/${records.length} успешно. Расходы сеанса: ${totalCost.toFixed(4)}₽`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
