/**
 * Прогон корпуса встреч по экономичным моделям RouterAI.
 *
 * Использует ТОТ ЖЕ системный промпт и ТУ ЖЕ JSON-схему, что и приложение
 * (lib/prompt.ts, lib/schemas.ts), и тот же формат запроса, что lib/llm.ts.
 * Ретраев нет: измеряется поведение модели в один вызов.
 *
 * Запуск:
 *   ROUTERAI_API_KEY=… npx tsx scripts/benchmark.ts [id_модели ...]
 * Ключ берётся из окружения или из Keychain (prof/routerai).
 *
 * Результаты: docs/llm-research/results/<модель>/<n>.json + summary.json
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

import { z } from "zod";

import { SYSTEM_PROMPT } from "../lib/prompt";
import {
  llmMeetingResultSchema,
  normalizeModelResult,
} from "../lib/schemas";

const API_URL = "https://routerai.ru/api/v1/chat/completions";
const REQUEST_TIMEOUT_MS = 30_000;
const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, "docs", "llm-research", "results");

/** Цены RouterAI ₽ за 1M токенов (каталог 18.12.2026). */
const PRICES_RUB: Record<string, [number, number]> = {
  "anthropic/claude-haiku-5.5": [10.83, 54.14],
  "openai/gpt-5.4-nano": [22.74, 142.11],
  "deepseek/deepseek-v4.1-flash-1214": [5.31, 33.35],
};

const DEFAULT_MODELS = Object.keys(PRICES_RUB);

function getApiKey(): string {
  const fromEnv = process.env.ROUTERAI_API_KEY;
  if (fromEnv) return fromEnv;
  return execFileSync(
    "security",
    ["find-generic-password", "-s", "prof/routerai", "-w"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).trim();
}

type Meeting = { n: number; title: string; text: string };

function parseCorpus(corpusPath: string): Meeting[] {
  const raw = readFileSync(corpusPath, "utf8");
  const meetings: Meeting[] = [];
  const re = /^## Встреча (\d+) — (.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    const start = match.index + match[0].length;
    const nextHeading = raw.indexOf("\n## ", start);
    let body = raw.slice(start, nextHeading === -1 ? raw.length : nextHeading);
    // Структура встречи: строка «Проверяет: …», затем расшифровка,
    // затем блок «**Ожидание…**» — в модель уходит только расшифровка.
    body = body.replace(/^[\s\S]*?Проверяет:[^\n]*\n/, "");
    const expectationIdx = body.indexOf("**Ожидание");
    if (expectationIdx !== -1) {
      body = body.slice(0, expectationIdx);
    }
    const text = body.trim();
    meetings.push({ n: Number(match[1]), title: match[2].trim(), text });
  }
  return meetings;
}

function makeStrict(schema: z.ZodTypeAny): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ...(z.toJSONSchema(schema) as Record<string, unknown>),
  };
  const walk = (node: Record<string, unknown>): Record<string, unknown> => {
    const copy: Record<string, unknown> = { ...node };
    if (copy.type === "object") {
      copy.additionalProperties = false;
      const props = copy.properties;
      if (props && typeof props === "object" && !Array.isArray(props)) {
        const next: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(props as Record<string, unknown>)) {
          next[key] = value && typeof value === "object" ? walk(value as Record<string, unknown>) : value;
        }
        copy.properties = next;
      }
    }
    const items = copy.items;
    if (Array.isArray(items)) {
      copy.items = items.map((v) => (v && typeof v === "object" ? walk(v as Record<string, unknown>) : v));
    } else if (items && typeof items === "object") {
      copy.items = walk(items as Record<string, unknown>);
    }
    for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"] as const) {
      if (Array.isArray(copy[key])) {
        copy[key] = (copy[key] as unknown[]).map((v) =>
          v && typeof v === "object" ? walk(v as Record<string, unknown>) : v,
        );
      }
    }
    for (const key of ["$defs", "definitions"] as const) {
      const defs = copy[key];
      if (defs && typeof defs === "object" && !Array.isArray(defs)) {
        const next: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(defs as Record<string, unknown>)) {
          next[k] = v && typeof v === "object" ? walk(v as Record<string, unknown>) : v;
        }
        copy[key] = next;
      }
    }
    return copy;
  };
  return walk(out);
}

type CallResult = {
  model: string;
  meeting: number;
  title: string;
  ok: boolean;
  valid_schema: boolean;
  error?: string;
  latency_ms: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  cost_rub?: number;
  summary?: string;
  tasks?: Array<{ title: string; assignee: string | null; deadline: string | null }>;
};

async function callModel(
  apiKey: string,
  model: string,
  meeting: Meeting,
): Promise<CallResult> {
  const base: CallResult = {
    model,
    meeting: meeting.n,
    title: meeting.title,
    ok: false,
    valid_schema: false,
    latency_ms: 0,
  };
  const body = {
    model,
    max_tokens: 8_000,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: `<transcript>\n${meeting.text}\n</transcript>` },
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "meeting_result",
        strict: true,
        schema: makeStrict(llmMeetingResultSchema),
      },
    },
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const started = Date.now();
  try {
    const response = await fetch(API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    base.latency_ms = Date.now() - started;
    if (!response.ok) {
      base.error = `HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`;
      return base;
    }
    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string | null } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    base.ok = true;
    base.prompt_tokens = payload.usage?.prompt_tokens;
    base.completion_tokens = payload.usage?.completion_tokens;
    const price = PRICES_RUB[model];
    if (price && base.prompt_tokens != null && base.completion_tokens != null) {
      base.cost_rub =
        (base.prompt_tokens / 1e6) * price[0] + (base.completion_tokens / 1e6) * price[1];
    }
    const content = payload.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.trim() === "") {
      base.error = "Пустой content";
      return base;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch {
      base.error = "Content не JSON";
      return base;
    }
    const parsed = llmMeetingResultSchema.safeParse(raw);
    if (!parsed.success) {
      base.error = "Не прошёл Zod-схему";
      return base;
    }
    const normalized = normalizeModelResult(parsed.data);
    if (!normalized.success) {
      base.error = "Не прошёл нормализацию";
      return base;
    }
    base.valid_schema = true;
    base.summary = normalized.data.summary;
    base.tasks = normalized.data.tasks;
    return base;
  } catch (error) {
    base.latency_ms = Date.now() - started;
    base.error =
      error instanceof Error && error.name === "AbortError"
        ? `Таймаут ${REQUEST_TIMEOUT_MS} мс`
        : String(error).slice(0, 200);
    return base;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const models = process.argv.slice(2).length > 0 ? process.argv.slice(2) : DEFAULT_MODELS;
  const meetings = parseCorpus(path.join(ROOT, "docs", "llm-research", "CORPUS.md"));
  if (meetings.length === 0) throw new Error("Корпус не распознан");
  const apiKey = getApiKey();
  console.log(`Моделей: ${models.length}, встреч: ${meetings.length}, вызовов: ${models.length * meetings.length}`);

  mkdirSync(OUT_DIR, { recursive: true });
  for (const model of models) {
    const modelDir = path.join(OUT_DIR, model.replaceAll("/", "_"));
    mkdirSync(modelDir, { recursive: true });
    const results: CallResult[] = [];
    for (const meeting of meetings) {
      const result = await callModel(apiKey, model, meeting);
      results.push(result);
      writeFileSync(path.join(modelDir, `${meeting.n}.json`), JSON.stringify(result, null, 2));
      console.log(
        `[${model}] №${meeting.n}: ${result.ok ? (result.valid_schema ? "ok" : `НЕВАЛИДНО (${result.error})`) : `ОШИБКА (${result.error})`}` +
          ` ${result.latency_ms} мс` +
          (result.cost_rub != null ? `, ${result.cost_rub.toFixed(4)}₽` : ""),
      );
    }
    writeFileSync(path.join(modelDir, "summary.json"), JSON.stringify(results, null, 2));
  }
  console.log("Готово:", OUT_DIR);
}

main();
