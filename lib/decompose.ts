/**
 * R5.7 TASK DECOMPOSITION — декомпозиция анализа встречи на шесть
 * специализированных LLM-операций (D1 META, D2 SUMMARY, D3 TASKS,
 * D4 EVENTS, D5 DECISIONS, D6 ATTRIBUTION) + детерминированная сборка.
 *
 * Требования владельца (19.12.2026), зашитые в дизайн:
 *  - каждая операция получает исходный транскрипт целиком и выполняется
 *    независимо (параллельно; здесь только типы, промпты и чистая сборка);
 *  - поручения привязаны к дословным цитатам и уникальным идентификаторам
 *    (внутренние OB-id операций, финальные T-001… от сборки);
 *  - пересечение цитаты поручения с событием НЕ является основанием для
 *    исключения поручения: конфликт классификаций порождает запрос на
 *    верификацию (VERIFY), а не удаление;
 *  - конфликт атрибуции (исполнитель/срок между D3 и D6) — тоже верификация,
 *    без вердикта остаётся формулировка D3 + пометка unresolved;
 *  - отсутствующая часть = partial: полный анализ не засчитан.
 *
 * Модуль чистый (без API-вызовов и секретов) — вызовы в scripts/r57-*.
 * Не содержит имён встреч, номеров сценариев и эталонных ключей.
 */

import { z } from "zod";

/* --- Части декомпозиции: схемы и нормализация ------------------------- */

/** D1 META: тема и участники. */
export const metaSchema = z.object({
  title: z.string().min(1).max(300),
  participants: z.array(z.string().min(1).max(120)).max(20),
});
export type MetaRaw = z.infer<typeof metaSchema>;
export interface MetaPart {
  title: string;
  participants: string[];
}

/** D2 SUMMARY: пункты обсуждения с цитатами. */
const summaryPointSchema = z.object({
  text: z.string().min(1).max(600),
  sourceQuote: z.string().min(2).max(600),
});
export const summarySchema = z.object({
  points: z.array(summaryPointSchema).max(12),
});
export type SummaryRaw = z.infer<typeof summarySchema>;
export interface SummaryPoint {
  text: string;
  sourceQuote: string;
}

/**
 * D3 TASKS: поручения с цитатами и id. База — посегментный экстрактор
 * R5.6 v2 (правила сохранены); зоны неопределённости «поручение vs событие»
 * разрешаются не промптом, а конфликт-верификацией с D4 (требование
 * владельца: пересечение — не основание для исключения).
 */
export const decomposedTaskSchema = z.object({
  id: z.string().min(1).max(16),
  action: z.string().min(2).max(400),
  sourceQuote: z.string().min(2).max(600),
  assigneeMention: z.string().max(200),
  deadlineMention: z.string().max(200),
  condition: z.string().max(200),
});
export const tasksPartSchema = z.object({
  obligations: z.array(decomposedTaskSchema).max(30),
});
export type DecomposedTaskRaw = z.infer<typeof decomposedTaskSchema>;
export interface DecomposedTask {
  id: string;
  action: string;
  sourceQuote: string;
  assigneeMention: string | null;
  deadlineMention: string | null;
  condition: string | null;
}

/** D4 EVENTS: календарные события с организационными атрибутами. */
const eventSchema = z.object({
  id: z.string().min(1).max(16),
  description: z.string().min(1).max(400),
  sourceQuote: z.string().min(2).max(600),
  logistics: z.array(z.string().min(2).max(600)).max(10),
});
export const eventsPartSchema = z.object({
  events: z.array(eventSchema).max(20),
});
export type EventRaw = z.infer<typeof eventSchema>;
export interface EventPart {
  id: string;
  description: string;
  sourceQuote: string;
  logistics: string[];
}

/** D5 DECISIONS: принятые решения с цитатами. */
const decisionSchema = z.object({
  id: z.string().min(1).max(16),
  text: z.string().min(1).max(400),
  sourceQuote: z.string().min(2).max(600),
});
export const decisionsPartSchema = z.object({
  decisions: z.array(decisionSchema).max(20),
});
export type DecisionRaw = z.infer<typeof decisionSchema>;
export interface DecisionPart {
  id: string;
  text: string;
  sourceQuote: string;
}

/** D6 ATTRIBUTION: независимая атрибуция каждого обязательства. */
const attributionSchema = z.object({
  id: z.string().min(1).max(16),
  actionCore: z.string().min(1).max(300),
  sourceQuote: z.string().min(2).max(600),
  assignee: z.string().max(200),
  deadline: z.string().max(200),
  condition: z.string().max(300),
  dependsOn: z.string().max(300),
});
export const attributionPartSchema = z.object({
  attributions: z.array(attributionSchema).max(30),
});
export type AttributionRaw = z.infer<typeof attributionSchema>;
export interface Attribution {
  id: string;
  actionCore: string;
  sourceQuote: string;
  assignee: string | null;
  deadline: string | null;
  condition: string | null;
  dependsOn: string | null;
}

const clean = (s: string, max: number): string | null => {
  const t = s.trim().slice(0, max);
  return t === "" ? null : t;
};

export function normalizeMeta(raw: MetaRaw): MetaPart {
  return {
    title: raw.title.trim().slice(0, 200),
    participants: raw.participants.map((p) => p.trim().slice(0, 60)).filter((p) => p !== ""),
  };
}

export function normalizeSummary(raw: SummaryRaw): SummaryPoint[] {
  return raw.points.map((p) => ({
    text: p.text.trim().slice(0, 300),
    sourceQuote: p.sourceQuote.trim().slice(0, 140),
  }));
}

export function normalizeTasks(raw: { obligations: DecomposedTaskRaw[] }): DecomposedTask[] {
  return raw.obligations.map((ob) => ({
    id: ob.id.trim().slice(0, 16),
    action: ob.action.trim().slice(0, 200),
    sourceQuote: ob.sourceQuote.trim().slice(0, 140),
    assigneeMention: clean(ob.assigneeMention, 60),
    deadlineMention: clean(ob.deadlineMention, 90),
    condition: clean(ob.condition, 120),
  }));
}

export function normalizeEvents(raw: { events: EventRaw[] }): EventPart[] {
  return raw.events.map((ev) => ({
    id: ev.id.trim().slice(0, 16),
    description: ev.description.trim().slice(0, 200),
    sourceQuote: ev.sourceQuote.trim().slice(0, 140),
    logistics: ev.logistics.map((l) => l.trim().slice(0, 140)).filter((l) => l !== ""),
  }));
}

export function normalizeDecisions(raw: { decisions: DecisionRaw[] }): DecisionPart[] {
  return raw.decisions.map((d) => ({
    id: d.id.trim().slice(0, 16),
    text: d.text.trim().slice(0, 200),
    sourceQuote: d.sourceQuote.trim().slice(0, 140),
  }));
}

export function normalizeAttributions(raw: { attributions: AttributionRaw[] }): Attribution[] {
  return raw.attributions.map((a) => ({
    id: a.id.trim().slice(0, 16),
    actionCore: a.actionCore.trim().slice(0, 120),
    sourceQuote: a.sourceQuote.trim().slice(0, 140),
    assignee: clean(a.assignee, 60),
    deadline: clean(a.deadline, 90),
    condition: clean(a.condition, 150),
    dependsOn: clean(a.dependsOn, 150),
  }));
}

/* --- Промпты шести операций (замораживаются до прогонов) -------------- */

export const DECOMPOSE_PROMPTS: Record<"meta" | "summary" | "tasks" | "events" | "decisions" | "attribution", string> = {
  meta: `Ты извлекаешь метаданные из транскрипта рабочей встречи. Верни только JSON по заданной схеме.

Правила:
1. title — тема встречи коротко (до 100 символов), по существу обсуждения.
2. participants — все участники встречи: имена и/или роли дословно из транскрипта, без дублей. Если участник упомянут только в переписке реплик («Марк:», «Лея:») — включи его.`,
  summary: `Ты составляешь резюме обсуждения по транскрипту рабочей встречи. Верни только JSON по заданной схеме.

Правила:
1. 2–6 пунктов; каждый пункт — законченный факт обсуждения: решение, показатель, риск, статус, договорённость.
2. Каждый пункт сопровождается sourceQuote — дословным непрерывным фрагментом транскрипта (до 140 символов), подтверждающим пункт. Пересказ фрагмента вместо цитаты запрещён.
3. Только факты из текста; без вводных фраз («на встрече обсудили»), без markdown.
4. Включи ключевые принятые решения; предложения без решения — не решения.`,
  tasks: `Ты извлекаешь поручения из транскриптов рабочих встреч. Верни только JSON по заданной схеме.

Поручение — конкретное действие, принятое или взятое на встрече: поручение, обещание от первого лица, договорённость, требование в адрес конкретного лица.

Правила:
1. Посегментность: одно поручение — одна реплика и одно предложение. Объединять несколько действий в одно запрещено.
2. sourceQuote — дословный непрерывный фрагмент транскрипта (до 140 символов), подтверждающий поручение. Пересказ запрещён.
3. Не включай: предложения, по которым решение не принято; планы «вернуться к вопросу позже»; обсуждения без решения; сообщения о уже сделанном без будущего действия.
4. assigneeMention — имя или роль исполнителя дословно из транскрипта; если не назван — "".
5. deadlineMention — дословный фрагмент про срок (дата, день недели, время, «до X», «после Y»); если срока нет — "". Не вычисляй даты.
6. condition — дословный фрагмент условия («если…», «в случае…», «после…», «как только…»); если действие безусловное — "".
7. id — короткая метка o1, o2, … по порядку появления в транскрипте.`,
  events: `Ты извлекаешь запланированные календарные события из транскрипта рабочей встречи. Верни только JSON по заданной схеме.

Событие — пункт календаря: встреча, созвон, показ, вебинар, презентация с датой/времём или договорённостью «когда». Поставка товаров и документов — не событие (это обязательство, не календарь).

Правила:
1. description — что за событие и когда (до 150 символов), дословные формулировки времени.
2. sourceQuote — дословный непрерывный фрагмент транскрипта (до 140 символов), подтверждающий событие.
3. logistics — организационные действия вокруг события, прямо договорённые на встрече: бронирование помещения, отправка приглашений, рассылка ссылок, подготовка помещения. Каждое — дословный фрагмент транскрипта (до 140 символов). Если таких нет — пустой массив.
4. id — короткая метка e1, e2, … по порядку.`,
  decisions: `Ты извлекаешь принятые решения из транскрипта рабочей встречи. Верни только JSON по заданной схеме.

Решение — то, что на встрече утверждено или согласовано. Предложение без принятого решения — не решение.

Правила:
1. text — что решено (до 200 символов), по существу.
2. sourceQuote — дословный непрерывный фрагмент транскрипта (до 140 символов), подтверждающий решение.
3. id — короткая метка d1, d2, … по порядку.`,
  attribution: `Ты независимо извлекаешь атрибуции обязательств из транскрипта рабочей встречи. Верни только JSON по заданной схеме.

Для каждого поручения, обещания или договорённости о действии укажи полную атрибуцию. Опирайся только на транскрипт.

Правила:
1. Посегментность: одна атрибуция — одно обязательство (одна реплика, одно действие).
2. actionCore — ядро действия (до 80 символов): что именно должно быть сделано.
3. sourceQuote — дословный непрерывный фрагмент транскрипта (до 140 символов), подтверждающий обязательство. Пересказ запрещён.
4. assignee — исполнитель дословно из транскрипта; если не назван — "".
5. deadline — срок дословно из транскрипта («до четверга», «к 20 декабря»); если срока нет — "". Не вычисляй даты.
6. condition — дословный фрагмент условия выполнения («если…», «после…», «в случае…»); если безусловное — "".
7. dependsOn — от чего зависит выполнение (другое поручение, событие, чьё-то подтверждение) — дословный фрагмент; если независимо — "".
8. id — короткая метка a1, a2, … по порядку.`,
};

export function decomposeUserMessage(transcript: string): string {
  return `<transcript>\n${transcript}\n</transcript>`;
}

/* --- Верификация конфликтов (вызовы из скрипта, логика здесь) --------- */

export interface VerifyRequest {
  conflictId: string;
  type: "classification" | "assignee" | "deadline";
  action: string;
  opinionA: string;
  opinionB: string;
}

export const verifySchema = z.object({
  resolution: z.enum(["task", "event", "info"]),
  assigneeMention: z.string().max(200),
  deadlineMention: z.string().max(200),
  sourceQuote: z.string().max(600),
  reason: z.string().max(400),
});
export type VerifyRaw = z.infer<typeof verifySchema>;
export interface VerifyVerdict {
  conflictId: string;
  resolution: "task" | "event" | "info";
  assigneeMention: string | null;
  deadlineMention: string | null;
  sourceQuote: string | null;
  reason: string;
}

export function normalizeVerdict(raw: VerifyRaw, conflictId: string): VerifyVerdict {
  return {
    conflictId,
    resolution: raw.resolution,
    assigneeMention: clean(raw.assigneeMention, 60),
    deadlineMention: clean(raw.deadlineMention, 90),
    sourceQuote: clean(raw.sourceQuote, 140),
    reason: raw.reason.trim().slice(0, 200),
  };
}

export const VERIFY_PROMPT = `Ты арбитр разногласий при анализе транскрипта рабочей встречи. Тебе дают спорное утверждение и два мнения разных анализов. Опирайся только на транскрипт. Верни только JSON по заданной схеме.

Правила:
1. resolution — что сказано в транскрипте по существу спора: "task" — есть принятое обязательство о действии; "event" — только календарное событие без обязательства; "info" — сообщение о сделанном/справка без будущего действия.
2. Для споров об исполнителе или сроке заполни assigneeMention/deadlineMention дословно из транскрипта ("" если не назван); для споров классификации оставь "".
3. sourceQuote — дословный фрагмент транскрипта (до 140 символов), на котором основан вердикт.
4. reason — краткое обоснование (до 200 символов).`;

export function verifyUserMessage(transcript: string, req: VerifyRequest): string {
  return [
    `<transcript>`,
    transcript,
    `</transcript>`,
    ``,
    `<dispute>`,
    `Утверждение: ${req.action}`,
    `Цитата утверждения: ${req.opinionA}`,
    `Мнение второго анализа: ${req.opinionB}`,
    `Тип спора: ${req.type}`,
    `</dispute>`,
  ].join("\n");
}

/* --- Нормализация и сопоставление цитат -------------------------------- */

export function normText(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").replace(/[^a-zа-я0-9]+/g, " ").trim();
}

export function contentTokens(s: string, minLen: number): string[] {
  const stop = new Set([
    "это", "как", "что", "чтобы", "когда", "для", "него", "него", "тому", "такой",
    "если", "тогда", "чтоб", "они", "него", "все", "всё", "мой", "дня", "дней",
    "есть", "было", "будет", "можно", "нужно", "надо", "очень", "также", "итак",
    "или", "еще", "ещё", "уже", "там", "тут", "нам", "нам", "вам", "им", "их",
    "про", "под", "при", "без", "над", "мне", "тебе", "себе", "свою", "свои",
  ]);
  const stem = (t: string): string => {
    let x = t;
    if (x.length >= 5 && x.endsWith("ть")) x = x.slice(0, -2);
    if (x.length >= 3 && /[аеиоуыэюяь]$/.test(x)) x = x.slice(0, -1);
    return x;
  };
  return normText(s)
    .split(" ")
    .filter((t) => t.length >= minLen && !stop.has(t))
    .map(stem);
}

/** Доля токенов `need`, покрытая токенами `have`. Пустой need → 1. */
export function tokenCoverage(need: string[], have: Set<string>): number {
  if (need.length === 0) return 1;
  let hit = 0;
  for (const t of need) if (have.has(t)) hit += 1;
  return hit / need.length;
}

/**
 * Сила пересечения цитат: число общих содержательных токенов и признак
 * подстроки (нормализованная цитата одной входит в другую, ≥8 символов).
 */
export function quoteOverlapStrength(a: string, b: string): { shared: number; substring: boolean } {
  const ta = contentTokens(a, 4);
  const tb = new Set(contentTokens(b, 4));
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared += 1;
  const na = normText(a);
  const nb = normText(b);
  const substring = (na.length >= 8 && nb.includes(na)) || (nb.length >= 8 && na.includes(nb));
  return { shared, substring };
}

/**
 * Конфликт/матчинг: подстрока или ≥2 общих содержательных токена.
 * Одного общего слова (например, упоминания события в чужом поручении)
 * недостаточно — требование владельца: пересечение не основание для
 * исключения, а слабое пересечение и не конфликт.
 */
export function quotesOverlap(a: string, b: string): boolean {
  const { shared, substring } = quoteOverlapStrength(a, b);
  return substring || shared >= 2;
}

/**
 * Дедупликация: одно и то же поручение. Строже конфликта: подстрока,
 * либо ≥3 общих токенов при покрытии короткой цитаты ≥0.6.
 */
export function quotesSimilar(a: string, b: string): boolean {
  const { shared, substring } = quoteOverlapStrength(a, b);
  if (substring) return true;
  if (shared < 3) return false;
  const ta = contentTokens(a, 4);
  const tb = new Set(contentTokens(b, 4));
  const [short, long] = ta.length <= tb.size ? [ta, tb] : [contentTokens(b, 4), new Set(contentTokens(a, 4))];
  let hit = 0;
  for (const t of short) if (long.has(t)) hit += 1;
  return short.length > 0 && hit / short.length >= 0.6;
}

/** Совпадение атрибуции (имя/срок) по ядрам токенов (без учёта падежей). */
export function mentionMatches(a: string | null, b: string | null): boolean {
  const ta = a ? contentTokens(a, 3) : [];
  const tb = b ? new Set(contentTokens(b, 3)) : new Set<string>();
  if (ta.length === 0 && tb.size === 0) return true;
  if (ta.length === 0 || tb.size === 0) return false;
  return ta.every((t) => tb.has(t));
}

/* --- Сборка: чистая, детерминированная, с конфликтами ------------------ */

export interface DecomposeParts {
  meta: MetaPart | null;
  summary: SummaryPoint[] | null;
  tasks: DecomposedTask[] | null;
  events: EventPart[] | null;
  decisions: DecisionPart[] | null;
  attributions: Attribution[] | null;
}

export interface TraceTask {
  finalId: string;
  sourceObId: string;
  action: string;
  sourceQuote: string;
  quoteGrounded: boolean;
  assigneeSource: "D3" | "VERIFY" | "D6-consent";
  deadlineSource: "D3" | "VERIFY" | "D6-consent";
  dependsOn: string | null;
}

export interface ConflictRecord {
  conflictId: string;
  type: "classification" | "assignee" | "deadline";
  taskObId: string;
  action: string;
  opinionA: string;
  opinionB: string;
  verdict: VerifyVerdict | null;
  applied: boolean;
}

export interface DraftTask {
  finalId: string;
  task: {
    title: string;
    description: string;
    requirements: string[];
    assignee: string | null;
    deadline: string | null;
  };
}

export interface MergeOutcome {
  /** Черновик финального результата (до верификации — с формулировками D3). */
  result: {
    summary: string;
    tasks: DraftTask[];
  };
  trace: TraceTask[];
  /** Задачи, исключённые вердиктом верификации (с аудит-следом). */
  excluded: Array<{ finalId: string; sourceObId: string; action: string; verdict: VerifyVerdict }>;
  conflicts: ConflictRecord[];
  /** Конфликты, оставшиеся без вердикта (задача осталась, формулировка D3). */
  unresolved: ConflictRecord[];
  /** Отсутствующие части; непустой список = partial (не полный анализ). */
  partial: string[];
  isPartial: boolean;
  /** Обязательства kind=task, отсеянные дедупликацией (аудит). */
  deduped: Array<{ sourceObId: string; action: string }>;
  tasksOverflow: number;
}

const MAX_TASKS = 20;

/**
 * Детерминированная сборка из шести частей. Не удаляет задачи по
 * пересечению с событием: конфликт уходит в conflicts для верификации.
 */
export function mergeDecomposed(parts: DecomposeParts, transcript: string): MergeOutcome {
  const partial: string[] = [];
  if (!parts.meta) partial.push("meta");
  if (!parts.summary) partial.push("summary");
  if (!parts.tasks) partial.push("tasks");
  if (!parts.events) partial.push("events");
  if (!parts.decisions) partial.push("decisions");
  if (!parts.attributions) partial.push("attribution");

  const summaryText = parts.summary
    ? parts.summary.map((p) => `• ${p.text}`).join("\n").slice(0, 2000)
    : "";

  // Дедупликация задач по похожести цитат (строгая: одно и то же поручение).
  const deduped: Array<{ sourceObId: string; action: string }> = [];
  const kept: DecomposedTask[] = [];
  for (const ob of parts.tasks ?? []) {
    const dup = kept.find((k) => quotesSimilar(k.sourceQuote, ob.sourceQuote));
    if (dup) {
      deduped.push({ sourceObId: ob.id, action: ob.action });
      continue;
    }
    kept.push(ob);
  }

  // Порядок финальных ID — по позиции цитаты в транскрипте (детерминизм).
  const nt = normText(transcript);
  const byPosition = [...kept].sort((a, b) => {
    const ia = nt.indexOf(normText(a.sourceQuote).slice(0, 40));
    const ib = nt.indexOf(normText(b.sourceQuote).slice(0, 40));
    return (ia === -1 ? Number.MAX_SAFE_INTEGER : ia) - (ib === -1 ? Number.MAX_SAFE_INTEGER : ib);
  });

  const conflicts: ConflictRecord[] = [];
  let conflictSeq = 0;
  const newConflict = (
    type: ConflictRecord["type"],
    ob: DecomposedTask,
    opinionB: string,
  ): ConflictRecord => {
    conflictSeq += 1;
    const opinionA =
      type === "classification"
        ? `task`
        : type === "assignee"
          ? `исполнитель по TASKS: ${ob.assigneeMention ?? "—"}`
          : `срок по TASKS: ${ob.deadlineMention ?? "—"}`;
    return {
      conflictId: `c${conflictSeq}`,
      type,
      taskObId: ob.id,
      action: ob.action,
      opinionA,
      opinionB,
      verdict: null,
      applied: false,
    };
  };

  // Кросс-проверка событий: пересечение цитаты задачи с событием D4
  // (или его logistics) — конфликт классификации, НЕ удаление.
  for (const ob of byPosition) {
    for (const ev of parts.events ?? []) {
      if (quotesOverlap(ob.sourceQuote, ev.sourceQuote)) {
        conflicts.push(newConflict("classification", ob, `event: ${ev.description} (${ev.id})`));
        break;
      }
      const logi = ev.logistics.find((l) => quotesOverlap(ob.sourceQuote, l));
      if (logi) {
        conflicts.push(newConflict("classification", ob, `event-logistics: ${logi} (${ev.id})`));
        break;
      }
    }
  }

  // Атрибуция: матчинг D6 по цитатам, сверка исполнителя и срока.
  const attributionFor = (ob: DecomposedTask): Attribution | null => {
    let best: Attribution | null = null;
    let bestScore = 0;
    for (const a of parts.attributions ?? []) {
      if (!quotesOverlap(ob.sourceQuote, a.sourceQuote)) continue;
      const score = tokenCoverage(contentTokens(ob.action, 4), new Set(contentTokens(a.actionCore, 4)));
      if (score > bestScore) {
        best = a;
        bestScore = score;
      }
    }
    return best;
  };

  const draftTasks: DraftTask[] = [];
  const trace: TraceTask[] = [];
  const obToFinal = new Map<string, string>();
  for (const [i, ob] of byPosition.entries()) {
    if (i >= MAX_TASKS) break;
    const finalId = `T-${String(i + 1).padStart(3, "0")}`;
    obToFinal.set(ob.id, finalId);
    const attr = attributionFor(ob);
    const requirements: string[] = [];
    if (ob.condition) requirements.push(ob.condition);
    if (attr?.dependsOn && !mentionMatches(attr.dependsOn, ob.condition)) {
      requirements.push(attr.dependsOn);
    }
    let assigneeSource: TraceTask["assigneeSource"] = "D3";
    let deadlineSource: TraceTask["deadlineSource"] = "D3";
    if (attr) {
      const assigneeAgrees =
        mentionMatches(ob.assigneeMention, attr.assignee) &&
        (ob.assigneeMention !== null || attr.assignee === null);
      if (!assigneeAgrees) {
        conflicts.push(
          newConflict("assignee", ob, `исполнитель по ATTRIBUTION: ${attr.assignee ?? "—"} (${attr.id})`),
        );
      } else if (ob.assigneeMention && attr.assignee) {
        assigneeSource = "D6-consent";
      }
      const deadlineAgrees =
        mentionMatches(ob.deadlineMention, attr.deadline) &&
        (ob.deadlineMention !== null || attr.deadline === null);
      if (!deadlineAgrees) {
        conflicts.push(newConflict("deadline", ob, `срок по ATTRIBUTION: ${attr.deadline ?? "—"} (${attr.id})`));
      } else if (ob.deadlineMention && attr.deadline) {
        deadlineSource = "D6-consent";
      }
    }
    draftTasks.push({
      finalId,
      task: {
        title: ob.action,
        description: ob.sourceQuote,
        requirements,
        assignee: ob.assigneeMention,
        deadline: ob.deadlineMention,
      },
    });
    trace.push({
      finalId,
      sourceObId: ob.id,
      action: ob.action,
      sourceQuote: ob.sourceQuote,
      quoteGrounded: nt.includes(normText(ob.sourceQuote)) || nt.includes(normText(ob.sourceQuote).slice(0, 40)),
      assigneeSource,
      deadlineSource,
      dependsOn: attr?.dependsOn ?? null,
    });
  }

  return {
    result: { summary: summaryText, tasks: draftTasks },
    trace,
    excluded: [],
    conflicts,
    // Черновик: все конфликты пока не верифицированы.
    unresolved: [...conflicts],
    partial,
    isPartial: partial.length > 0,
    deduped,
    tasksOverflow: Math.max(0, byPosition.length - MAX_TASKS),
  };
}

/** Применение вердиктов верификации к черновику сборки. */
export function applyVerifyVerdicts(outcome: MergeOutcome, verdicts: VerifyVerdict[]): MergeOutcome {
  const byConflict = new Map(verdicts.map((v) => [v.conflictId, v]));
  const excludedFinal = new Set<string>();
  const excluded: MergeOutcome["excluded"] = [];
  const unresolved: ConflictRecord[] = [];
  const finalById = new Map(outcome.result.tasks.map((t) => [t.finalId, t]));
  const obToFinal = new Map(outcome.trace.map((t) => [t.sourceObId, t.finalId]));
  const traceByFinal = new Map(outcome.trace.map((t) => [t.finalId, t]));

  for (const conflict of outcome.conflicts) {
    const verdict = byConflict.get(conflict.conflictId) ?? null;
    conflict.verdict = verdict;
    if (!verdict) {
      unresolved.push(conflict);
      continue;
    }
    conflict.applied = true;
    const finalId = obToFinal.get(conflict.taskObId);
    if (conflict.type === "classification" && verdict.resolution !== "task" && finalId) {
      excludedFinal.add(finalId);
      const tr = traceByFinal.get(finalId);
      if (tr) excluded.push({ finalId, sourceObId: conflict.taskObId, action: tr.action, verdict });
    }
    const dt = finalId ? finalById.get(finalId) : undefined;
    if (dt && finalId && conflict.type === "assignee" && verdict.assigneeMention) {
      dt.task = { ...dt.task, assignee: verdict.assigneeMention };
      const tr = traceByFinal.get(finalId);
      if (tr) tr.assigneeSource = "VERIFY";
    }
    if (dt && finalId && conflict.type === "deadline" && verdict.deadlineMention) {
      dt.task = { ...dt.task, deadline: verdict.deadlineMention };
      const tr = traceByFinal.get(finalId);
      if (tr) tr.deadlineSource = "VERIFY";
    }
  }

  const tasks = outcome.result.tasks.filter((t) => !excludedFinal.has(t.finalId));
  return { ...outcome, result: { summary: outcome.result.summary, tasks }, excluded, unresolved, conflicts: outcome.conflicts };
}
