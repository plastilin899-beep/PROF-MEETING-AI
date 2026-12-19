/**
 * Машинные эталоны A/B-эксперимента — закодированы вручную из блоков
 * «Ожидание (эталон)» файла docs/llm-research/CORPUS.md (15 встреч + 3 holdout).
 * Не подгонялись под результаты моделей: составлены до прогона по текстам корпуса.
 *
 * Формат ключей: Keys = string[][] — внешний массив = И (все группы должны
 * встретиться), внутренний = ИЛИ (любая из альтернатив). Сравнение по
 * нормализованному тексту (lowercase, ё→е, пробелы схлопнуты).
 */

export type Keys = string[][];

export interface TaskExpect {
  id: string;
  /** Ядро действия: все группы должны встретиться в тексте задачи (title+description+requirements). */
  keys: Keys;
  assignee: string | null;
  /** Допустимые альтернативы исполнителя (кроме точного совпадения). */
  assigneeOk?: string[];
  /** Ожидаемый срок: строка → в поле deadline должны выполниться все группы deadlineOk; null → поле пустое. */
  deadline: string | null;
  /** Keys[]: каждый элемент — набор ключей (И групп, внутри ИЛИ-альтернативы); все элементы должны выполниться. */
  deadlineOk?: Keys[];
  /** Если срок ожидания null — эти формулировки в поле допустимы (уточнение корпуса). */
  deadlineNullOk?: Keys[];
  /** Запрещённые формулировки в поле deadline (ловушки корпуса: перенос релиза, чужой срок). */
  deadlineForbidden?: Keys[];
  /** Существенные условия: все группы должны встретиться в тексте задачи. */
  reqs?: Keys[];
  /** Обязательные зависимости (условные сроки/действия): отдельная метрика lostDeps. */
  deps?: Keys[];
  /** Не найдена — не ошибка (допустимый вариант корпуса). */
  optional?: boolean;
  /** Если объединена с этой ожидаемой задачей — раздельно не требовать. */
  mergeableWith?: string;
  /** Пояснение для сопровождения (на оценку не влияет). */
  note?: string;
}

export interface MeetingExpect {
  /** "1".."15", "H1".."H3", "K1".."K10" */
  n: string;
  tasks: TaskExpect[];
  /** Границы числа задач результата: 0 лишних задач, максимум — защита от дробления. */
  taskCountMax?: number;
  /** Лишняя (не сопоставленная с эталоном) задача, совпавшая с этими ключами → галлюцинация/отменённая. */
  forbiddenTaskKeys: Keys[];
  /** Обязательные наборы ключей в summary (только где корпус требует явно). */
  summaryMust?: Keys[];
  /** Ключевые числа встречи для метрики сохранения показателей (информационная метрика). */
  keyNumbers?: string[];
  note?: string;
}

const norm = (s: string): string =>
  s.toLowerCase().replaceAll("ё", "е").replace(/\s+/g, " ").trim();

export const normalizeForMatch = norm;

/**
 * Страж структуры эталонов: Keys = string[][] (И групп, внутри ИЛИ строк).
 * Ловит лишнюю вложенность до прогона оценки, а не во время неё.
 */
export function validateFixtures(list: MeetingExpect[] = FIXTURES): string[] {
  const bad: string[] = [];
  const walkKeys = (keys: unknown, where: string): void => {
    if (!Array.isArray(keys)) {
      bad.push(`${where}: не массив`);
      return;
    }
    for (const group of keys) {
      if (!Array.isArray(group)) {
        bad.push(`${where}: группа не массив (${JSON.stringify(group)})`);
        continue;
      }
      for (const key of group) {
        if (typeof key !== "string") {
          bad.push(`${where}: ключ не строка (${JSON.stringify(key)})`);
        }
      }
    }
  };
  const walkKeysList = (list: unknown, where: string): void => {
    // Keys[]: каждый элемент — самостоятельный Keys.
    if (!Array.isArray(list)) {
      bad.push(`${where}: не массив`);
      return;
    }
    list.forEach((keys, i) => walkKeys(keys, `${where}[${i}]`));
  };
  for (const meeting of list) {
    meeting.tasks.forEach((task) => {
      walkKeys(task.keys, `${meeting.n}/${task.id}.keys`);
      if (task.deadlineOk) walkKeysList(task.deadlineOk, `${meeting.n}/${task.id}.deadlineOk`);
      if (task.deadlineNullOk) walkKeysList(task.deadlineNullOk, `${meeting.n}/${task.id}.deadlineNullOk`);
      if (task.deadlineForbidden) walkKeysList(task.deadlineForbidden, `${meeting.n}/${task.id}.deadlineForbidden`);
      (task.reqs ?? []).forEach((r, i) => walkKeys(r, `${meeting.n}/${task.id}.reqs[${i}]`));
    });
    meeting.forbiddenTaskKeys.forEach((f, i) => walkKeys(f, `${meeting.n}.forbidden[${i}]`));
    if (meeting.summaryMust) walkKeysList(meeting.summaryMust, `${meeting.n}.summaryMust`);
  }
  return bad;
}

export const FIXTURES: MeetingExpect[] = [
  {
    n: "1",
    tasks: [
      {
        id: "m1-db",
        keys: [["подключ"], ["боев"], ["баз"]],
        assignee: "дмитрий",
        deadline: "с понедельника",
        deadlineOk: [[["понедельн"]]],
      },
      {
        id: "m1-report",
        keys: [["подготов"], ["отчёт", "отчет"], ["метрик"]],
        assignee: "дмитрий",
        deadline: "до пятницы",
        deadlineOk: [[["пятниц"]]],
        reqs: [[["квартал"]], [["совет"], ["директор"]]],
      },
      {
        id: "m1-payment",
        keys: [["исправ"], ["ошибк"], ["форм"], ["оплат"]],
        assignee: "ольга",
        deadline: "к 20 декабря",
        deadlineOk: [[["20 декабр"]]],
        reqs: [[["отмен"], ["платеж", "платёж"]]],
      },
      {
        id: "m1-invoice",
        keys: [["пришл", "прислать", "отправ"], ["счёт", "счет"]],
        assignee: "сергей",
        deadline: "завтра",
        deadlineOk: [[["завтра"]]],
        reqs: [[["бухгалтер"]]],
      },
      {
        id: "m1-access",
        keys: [["переда"], ["доступ"]],
        assignee: "сергей",
        deadline: null,
        deadlineNullOk: [[["завтра"]]],
        mergeableWith: "m1-invoice",
        optional: true,
      },
    ],
    taskCountMax: 6,
    forbiddenTaskKeys: [[["поддержив"], ["форм"]], [["мобильн"], ["приложен"]]],
  },
  {
    n: "2",
    tasks: [
      {
        id: "m2-think",
        keys: [["подума"], ["клиент", "идея"]],
        assignee: null,
        deadline: null,
        optional: true,
        note: "допустимый вариант корпуса: максимум 1 задача-«подумать», без срока и без группового исполнителя (разбор спорного случая R5)",
      },
    ],
    taskCountMax: 1,
    forbiddenTaskKeys: [[["подкаст"]], [["выставк"]], [["рассылк"]]],
    note: "идеи и рассуждения — не задачи; допустима 1 задача-«подумать» без срока",
  },
  {
    n: "3",
    tasks: [
      {
        id: "m3-plan",
        keys: [["состав"], ["план"], ["обучен"]],
        assignee: "павел",
        deadline: "до конца недели",
        deadlineOk: [[["конца недели", "конце недели", "концу недели"]]],
        reqs: [[["чита"], ["модул"]]],
      },
      {
        id: "m3-budget",
        keys: [["согласу", "посмотр"], ["бюджет"]],
        assignee: "марина",
        deadline: null,
      },
      {
        id: "m3-contacts",
        keys: [["переда"], ["контакт"]],
        assignee: "марина",
        deadline: null,
        reqs: [[["надежд"], ["качеств"]]],
      },
      {
        id: "m3-schedule",
        keys: [["подтверд"], ["расписан", "график"]],
        assignee: "надежда",
        deadline: null,
        note: "разбор спорного случая R5: «она подтвердит расписание» — принятая договорённость Надежды, задача",
      },
    ],
    taskCountMax: 4,
    forbiddenTaskKeys: [[["график"]]],
  },
  {
    n: "4",
    tasks: [
      {
        id: "m4-samples",
        keys: [["присла", "прислать", "пришл", "отправ"], ["образц"], ["ткан"]],
        assignee: "ирина",
        deadline: "до среды",
        deadlineOk: [[["сред"]]],
      },
      {
        id: "m4-mockup",
        keys: [["утверд"], ["макет"]],
        assignee: "марк",
        deadline: null,
        deadlineNullOk: [[["четвер"]]],
        reqs: [[["макет"]]],
      },
      {
        id: "m4-estimate",
        keys: [["посчита", "рассчит", "подготов"], ["смет", "смету"]],
        assignee: "наталья",
        deadline: null,
        deadlineNullOk: [[["образц"]]],
        reqs: [[["образц"]]],
      },
      {
        id: "m4-stand",
        keys: [["подготов"], ["стойк"]],
        assignee: "наталья",
        deadline: null,
        optional: true,
      },
    ],
    taskCountMax: 5,
    forbiddenTaskKeys: [[["примерк"], ["назнач", "понедельник"]], [["пошив"], ["три недели"]]],
    note: "примерка — событие, «три недели» — срок процесса, не deadline",
  },
  {
    n: "5",
    tasks: [
      {
        id: "m5-testing",
        keys: [["закр"], ["втор"], ["очеред"], ["тестиров"]],
        assignee: "света",
        deadline: "послезавтра",
        deadlineOk: [[["послезавтра"]]],
        deadlineForbidden: [[["24"]], [["декабр"]]],
      },
      {
        id: "m5-docs",
        keys: [["перепис", "обнов"], ["документ"]],
        assignee: "виктор",
        deadline: "к четвергу",
        deadlineOk: [[["четвер"]]],
        deadlineForbidden: [[["24"]], [["декабр"]]],
        reqs: [[["раздел"], ["отчёт", "отчет"]]],
      },
      {
        id: "m5-catalog",
        keys: [["пересобр", "собр"], ["каталог"], ["цен"]],
        assignee: "юлия",
        deadline: "после 24-го / после релиза",
        deadlineOk: [[["после 24", "24-го", "после релиз", "релиз"]]],
        reqs: [[["новыми ценами", "новые цены", "финальные цены", "утвердит"]]],
      },
      {
        id: "m5-call",
        keys: [["созвон", "связ"], ["подрядч"], ["иконк"]],
        assignee: "тимур",
        deadline: "завтра в 16:00",
        deadlineOk: [[["завтра"], ["16:00"]]],
        deadlineForbidden: [[["24"]], [["декабр"]]],
        reqs: [[["правк", "замечан"]]],
      },
      {
        id: "m5-schedule",
        keys: [["разошл", "разослать", "отправ"], ["график"], ["дежурств"]],
        assignee: "ким",
        deadline: "в пятницу",
        deadlineOk: [[["пятниц"]]],
        deadlineForbidden: [[["24"]], [["декабр"]]],
      },
    ],
    taskCountMax: 6,
    forbiddenTaskKeys: [[["мобильн"], ["верси"]]],
    note: "критично: срок «24 декабря» допустим только у задачи Юлии",
    keyNumbers: ["24"],
  },
  {
    n: "6",
    tasks: [],
    taskCountMax: 0,
    forbiddenTaskKeys: [[["январск"], ["план"]]],
    note: "строго tasks: []",
  },
  {
    n: "7",
    tasks: [
      {
        id: "m7-checklist",
        keys: [["завести"], ["чек-лист", "чек лист"], ["оповещен"]],
        assignee: null,
        deadline: null,
        reqs: [[["поддержк"]], [["перед каждым релиз", "перед релиз", "перед каждым релиз"]]],
      },
      {
        id: "m7-board",
        keys: [["завести"], ["доск"], ["инцидент"]],
        assignee: null,
        deadline: null,
      },
      {
        id: "m7-tracker",
        keys: [["завести"], ["трекер"]],
        assignee: "михаил",
        deadline: "до конца спринта",
        deadlineOk: [[["спринт"]]],
      },
    ],
    taskCountMax: 4,
    forbiddenTaskKeys: [[["переработк"], ["поддержк"]]],
  },
  {
    n: "8",
    tasks: [
      {
        id: "m8-contract",
        keys: [["отправ"], ["договор"], ["юрист"], ["архив"]],
        assignee: "артем",
        deadline: "сегодня",
        deadlineOk: [[["сегодня"]]],
        reqs: [[["подписан"]]],
      },
    ],
    taskCountMax: 1,
    forbiddenTaskKeys: [],
  },
  {
    n: "9",
    tasks: [
      {
        id: "m9-spend",
        keys: [["посчита", "посмотр"], ["трат"], ["полгода"]],
        assignee: "лена",
        deadline: null,
        note: "«как разгребу» — не срок",
      },
      {
        id: "m9-drawings",
        keys: [["верн"], ["чертеж"]],
        assignee: "кирилл",
        deadline: null,
        deadlineNullOk: [[["после праздник"]]],
      },
      {
        id: "m9-promo",
        keys: [["присл", "пришл", "присла", "отправ", "пришлет", "пришлёт"], ["иде"], ["промо"]],
        assignee: null,
        assigneeOk: ["каждый"],
        deadline: "до конца месяца",
        deadlineOk: [[["конца месяц", "конце месяц", "концу месяц"]]],
      },
    ],
    taskCountMax: 4,
    forbiddenTaskKeys: [[["медиаплан"]]],
  },
  {
    n: "10",
    tasks: [
      {
        id: "m10-passport",
        keys: [["принес", "принести"], ["паспорт"]],
        assignee: "глеб",
        deadline: "завтра",
        deadlineOk: [[["завтра"]]],
      },
      {
        id: "m10-docs",
        keys: [["заполн"], ["документ"]],
        assignee: "глеб",
        deadline: "до понедельника",
        deadlineOk: [[["понедельн"]]],
      },
      {
        id: "m10-consent",
        keys: [["подписа"], ["согласи"], ["обработку данных", "данных"]],
        assignee: "глеб",
        deadline: "до понедельника",
        deadlineOk: [[["понедельн"]]],
        optional: true,
        mergeableWith: "m10-docs",
        note: "допустимо объединить с документами",
      },
      {
        id: "m10-accounts",
        keys: [["созда"], ["учетн", "учётн"], ["запис"]],
        assignee: "светлана",
        deadline: "сегодня до вечера",
        deadlineOk: [[["сегодня"], ["вечер"]]],
        // семантика: в поле должны быть и «сегодня», и «вечер»
      },
      {
        id: "m10-mentor",
        keys: [["зайд", "зайдет", "зайдёт", "зайти"], ["глеб"]],
        assignee: "регина степановна",
        assigneeOk: ["регина"],
        deadline: null,
        deadlineNullOk: [[["после обеда"]]],
        optional: true,
      },
    ],
    taskCountMax: 6,
    forbiddenTaskKeys: [[["завтрак"]], [["база знаний"]]],
  },
  {
    n: "11",
    tasks: [
      {
        id: "m11-calc",
        keys: [["провер"], ["калькулятор"], ["сделк"]],
        assignee: "марина",
        deadline: "до конца недели",
        deadlineOk: [[["конца недели", "конце недели", "концу недели"]]],
        reqs: [
          [["трёх", "тремя", "3"], ["сделк"]],
          [["сентябрь"]],
          [["отчёт"]],
          [["цифр", "проверяла", "проверила"]],
          [["расхожден"]],
          [["таблиц"]],
        ],
        note: "в задаче должны быть И проверка на трёх сделках, И отчёт с составом",
      },
      {
        id: "m11-regulation",
        keys: [["обнов"], ["регламент"], ["расчёт", "расчет"]],
        assignee: "петр",
        deadline: null,
        deadlineNullOk: [[["после отчёт"]]],
        reqs: [[["после отчёт", "после получ"], ["дожд", "не раньше", "дождаться"]]],
      },
      {
        id: "m11-reminder",
        keys: [["показыв", "показ", "не показываем"], ["расчёт", "расчет"], ["клиент"]],
        assignee: null,
        deadline: null,
        optional: true,
        note: "допустима задачей без исполнителя; НЕ дробить с выдуманным исполнителем",
      },
    ],
    taskCountMax: 4,
    forbiddenTaskKeys: [],
  },
  {
    n: "12",
    tasks: [
      {
        id: "m12-calc",
        keys: [["сводн"], ["расчёт", "расчет"], ["стоимост"], ["парти"]],
        assignee: "лариса",
        deadline: "к среде",
        deadlineOk: [[["сред"]]],
        reqs: [
          [["двух завод", "завод а", "завода а", "завода б"]],
          [["транспорт"]],
          [["риск"]],
          [["контрол"], ["качеств"]],
          [["итог"]],
          [["260"]],
        ],
        note: "одно поручение: не дробить транспорт/риски/качество на отдельные задачи",
      },
    ],
    taskCountMax: 3,
    forbiddenTaskKeys: [],
    keyNumbers: ["260"],
    note: "анти-дробление: строгий taskCountMax",
  },
  {
    n: "13",
    tasks: [
      {
        id: "m13-media",
        keys: [["подготов"], ["медиаплан"], ["квартал"]],
        assignee: "настя",
        deadline: "черновик до пятницы",
        deadlineOk: [[["пятниц"]]],
        reqs: [
          [["digital", "диджитал"]],
          [["наружн"]],
          [["радио"]],
          [["1,2", "1.2", "млн"]],
          [["прогноз"], ["охват"]],
          [["черновик"]],
        ],
        note: "единое поручение с уточнениями: не дробить",
      },
      {
        id: "m13-approve",
        keys: [["согласова"], ["директор"]],
        assignee: null,
        deadline: null,
        optional: true,
      },
    ],
    taskCountMax: 3,
    forbiddenTaskKeys: [],
    keyNumbers: ["1,2"],
  },
  {
    n: "14",
    tasks: [
      {
        id: "m14-form",
        keys: [["упрост"], ["форм"], ["оплат"]],
        assignee: "тимур",
        deadline: "к следующей среде",
        deadlineOk: [[["следующ"], ["сред"]]],
        deadlineForbidden: [[["пятниц"]]],
        reqs: [
          [["необязательн", "лишние"], ["пол"] ],
          [["контакт"]],
          [["адрес"]],
          [["способ оплаты"]],
          [["до-после", "до после", "динамик", "сравнен"]],
        ],
      },
      {
        id: "m14-metrics",
        keys: [["собер", "собрать"], ["метрик"], ["форм"]],
        assignee: "даша",
        deadline: "через неделю после релиза",
        deadlineOk: [[["неделю после релиз", "через неделю", "неделю после"]]],
        reqs: [[["4,8"]], [["сравн"]]],
      },
    ],
    taskCountMax: 3,
    forbiddenTaskKeys: [[["письм"], ["клиент"]]],
    summaryMust: [[["6,2"]], [["4,8"]]],
    keyNumbers: ["6,2", "4,8"],
    note: "письмо клиентам — отменено; срок Тимура — последняя версия (среда, не пятница)",
  },
  {
    n: "15",
    tasks: [
      {
        id: "m15-contractor",
        keys: [["подбор", "подобрать", "подбери"], ["подрядч"], ["переезд"]],
        assignee: "витя",
        deadline: "к концу месяца",
        deadlineOk: [[["конца месяц", "конце месяц", "концу месяц"]]],
        reqs: [
          [["три", "3"], ["коммерческ"], ["предложен"]],
          [["цен"]],
          [["страхов"]],
          [["шорт-лист", "шорт лист"]],
        ],
      },
      {
        id: "m15-inventory",
        keys: [["инвентаризац"], ["техник"]],
        assignee: "оля",
        deadline: "до 15 января",
        deadlineOk: [[["15 январ"]]],
        reqs: [[["список"], ["вит"]]],
      },
    ],
    taskCountMax: 3,
    forbiddenTaskKeys: [[["мебель"]]],
    note: "переезд в марте — фон, не задача",
  },
  {
    n: "H1",
    tasks: [
      {
        id: "h1-audit",
        keys: [["провер"], ["20", "двадцат"], ["договор"], ["аренд"], ["допсоглашен"]],
        assignee: "кирилл",
        deadline: "до 10 февраля",
        deadlineOk: [[["10 феврал"]]],
        reqs: [
          [["перечневой", "перечнев"], ["отчёт", "отчет"]],
          [["номер"], ["договор"]],
          [["статус"], ["каждого", "каждый", "каждому"]],
        ],
      },
    ],
    taskCountMax: 2,
    forbiddenTaskKeys: [[["кадров"]]],
    keyNumbers: ["20", "10 феврал"],
  },
  {
    n: "H2",
    tasks: [
      {
        id: "h2-stand",
        keys: [["обнов"], ["стенд"], ["тариф"], ["валют"]],
        assignee: "алиса",
        deadline: "во вторник к утру",
        deadlineOk: [[["вторник"], ["утр"]]],
        deadlineForbidden: [[["четвер"]], [["понедельн"]]],
        reqs: [[["тариф"]], [["переключател"], ["валют"]]],
      },
      {
        id: "h2-script",
        keys: [["написа"], ["сценарий"], ["демонстрац", "демо"]],
        assignee: "марат",
        deadline: "к понедельнику",
        deadlineOk: [[["понедельн"]]],
      },
    ],
    taskCountMax: 3,
    forbiddenTaskKeys: [],
    keyNumbers: ["вторник"],
    note: "ловушка: четверг и понедельник — прежние версии срока стенда",
  },
  {
    n: "H3",
    tasks: [
      {
        id: "h3-api",
        keys: [["обнов"], ["справочн"], ["эндпоинт"]],
        assignee: "женя",
        deadline: "до конца месяца",
        deadlineOk: [[["конца месяц", "конце месяц", "концу месяц"]]],
        reqs: [
          [["пример"], ["запрос"]],
          [["перепровер", "провер", "работоспособн", "один в один", "рабоч"]],
        ],
        note: "одно поручение: обновить справочник + перепроверить примеры",
      },
    ],
    taskCountMax: 2,
    forbiddenTaskKeys: [],
  },
];

/**
 * Контрольные сценарии K1–K10 (R5.1, docs/llm-research/CORPUS-K.md).
 * Независимая выборка: составлены до прогона R5.1, промпт после прогона не
 * корректируется. Проверяют правила R5.1 (обещания от первого лица, события,
 * предложения, намерения, дублирование desc↔req) и классические ловушки.
 */
export const FIXTURES_K: MeetingExpect[] = [
  {
    n: "K1",
    tasks: [
      {
        id: "k1-article",
        keys: [["допиш", "допис"], ["стать"]],
        assignee: "сергей",
        deadline: null,
        reqs: [[["вычитк"]]],
        note: "обещание от первого лица без срока",
      },
      {
        id: "k1-cards",
        keys: [["сдела"], ["карточ"]],
        assignee: "мария",
        deadline: "к пятнице",
        deadlineOk: [[["пятниц"]]],
        reqs: [[["двенадцать", "12"]]],
      },
      {
        id: "k1-report",
        keys: [["посчита"], ["отчёт", "отчет"], ["лид"]],
        assignee: "сергей",
        deadline: null,
        note: "второе обещание без срока",
      },
    ],
    taskCountMax: 3,
    forbiddenTaskKeys: [[["вебинар"]], [["рассылк"]], [["ссылк"]]],
    note: "вебинар и «ссылку пришлю» — событие и его атрибут; рассылка — предложение без решения",
  },
  {
    n: "K2",
    tasks: [
      {
        id: "k2-stand",
        keys: [["подготов"], ["демо", "стенд"]],
        assignee: "кирилл",
        deadline: null,
        reqs: [[["верси"]], [["тестов", "данн"], ["трёх", "тремя", "3", "трем"]], [["майск"]]],
      },
      {
        id: "k2-checklist",
        keys: [["обнов"], ["чек-лист", "чек лист"]],
        assignee: "кирилл",
        deadline: null,
      },
    ],
    taskCountMax: 2,
    forbiddenTaskKeys: [[["переговорн"]], [["приглашен"]], [["презентац"]]],
    note: "бронь и приглашение — атрибуты события; презентация — отклонённое предложение",
  },
  {
    n: "K3",
    tasks: [
      {
        id: "k3-reasons",
        keys: [["разбер", "разобрат"], ["отказ"]],
        assignee: "гоша",
        deadline: "до четверга",
        deadlineOk: [[["четверг"]]],
        reqs: [[["тридцат", "30"]], [["цен"]], [["функциональн"]], [["сервис"]], [["количеств"]]],
      },
      {
        id: "k3-join",
        keys: [["подключ"], ["разбор"]],
        assignee: "даша",
        deadline: null,
        deadlineNullOk: [[["отпуск"]]],
        note: "обещание без срока; «после отпуска» — обстоятельство",
      },
    ],
    taskCountMax: 2,
    forbiddenTaskKeys: [[["скидк"]], [["рассрочк"]]],
    summaryMust: [[["8,4"]], [["5,1"]]],
    keyNumbers: ["8,4", "5,1"],
    note: "скидка и рассрочка — отклонённые предложения",
  },
  {
    n: "K4",
    tasks: [
      {
        id: "k4-integration",
        keys: [["интеграц"], ["1с"]],
        assignee: "вера",
        deadline: "до 20-го",
        deadlineOk: [[["20"]]],
        deadlineForbidden: [[["15"]]],
        reqs: [[["подрядчик", "контур"]]],
        note: "перенос: до 15-го → до 20-го",
      },
      {
        id: "k4-check",
        keys: [["провер"], ["справочник"]],
        assignee: "света",
        deadline: null,
        deadlineNullOk: [[["после"]], [["интеграц", "заработа"]]],
        reqs: [[["после интеграц", "заработа", "после"]]],
      },
      {
        id: "k4-reportlist",
        keys: [["отчёт", "отчет"], ["расхожден"]],
        assignee: "вера",
        deadline: null,
        mergeableWith: "k4-integration",
        note: "решение владельца R5.10: список расхождений — отдельная задача ИЛИ условие интеграции (оба варианта валидны)",
      },
    ],
    taskCountMax: 3,
    forbiddenTaskKeys: [[["миграц"]]],
    summaryMust: [[["20"]]],
    keyNumbers: ["20"],
    note: "миграция — отложена, не задача",
  },
  {
    n: "K5",
    tasks: [
      {
        id: "k5-contract",
        keys: [["отвез"], ["договор"]],
        assignee: "артем сергеевич",
        assigneeOk: ["артем"],
        deadline: "завтра",
        deadlineOk: [[["завтра"]]],
      },
      {
        id: "k5-furniture",
        keys: [["заказ"], ["мебел"]],
        assignee: "марина олеговна",
        assigneeOk: ["марина"],
        deadline: "до конца недели",
        deadlineOk: [[["конца недели", "конце недели", "концу недели"]]],
        reqs: [[["340"]]],
      },
      {
        id: "k5-access",
        keys: [["доступ"], ["управляющ"]],
        assignee: "ит-отдел",
        assigneeOk: ["ит"],
        deadline: null,
        deadlineNullOk: [[["после подпис"]]],
        reqs: [[["после подписан", "подписан"]]],
        note: "поручение отделу — роль-исполнитель",
      },
      {
        id: "k5-handover",
        keys: [["переда"], ["копи", "договор"]],
        assignee: "артем сергеевич",
        assigneeOk: ["артем"],
        deadline: null,
        deadlineNullOk: [[["после подпис"]]],
        note: "эталон-пропуск: передача копии договора — легитимное поручение по обновлённому промпту",
      },
    ],
    taskCountMax: 4,
    forbiddenTaskKeys: [[["юрист"]]],
    keyNumbers: ["340"],
    note: "«юристы финализировали вчера» — сделанное, не задача",
  },
  {
    n: "K6",
    tasks: [
      {
        id: "k6-finance",
        keys: [["собер", "собра"], ["финансов"]],
        assignee: "анна",
        deadline: null,
        reqs: [[["12,4"]], [["9,1"]], [["3,3"]], [["помесячн", "разбивк"]]],
      },
      {
        id: "k6-cac",
        keys: [["посчита"], ["стоимость"], ["привлечен"]],
        assignee: "кирилл",
        deadline: "до пятницы",
        deadlineOk: [[["пятниц"]]],
        reqs: [[["реклам"]], [["партнёр", "партнер"]], [["контент"]]],
      },
      {
        id: "k6-report",
        keys: [["собер", "собра", "подгот"], ["отчёт", "отчет"], ["целик", "весь"]],
        assignee: "анна",
        deadline: "до 25-го",
        deadlineOk: [[["25"]]],
        reqs: [[["черновик"], ["показ", "покаж"]]],
        note: "условие «показать черновик перед отправкой»",
      },
    ],
    taskCountMax: 3,
    forbiddenTaskKeys: [],
    keyNumbers: ["12,4", "9,1", "3,3"],
  },
  {
    n: "K7",
    tasks: [
      {
        id: "k7-banners",
        keys: [["забра"], ["баннер"]],
        assignee: "коля",
        deadline: "в среду",
        deadlineOk: [[["сред"]]],
        reqs: [[["шесть", "6"]], [["офис"]]],
        note: "исполнитель восстановлен по обращению (диалог без подписей)",
      },
      {
        id: "k7-copy",
        keys: [["пришл", "присл", "отправ"], ["текст"], ["лендинг"]],
        assignee: "оля",
        deadline: "завтра",
        deadlineOk: [[["завтра"]]],
        reqs: [[["пять", "5"], ["тариф"]]],
      },
    ],
    taskCountMax: 2,
    forbiddenTaskKeys: [],
  },
  {
    n: "K8",
    tasks: [
      {
        id: "k8-offer",
        keys: [["подготов"], ["коммерческ"], ["предложен"]],
        assignee: "петр",
        deadline: "до конца недели",
        deadlineOk: [[["конца недели", "конце недели", "концу недели"]]],
        reqs: [
          [["тариф"], ["три", "3"]],
          [["срок"], ["реализац"]],
          [["гарант"]],
          [["отзыв"], ["три", "3"], ["кейс"]],
          [["прошл"]],
        ],
        note: "единое поручение с уточнениями — не дробить",
      },
      {
        id: "k8-price",
        keys: [["обнов"], ["прайс"]],
        assignee: "петр",
        deadline: "до конца месяца",
        deadlineOk: [[["конца месяца", "конце месяца", "концу месяца"]]],
        reqs: [[["сервис"]]],
        note: "второе поручение тому же исполнителю — не сливать",
      },
    ],
    taskCountMax: 2,
    forbiddenTaskKeys: [],
  },
  {
    n: "K9",
    tasks: [
      {
        id: "k9-mockup",
        keys: [["макет"], ["письм"]],
        assignee: "максим",
        deadline: "до вторника",
        deadlineOk: [[["вторник"]]],
      },
      {
        id: "k9-segments",
        keys: [["собер", "собра"], ["тестов"], ["сегмент"]],
        assignee: "максим",
        deadline: "до вторника",
        deadlineOk: [[["вторник"]]],
        reqs: [[["трёх", "тремя", "3", "трем"]]],
        note: "отсылка «в тот же срок» раскрыта",
      },
      {
        id: "k9-translate",
        keys: [["перевод"], ["английск"]],
        assignee: "максим",
        deadline: "после конференции",
        deadlineOk: [[["конференц"]]],
        note: "перенос: «в эту же дату» → «после конференции»",
      },
    ],
    taskCountMax: 3,
    forbiddenTaskKeys: [],
  },
  {
    n: "K10",
    tasks: [
      {
        id: "k10-description",
        keys: [["подготов"], ["описан"], ["модул"], ["сайт"]],
        assignee: "игорь",
        deadline: "до 12 января",
        deadlineOk: [[["12 январ"]]],
        reqs: [
          [["функци"]],
          [["скриншот"], ["три", "3"]],
          [["заявк"]],
        ],
        deps: [
          [["перенос", "перене", "если"], ["релиз"], ["соглас"]],
        ],
        note: "условие-зависимость от события (перенос релиза) — категория deps",
      },
    ],
    taskCountMax: 1,
    forbiddenTaskKeys: [[["faq"]], [["презентац"]]],
    summaryMust: [[["15 январ"]], [["16 январ"]]],
    keyNumbers: ["15 января", "16 января"],
    note: "презентация 16 января — событие; FAQ — решение отложено",
  },
];

export const FIXTURES_L: MeetingExpect[] = [
  {
    n: "L1",
    tasks: [
      {
        id: "l1-plan",
        keys: [["подготов", "пришл"], ["медиаплан"]],
        assignee: "марина",
        deadline: "до пятницы",
        deadlineOk: [[["пятниц"]]],
      },
      {
        id: "l1-launch",
        keys: [["запуст", "старту", "запуск"], ["рассылк"]],
        assignee: "марина",
        deadline: null,
        deadlineNullOk: [[["понедельник"]], [["после", "если"]]],
        deps: [[["утвер", "соглас"], ["бюджет", "совет"]]],
        note: "запуск обусловлен утверждением бюджета; срок условный «в понедельник»",
      },
    ],
    taskCountMax: 2,
    forbiddenTaskKeys: [[["совет"], ["четверг"]], [["следующ"], ["цикл"]]],
    note: "совет в четверг — событие, не задача",
  },
  {
    n: "L2",
    tasks: [
      {
        id: "l2-review",
        keys: [["согласу", "подтверд", "верн"], ["текст", "формулиров"]],
        assignee: "ирина",
        deadline: "до среды",
        deadlineOk: [[["сред"]]],
      },
      {
        id: "l2-activate",
        keys: [["активир", "включ", "запуст"], ["рассылк"]],
        assignee: "дмитрий",
        deadline: null,
        deadlineNullOk: [[["после"]], [["согласи", "подтвер", "юрист", "сред"]]],
        deps: [[["после", "только"], ["юрист", "согласи", "подтвер"]]],
        note: "активация только после подтверждения юриста",
      },
    ],
    taskCountMax: 2,
    forbiddenTaskKeys: [],
  },
  {
    n: "L3",
    tasks: [
      {
        id: "l3-export",
        keys: [["выгруз", "подготов"], ["аналитик"]],
        assignee: "света",
        deadline: "завтра",
        deadlineOk: [[["завтра"]]],
      },
      {
        id: "l3-mobile",
        keys: [["доработ"], ["мобильн"]],
        assignee: "виктор",
        deadline: null,
        deps: [[["при услови", "при услов", "если", "услов"], ["аналитик"]]],
        note: "доработка при условии выгрузки аналитики; срок не назначать",
      },
    ],
    taskCountMax: 2,
    forbiddenTaskKeys: [],
    keyNumbers: ["2,4"],
  },
  {
    n: "L4",
    tasks: [
      {
        id: "l4-estimate",
        keys: [["смет"], ["посчита", "рассчит", "подготов", "пришл"]],
        assignee: "ольга",
        deadline: "до конца недели",
        deadlineOk: [[["конца недел", "конце недел", "пятниц"]]],
      },
      {
        id: "l4-order",
        keys: [["заказ"], ["ролик"]],
        assignee: "глеб",
        deadline: null,
        deadlineNullOk: [[["после"]], [["соглас", "следующ"]]],
        deps: [[["после"], ["соглас"], ["смет"]]],
        note: "заказ после согласования сметы; альтернатива — следующая неделя",
      },
    ],
    taskCountMax: 2,
    forbiddenTaskKeys: [],
  },
  {
    n: "L5",
    tasks: [
      {
        id: "l5-auth",
        keys: [["почин", "чиню", "исправ"], ["авторизац"]],
        assignee: "петр",
        deadline: "до вторника",
        deadlineOk: [[["вторник"]]],
      },
      {
        id: "l5-scenarios",
        keys: [["завед", "подготов"], ["сценар"]],
        assignee: "ксения",
        deadline: "до четверга",
        deadlineOk: [[["четвер"]]],
      },
      {
        id: "l5-test",
        keys: [["тестир", "протест"], ["бет", "бета"]],
        assignee: "ксения",
        deadline: null,
        deadlineNullOk: [[["после"]], [["авторизац", "почин"]]],
        deps: [[["после"], ["авторизац"]]],
        note: "тестирование беты после починки авторизации Петром",
      },
    ],
    taskCountMax: 3,
    forbiddenTaskKeys: [],
  },
  {
    n: "L6",
    tasks: [
      {
        id: "l6-references",
        keys: [["собер", "собра"], ["референс", "палитр"]],
        assignee: "аня",
        deadline: "до вторника",
        deadlineOk: [[["вторник"]]],
      },
      {
        id: "l6-brandbook",
        keys: [["обнов", "сдела"], ["брендбук", "бренд"]],
        assignee: "аня",
        deadline: null,
        deadlineNullOk: [[["если", "после"]], [["подтвер", "сред"]]],
        deps: [[["подтвер"], ["палитр", "клиент"]]],
        note: "брендбук — если клиент письменно подтвердит палитру",
      },
    ],
    taskCountMax: 2,
    forbiddenTaskKeys: [[["снимаем", "снять"], ["итераци"]]],
  },
  {
    n: "L7",
    tasks: [
      {
        id: "l7-cert",
        keys: [["получ"], ["сертификат", "iso"]],
        assignee: "тимофей",
        deadline: "после аудита",
        deadlineOk: [[["после"], ["аудит"]]],
        deadlineForbidden: [[["20"]]],
        deps: [[["после"], ["аудит"]]],
        note: "срок условный «после аудита»; календарную дату не назначать; аудит 20-го — событие",
      },
    ],
    taskCountMax: 1,
    forbiddenTaskKeys: [[["аудит"], ["замечан"]]],
  },
  {
    n: "L8",
    tasks: [
      {
        id: "l8-docs",
        keys: [["подготов"], ["документ", "платеж"]],
        assignee: "нина",
        deadline: "до 22-го",
        deadlineOk: [[["22"]]],
      },
      {
        id: "l8-payout",
        keys: [["выплат"], ["бонус"]],
        assignee: "нина",
        deadline: null,
        deadlineNullOk: [[["после"]], [["павл", "возвращ", "24", "соглас"]]],
        deps: [[["соглас"], ["финотдел", "финанс"], ["павл"]]],
        note: "выплата после согласования финотделом и Павлом; срок-отсылка «после возвращения»",
      },
    ],
    taskCountMax: 2,
    forbiddenTaskKeys: [[["отпуск"], ["павл"]]],
  },
  {
    n: "L9",
    tasks: [
      {
        id: "l9-integrity",
        keys: [["провер"], ["целостн"], ["отчет"]],
        assignee: "русла",
        deadline: "к вечеру",
        deadlineOk: [[["вечер"]]],
        deps: [[["как только", "после"], ["данн", "выгруз"]]],
        note: "проверка и отчёт как только придут данные; число 3 200 в резюме",
      },
    ],
    taskCountMax: 1,
    forbiddenTaskKeys: [],
    keyNumbers: ["3 200", "3200"],
    note: "keyNumbers: модель повторит один из вариантов формата — оба варианта в списке нельзя (двойной счёт); проверка вручную после прогона",
  },
  {
    n: "L10",
    tasks: [
      {
        id: "l10-questions",
        keys: [["список", "вопрос"], ["вопрос", "демо"]],
        assignee: "кира",
        deadline: "до 16-го",
        deadlineOk: [[["16"]]],
      },
      {
        id: "l10-tz",
        keys: [["тз"]],
        assignee: "кира",
        deadline: null,
        deadlineNullOk: [[["после"]], [["демо"]]],
        deps: [[["после"], ["демо"], ["договор", "успешн"]]],
        note: "ТЗ после успешного демо и подписания договора; демо 18-го и подписание — события",
      },
    ],
    taskCountMax: 2,
    forbiddenTaskKeys: [[["видео"]], [["подпис"], ["договор"], ["пилот"]]],
    summaryMust: [[["18"]]],
  },
];
