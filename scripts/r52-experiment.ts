/**
 * Прогон R5.2: однопроходный анализ (утверждённая архитектура A) с промптом
 * R5.2 (условные зависимости + роли полей) на корпусе 38 встреч:
 * 15 тестовых + 3 holdout + 10 контрольных K + 10 новых контрольных L.
 *
 * Отличия от r51-experiment.ts: раздельные фазы запроса по данным API —
 * headersMs (до получения заголовков ответа), bodyMs (заголовки → распарсенный
 * JSON), validateMs (JSON.parse + Zod + нормализация). Для не-стримингового API
 * заголовки обычно приходят после генерации: если headersMs ≈ latencyMs, ждать
 * и генерировать раздельно невозможно на этом API — фиксируется как факт.
 *
 * Запуск: npx tsx scripts/r52-experiment.ts [номера встреч] [--dry]
 * Результаты: docs/llm-research/r52-results/R52/<n>.json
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
/** Цены RouterAI ₽ за 1M токенов (каталог 18.12.2026): [вход, выход]. */
const PRICE_RUB: [number, number] = [5.31, 33.35];
const BUDGET_RUB = 5.0;
/** Таймаут запроса как в приложении (lib/llm.ts). */
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 700;

const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, "docs", "llm-research", "r52-results", "R52");
const CORPUS_FILES = [
  path.join(ROOT, "docs", "llm-research", "CORPUS.md"),
  path.join(ROOT, "docs", "llm-research", "CORPUS-K.md"),
  path.join(ROOT, "docs", "llm-research", "CORPUS-L.md"),
];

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
  /** До получения заголовков ответа (ожидание очереди/генерации — трактовка по API). */
  headersMs: number | null;
  /** Заголовки → распарсенный JSON тела. */
  bodyMs: number | null;
  /** JSON.parse + Zod + нормализация (локально, вне сети). */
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

function costOf(promptTokens: number, completionTokens: number): number {
  return (promptTokens / 1e6) * PRICE_RUB[0] + (completionTokens / 1e6) * PRICE_RUB[1];
}

async function chatWithRetry(
  apiKey: string,
  messages: Array<{ role: string; content: string }>,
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

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      // Пауза между попытками входит в end-to-end латентность (с учётом ретраев).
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
        body: JSON.stringify({
          model: MODEL,
          max_tokens: 8_000,
          messages,
          response_format: {
            type: "json_schema",
            json_schema: { name: "meeting_result", strict: true, schema: RESULT_SCHEMA },
          },
        }),
        signal: controller.signal,
      });
      info.headersMs = Date.now() - started;

      if (!response.ok) {
        const status = response.status;
        const body = (await response.text()).slice(0, 200);
        info.latencyMs = Date.now() - started;
        info.bodyMs = info.latencyMs - (info.headersMs ?? 0);
        meta.latencyMs += info.latencyMs;
        if (status === 400 || status === 401 || status === 403 || status === 404) {
          info.error = `HTTP ${status}: ${body}`;
          meta.attemptDetails.push(info);
          throw new FatalError(info.error);
        }
        lastError = `HTTP ${status}: ${body}`;
        info.error = lastError;
        meta.attemptDetails.push(info);
        continue;
      }

      const parseStarted = Date.now();
      const payload = (await response.json()) as {
        choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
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
      totalCost += costOf(pt, ct);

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

type R52Record = {
  n: string;
  title: string;
  ok: boolean;
  error?: string;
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
  const argN = process.argv.slice(2).filter((a) => a !== "--dry");
  const dry = process.argv.includes("--dry");
  const all = parseCorpus(CORPUS_FILES);
  const meetings = argN.length > 0 ? all.filter((m) => argN.includes(m.n)) : all;
  if (meetings.length === 0) throw new Error("Корпус не распознан или фильтр пуст");
  if (dry) {
    for (const m of meetings) {
      console.log(`${m.n}: ${m.title} — ${m.text.length} симв.`);
    }
    console.log(`Итого встреч: ${meetings.length} (dry-режим, без вызовов API)`);
    return;
  }
  mkdirSync(OUT_DIR, { recursive: true });

  const apiKey = getApiKey();
  console.log(
    `R5.2 · модель ${MODEL}; встреч ${meetings.length} (по 1 вызову, ретраи как в приложении); бюджет ${BUDGET_RUB}₽`,
  );

  const records: R52Record[] = [];

  for (const meeting of meetings) {
    const file = path.join(OUT_DIR, `${meeting.n}.json`);
    if (existsSync(file)) {
      console.log(`№${meeting.n}: уже есть, пропускаю (докачка)`);
      records.push(JSON.parse(readFileSync(file, "utf8")) as R52Record);
      continue;
    }
    const transcript = `<transcript>\n${meeting.text}\n</transcript>`;
    try {
      const { result, meta } = await chatWithRetry(apiKey, [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: transcript },
      ]);
      const rec: R52Record = {
        n: meeting.n,
        title: meeting.title,
        ok: true,
        attempts: meta.attempts,
        latencyMs: meta.latencyMs,
        promptTokens: meta.promptTokens,
        completionTokens: meta.completionTokens,
        costRub: costOf(meta.promptTokens, meta.completionTokens),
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
      const rec: R52Record = {
        n: meeting.n,
        title: meeting.title,
        ok: false,
        error: String(error).slice(0, 300),
        attempts: MAX_ATTEMPTS,
        latencyMs: emptyMeta().latencyMs,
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
    if (totalCost > BUDGET_RUB) {
      console.error(`ПРЕВЫШЕН БЮДЖЕТ ${BUDGET_RUB}₽ — прогон остановлен`);
      break;
    }
  }

  const okCount = records.filter((r) => r.ok).length;
  console.log(`\nГотово: ${okCount}/${records.length} успешно. Расходы сеанса R5.2: ${totalCost.toFixed(4)}₽`);
}

function emptyMeta(): CallMeta {
  return {
    attempts: MAX_ATTEMPTS,
    promptTokens: 0,
    completionTokens: 0,
    latencyMs: 0,
    finishReason: null,
    attemptDetails: [],
  };
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
