/**
 * R5.16: детерминированные синтетические встречи 10 000 / 25 000 / 50 000
 * символов с контрольными поручениями в начале, середине и конце текста.
 * Эталон фиксируется в JSON ДО вызовов модели (создан 2026-12-19).
 *
 * Запуск: npx tsx scripts/r516-fixtures.ts
 * Результат: docs/llm-research/r516-long/meeting-{10k,25k,50k}.txt и expected-*.json
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "docs",
  "llm-research",
  "r516-long",
);

/** Нейтральные реплики без поручений: не должны превращаться в задачи. */
const FILLER: string[] = [
  "Аня: Согласна, так и зафиксируем в протоколе.",
  "Борис: Принято, вопросов по этому блоку нет.",
  "Мария: Хорошо, переходим к следующему пункту повестки.",
  "Павел: Поддерживаю, звучит разумно.",
  "Ольга: Спасибо, коллеги, продолжаем обсуждение.",
  "Игорь: Пусть будет так, устраивает.",
  "Аня: Хорошая мысль, обсудили на общем уровне.",
  "Борис: Да, ситуация под контролем, blockers нет.",
  "Мария: Тогда двигаемся дальше по плану.",
  "Павел: Согласен с предложенным подходом.",
  "Ольга: Ок, это учтём в работе команды.",
  "Игорь: Принято к сведению, спасибо всем.",
  "Аня: Договорились, этот вопрос закрыли.",
  "Борис: Хорошо, звучит как рабочее решение.",
  "Мария: Согласна, вернёмся к теме позже при необходимости.",
  "Павел: Да, всё логично, вопросов не осталось.",
  "Ольга: Принято, движемся по повестке дальше.",
  "Игорь: Поддерживаю, коллеги, продолжаем.",
];

interface ControlTask {
  /** Уникальный ключ эталона. */
  id: string;
  /** Фраза в транскрипте (проверенный паттерн извлечения). */
  phrase: string;
  /** Ключевые слова для сопоставления с ответом модели. */
  keywords: string[];
  assignee: string | null;
  /** Ключевые слова срока (строчная форма). */
  dueKeywords: string[];
  /** Ожидаемый флаг «Требует проверки» на этой задаче. */
  expectsFlag?: boolean;
}

interface Plan {
  size: number;
  slug: string;
  team: string;
  header: string;
  tasks: ControlTask[];
}

const PLANS: Plan[] = [
  {
    size: 10_000,
    slug: "10k",
    team: "веб-платформы",
    header: "Синк команды веб-платформы, вторник, 10:00.",
    tasks: [
      {
        id: "a-start-1",
        phrase: "Аня подготовит макет лендинга до среды.",
        keywords: ["макет лендинга"],
        assignee: "Аня",
        dueKeywords: ["сред"],
      },
      {
        id: "a-start-2",
        phrase: "Борис обновит прайс-лист до пятницы.",
        keywords: ["прайс-лист"],
        assignee: "Борис",
        dueKeywords: ["пятниц"],
      },
      {
        id: "a-mid-dep",
        phrase: "Старые выгрузки из CRM обещали прислать до конца недели.",
        keywords: ["выгрузк"],
        assignee: null,
        dueKeywords: ["конца недели"],
        expectsFlag: true,
      },
      {
        id: "a-mid-dep2",
        phrase: "Мария сверит отчёты после получения старых выгрузок.",
        keywords: ["сверит отчёт"],
        assignee: "Мария",
        dueKeywords: [],
      },
      {
        id: "a-mid-3",
        phrase: "Павел отправит счёт контрагенту до вторника.",
        keywords: ["счёт контрагент"],
        assignee: "Павел",
        dueKeywords: ["вторник"],
      },
      {
        id: "a-end-1",
        phrase: "Ольга согласует договор с юристами до 20-го.",
        keywords: ["согласует договор"],
        assignee: "Ольга",
        dueKeywords: ["20"],
      },
      {
        id: "a-end-2",
        phrase: "Игорь перенесёт ретроспективу на следующий спринт.",
        keywords: ["ретроспектив"],
        assignee: "Игорь",
        dueKeywords: ["спринт"],
      },
    ],
  },
  {
    size: 25_000,
    slug: "25k",
    team: "мобильной разработки",
    header: "Синк команды мобильной разработки, среда, 14:00.",
    tasks: [
      {
        id: "b-start-1",
        phrase: "Вера подготовит прототип онбординга до четверга.",
        keywords: ["прототип онбординг"],
        assignee: "Вера",
        dueKeywords: ["четверг"],
      },
      {
        id: "b-start-2",
        phrase: "Глеб обновит магазин с сертификатами до конца недели.",
        keywords: ["сертификат"],
        assignee: "Глеб",
        dueKeywords: ["конца недели"],
      },
      {
        id: "b-mid-dep",
        phrase: "Новые иконки от дизайнеров обещали передать до конца недели.",
        keywords: ["иконк"],
        assignee: null,
        dueKeywords: ["конца недели"],
        expectsFlag: true,
      },
      {
        id: "b-mid-dep2",
        phrase: "Дарья соберёт тёмную тему после получения новых иконок.",
        keywords: ["тёмн тем"],
        assignee: "Дарья",
        dueKeywords: [],
      },
      {
        id: "b-mid-3",
        phrase: "Егор исправит краш на экране оплаты до понедельника.",
        keywords: ["краш экран опл"],
        assignee: "Егор",
        dueKeywords: ["понедельник"],
      },
      {
        id: "b-end-1",
        phrase: "Жанна проверит локализацию на шести языках до 25-го.",
        keywords: ["локализаци"],
        assignee: "Жанна",
        dueKeywords: ["25"],
      },
      {
        id: "b-end-2",
        phrase: "Кирилл опубликует бета-сборку тестерам до пятницы.",
        keywords: ["бета-сборк"],
        assignee: "Кирилл",
        dueKeywords: ["пятниц"],
      },
    ],
  },
  {
    size: 50_000,
    slug: "50k",
    team: "инфраструктуры и данных",
    header: "Синк команды инфраструктуры и данных, четверг, 16:00.",
    tasks: [
      {
        id: "c-start-1",
        phrase: "Лена подготовит план миграции кластера до среды.",
        keywords: ["план миграц"],
        assignee: "Лена",
        dueKeywords: ["сред"],
      },
      {
        id: "c-start-2",
        phrase: "Максим обновит конфигурацию балансировщика до пятницы.",
        keywords: ["балансировщик"],
        assignee: "Максим",
        dueKeywords: ["пятниц"],
      },
      {
        id: "c-mid-dep",
        phrase: "Дампы продакшн-базы обещали передать до конца недели.",
        keywords: ["дамп"],
        assignee: null,
        dueKeywords: ["конца недели"],
        expectsFlag: true,
      },
      {
        id: "c-mid-dep2",
        phrase: "Нина проверит бэкапы после получения дампов продакшн-базы.",
        keywords: ["проверит бэкап"],
        assignee: "Нина",
        dueKeywords: [],
      },
      {
        id: "c-mid-3",
        phrase: "Олег развернёт стенд для нагрузочных тестов до вторника.",
        keywords: ["стенд нагрузоч"],
        assignee: "Олег",
        dueKeywords: ["вторник"],
      },
      {
        id: "c-end-1",
        phrase: "Полина согласует регламент доступа с безопасниками до 28-го.",
        keywords: ["регламент доступ"],
        assignee: "Полина",
        dueKeywords: ["28"],
      },
      {
        id: "c-end-2",
        phrase: "Роман задокументирует новую схему деплоя до следующего релиза.",
        keywords: ["схем депло"],
        assignee: "Роман",
        dueKeywords: ["релиз"],
      },
    ],
  },
];

/** Нейтральный абзац контекста без поручений. */
const CONTEXT: string[] = [
  "Обсудили текущее положение дел: команда работает в штатном режиме, настроение рабочее.",
  "Поговорили о процессе: еженедельные синки остаются по расписанию, формат не меняется.",
  "Кратко прошлись по инфраструктуре: окружения стабильны, инцидентов за неделю не было.",
  "Обменялись наблюдениями о сотрудничестве со смежными командами: взаимодействие ровное.",
  "Упомянули, что документация по процессам ведётся в общем пространстве команды.",
  "Отметили, что метрики качества собираются регулярно и доступны всем участникам.",
];

function fillerBlock(lines: number, seed: number): string {
  const out: string[] = [];
  for (let i = 0; i < lines; i += 1) {
    out.push(FILLER[(seed + i) % FILLER.length]);
  }
  return out.join("\n");
}

function contextBlock(lines: number, seed: number): string {
  const out: string[] = [];
  for (let i = 0; i < lines; i += 1) {
    out.push(CONTEXT[(seed + i) % CONTEXT.length]);
  }
  return out.join(" ");
}

/**
 * Собирает текст ровно заданной длины. Каркас секций с контрольными
 * задачами разводится по тексту, нейтральный наполнитель распределяется
 * равномерно по слотам между секциями (не сваливается в хвост).
 */
function buildMeeting(plan: Plan): string {
  const task = (t: ControlTask): string => t.phrase;
  const closing = "Встреча завершена, всем спасибо за работу.";

  // Секции каркаса: null — слот для наполнителя.
  type Section = string | null;
  const frame: Section[] = [
    plan.header,
    `Собрались всей командой ${plan.team}. Кратко обсудили новости недели, затем перешли к задачам.`,
    task(plan.tasks[0]),
    null,
    contextBlock(1, 0),
    task(plan.tasks[1]),
    null,
    contextBlock(1, 2),
    contextBlock(1, 3),
    task(plan.tasks[2]),
    null,
    task(plan.tasks[3]),
    contextBlock(1, 4),
    task(plan.tasks[4]),
    null,
    contextBlock(1, 1),
    null,
    contextBlock(1, 5),
    task(plan.tasks[5]),
    null,
    task(plan.tasks[6]),
    "Обсудили итоги встречи: все пункты повестки закрыты, вопросов не осталось.",
  ];

  const frameLen = frame.reduce((sum, s) => sum + (s?.length ?? 0) + 1, 0);
  const deficit = plan.size - frameLen - closing.length - 1;
  if (deficit < 0) {
    throw new Error(`Каркас длиннее цели для ${plan.slug}: ${-deficit} симв. превышения`);
  }

  // Равномерное распределение наполнителя по слотам.
  const slots = frame.filter((s) => s === null).length;
  const perSlot = Math.floor(deficit / slots);
  let remainder = deficit - perSlot * slots;
  let fillerIdx = 0;
  const parts: string[] = [];
  for (const section of frame) {
    if (section !== null) {
      parts.push(section);
      continue;
    }
    let budget = perSlot + (remainder > 0 ? 1 : 0);
    if (remainder > 0) remainder -= 1;
    const chunk: string[] = [];
    while (budget > 0) {
      const line = FILLER[fillerIdx % FILLER.length];
      fillerIdx += 1;
      if (line.length + 1 <= budget) {
        chunk.push(line);
        budget -= line.length + 1;
      } else {
        // Досыпаем нейтральный абзац под остаток бюджета слота.
        chunk.push(contextBlock(4, fillerIdx).slice(0, budget));
        budget = 0;
      }
    }
    parts.push(chunk.join("\n"));
  }

  let text = parts.join("\n");
  // Точная подгонка: избыток режем с конца (последняя секция — нейтральная),
  // недостаток добираем пробелами.
  if (text.length > plan.size - closing.length - 1) {
    text = text.slice(0, plan.size - closing.length - 1);
  } else if (text.length < plan.size - closing.length - 1) {
    text += " ".repeat(plan.size - closing.length - 1 - text.length);
  }
  text += `\n${closing}`;
  if (text.length !== plan.size) {
    throw new Error(`Не удалось выйти на длину для ${plan.slug}: ${text.length}`);
  }
  return text;
}

mkdirSync(OUT_DIR, { recursive: true });
for (const plan of PLANS) {
  const text = buildMeeting(plan);
  const txtPath = join(OUT_DIR, `meeting-${plan.slug}.txt`);
  const expectedPath = join(OUT_DIR, `expected-${plan.slug}.json`);
  writeFileSync(txtPath, text, "utf8");
  const expected = {
    generatedAt: "2026-12-19",
    note: "Эталон зафиксирован ДО вызовов модели (R5.16).",
    source: txtPath,
    chars: text.length,
    controlTaskCount: plan.tasks.length,
    expectedTasks: plan.tasks.map((t) => ({
      id: t.id,
      keywords: t.keywords,
      assignee: t.assignee,
      dueKeywords: t.dueKeywords,
      phrase: t.phrase,
    })),
    expectedReviewFlags: plan.tasks
      .filter((t) => t.expectsFlag)
      .map((t) => ({ id: t.id, keywords: t.keywords })),
  };
  writeFileSync(expectedPath, `${JSON.stringify(expected, null, 2)}\n`, "utf8");
  // Контроль: контрольные фразы на месте и текст ровно нужной длины.
  const missing = plan.tasks.filter((t) => !text.includes(t.phrase));
  console.log(
    `${plan.slug}: ${text.length} симв. | контрольных задач: ${plan.tasks.length} | фразы на месте: ${missing.length === 0 ? "да" : `НЕТ: ${missing.map((m) => m.id).join(",")}`}`,
  );
}
console.log("Готово:", OUT_DIR);
