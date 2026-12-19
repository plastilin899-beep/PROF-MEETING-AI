/**
 * R5.6 Фаза 0б: независимая экстракция обязательств из транскриптов корпуса
 * (DeepSeek, strict JSON-схема из lib/extract.ts) с заморозкой результатов.
 *
 * Заморозка нужна для честного тюнинга matcher (Фаза 0б) и холдаута:
 * пороги подбираются офлайн по уже зафиксированной экстракции и не
 * пересчитываются под результат. Результаты: docs/llm-research/r56-results/
 * extracted/<n>.json (докачка: существующие файлы не перезапрашиваются).
 *
 * Запуск:
 *   npx tsx scripts/r56-extract.ts [--budget=1.5] [--dry] [номера встреч]
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { z } from "zod";

import { EXTRACT_PROMPT, extractUserMessage, normalizeObligations, obligationsSchema, type Obligation } from "../lib/extract";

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

type Args = { budget: number; dry: boolean; out: string; meetings: string[] };

function parseArgs(): Args {
  const args: Args = { budget: 1.5, dry: false, out: "extracted", meetings: [] };
  for (const raw of process.argv.slice(2)) {
    const a = raw.startsWith("--") ? raw.slice(2) : raw;
    if (!raw.startsWith("--")) {
      args.meetings.push(raw);
      continue;
    }
    if (a === "dry") args.dry = true;
    else if (a.startsWith("budget=")) args.budget = Number(a.slice(7));
    else if (a.startsWith("out=")) args.out = a.slice(4);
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

const EXTRACT_SCHEMA = makeStrict(z.toJSONSchema(obligationsSchema) as JsonObject);

/* --- Вызов модели (тот же клиент, что в r55-experiment.ts) --- */

class FatalError extends Error {}

let totalCost = 0;

function costOf(promptTokens: number, completionTokens: number): number {
  const [pIn, pOut] = PRICE_RUB;
  return (promptTokens / 1e6) * pIn + (completionTokens / 1e6) * pOut;
}

type ExtractMeta = {
  attempts: number;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
};

async function extractWithRetry(
  apiKey: string,
  transcript: string,
  budget: number,
): Promise<{ obligations: Obligation[]; meta: ExtractMeta }> {
  const meta: ExtractMeta = { attempts: 0, promptTokens: 0, completionTokens: 0, latencyMs: 0 };
  const body = {
    model: MODEL,
    max_tokens: 4_000,
    messages: [
      { role: "system", content: EXTRACT_PROMPT },
      { role: "user", content: extractUserMessage(transcript) },
    ],
    response_format: {
      type: "json_schema",
      json_schema: { name: "obligations", strict: true, schema: EXTRACT_SCHEMA },
    },
  };
  let lastError: string | null = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    // Бюджет-страж: остановка ДО нового платного вызова.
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
      const parsed = obligationsSchema.safeParse(JSON.parse(content));
      if (!parsed.success) {
        lastError = `Не прошёл Zod-схему: ${parsed.error.issues[0]?.path.join(".")}`;
        continue;
      }
      return { obligations: normalizeObligations(parsed.data.obligations), meta };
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

/* --- Основной цикл --- */

type ExtractRecord = {
  n: string;
  title: string;
  ok: boolean;
  error?: string;
  obligations?: Obligation[];
  meta?: ExtractMeta;
  costRub: number;
  totalMs: number;
  transcriptChars: number;
};

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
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

  const OUT_DIR = path.join(OUT_BASE, args.out);
  mkdirSync(OUT_DIR, { recursive: true });
  if (args.dry) {
    const chars = meetings.map((m) => m.text.length);
    const sum = chars.reduce((a, b) => a + b, 0);
    // Грубая оценка: RU-текст ≈ 2.7 симв/токен; промпт+схема ≈ 1300 входных;
    // выход ≈ 350 токенов/встреча. Оценка консервативная, страж реальный.
    const inTok = sum / 2.7 + 1300 * meetings.length;
    const outTok = 350 * meetings.length;
    const est = costOf(inTok, outTok);
    console.log(
      `DRY: встреч ${meetings.length}, символов ${sum} (мин ${Math.min(...chars)}, медиана ${percentile([...chars].sort((a, b) => a - b), 50)}, макс ${Math.max(...chars)}); оценка стоимости ≈ ${est.toFixed(3)} ₽ (страж ${args.budget} ₽)`,
    );
    return;
  }

  const apiKey = getApiKey();
  let spent = 0;
  let done = 0;
  const failed: Array<{ n: string; error: string }> = [];
  const latencies: number[] = [];
  const startedAll = Date.now();

  for (const meeting of meetings) {
    const outPath = path.join(OUT_DIR, `${meeting.n}.json`);
    if (existsSync(outPath)) {
      const prev = JSON.parse(readFileSync(outPath, "utf8")) as ExtractRecord;
      if (prev.ok) {
        // докачка: успешные файлы не перезапрашиваются
        spent += prev.costRub;
        totalCost = Math.max(totalCost, spent);
        done += 1;
        latencies.push(prev.meta?.latencyMs ?? 0);
        continue;
      }
      // неуспешная запись — разрешаем повторную попытку (файл перезапишется)
      console.log(`  ${meeting.n}: повтор после ошибки «${prev.error ?? "?"}»`);
    }
    const started = Date.now();
    try {
      const { obligations, meta } = await extractWithRetry(apiKey, meeting.text, args.budget);
      const rec: ExtractRecord = {
        n: meeting.n,
        title: meeting.title,
        ok: true,
        obligations,
        meta,
        costRub: costOf(meta.promptTokens, meta.completionTokens),
        totalMs: Date.now() - started,
        transcriptChars: meeting.text.length,
      };
      writeFileSync(outPath, JSON.stringify(rec, null, 2));
      spent += rec.costRub;
      done += 1;
      latencies.push(meta.latencyMs);
      console.log(
        `  ${meeting.n}: обязательств ${obligations.length}, ${rec.costRub.toFixed(4)} ₽, ${meta.latencyMs} мс`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof FatalError && message.startsWith("Бюджет")) {
        console.error(message);
        failed.push({ n: meeting.n, error: "budget-guard" });
        break;
      }
      const rec: ExtractRecord = {
        n: meeting.n,
        title: meeting.title,
        ok: false,
        error: message.slice(0, 200),
        costRub: 0,
        totalMs: Date.now() - started,
        transcriptChars: meeting.text.length,
      };
      writeFileSync(outPath, JSON.stringify(rec, null, 2));
      failed.push({ n: meeting.n, error: rec.error ?? "?" });
    }
  }

  latencies.sort((a, b) => a - b);
  console.log(
    `\nИтог: готово ${done}/${meetings.length}, израсходовано ${spent.toFixed(4)} ₽ (страж ${args.budget} ₽), время ${Math.round((Date.now() - startedAll) / 1000)} с`,
  );
  if (latencies.length > 0) {
    console.log(
      `Латентность экстракции: медиана ${percentile(latencies, 50)} мс, p95 ${percentile(latencies, 95)} мс`,
    );
  }
  if (failed.length > 0) {
    console.log(`Не удалось: ${failed.map((f) => `${f.n} — ${f.error}`).join("; ")}`);
    process.exit(1);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
