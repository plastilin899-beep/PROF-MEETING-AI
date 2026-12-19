/**
 * Программная поствалидация результата анализа встречи по исходному тексту (R5.5).
 *
 * Принципы (R55-PLAN.md §0):
 * — универсальность: функция читает только транскрипт и результат; никаких
 *   эталонов, имён встреч и корпусных особенностей внутри;
 * — детекция != коррекция: проблема поднимается как Issue, правка (fix)
 *   предлагается только там, где она детерминирована и однозначна (C5);
 * — fail-safe: любые сомнения — в сторону «не трогать»; все правки, кроме
 *   C5, проходят через LLM-коррекцию с guard-диффом (см. lib/validation.ts).
 *
 * Проверки:
 * — C1 DEADLINE_UNGROUNDED: срок задачи не имеет следа в транскрипте;
 * — C2 LOST_DEADLINE: в транскрипте есть STRONG-срок при обязательстве,
 *   не покрытый ни одним полем deadline результата;
 * — C3 ASSIGNEE_UNGROUNDED: исполнитель отсутствует в транскрипте;
 * — C4 MERGE_SUSPECT: признаки ошибочного объединения независимых поручений;
 * — C5: детерминированное восстановление потерянного срока без LLM.
 */

import type { MeetingResult } from "./schemas";

export type IssueCode =
  | "DEADLINE_UNGROUNDED"
  | "LOST_DEADLINE"
  | "ASSIGNEE_UNGROUNDED"
  | "MERGE_SUSPECT";

export type Severity = "high" | "medium";

export interface ValidationIssue {
  code: IssueCode;
  severity: Severity;
  /** Индекс задачи в result.tasks или null для проблем на уровне встречи. */
  taskIndex: number | null;
  /** Человекочитаемое описание проблемы. */
  message: string;
  /** Цитата из транскрипта, обосновывающая проблему. */
  evidence: string;
  /**
   * Детерминированная правка (только C2/C5): перенос срока в задачу с пустым
   * deadline. Формулировка срока берётся из транскрипта как есть, даты не
   * вычисляются.
   */
  fix?: { taskIndex: number; deadline: string };
  /**
   * Задачи, которые разрешено менять LLM-коррекции при исправлении этой
   * проблемы (guard-дифф защищает все остальные поля результата).
   */
  allowedTaskIndices?: number[];
}

export interface ValidationReport {
  issues: ValidationIssue[];
}

/**
 * Нормализация текста: lowercase, ё→е, схлопнутые пробелы и унификация
 * латинских букв-двойников к кириллице (в текстах встреч встречается
 * «IT-отдел» и «ИТ-отдел», «KPI» и «КПИ» — для сопоставления неважно).
 * Замена применяется одинаково к транскрипту и к результату, поэтому
 * согласованность сравнения не нарушается.
 */
const LATIN_TO_CYR: Record<string, string> = {
  a: "а", b: "б", c: "с", e: "е", h: "х", i: "и", k: "к", m: "м",
  o: "о", p: "р", t: "т", x: "х", y: "у",
};

export function norm(s: string): string {
  return s
    .toLowerCase()
    .replaceAll("ё", "е")
    .replace(/[a-z]/g, (ch) => LATIN_TO_CYR[ch] ?? ch)
    .replace(/\s+/g, " ")
    .trim();
}

/* ------------------------------------------------------------------ */
/* Извлечение предложений и сроков из транскрипта                      */
/* ------------------------------------------------------------------ */

interface Span {
  start: number;
  end: number;
  text: string;
}

/** Разбивка на предложения (реплики могут разделяться переводами строк). */
function splitSentences(text: string): string[] {
  return text
    .split(/[.!?;…]+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * STRONG-маркеры сроков: однозначные временные указания. Фраза — готовая
 * формулировка из транскрипта для переноса в deadline; key — ядро для
 * проверки покрытия полями deadline результата.
 */
/**
 * Границы слова для кириллицы: \b в JavaScript определён через \w =
 * [A-Za-z0-9_] и НЕ срабатывает вокруг кириллических букв, поэтому
 * используем lookaround-границы.
 */
const W_LEFT = "(?<![а-яёa-z0-9])";
const W_RIGHT = "(?![а-яёa-z0-9])";

const STRONG_PATTERNS: Array<{ re: RegExp; makeKey: (m: RegExpExecArray) => string | null }> = [
  // «завтра в 16:00», «послезавтра», «сегодня к 18:00»
  {
    re: new RegExp(`${W_LEFT}(?:послезавтра|завтра|сегодня)${W_RIGHT}(?:\\s+(?:в|на|к|до)\\s+\\d{1,2}[:.]\\d{2})?`, "g"),
    makeKey: (m) => m[0].match(/\d{1,2}[:.]\d{2}/)?.[0] ?? m[0].split(/\s+/)[0],
  },
  // время: «в 16:00», «к 14.30»
  { re: /\b\d{1,2}[:.]\d{2}\b/g, makeKey: (m) => m[0] },
  // «до 25-го», «к 20», «не позднее 22-го»
  {
    re: new RegExp(`${W_LEFT}(?:до|к|не позднее)\\s+\\d{1,2}(?:-?(?:го|е|ое))?${W_RIGHT}`, "g"),
    makeKey: (m) => m[0].match(/\d{1,2}/)?.[0] ?? null,
  },
  // «25 декабря», «до 3 апреля»
  {
    re: /(?:до|к)?\s*\d{1,2}(?:-?(?:го|е|ое))?\s+(?:январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр|октябр|ноябр|декабр)[а-я]*/g,
    makeKey: (m) => m[0].match(/\d{1,2}/)?.[0] ?? null,
  },
  // «25-го», «20-е» (день месяца без предлога и месяца)
  { re: /\b\d{1,2}-?(?:го|е|ое)\b/g, makeKey: (m) => m[0].match(/\d{1,2}/)?.[0] ?? null },
  // дни недели: «до пятницы», «к четвергу», «в понедельник»
  {
    re: new RegExp(`${W_LEFT}(?:до|к|в|во|на|не позднее)?\\s*(?:понедельни|вторни|сред[уаые]|четверг|пятниц|суббот|воскресень)[а-я]*${W_RIGHT}`, "g"),
    makeKey: (m) => (m[0].match(/(?:понедельни|вторни|сред|четверг|пятниц|суббот|воскресень)/)?.[0] ?? null),
  },
];

/** Условные конструкции: срок внутри них не переносится детерминированно. */
const CONDITIONAL_RE = new RegExp(
  `${W_LEFT}(?:если|в случае|при условии|как только|после того|по мере|по итогам|по результатам|до тех пор|пока не|когда|по готовности|после согласования|после утверждения|после подписания)${W_RIGHT}`,
);

/**
 * События (не поручения): существительные-события с границей слова.
 * Формы нарочно ограничены, чтобы не задевать глаголы-поручения
 * («созвонись», «созвонюсь» — обязательства, «созвон» — событие).
 */
const EVENT_RE = new RegExp(
  `${W_LEFT}(?:встреч[а-я]*|созвон[ауе]?|звонк[а-я]*|митинг[а-я]*|демо(?![а-яё-])|показ[ауеюом]?|показыва[а-я]*|переговорн[а-я]*|приглашени[а-я]*|план[её]рк[а-я]*|собрани[а-я]*|завтрак[а-я]*|обед[а-я]*|примерк[а-я]*|экскурси[а-я]*|интервью|тренировк[а-я]*|презентаци[а-я]*|вебинар[а-я]*|стрим[а-я]*)${W_RIGHT}`,
);

/**
 * Стемы обязательств (общерусская лексика поручений и обещаний, не
 * корпусная): императивы/просьбы и обещания от первого лица.
 */
const OBLIGATION_STEMS = [
  // императивы и просьбы
  "подготов", "сдела", "провер", "отправ", "напис", "собер", "занес", "обнов",
  "пересмотр", "согласу", "подтверд", "свяжись", "созвонись", "скинь", "переда",
  "добав", "заверш", "законч", "выполни", "долож", "организу",
  "закаж", "забронируй", "разошл", "убедись", "посмотр", "разберись", "найди",
  "изучи", "проанализ", "составь", "внеси", "исправ", "почини", "настрой",
  "протестируй", "перепиши", "скачай", "посчита", "подбери", "приготовь",
  "распечатай", "заплат", "оплач", "купи", "закуп", "установи", "пригласи",
  "запиши", "доставь", "расскажи", "поделись", "покаж", "проверь", "подготовьте",
  "сделайте", "проверьте", "отправьте", "убер", "доработ", "переработ",
  "сформируй", "прове", "сним", "выстави", "оформи", "скачайте",
  "верну", "активир", "подключ", "завед", "созда", "включ", "подпиш",
  "переве", "поставь", "поставлю", "оформ", "вычит", "прочит",
  // обещания от первого лица (будущее время 1 л. ед./мн.)
  "сделаю", "подготовлю", "отправлю", "проверю", "напишу", "посмотрю",
  "свяжусь", "созвонюсь", "занесу", "обновлю", "согласую", "подтвержу",
  "добавлю", "завершу", "выполню", "разошлю", "передам", "доложу", "организую",
  "закажу", "забронирую", "исправлю", "починю", "настрою", "протестирую",
  "перепишу", "скачаю", "посчитаю", "подберу", "приготовлю", "заплачу",
  "установлю", "приглашу", "запишу", "возьму", "сделаем",
  "подготовим", "отправим", "проверим", "занесём", "обновим", "закончу",
  "старту", "начн",
  "доведу", "оформлю", "доработаю", "сформирую", "внесу", "присл",
  // модальность требования
  "нужно", "надо", "требуется", "необходимо", "прошу", "поручаю",
  "обязател", "нельзя отклад",
];

/** Предложение содержит обязательство (поручение или обещание). */
function hasObligation(sentence: string): boolean {
  const n = norm(sentence);
  return OBLIGATION_STEMS.some((stem) => n.includes(stem));
}

/**
 * Сегменты предложения по запятым: срок должен быть поддержан обязательством
 * в своём сегменте. Это отсекает события, перечисленные через запятую с
 * поручениями («вебинар в четверг в 17:00, ссылку пришлю завтра»).
 */
function splitSegments(sentence: string): string[] {
  return sentence.split(/,\s*/).map((s) => s.trim()).filter((s) => s.length > 0);
}

/**
 * Сегмент с обязательством для конкретного срока: обязательство должно быть
 * в том же запятая-сегменте, что и срок, и сегмент не должен быть событием
 * («подключитесь к демо в 17:00» — событие, не поручение).
 */
function hitHasObligation(hit: { key: string; phrase: string; index: number; sentence: string }): boolean {
  const segments = hit.sentence ? splitSegments(hit.sentence) : [];
  if (segments.length === 0) return false;
  const own =
    segments.find((s) => s.includes(hit.phrase)) ??
    segments.find((s) => s.includes(hit.key));
  const segment = own ?? hit.sentence;
  if (EVENT_RE.test(segment)) return false;
  return hasObligation(segment);
}

interface DeadlineHit {
  /** Готовая формулировка срока из транскрипта. */
  phrase: string;
  /** Ядро для проверки покрытия (время, число, стем дня недели). */
  key: string;
  /** Позиция ядра в нормализованном тексте. */
  index: number;
  /** Нормализованное предложение, содержащее срок. */
  sentence: string;
  conditional: boolean;
}

/** Все STRONG-сроки транскрипта с предложениями. */
function extractDeadlineHits(text: string): DeadlineHit[] {
  const n = norm(text);
  const sentences = splitSentences(n);
  const hits: DeadlineHit[] = [];
  const seen = new Set<string>();

  for (const pattern of STRONG_PATTERNS) {
    const re = new RegExp(pattern.re.source, pattern.re.flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(n)) !== null) {
      const matchStart = m.index;
      const phrase = m[0].trim();
      const key = pattern.makeKey(m);
      if (!key) continue;
      const dedupe = `${key}@${matchStart}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      // предложение, содержащее матч
      const sentence =
        sentences.find((s) => {
          const idx = n.indexOf(s);
          return idx !== -1 && matchStart >= idx && matchStart <= idx + s.length;
        }) ?? "";
      // вложенные/повторные фразы того же ключа рядом или в том же
      // предложении пропускаем («во вторник» и «на вторник» — один срок)
      const existing = hits.find(
        (h) =>
          h.key === key &&
          (Math.abs(h.index - matchStart) < phrase.length + 5 || (h.sentence.length > 0 && h.sentence === sentence)),
      );
      if (existing) continue;
      hits.push({
        phrase,
        key,
        index: matchStart,
        sentence,
        conditional: CONDITIONAL_RE.test(sentence),
      });
    }
  }
  return hits.sort((a, b) => a.index - b.index);
}

/* ------------------------------------------------------------------ */
/* Покрытие сроков полями deadline                                     */
/* ------------------------------------------------------------------ */

function deadlineKeys(deadline: string | null): string[] {
  if (!deadline) return [];
  const n = norm(deadline);
  const keys: string[] = [];
  const time = n.match(/\d{1,2}[:.]\d{2}/);
  if (time) keys.push(time[0]);
  const dow = n.match(/(?:понедельни|вторни|сред|четверг|пятниц|суббот|воскресень)/);
  if (dow) keys.push(dow[0]);
  const rel = n.match(new RegExp(`${W_LEFT}(?:послезавтра|завтра|сегодня)${W_RIGHT}`));
  if (rel) keys.push(rel[0]);
  const nums = n.match(/\d{1,2}/g);
  if (nums) for (const num of nums) keys.push(num);
  return keys;
}

/** Покрыт ли срок-маркер хотя бы одним полем deadline результата. */
function isCoveredByDeadlines(hit: DeadlineHit, deadlines: Array<string | null>): boolean {
  return deadlines.some((d) => {
    if (!d) return false;
    const keys = deadlineKeys(d);
    const nd = norm(d);
    if (keys.includes(hit.key)) return true;
    // формулировка целиком встретилась в deadline (вариант написания)
    return nd.includes(hit.phrase) || hit.phrase.includes(nd);
  });
}

/* ------------------------------------------------------------------ */
/* C1: грундированность deadline задачи                                */
/* ------------------------------------------------------------------ */

function isDeadlineGrounded(deadline: string, transcriptNorm: string): boolean {
  const nd = norm(deadline);
  if (nd.length === 0) return true;
  if (transcriptNorm.includes(nd)) return true;
  // каждое ядро срока должно присутствовать в транскрипте
  const keys = deadlineKeys(deadline);
  if (keys.length === 0) {
    // словесный срок без чисел/стемов («после релиза»): проверяем слова,
    // отбрасывая стоп-предлоги
    const words = nd.split(/[^a-zа-я]+/).filter((w) => w.length > 2);
    return words.length > 0 && words.every((w) => transcriptNorm.includes(w.slice(0, Math.max(4, w.length - 2))));
  }
  return keys.every((k) => transcriptNorm.includes(k));
}

/** Есть ли у словесного срока числовые/дневные/временные ядра. */
function hasNumericCores(deadline: string): boolean {
  return deadlineKeys(deadline).length > 0;
}

/* ------------------------------------------------------------------ */
/* C3: грундированность исполнителя                                    */
/* ------------------------------------------------------------------ */

/** Групповые роли: их наличие в тексте проверяется по стему слова. */
const ROLE_WORDS = new Set([
  "команда", "командой", "команде", "все", "всех", "всем", "участники",
  "участников", "участникам", "группа", "группе", "группы", "отдел", "отделу",
  "отдела", "менеджер", "менеджеру", "менеджера", "дизайнер", "дизайнеру",
  "разработчик", "разработчику", "тестировщик", "тестировщику", "поддержка",
  "поддержке", "аналитик", "аналитику", "юрист", "юристу", "бухгалтер",
  "контент", "маркетолог", "маркетологу", "тимлид", "лид", "ассистент",
  "подрядчик", "подрядчику", "подрядчика", "поставщик", "клиент", "клиенту",
]);

function stemOf(word: string): string {
  return word.length > 4 ? word.slice(0, word.length - 2) : word.slice(0, Math.max(3, word.length - 1));
}

function nameGrounding(name: string, transcriptNorm: string, words: string[]): { grounded: boolean; anyGrounded: boolean } {
  const n = norm(name);
  if (n.length === 0) return { grounded: true, anyGrounded: true };
  // дефис сохраняем: «ИТ-отдел», «Анна-Мария» — одна сущность, а не два токена
  const parts = n.split(/[^a-zа-я-]+/).filter(Boolean);
  if (parts.length === 0) return { grounded: true, anyGrounded: true };
  const checks = parts.map((part) => {
    if (ROLE_WORDS.has(part)) {
      // роль ищем в токенах текста: точная подстрока или форма без последней
      // буквы как префикс («команда» → «команде», «отдел» → «отдела»)
      const stemless = part.slice(0, part.length - 1);
      return words.some((w) => w.includes(part) || w.startsWith(stemless));
    }
    // имя/фамилия: падежная форма = имя без последней буквы + до двух
    // букв окончания («анна» → «анне», «кирилл» → «кириллу»). Сравнение
    // посимвольное по токенам с ограничением длины, чтобы «Клим» не
    // грундировался через «клиента».
    const stemless = part.length > 3 ? part.slice(0, part.length - 1) : part;
    return words.some((w) => w.startsWith(stemless) && w.length <= part.length + 2);
  });
  return {
    grounded: checks.every(Boolean),
    anyGrounded: checks.some(Boolean),
  };
}

/* ------------------------------------------------------------------ */
/* C4: признаки ошибочного объединения поручений                       */
/* ------------------------------------------------------------------ */

const NAME_LIKE_RE = /\b[а-яёa-z]{3,}\b/g;

/** Имена участников, упомянутые в предложении (грубая эвристика). */
function mentionedParticipants(sentence: string, knownNames: string[]): string[] {
  const n = norm(sentence);
  return knownNames.filter((name) => {
    const prefix = name.slice(0, Math.max(3, name.length - 2));
    return n.includes(prefix);
  });
}

/* ------------------------------------------------------------------ */
/* Главная функция                                                     */
/* ------------------------------------------------------------------ */

export function validateMeetingResult(
  transcript: string,
  result: MeetingResult,
): ValidationReport {
  const issues: ValidationIssue[] = [];
  const transcriptNorm = norm(transcript);
  const words = transcriptNorm.split(/[^a-zа-я0-9-]+/).filter(Boolean);
  const sentences = splitSentences(transcriptNorm);

  // известные имена участников: токены с заглавной буквы в исходном тексте,
  // встречающиеся более одного раза или в реплике-обращении
  const knownNames = collectParticipantNames(transcript, words);

  const deadlines = result.tasks.map((t) => t.deadline);

  /* C2: потерянные сроки */
  const hits = extractDeadlineHits(transcript);
  for (const hit of hits) {
    if (isCoveredByDeadlines(hit, deadlines)) continue;
    // Срок, отражённый в тексте задачи, у которой уже стоит другой срок, —
    // подэтап с собственным сроком (нормальная структура по правилам
    // промпта), а не потерянный deadline. Потеря — когда срок отсутствует
    // во всех полях deadline и есть только в задачах без срока.
    const inDeadlineTask = result.tasks.some((t) => {
      if (!t.deadline) return false;
      const nt = norm(`${t.title} ${t.description} ${t.requirements.join(" ")}`);
      return nt.includes(hit.key);
    });
    if (inDeadlineTask) continue;
    // обязательство должно быть в том же сегменте, что и срок, а сегмент —
    // не событие (вехи и события — не потерянные сроки задач)
    if (!hitHasObligation(hit)) continue;

    // C5: однозначное детерминированное восстановление
    const candidates = result.tasks
      .map((t, i) => ({ i, t }))
      .filter(({ t }) => {
        const nt = norm(`${t.title} ${t.description} ${t.requirements.join(" ")}`);
        return deadlineKeys(t.deadline).length === 0 && nt.includes(hit.key);
      })
      .map(({ i }) => i);
    let fix: ValidationIssue["fix"] | undefined;
    if (!hit.conditional && candidates.length === 1) {
      fix = { taskIndex: candidates[0], deadline: hit.phrase };
    }

    issues.push({
      code: "LOST_DEADLINE",
      severity: hit.conditional ? "medium" : "high",
      taskIndex: fix?.taskIndex ?? null,
      message: fix
        ? `Срок «${hit.phrase}» из текста не попал ни в один deadline; однозначно восстановим для задачи ${fix.taskIndex + 1}.`
        : `Срок «${hit.phrase}» из текста не попал ни в одно поле deadline.`,
      evidence: hit.sentence || hit.phrase,
      fix,
      allowedTaskIndices: candidates.length > 0 ? candidates : undefined,
    });
  }

  /* Проверки на уровне задач */
  result.tasks.forEach((task, i) => {
    const taskText = norm(
      `${task.title} ${task.description} ${task.requirements.join(" ")}`,
    );

    /* C1: deadline не грундирован. Числовые/дневные ядра объективны — high;
       словесные сроки чаще являются перефразами — medium. */
    if (task.deadline && !isDeadlineGrounded(task.deadline, transcriptNorm)) {
      issues.push({
        code: "DEADLINE_UNGROUNDED",
        severity: hasNumericCores(task.deadline) ? "high" : "medium",
        taskIndex: i,
        message: `Срок «${task.deadline}» задачи ${i + 1} не найден в тексте встречи.`,
        evidence: task.deadline,
        allowedTaskIndices: [i],
      });
    }

    /* C3: исполнитель не грундирован. Отсутствуют все части (выдуманный
       участник) — high; часть присутствует (обобщение роли) — medium. */
    if (task.assignee) {
      const grounding = nameGrounding(task.assignee, transcriptNorm, words);
      if (!grounding.grounded) {
        issues.push({
          code: "ASSIGNEE_UNGROUNDED",
          severity: grounding.anyGrounded ? "medium" : "high",
          taskIndex: i,
          message: `Исполнитель «${task.assignee}» задачи ${i + 1} не найден в тексте встречи.`,
          evidence: task.assignee,
          allowedTaskIndices: [i],
        });
      }
    }

    /* C4: признаки слияния */
    const mergeSignals: string[] = [];
    // (а) в одном поле deadline перечислены сроки нескольких задач:
    // делим по разделителям перечисления; сегмент с числовым/дневным/
    // временным ядром — отдельный срок
    if (task.deadline) {
      const parts = norm(task.deadline).split(/(?: и |;|,| либо | а также )/).filter((p) => p.trim().length > 0);
      // сегмент с условием («если совет утвердит бюджет») — уточнение
      // одного срока, а не отдельное поручение
      const withCore = parts.filter((p) => !CONDITIONAL_RE.test(p) && deadlineKeys(p).length > 0).length;
      if (withCore >= 2) {
        mergeSignals.push(`поле deadline содержит перечисление разных сроков («${task.deadline}»)`);
      }
    }
    // (б) в description упомянуты ≥2 разных участника, среди которых нет
    // назначенного исполнителя
    const participantsInTask = mentionedParticipants(task.description, knownNames);
    const distinct = [...new Set(participantsInTask)];
    if (task.assignee && distinct.length >= 2 && !distinct.includes(norm(task.assignee))) {
      mergeSignals.push(`в описании задачи упомянуты другие участники: ${distinct.join(", ")}`);
    }

    if (mergeSignals.length > 0) {
      issues.push({
        code: "MERGE_SUSPECT",
        severity: "medium",
        taskIndex: i,
        message: `Задача ${i + 1} («${task.title}»): возможное объединение независимых поручений — ${mergeSignals[0]}.`,
        evidence: task.description,
        allowedTaskIndices: [i],
      });
    }
  });

  return { issues };
}

/**
 * Сбор имён участников из транскрипта без словаря имён: токены с заглавной
 * буквы внутри предложения (не начало предложения), встречающиеся ≥2 раз.
 * Это грубая эвристика только для C4; ошибки ведут к medium, не к правкам.
 */
function collectParticipantNames(transcript: string, _words: string[]): string[] {
  const counts = new Map<string, number>();
  const sentences = transcript.split(/[.!?;…]+|\n+/);
  for (const sentence of sentences) {
    const trimmed = sentence.trim();
    if (!trimmed) continue;
    const tokens = trimmed.split(/\s+/);
    tokens.forEach((token, idx) => {
      const clean = token.replace(/^[«"(„-]+|[»"”,.:;!?-]+$/g, "");
      if (!/^[А-ЯЁA-Z][а-яёa-z]{2,}$/.test(clean)) return;
      const lower = norm(clean);
      // не начало предложения → почти наверняка имя или обращение
      if (idx === 0) return;
      counts.set(lower, (counts.get(lower) ?? 0) + 1);
    });
  }
  return [...counts.entries()].filter(([, c]) => c >= 2).map(([w]) => w);
}
