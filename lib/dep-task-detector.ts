/**
 * R5.11 — детектор «зависимость → задача».
 *
 * Детерминированная логика (0 ₽, без LLM-вызовов): помечает задачи результата,
 * которые по формальным признакам являются зависимостью, условием или внешней
 * поставкой, а не поручением участника. Флаги НЕ удаляют и НЕ изменяют задачи —
 * только пометка для ревью человеком.
 *
 * R5.21 — пересмотр правил по решению владельца:
 *  — отсутствие исполнителя само по себе НЕ является признаком нет-поручения:
 *    null-задача получает признак только если в транскрипте о той же работе
 *    сказано безлично («подписываем», «обещали»…) — то есть конкретного
 *    исполнителя нет и по тексту встречи;
 *  — условная ссылка признаётся только при совпадении содержательного корня
 *    (предмета работы): глагольные основы («подготовка», «проверка»,
 *    «согласование») и универсальные существительные («данные», «список»,
 *    «заказ»…) совпадением не считаются;
 *  — если совпавший корень встречается ещё и у другой задачи, ссылка
 *    неоднозначна и конкретная связь не утверждается;
 *  — задачи при этом никогда не удаляются автоматически.
 */

export interface DetectorTask {
  title: string;
  description?: string;
  requirements?: string[];
  assignee?: string | null;
}

export interface DepTaskFlag {
  taskIndex: number;
  title: string;
  assignee: string | null;
  /** Сработавшие признаки нет-поручения. */
  taskSigns: string[];
  /** Сработавшие подтверждения зависимости. */
  depSigns: string[];
  /** Задачи, которые ссылаются на помеченную как на условие. */
  dependentTasks: string[];
}

const norm = (s: string): string =>
  s.toLowerCase().replaceAll("ё", "е").replace(/\s+/g, " ").trim();

/** Безличные/распределённые формы — поручение конкретному участнику отсутствует. */
const PASSIVE_MARKERS: readonly string[] = [
  "обещали", "согласуют", "выгрузят", "подписываем", "подпишем",
];

/** Условные маркеры зависимости в тексте потребителя. «чтобы» (цель) — не маркер. */
const DEP_MARKERS: readonly string[] = [
  "после", "когда", "если", "как только", "при условии", "по итогам", "по результатам",
];

const STOP = new Set([
  "и", "в", "на", "с", "со", "по", "для", "до", "к", "из", "от", "у", "о", "об", "не",
  "что", "как", "все", "это", "при", "если", "когда", "чтобы", "их", "его", "ее", "уже",
  "еще", "там", "так", "то", "же", "бы", "ли", "за", "их",
  // Универсальные глаголы-заглушки: «завести чек-лист» / «завести доску» не родственники.
  "завести", "заведу", "заведем", "сделать", "сделаю",
]);

/**
 * Частотные глагольные основы действий: «подготовка КП» и «проверка формы»
 * описывают действия разных задач, поэтому связь по ним не содержательна.
 */
const VERB_STEMS: readonly string[] = [
  "подготов", "провер", "соглас", "отправ", "обнов", "получ", "добав", "напис",
  "провед", "провод", "обсуд", "уточн", "исправ", "рассмотр", "оформ", "состав",
  "загруз", "выгруз", "скачив", "напомин", "дублир", "внес", "подпис", "готов",
  "свер",
];

/** Универсальные существительные: есть почти в любой задаче, задачу не различают. */
const GENERIC_STEMS: readonly string[] = [
  "задач", "вопрос", "работ", "этап", "процесс", "результат", "информац", "материал",
  "данн", "статус", "список", "заказ", "заказчик", "клиент", "встреч", "повест",
  "решени", "коммент",
];

const tokenize = (s: string): string[] =>
  norm(s).split(/[^a-zа-я0-9-]+/).filter((w) => w.length >= 5 && !STOP.has(w));

/** Глагольная лексика: инфинитивы и частотные основы действий. */
const isVerbLike = (w: string): boolean =>
  /(ть|ти|ся)$/.test(w) || VERB_STEMS.some((p) => w.startsWith(p));

const isGeneric = (w: string): boolean => GENERIC_STEMS.some((p) => w.startsWith(p));

/** Содержательные существительные — предметы работы, по ним судят о связи. */
const objTokens = (s: string): string[] =>
  tokenize(s).filter((w) => !isVerbLike(w) && !isGeneric(w));

/** Родственные слова: общий префикс ≥4 символов (сметы/смету, договор/договора). */
const sameRoot = (a: string, b: string): boolean => {
  const m = Math.min(a.length, b.length);
  let p = 0;
  while (p < m && a[p] === b[p]) p += 1;
  return p >= 4;
};

const overlaps = (wordsA: string[], wordsB: string[], minHits: number): string[] => {
  const hits: string[] = [];
  for (const a of wordsA) {
    if (wordsB.some((b) => sameRoot(a, b)) && !hits.some((h) => sameRoot(h, a))) hits.push(a);
  }
  return hits.length >= minHits ? hits : [];
};

const taskText = (t: DetectorTask): string =>
  norm([t.title, t.description ?? "", (t.requirements ?? []).join(" ")].join(" "));

/** Предложения транскрипта, достаточной длины для сопоставления. */
const sentencesOf = (transcript: string): string[] =>
  norm(transcript).split(/[.!?]\s|[.!?]$/).filter((s) => s.length > 10);

/**
 * Клаузы предложения с условным разрезом: условная часть («после…», «когда…»,
 * «если…») описывает ДРУГУЮ работу и в сопоставлении не участвует. R5.21:
 * «договор подпишем после согласования бюджета» не подтверждает задачу
 * «согласовать бюджет» — совпадение через чужое условие ложно.
 */
const clausesWithMarker = (s: string): string[] => {
  const parts = s.split(
    /(?:^|\s)(?:после|когда|если|как только|при условии|по итогам|по результатам|чтобы)\s+/,
  );
  return parts.filter((p) => PASSIVE_MARKERS.some((m) => p.includes(m)));
};

/**
 * Безличное предложение транскрипта о той же работе: содержит безличную форму
 * и ≥2 корневых совпадения с текстом задачи (сопоставляются только клаузы
 * с безличной формой — условные части чужую работу не подтверждают).
 */
const impersonalSentence = (
  t: DetectorTask,
  transcript: string,
): { sentence: string; markers: string[]; hits: string[] } | null => {
  const taskWords = tokenize(taskText(t));
  for (const s of sentencesOf(transcript)) {
    const clauses = clausesWithMarker(s);
    if (!clauses.length) continue;
    for (const clause of clauses) {
      const markers = PASSIVE_MARKERS.filter((m) => clause.includes(m));
      const hits = overlaps(tokenize(clause), taskWords, 2);
      if (hits.length >= 2) return { sentence: clause, markers, hits };
    }
  }
  return null;
};

/**
 * Признаки нет-поручения: составной исполнитель, безличная форма в тексте
 * задачи, а для null-исполнителя — только при безличной форме о той же работе
 * в транскрипте (отсутствие исполнителя само по себе — недостаточно, R5.21).
 */
const taskSignsOf = (t: DetectorTask, transcript: string): string[] => {
  const signs: string[] = [];
  const a = t.assignee ? norm(t.assignee) : "";
  if (a && /(^|\s)и\s/.test(a)) signs.push("assignee:составной");
  const text = taskText(t);
  let passive = PASSIVE_MARKERS.filter((m) => text.includes(m));
  if (!passive.length && !a) {
    const found = impersonalSentence(t, transcript);
    if (found) passive = found.markers;
  }
  if (passive.length) signs.push(`безличная форма: ${passive.join(", ")}`);
  return signs;
};

interface DepLink {
  title: string;
  roots: string[];
}

/**
 * Содержательная условная ссылка: задача-потребитель с условным маркером и
 * совпадением содержательного корня с названием этой задачи. Корень, который
 * встречается ещё и у другой задачи, неоднозначен — ссылка по нему не
 * утверждается (R5.21: при недостаточной уверенности связь не заявляется).
 */
const confidentDepLinks = (t: DetectorTask, ti: number, tasks: DetectorTask[]): DepLink[] => {
  const titleObj = objTokens(t.title);
  if (!titleObj.length) return [];
  const links: DepLink[] = [];
  tasks.forEach((u, ui) => {
    if (ui === ti) return;
    const uText = taskText(u);
    if (!DEP_MARKERS.some((m) => uText.includes(m))) return;
    const hits = overlaps(objTokens(uText), titleObj, 1);
    const uniqueRoots = hits.filter(
      (h) =>
        !tasks.some(
          (v, vi) =>
            vi !== ti && vi !== ui && overlaps([h], objTokens(v.title), 1).length > 0,
        ),
    );
    if (!uniqueRoots.length) return;
    links.push({ title: u.title, roots: uniqueRoots });
  });
  return links;
};

/** Подтверждение зависимости: безличное предложение транскрипта о той же работе. */
const depFromTranscript = (t: DetectorTask, transcript: string): string[] => {
  const found = impersonalSentence(t, transcript);
  if (!found) return [];
  return [
    `безличное предложение транскрипта (${found.hits.slice(0, 3).join(", ")})`,
  ];
};

export function detectDepTasks(tasks: DetectorTask[], transcript: string): DepTaskFlag[] {
  const flags: DepTaskFlag[] = [];
  tasks.forEach((t, ti) => {
    const taskSigns = taskSignsOf(t, transcript);
    if (!taskSigns.length) return;
    const links = confidentDepLinks(t, ti, tasks);
    const depSigns = [
      ...links.map((l) => `условная ссылка (${l.roots.join(", ")})`),
      ...depFromTranscript(t, transcript),
    ];
    if (!depSigns.length) return;
    flags.push({
      taskIndex: ti,
      title: t.title,
      assignee: t.assignee ?? null,
      taskSigns,
      depSigns,
      dependentTasks: links.map((l) => l.title),
    });
  });
  return flags;
}
