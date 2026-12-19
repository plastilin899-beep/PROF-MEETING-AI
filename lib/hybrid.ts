/**
 * R5.8 HYBRID ARCHITECTURE — гибрид поверх архитектуры A.
 *
 * Требования владельца (19.12.2026), зашитые в дизайн:
 *  - архитектура A — основа; результат A не перегенерируется: правки
 *    точечные (одно поле одной задачи), обязательны вердикт арбитра,
 *    дословная цитата из транскрипта и аудит-след;
 *  - НЕ дробить поручения: дробящих правок нет вообще; единственное
 *    объединяющее действие — обратное слияние дроблёного (merge) по
 *    вердикту, без потери деталей (всё содержимое поглощаемой задачи
 *    сохраняется в объединённой и в трейсе);
 *  - не исправлять корректные результаты: детекторы только флаги; правка
 *    применяется только при resolution="apply" + цитатно валидной цитате;
 *    "reject"/"none"/плохая цитата — без правки (reject фиксируется в
 *    трейсе как no-change, none — как unresolved);
 *  - проверяются ВСЕ предыдущие классы ошибок (R5.2–R5.7), а не только
 *    три класса дефектов A: lostTasks, галлюцинации/type-errors,
 *    исполнители, сроки (потеря/условие), условия, дубли, дробление,
 *    обрезания (через цитатную валидность правок).
 *
 * Слои: детекторы (0 ₽, детерминированные) → арбитраж (платно, по флагам)
 * → patch (0 ₽). Валидатор R5.5 (fix LOST_DEADLINE) применяется как
 * согласованный продукт-слой детерминированно, без арбитража.
 *
 * Модуль чистый (без API-вызовов и секретов) — вызовы в scripts/r58-*.
 */

import { validateMeetingResult, type ValidationIssue } from "./validate";
import { matchCoverage } from "./coverage";
import type { Obligation } from "./extract";
import { contentTokens, mentionMatches, normText, quotesOverlap, quotesSimilar } from "./decompose";

/* --- Задача и результат --- */

export interface HybridTask {
  title: string;
  description: string;
  requirements: string[];
  assignee: string | null;
  deadline: string | null;
}

export type HybridResult = { summary: string; tasks: HybridTask[] };

/* --- Флаги детекторов --- */

export type FlagKind =
  | "deadline-condition" // T2: условие в поле срока (D-A2)
  | "split-candidate" // T3: под-действие как отдельная задача (D-A3)
  | "duplicate-candidate" // дубли (класс duplicates)
  | "hallucination-suspect" // C: type-error, лишняя задача
  | "lost-task" // C: потерянное поручение
  | "assignee-lost" // C/V: потерян/негрундирован исполнитель
  | "deadline-lost" // V/C: потерян срок (детерминированный fix R5.5 или coverage)
  | "condition-lost"; // C: потеряно условие/требование

export interface HybridFlag {
  flagId: string; // F-001…
  kind: FlagKind;
  taskIndex: number | null; // индекс задачи результата A (null для lost-task)
  otherIndex?: number; // пара для duplicate-candidate
  /** Что предлагаем арбитру сделать (дословное предложение правки). */
  proposal:
    | { type: "deadline-to-requirement" }
    | { type: "merge" }
    | { type: "task-remove" }
    | { type: "task-add"; task: HybridTask }
    | { type: "deadline-set"; deadline: string }
    | { type: "assignee-set"; assignee: string }
    | { type: "requirement-add"; requirement: string };
  /** Цитата/текст-доказательство детектора. */
  evidence: string;
  message: string;
}

/* --- Цитатная валидность --- */

/** Дословное подтверждение цитаты в транскрипте (или её 40-симв. ядра). */
export function quoteGrounded(quote: string, transcript: string): boolean {
  const nq = normText(quote);
  const nt = normText(transcript);
  return nt.includes(nq) || (nq.length >= 8 && nt.includes(nq.slice(0, 40)));
}

/* --- Детекторы (0 ₽) --------------------------------------------------- */

/** Условная связка при отсутствии любых временных сущностей. */
function isPureCondition(dl: string): boolean {
  const s = dl.toLowerCase().replace(/ё/g, "е");
  const conj = /(после того как|после того, как|как только|если|пока не|до тех пор пока|когда)/;
  if (!conj.test(s)) return false;
  const temporal = /(\d|дня|числа|январ|феврал|март|апрел|мае|маю|июн|июл|август|сентябр|октябр|ноябр|декабр|понедель|вторник|среду|четверг|пятниц|суббот|воскресен|завтра|послезавтра|сегодня|к \d)/;
  return !temporal.test(s);
}

/** T3-маркер заголовка-под-действия: «включить/добавить … в отчёт/таблицу/…». */
function isSubActionTitle(title: string): boolean {
  const s = title.toLowerCase().replace(/ё/g, "е");
  return /(^| )(включить|добавить|указать|отразить|внести|перенести) /.test(s) &&
    /(в (финальн|итогов|итоге|общий|технический|финальный)? ?(отч[её]т|таблиц|документ|регламент|список|план|базу|систему))|в отчёт|в таблицу|в финальный/.test(s);
}

function taskFullText(t: HybridTask): string {
  return `${t.title} ${t.description} ${t.requirements.join(" ")}`;
}

/**
 * Детекторы R5.8: T2, T3, дубли + адаптеры валидатора R5.5 и coverage R5.6.
 * obligations — замороженная экстракция R5.6 (второе мнение, 0 ₽).
 * Флаги не меняют результат.
 */
export function detectFlags(
  result: HybridResult,
  transcript: string,
  obligations: Obligation[],
): HybridFlag[] {
  const flags: HybridFlag[] = [];
  let seq = 0;
  const nextId = (): string => `F-${String(++seq).padStart(3, "0")}`;

  // T2: условие в поле срока.
  for (const [i, t] of result.tasks.entries()) {
    if (t.deadline && isPureCondition(t.deadline)) {
      flags.push({
        flagId: nextId(),
        kind: "deadline-condition",
        taskIndex: i,
        proposal: { type: "deadline-to-requirement" },
        evidence: t.deadline,
        message: `Поле deadline выглядит условием, а не сроком: «${t.deadline}»`,
      });
    }
  }

  // T3: под-действие как отдельная задача.
  for (const [i, sub] of result.tasks.entries()) {
    if (!isSubActionTitle(sub.title)) continue;
    flags.push({
      flagId: nextId(),
      kind: "split-candidate",
      taskIndex: i,
      proposal: { type: "merge" },
      evidence: sub.title,
      message: `Заголовок выглядит под-действием («${sub.title}») — возможна часть другого поручения`,
    });
  }

  // Дубли: попарная похожесть цитат/заголовков (строгий порог дедупа R5.7).
  const seenPairs = new Set<string>();
  for (const [i, a] of result.tasks.entries()) {
    for (const [j, b] of result.tasks.entries()) {
      if (j <= i) continue;
      const key = `${i}:${j}`;
      if (seenPairs.has(key)) continue;
      if (quotesSimilar(a.description, b.description) || quotesSimilar(a.title, b.title)) {
        seenPairs.add(key);
        flags.push({
          flagId: nextId(),
          kind: "duplicate-candidate",
          taskIndex: j,
          otherIndex: i,
          proposal: { type: "merge" },
          evidence: `${a.title} ↔ ${b.title}`,
          message: `Задачи похожи до дубликата: №${i + 1} и №${j + 1}`,
        });
      }
    }
  }

  // Валидатор R5.5: детерминированный слой продукта (fix LOST_DEADLINE
  // применяется отдельно, здесь конвертируем прочие issues во флаги).
  for (const issue of validateMeetingResult(transcript, toMeetingResult(result)).issues) {
    if (issue.code === "LOST_DEADLINE" && issue.fix) continue; // применяется детерминированно слоем R5.5
    flags.push(convertValidatorIssue(nextId(), issue));
  }

  // Coverage R5.6 (второе мнение замороженной экстракции).
  const cov = matchCoverage(obligations, toMeetingResult(result), transcript);
  for (const f of cov.flags) {
    const flag = convertCoverageFlag(nextId(), f, obligations, result);
    if (flag) flags.push(flag);
  }

  return dedupeFlags(flags);
}

/**
 * Дедуп флагов: два предложения одной задачи с одинаковым типом правки и
 * тем же содержанием (или пересекающимся доказательством) — это один
 * арбитраж, а не два. Разные типы правок и разные предложения сохраняются.
 */
export function dedupeFlags(flags: HybridFlag[]): HybridFlag[] {
  const payloadKey = (p: HybridFlag["proposal"]): string => {
    switch (p.type) {
      case "deadline-set":
        return `dl:${normText(p.deadline)}`;
      case "assignee-set":
        return `as:${normText(p.assignee)}`;
      case "requirement-add":
        return `rq:${normText(p.requirement)}`;
      case "task-add":
        return `tk:${normText(p.task.title)}`;
      default:
        return "";
    }
  };
  const out: HybridFlag[] = [];
  for (const f of flags) {
    const twin = out.find(
      (g) =>
        g.taskIndex === f.taskIndex &&
        g.proposal.type === f.proposal.type &&
        ((payloadKey(g.proposal) !== "" && payloadKey(g.proposal) === payloadKey(f.proposal)) ||
          quotesOverlap(g.evidence, f.evidence)),
    );
    if (twin) continue;
    out.push(f);
  }
  return out;
}

function toMeetingResult(r: HybridResult): { summary: string; tasks: Array<{ title: string; description: string; requirements: string[]; assignee: string | null; deadline: string | null }> } {
  return { summary: r.summary, tasks: r.tasks.map((t) => ({ ...t, requirements: t.requirements ?? [] })) };
}

function convertValidatorIssue(id: string, issue: ValidationIssue): HybridFlag {
  const ti = issue.taskIndex ?? null;
  switch (issue.code) {
    case "DEADLINE_UNGROUNDED":
      return {
        flagId: id, kind: "deadline-lost", taskIndex: ti,
        proposal: { type: "deadline-to-requirement" },
        evidence: issue.evidence, message: issue.message,
      };
    case "ASSIGNEE_UNGROUNDED":
      return {
        flagId: id, kind: "assignee-lost", taskIndex: ti,
        proposal: { type: "assignee-set", assignee: issue.evidence },
        evidence: issue.evidence, message: issue.message,
      };
    case "LOST_DEADLINE":
      // без fix — арбитраж deadline-set
      return {
        flagId: id, kind: "deadline-lost", taskIndex: ti,
        proposal: { type: "deadline-set", deadline: issue.evidence },
        evidence: issue.evidence, message: issue.message,
      };
    case "MERGE_SUSPECT":
      return {
        flagId: id, kind: "duplicate-candidate", taskIndex: ti,
        proposal: { type: "merge" },
        evidence: issue.evidence, message: issue.message,
      };
  }
}

function convertCoverageFlag(
  id: string,
  f: { code: string; severity: string; obligationId: string | null; taskIndex: number | null; message: string; evidence: string },
  obligations: Obligation[],
  result: HybridResult,
): HybridFlag | null {
  const ob = obligations.find((o) => o.id === f.obligationId) ?? null;
  switch (f.code) {
    case "LOST_TASK":
      if (!ob || ob.kind !== "task") return null;
      return {
        flagId: id, kind: "lost-task", taskIndex: null,
        proposal: {
          type: "task-add",
          task: {
            title: ob.action,
            description: ob.sourceQuote,
            requirements: ob.condition ? [ob.condition] : [],
            assignee: ob.assigneeMention,
            deadline: ob.deadlineMention,
          },
        },
        evidence: ob.sourceQuote, message: f.message,
      };
    case "HALLUCINATION_SUSPECT":
      if (f.taskIndex === null || f.taskIndex >= result.tasks.length) return null;
      return {
        flagId: id, kind: "hallucination-suspect", taskIndex: f.taskIndex,
        proposal: { type: "task-remove" },
        evidence: result.tasks[f.taskIndex]?.description ?? f.evidence, message: f.message,
      };
    case "LOST_ASSIGNEE":
      return ob?.assigneeMention
        ? {
            flagId: id, kind: "assignee-lost", taskIndex: f.taskIndex,
            proposal: { type: "assignee-set", assignee: ob.assigneeMention },
            evidence: ob.sourceQuote, message: f.message,
          }
        : null;
    case "LOST_DEADLINE_COVERAGE":
      return ob?.deadlineMention
        ? {
            flagId: id, kind: "deadline-lost", taskIndex: f.taskIndex,
            proposal: { type: "deadline-set", deadline: ob.deadlineMention },
            evidence: ob.sourceQuote, message: f.message,
          }
        : null;
    case "LOST_CONDITION":
      return ob?.condition
        ? {
            flagId: id, kind: "condition-lost", taskIndex: f.taskIndex,
            proposal: { type: "requirement-add", requirement: ob.condition },
            evidence: ob.sourceQuote, message: f.message,
          }
        : null;
    default:
      return null;
  }
}

/* --- Арбитраж (платный слой; здесь только промпт/схема/нормализация) --- */

export const ARBITER_PROMPT = `Ты арбитр качества анализа транскрипта рабочей встречи. Тебе дают готовый список задач и спорное предложение правки одной из них. Опирайся только на транскрипт. Верни только JSON по заданной схеме.

Правила:
1. resolution — "apply" только если правка подтверждается транскриптом дословно; "reject" если текущий результат корректен и правка не нужна; "none" если данных недостаточно. Сомнение трактуется в пользу текущего результата ("reject").
2. quote — дословный непрерывный фрагмент транскрипта (до 140 символов), на котором основан вердикт. Обязателен.
3. Для правки срока (deadline) заполни deadline дословно из транскрипта ("" если срока нет).
4. Для правки требования/условия заполни requirement дословным фрагментом транскрипта.
5. Для правки исполнителя заполни assignee дословно из транскрипта.
6. Для слияния задач заполни mergeIntoTitle — заголовок задачи-родителя дословно как в списке задач.
7. reason — краткое обоснование (до 200 символов).
8. Не выдумывай сроки, имена и содержание: только дословные фрагменты транскрипта.`;

export interface ArbiterRequest {
  flagId: string;
  taskTitles: string[];
  taskIndex: number | null;
  proposalText: string;
  evidence: string;
}

export function arbiterUserMessage(
  transcript: string,
  tasks: HybridTask[],
  req: ArbiterRequest,
): string {
  const taskList = tasks
    .map((t, i) => `${i + 1}. ${t.title}${t.deadline ? ` (срок: ${t.deadline})` : ""}${t.assignee ? ` (исполнитель: ${t.assignee})` : ""}${t.requirements.length > 0 ? ` — требования: ${t.requirements.join("; ")}` : ""}`)
    .join("\n");
  const taskFull = req.taskIndex !== null ? tasks[req.taskIndex] : undefined;
  const dispute = [
    `Флаг: ${req.flagId}`,
  ];
  if (taskFull && req.taskIndex !== null) {
    dispute.push(`Задача №${req.taskIndex + 1}: ${taskFull.title} (срок: ${taskFull.deadline ?? "—"}; исполнитель: ${taskFull.assignee ?? "—"}; требования: ${taskFull.requirements.join("; ") || "—"})`);
  } else {
    dispute.push(`Задача: не указана (предложение о добавлении задачи)`);
  }
  dispute.push(
    `Предложение правки: ${req.proposalText}`,
    `Доказательство детектора: ${req.evidence}`,
    `Заголовки задач (для mergeIntoTitle): ${req.taskTitles.join(" | ")}`,
  );
  return [
    `<transcript>`,
    transcript,
    `</transcript>`,
    ``,
    `<tasks>`,
    taskList,
    `</tasks>`,
    ``,
    `<dispute>`,
    ...dispute,
    `</dispute>`,
  ].join("\n");
}

export interface ArbiterVerdict {
  resolution: "apply" | "reject" | "none";
  mergeIntoTitle: string | null;
  deadline: string | null;
  requirement: string | null;
  assignee: string | null;
  quote: string | null;
  reason: string;
}

/** Нормализация вердикта арбитра: обрезка, ""→null. */
export function normalizeArbiterVerdict(raw: {
  resolution: string;
  mergeIntoTitle?: string;
  deadline?: string;
  requirement?: string;
  assignee?: string;
  quote?: string;
  reason?: string;
}): ArbiterVerdict {
  const clean = (s: string | undefined, max: number): string | null => {
    const t = (s ?? "").trim().slice(0, max);
    return t === "" ? null : t;
  };
  const resolution = raw.resolution === "apply" || raw.resolution === "reject" ? raw.resolution : "none";
  return {
    resolution,
    mergeIntoTitle: clean(raw.mergeIntoTitle, 200),
    deadline: clean(raw.deadline, 90),
    requirement: clean(raw.requirement, 150),
    assignee: clean(raw.assignee, 60),
    quote: clean(raw.quote, 140),
    reason: clean(raw.reason, 200) ?? "",
  };
}

/* --- Patch (0 ₽): точечные правки с merge без потерь -------------------- */

export interface TaskPatchTrace {
  patchId: string; // P-001…
  flagId: string;
  taskIndex: number | null;
  kind: "deadline-set" | "deadline-to-requirement" | "requirement-add" | "assignee-set" | "merge" | "task-add" | "task-remove" | "none";
  before: string;
  after: string;
  verdictQuote: string | null;
  arbiterReason: string;
  /** merge: полное сохранённое содержимое поглощаемой задачи. */
  absorbedTask?: HybridTask;
}

export interface PatchOutcome {
  result: HybridResult;
  traces: TaskPatchTrace[];
  /** Флаги, по которым арбитр не дал применимой правки. */
  unresolvedFlags: string[];
  applied: number;
  rejected: number;
}

/** Слияние без потерь: всё содержимое `sub` сохраняется в `main` (или в трейсе). */
export function mergeTasks(main: HybridTask, sub: HybridTask): HybridTask {
  const requirements = [...main.requirements, sub.title, ...sub.requirements];
  if (sub.deadline && sub.deadline !== main.deadline) requirements.push(`срок: ${sub.deadline}`);
  if (sub.assignee && !mentionMatches(sub.assignee, main.assignee)) requirements.push(`исполнитель: ${sub.assignee}`);
  return {
    title: main.title,
    description: main.description,
    requirements,
    assignee: main.assignee ?? sub.assignee,
    deadline: main.deadline ?? sub.deadline,
  };
}

function findTaskByTitle(tasks: HybridTask[], title: string): number | null {
  const nt = normText(title);
  if (!nt) return null;
  const exact = tasks.findIndex((t) => normText(t.title) === nt);
  if (exact !== -1) return exact;
  // Заголовок вернули с небольшой обёрткой — ищем включение в обе стороны.
  const loose = tasks.findIndex((t) => {
    const x = normText(t.title);
    return (x.length >= 8 && (nt.includes(x) || x.includes(nt)));
  });
  return loose === -1 ? null : loose;
}

/**
 * Применение вердиктов к результату A. Правка только при
 * resolution="apply", цитатно валидной цитате и корректных полях;
 * иначе — no-change. Пары (flag, verdict) передаются явно —
 * сопоставление однозначно, без поиска по индексам.
 */
export function applyVerdicts(
  result: HybridResult,
  pairs: Array<{ flag: HybridFlag; verdict: ArbiterVerdict }>,
  transcript: string,
): PatchOutcome {
  const tasks: Array<HybridTask | null> = result.tasks.map((t) => ({ ...t, requirements: [...t.requirements] }));
  const traces: TaskPatchTrace[] = [];
  const unresolvedFlags: string[] = [];
  let seq = 0;
  let applied = 0;
  let rejected = 0;
  const removed = new Set<number>();
  const nextPatchId = (): string => `P-${String(++seq).padStart(3, "0")}`;

  const asBefore = (i: number | null): string => (i === null ? "—" : JSON.stringify(tasks[i]));
  const asAfter = (i: number | null): string => (i === null || tasks[i] === null ? "—" : JSON.stringify(tasks[i]));

  const noChange = (flag: HybridFlag, verdict: ArbiterVerdict, note: string): void => {
    traces.push({
      patchId: nextPatchId(),
      flagId: flag.flagId,
      taskIndex: flag.taskIndex,
      kind: "none",
      before: asBefore(flag.taskIndex),
      after: asAfter(flag.taskIndex),
      verdictQuote: verdict.quote,
      arbiterReason: `${verdict.resolution}: ${verdict.reason}${note}`,
    });
  };

  for (const { flag, verdict } of pairs) {
    if (verdict.resolution === "reject") {
      // Арбитр подтвердил корректность текущего результата — правки нет.
      rejected += 1;
      noChange(flag, verdict, " — правка отвергнута, результат признан корректным");
      continue;
    }
    if (verdict.resolution !== "apply") {
      unresolvedFlags.push(flag.flagId);
      noChange(flag, verdict, " — недостаточно данных");
      continue;
    }
    // Цитатная валидность: без дословной цитаты правка не применяется.
    if (!verdict.quote || !quoteGrounded(verdict.quote, transcript)) {
      unresolvedFlags.push(flag.flagId);
      noChange(flag, verdict, " — вердикт без валидной цитаты");
      continue;
    }

    const ti = flag.taskIndex;

    switch (flag.proposal.type) {
      case "deadline-set": {
        const dl = verdict.deadline ?? flag.proposal.deadline;
        if (!dl || ti === null || tasks[ti] === null) {
          unresolvedFlags.push(flag.flagId);
          noChange(flag, verdict, " — нет применимого срока");
          break;
        }
        const before = tasks[ti]!.deadline;
        tasks[ti] = { ...tasks[ti]!, deadline: dl };
        traces.push({
          patchId: nextPatchId(), flagId: flag.flagId, taskIndex: ti,
          kind: "deadline-set",
          before: JSON.stringify(before), after: JSON.stringify(dl),
          verdictQuote: verdict.quote, arbiterReason: verdict.reason,
        });
        applied += 1;
        break;
      }
      case "deadline-to-requirement": {
        if (ti === null || tasks[ti] === null) {
          unresolvedFlags.push(flag.flagId);
          noChange(flag, verdict, " — задача отсутствует");
          break;
        }
        const t = tasks[ti]!;
        const moved = verdict.requirement ?? t.deadline;
        if (!moved) {
          unresolvedFlags.push(flag.flagId);
          noChange(flag, verdict, " — нечего переносить");
          break;
        }
        // Условие уже в requirements — повторный перенос испортил бы результат.
        if (t.requirements.some((r) => normText(r) === normText(moved))) {
          rejected += 1;
          noChange(flag, verdict, " — условие уже присутствует в requirements");
          break;
        }
        tasks[ti] = { ...t, deadline: null, requirements: [...t.requirements, moved] };
        traces.push({
          patchId: nextPatchId(), flagId: flag.flagId, taskIndex: ti,
          kind: "deadline-to-requirement",
          before: JSON.stringify(t.deadline), after: JSON.stringify({ deadline: null, addedRequirement: moved }),
          verdictQuote: verdict.quote, arbiterReason: verdict.reason,
        });
        applied += 1;
        break;
      }
      case "requirement-add": {
        const req = verdict.requirement ?? flag.proposal.requirement;
        if (!req || ti === null || tasks[ti] === null) {
          unresolvedFlags.push(flag.flagId);
          noChange(flag, verdict, " — нет применимого требования");
          break;
        }
        const t = tasks[ti]!;
        if (t.requirements.some((r) => normText(r) === normText(req))) {
          rejected += 1;
          noChange(flag, verdict, " — требование уже присутствует");
          break;
        }
        tasks[ti] = { ...t, requirements: [...t.requirements, req] };
        traces.push({
          patchId: nextPatchId(), flagId: flag.flagId, taskIndex: ti,
          kind: "requirement-add",
          before: JSON.stringify(t.requirements), after: JSON.stringify(tasks[ti]!.requirements),
          verdictQuote: verdict.quote, arbiterReason: verdict.reason,
        });
        applied += 1;
        break;
      }
      case "assignee-set": {
        const asg = verdict.assignee ?? flag.proposal.assignee;
        if (!asg || ti === null || tasks[ti] === null) {
          unresolvedFlags.push(flag.flagId);
          noChange(flag, verdict, " — нет применимого исполнителя");
          break;
        }
        const t = tasks[ti]!;
        if (t.assignee && mentionMatches(t.assignee, asg)) {
          rejected += 1;
          noChange(flag, verdict, " — исполнитель уже корректен");
          break;
        }
        tasks[ti] = { ...t, assignee: asg };
        traces.push({
          patchId: nextPatchId(), flagId: flag.flagId, taskIndex: ti,
          kind: "assignee-set",
          before: JSON.stringify(t.assignee), after: JSON.stringify(asg),
          verdictQuote: verdict.quote, arbiterReason: verdict.reason,
        });
        applied += 1;
        break;
      }
      case "merge": {
        // Родитель указывает арбитр дословным заголовком; иначе правка невозможна.
        const alive = tasks.map((t, k) => ({ t, k })).filter((x): x is { t: HybridTask; k: number } => x.t !== null && !removed.has(x.k));
        const parentKey = verdict.mergeIntoTitle ? findTaskByTitle(alive.map((x) => x.t), verdict.mergeIntoTitle) : null;
        const realParent = parentKey !== null ? alive[parentKey]!.k : null;
        if (
          ti === null || tasks[ti] === null || realParent === null ||
          realParent === ti || removed.has(realParent) || removed.has(ti)
        ) {
          unresolvedFlags.push(flag.flagId);
          noChange(flag, verdict, " — родитель для слияния не определён арбитром");
          break;
        }
        const main = tasks[realParent]!;
        const sub = tasks[ti]!;
        const merged = mergeTasks(main, sub);
        tasks[realParent] = merged;
        tasks[ti] = null;
        removed.add(ti);
        traces.push({
          patchId: nextPatchId(), flagId: flag.flagId, taskIndex: ti,
          kind: "merge",
          before: JSON.stringify({ main, sub }),
          after: JSON.stringify(merged),
          verdictQuote: verdict.quote, arbiterReason: verdict.reason,
          absorbedTask: sub,
        });
        applied += 1;
        break;
      }
      case "task-add": {
        const add = flag.proposal.task;
        // Дубликат: если добавляемая задача совпадает с существующей — не добавляем.
        const dup = tasks.some((t, k) => t !== null && !removed.has(k) && quotesSimilar(t.title, add.title));
        if (dup) {
          rejected += 1;
          noChange(flag, verdict, " — поручение уже покрыто существующей задачей");
          break;
        }
        tasks.push(add);
        traces.push({
          patchId: nextPatchId(), flagId: flag.flagId, taskIndex: tasks.length - 1,
          kind: "task-add",
          before: "—", after: JSON.stringify(add),
          verdictQuote: verdict.quote, arbiterReason: verdict.reason,
        });
        applied += 1;
        break;
      }
      case "task-remove": {
        if (ti === null || tasks[ti] === null || removed.has(ti)) {
          unresolvedFlags.push(flag.flagId);
          noChange(flag, verdict, " — задача отсутствует");
          break;
        }
        const sub = tasks[ti]!;
        traces.push({
          patchId: nextPatchId(), flagId: flag.flagId, taskIndex: ti,
          kind: "task-remove",
          before: JSON.stringify(sub), after: "—",
          verdictQuote: verdict.quote, arbiterReason: verdict.reason,
          absorbedTask: sub,
        });
        tasks[ti] = null;
        removed.add(ti);
        applied += 1;
        break;
      }
    }
  }

  const finalTasks = tasks.filter((t): t is HybridTask => t !== null);
  return { result: { summary: result.summary, tasks: finalTasks }, traces, unresolvedFlags, applied, rejected };
}
