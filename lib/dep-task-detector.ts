/**
 * R5.11 — детектор «зависимость → задача».
 *
 * Детерминированная логика (0 ₽, без LLM-вызовов): помечает задачи результата,
 * которые по формальным признакам являются зависимостью, условием или внешней
 * поставкой, а не поручением участника. Флаги НЕ удаляют и НЕ изменяют задачи —
 * только пометка для ревью человеком.
 *
 * Признаки нет-поручения (любой из): исполнитель отсутствует (null) или
 * составной («X и Y»), в тексте задачи безличная форма («обещали», «согласуют»…).
 * Подтверждение зависимости (любое из): другая задача ссылается на эту через
 * условный маркер («после», «если», «когда»…), либо в транскрипте есть
 * безличное предложение, лексически совпадающее с задачей.
 *
 * Флаг = (нет-поручение) И (подтверждение зависимости). Двухусловная структура
 * защищает легитимные задачи без исполнителя (решение «взяли в работу»),
 * роль-исполнителей (ИТ-отдел) и явные поручения от первого лица.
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

const tokenize = (s: string): string[] =>
  norm(s).split(/[^a-zа-я0-9-]+/).filter((w) => w.length >= 5 && !STOP.has(w));

/** Родственные слова: общий префикс ≥5 символов (выгрузить/выгрузки, договор/договора). */
const sameRoot = (a: string, b: string): boolean => {
  const m = Math.min(a.length, b.length);
  let p = 0;
  while (p < m && a[p] === b[p]) p += 1;
  return p >= 5;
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

/** Условие нет-поручения: null-исполнитель, составной исполнитель, безличная форма. */
const taskSignsOf = (t: DetectorTask): string[] => {
  const signs: string[] = [];
  const a = t.assignee ? norm(t.assignee) : "";
  if (!a) signs.push("assignee:null");
  else if (/(^|\s)и\s/.test(a)) signs.push("assignee:составной");
  const text = taskText(t);
  const passive = PASSIVE_MARKERS.filter((m) => text.includes(m));
  if (passive.length) signs.push(`безличная форма: ${passive.join(", ")}`);
  return signs;
};

/** Подтверждение зависимости: ссылка другой задачи через условный маркер. */
const depFromOtherTasks = (t: DetectorTask, ti: number, tasks: DetectorTask[]): string[] => {
  const titleWords = tokenize(t.title);
  const signs: string[] = [];
  const dependent: string[] = [];
  tasks.forEach((u, ui) => {
    if (ui === ti) return;
    const uText = taskText(u);
    if (!DEP_MARKERS.some((m) => uText.includes(m))) return;
    const hits = overlaps(tokenize(uText), titleWords, 1);
    if (hits.length) {
      dependent.push(u.title);
      signs.push(`условная ссылка (${hits.join(", ")})`);
    }
  });
  return dependent.length ? signs : [];
};

/** Подтверждение зависимости: безличное предложение транскрипта о той же работе. */
const depFromTranscript = (t: DetectorTask, transcript: string): string[] => {
  const taskWords = tokenize(taskText(t));
  const sentences = norm(transcript).split(/[.!?]\s|[.!?]$/).filter((s) => s.length > 10);
  for (const s of sentences) {
    const hasPassive = PASSIVE_MARKERS.some((m) => s.includes(m));
    if (!hasPassive) continue;
    const hits = overlaps(tokenize(s), taskWords, 2);
    if (hits.length >= 2) return [`безличное предложение транскрипта (${hits.slice(0, 3).join(", ")})`];
  }
  return [];
};

export function detectDepTasks(tasks: DetectorTask[], transcript: string): DepTaskFlag[] {
  const flags: DepTaskFlag[] = [];
  tasks.forEach((t, ti) => {
    const taskSigns = taskSignsOf(t);
    if (!taskSigns.length) return;
    const depSigns = [
      ...depFromOtherTasks(t, ti, tasks),
      ...depFromTranscript(t, transcript),
    ];
    if (!depSigns.length) return;
    const dependent = tasks
      .map((u, ui) => ({ u, ui }))
      .filter(({ u, ui }) => {
        if (ui === ti) return false;
        const uText = taskText(u);
        if (!DEP_MARKERS.some((m) => uText.includes(m))) return false;
        return overlaps(tokenize(uText), tokenize(t.title), 1).length > 0;
      })
      .map(({ u }) => u.title);
    flags.push({
      taskIndex: ti,
      title: t.title,
      assignee: t.assignee ?? null,
      taskSigns,
      depSigns,
      dependentTasks: dependent,
    });
  });
  return flags;
}
