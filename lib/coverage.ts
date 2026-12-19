/**
 * R5.6 SEMANTIC COVERAGE CONTROL — сопоставление извлечённых обязательств
 * с результатом генерации (matchCoverage).
 *
 * Детерминированный слой (0 ₽, без LLM): по ядерным токенам считает покрытие
 * каждого обязательства задачами результата и каждой задачи — обязательствами
 * и транскриптом. Флаги:
 *   - LOST_TASK              — обязательство-поручение не покрыто ни одной задачей
 *   - HALLUCINATION_SUSPECT  — задача не покрыта обязательствами и слабо
 *                              подтверждается транскриптом
 *   - LOST_ASSIGNEE / LOST_DEADLINE_COVERAGE / LOST_CONDITION — полнота
 *     исполнителя, срока и условия у найденного поручения
 *
 * Quote-grounding (требование владельца): обязательство публикуется, только
 * если его sourceQuote дословно присутствует в транскрипте; без подтверждения
 * оно отбрасывается и фиксируется отдельно (dropped).
 *
 * Пороги передаются в opts — тюнинг выполняется офлайн на замороженной
 * экстракции (Фаза 0б) и не подгоняется под конкретные встречи.
 * Модуль не содержит имён встреч и эталонных ключей.
 */

import { norm, type ValidationIssue } from "./validate";
import type { Obligation } from "./extract";

/* ------------------------------------------------------------------ */
/* Ядра токенов: стоп-лист, минимальная длина, примитивный стем         */
/* ------------------------------------------------------------------ */

/**
 * Служебные слова: дискурс, модальность, универсальное время. Топика слова
 * («отчёт», «бюджет», «макет») в стоп-лист не входят — они и есть сигнал.
 */
const STOP_WORDS = new Set([
  "который", "которая", "которые", "которых", "чтобы", "также", "затем",
  "нужно", "нужен", "нужна", "буду", "будем", "будет", "будут", "давай",
  "давайте", "после", "перед", "сегодня", "завтра", "сейчас", "очень",
  "можно", "есть", "быть", "этого", "этот", "эта", "это", "эти", "всех",
  "все", "всё", "всей", "свой", "свои", "свою", "такой", "такая", "такое",
  "данный", "данная", "вопрос", "вопросы", "встреча", "встречи", "встречу",
  "неделя", "неделю", "недели", "время", "времени", "когда", "чтобы",
]);

const VOWEL_END = /[аеиоуыэюяь]$/;

/** Примитивный стем: «ть»-окончание, затем одна финальная гласная/ь.
 *  Порог 4 (не 5): покрывает падежи коротких имён и слов («Женя/Жене»,
 *  «Оля/Оле», «дела/дел») — без него склонённые формы не совпадают. */
function stem(token: string): string {
  let t = token;
  if (t.length >= 5 && t.endsWith("ть")) t = t.slice(0, -2);
  if (t.length >= 4 && VOWEL_END.test(t)) t = t.slice(0, -1);
  return t;
}

interface CoreOpts {
  /** Минимальная длина буквенного токена. */
  minLen?: number;
  /** Учитывать числовые токены («16:00» → «16») — нужно для сроков. */
  numeric?: boolean;
}

/**
 * Ядра текста: нормализация → токены → стоп-лист и минимальная длина →
 * стем. Буквенные токены ≥ minLen, числовые ≥ 2 символов (если numeric).
 */
export function coresOf(text: string, opts: CoreOpts = {}): string[] {
  const minLen = opts.minLen ?? 4;
  const numeric = opts.numeric ?? true;
  const out = new Set<string>();
  for (const raw of norm(text).match(/[a-zа-я0-9]+/g) ?? []) {
    if (/^\d+$/.test(raw)) {
      if (numeric && raw.length >= 2) out.add(raw);
      continue;
    }
    if (raw.length < minLen || STOP_WORDS.has(raw)) continue;
    out.add(stem(raw));
  }
  return [...out];
}

/** Совпадение ядер: равенство либо общий префикс (допуск ±3 символа). */
function coreMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (/^\d+$/.test(a) || /^\d+$/.test(b)) return false;
  const min = Math.min(a.length, b.length);
  if (min < 4) return false;
  return (a.startsWith(b) || b.startsWith(a)) && Math.abs(a.length - b.length) <= 3;
}

/** Доля ядер need, найденных в have. Пустой need → 1 (судить не о чем). */
function coverageFrac(need: string[], have: string[]): number {
  if (need.length === 0) return 1;
  const hit = need.filter((n) => have.some((h) => coreMatch(n, h))).length;
  return hit / need.length;
}

/* ------------------------------------------------------------------ */
/* Quote-grounding: подтверждение обязательства транскриптом            */
/* ------------------------------------------------------------------ */

/**
 * Грубая проекция «буквы и цифры»: устойчива к различиям пунктуации и
 * пробелов, но сохраняет порядок слов — контейнмент остаётся строгим.
 */
function groundKey(s: string): string {
  return norm(s).replace(/[^a-zа-я0-9]/g, "");
}

export function isGroundedInTranscript(ob: Obligation, transcript: string): boolean {
  const q = norm(ob.sourceQuote).replace(/[.…\s]+$/, "");
  const t = norm(transcript);
  if (q.length >= 8 && t.includes(q)) return true;
  const qk = groundKey(q);
  if (qk.length < 8) return false;
  return groundKey(t).includes(qk);
}

/** Дедупликация обязательств с одинаковым ядром действия и цитатой. */
export function dedupeObligations(obs: Obligation[]): Obligation[] {
  const seen = new Set<string>();
  const out: Obligation[] = [];
  for (const ob of obs) {
    const key = [...coresOf(ob.action)].sort().join("|") + "#" + norm(ob.sourceQuote).slice(0, 40);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ob);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* matchCoverage                                                        */
/* ------------------------------------------------------------------ */

export type CoverageCode =
  | "LOST_TASK"
  | "HALLUCINATION_SUSPECT"
  | "LOST_ASSIGNEE"
  | "LOST_DEADLINE_COVERAGE"
  | "LOST_CONDITION";

export interface CoverageFlag {
  code: CoverageCode;
  severity: "high" | "medium";
  /** id обязательства или null для флагов на уровне задачи. */
  obligationId: string | null;
  /** Индекс задачи результата или null. */
  taskIndex: number | null;
  message: string;
  /** Подтверждение: цитата обязательства или текст задачи. */
  evidence: string;
}

export interface CoverageOptions {
  /** Порог покрытия обязательства задачей (ниже → LOST_TASK). */
  thetaLost?: number;
  /** Порог «нулевого» перекрытия задачи (ниже → подозрение). */
  thetaHall?: number;
}

export interface CoverageReport {
  flags: CoverageFlag[];
  /** Обязательства, прошедшие quote-grounding и дедупликацию. */
  kept: Obligation[];
  /** Обязательства с цитатой вне транскрипта — фиксируются отдельно. */
  dropped: Obligation[];
}

/** Структурный тип результата — совместим с MeetingResult из schemas. */
export interface MeetingResultLike {
  tasks: Array<{
    title: string;
    description: string;
    requirements?: string[];
    assignee: string | null;
    deadline: string | null;
  }>;
}

interface TaskInfo {
  index: number;
  text: string;          // title + description + requirements (топика и требованию)
  fullText: string;      // + assignee + deadline (полнота полей)
  cores: string[];
}

export function matchCoverage(
  obligations: Obligation[],
  result: MeetingResultLike,
  transcript: string,
  issues: ValidationIssue[] = [],
  opts: CoverageOptions = {},
): CoverageReport {
  const thetaLost = opts.thetaLost ?? 0.4;
  const thetaHall = opts.thetaHall ?? 0.34;

  // 1. Quote-grounding: без дословного подтверждения флаг не публикуется.
  const kept: Obligation[] = [];
  const dropped: Obligation[] = [];
  for (const ob of obligations) {
    (isGroundedInTranscript(ob, transcript) ? kept : dropped).push(ob);
  }

  // 2. Дедупликация повторов экстракции.
  const unique = dedupeObligations(kept);

  // Требования — часть поручения (гранулярность K4/L8): под-требование,
  // записанное моделью в requirements, покрывает обязательство так же,
  // как title/description; без него дроблёные обязательства дают FP.
  const tasks: TaskInfo[] = result.tasks.map((t, index) => {
    const reqs = (t.requirements ?? []).join(" ");
    const text = `${t.title} ${t.description} ${reqs}`;
    return {
      index,
      text,
      fullText: `${text} ${t.assignee ?? ""} ${t.deadline ?? ""}`,
      cores: coresOf(text),
    };
  });
  const transcriptCores = coresOf(transcript);
  const flags: CoverageFlag[] = [];

  // 3. Покрытие обязательств задачами (потерянные поручения и полнота).
  for (const ob of unique) {
    if (ob.kind !== "task") continue;
    const obCores = coresOf(ob.action);
    if (obCores.length === 0) continue;

    let bestIdx: number | null = null;
    let best = 0;
    for (const t of tasks) {
      const cov = coverageFrac(obCores, t.cores);
      if (cov > best) {
        best = cov;
        bestIdx = t.index;
      }
    }

    if (best < thetaLost || bestIdx === null) {
      flags.push({
        code: "LOST_TASK",
        severity: ob.condition === null ? "high" : "medium",
        obligationId: ob.id,
        taskIndex: null,
        message: `Поручение из транскрипта не отражено в результате: ${ob.action}`,
        evidence: ob.sourceQuote,
      });
      continue; // под-проверки полноты — только для найденного поручения
    }

    const task = tasks[bestIdx];
    const taskFullCores = coresOf(task.fullText);

    if (ob.assigneeMention !== null) {
      const aCores = coresOf(ob.assigneeMention, { minLen: 3, numeric: false });
      // сторона задачи — та же минимальная длина, иначе короткие имена
      // («Аня», «Оля») выпадают из ядер задачи и не совпадают никогда
      const taskSideCores = coresOf(task.fullText, { minLen: 3, numeric: false });
      if (aCores.length > 0 && coverageFrac(aCores, taskSideCores) < thetaHall) {
        flags.push({
          code: "LOST_ASSIGNEE",
          severity: "medium",
          obligationId: ob.id,
          taskIndex: bestIdx,
          message: `Исполнитель поручения не отражён в задаче: «${ob.assigneeMention}» (${ob.action})`,
          evidence: ob.assigneeMention,
        });
      }
    }

    if (ob.deadlineMention !== null) {
      const dCores = coresOf(ob.deadlineMention);
      // Dedupe против C2: валидатор уже нашёл этот срок (та же задача или
      // та же формулировка срока в evidence) — второй флаг не нужен.
      const alreadyFlagged = issues.some(
        (i) =>
          i.code === "LOST_DEADLINE" &&
          (i.fix?.taskIndex === bestIdx ||
            (dCores.length > 0 &&
              coverageFrac(dCores, coresOf(`${i.evidence} ${i.fix?.deadline ?? ""}`)) > 0)),
      );
      if (
        dCores.length > 0 &&
        !alreadyFlagged &&
        coverageFrac(dCores, coresOf(task.fullText)) < thetaHall
      ) {
        flags.push({
          code: "LOST_DEADLINE_COVERAGE",
          severity: "medium",
          obligationId: ob.id,
          taskIndex: bestIdx,
          message: `Срок поручения не отражён в задаче: «${ob.deadlineMention}» (${ob.action})`,
          evidence: ob.deadlineMention,
        });
      }
    }

    if (ob.condition !== null) {
      const cCores = coresOf(ob.condition);
      if (cCores.length > 0 && coverageFrac(cCores, taskFullCores) < thetaHall) {
        flags.push({
          code: "LOST_CONDITION",
          severity: "medium",
          obligationId: ob.id,
          taskIndex: bestIdx,
          message: `Условие поручения не отражено в задаче: «${ob.condition}» (${ob.action})`,
          evidence: ob.condition,
        });
      }
    }
  }

  // 4. Покрытие задач обязательствами и транскриптом (галлюцинации).
  // Учитываются только обязательства, прошедшие quote-grounding:
  // неогрундированное извлечение задачу «оправдать» не может.
  for (const t of tasks) {
    if (t.cores.length === 0) continue;
    const bestObl = unique.reduce((max, ob) => {
      const cov = coverageFrac(t.cores, coresOf(ob.action));
      return Math.max(max, cov);
    }, 0);
    const grounded = coverageFrac(t.cores, transcriptCores);
    if (bestObl < thetaHall && grounded < thetaHall) {
      flags.push({
        code: "HALLUCINATION_SUSPECT",
        severity: "high",
        obligationId: null,
        taskIndex: t.index,
        message: `Задача не подтверждена транскриптом и обязательствами: ${result.tasks[t.index].title}`,
        evidence: result.tasks[t.index].title,
      });
    }
  }

  return { flags, kept: unique, dropped };
}
