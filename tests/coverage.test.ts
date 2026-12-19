import { describe, expect, it } from "vitest";
import { matchCoverage, coresOf } from "@/lib/coverage";
import type { Obligation } from "@/lib/extract";
import type { ValidationIssue } from "@/lib/validate";

/** Фабрика обязательств: незаданные поля — нейтральные. */
function ob(partial: Partial<Obligation> & { action: string; sourceQuote: string }): Obligation {
  return {
    id: "o1",
    kind: "task",
    assigneeMention: null,
    deadlineMention: null,
    condition: null,
    ...partial,
  };
}

const TASK_BUDGET = {
  title: "Сводный бюджет проекта",
  description: "Собрать сводный бюджет и прислать до пятницы.",
  assignee: "Марк" as string | null,
  deadline: "до пятницы" as string | null,
};

/* Та же задача без срока и без упоминания срока в описании. */
const TASK_BUDGET_NO_DL = {
  title: "Сводный бюджет проекта",
  description: "Собрать сводный бюджет и прислать заказчику.",
  assignee: "Марк" as string | null,
  deadline: null,
};

const OB_BUDGET = ob({
  id: "o1",
  action: "Подготовь сводный бюджет проекта и пришли мне",
  sourceQuote: "Подготовь сводный бюджет проекта и пришли мне до пятницы",
  assigneeMention: "Марк",
  deadlineMention: "до пятницы",
});

describe("coresOf", () => {
  it("убирает стоп-слова и короткие токены, оставляя топику", () => {
    const c = coresOf("Нужно подготовить сводный бюджет проекта");
    expect(c).toContain("подготов");
    expect(c).toContain("бюджет");
    expect(c).not.toContain("нужно");
  });

  it("сохраняет числовые токены для сроков", () => {
    expect(coresOf("до 16:00")).toContain("16");
  });
});

describe("matchCoverage: quote-grounding", () => {
  it("обязательство с цитатой вне транскрипта отбрасывается без флага", () => {
    const r = matchCoverage(
      [ob({ action: "Отправь отчёт на Марс", sourceQuote: "Отправь отчёт на Марс завтра" })],
      { tasks: [] },
      "Олег: Подготовь сравнение тарифов для шлюза.",
    );
    expect(r.dropped).toHaveLength(1);
    expect(r.kept).toHaveLength(0);
    expect(r.flags).toHaveLength(0);
  });

  it("дословная цитата проходит grounding", () => {
    const r = matchCoverage([OB_BUDGET], { tasks: [TASK_BUDGET] }, FIXTURE_T);
    expect(r.dropped).toHaveLength(0);
    expect(r.kept).toHaveLength(1);
    expect(r.flags).toHaveLength(0);
  });

  it("цитата с другой пунктуацией gruндится по проекции букв", () => {
    const r = matchCoverage(
      [ob({ action: "Собрать риски", sourceQuote: "обновлю таблицу рисков!" })],
      { tasks: [{ title: "Таблица рисков", description: "Обновить.", assignee: "Нина", deadline: null }] },
      "Нина: Обновлю таблицу рисков до конца недели.",
    );
    expect(r.dropped).toHaveLength(0);
  });
});

describe("matchCoverage: потерянные поручения", () => {
  it("непокрытое безусловное поручение — LOST_TASK high", () => {
    const r = matchCoverage(
      [ob({ action: "Подготовь сравнение тарифов для шлюза", sourceQuote: "Подготовь сравнение тарифов для шлюза" })],
      { tasks: [] },
      "Олег: Подготовь сравнение тарифов для шлюза и пришли до конца месяца.",
    );
    expect(r.flags).toHaveLength(1);
    expect(r.flags[0].code).toBe("LOST_TASK");
    expect(r.flags[0].severity).toBe("high");
  });

  it("непокрытое условное поручение — LOST_TASK medium", () => {
    const r = matchCoverage(
      [ob({
        action: "Обновление сайта кампании",
        sourceQuote: "Если бюджет утвердят, обнови сайт кампании",
        condition: "Если бюджет утвердят",
      })],
      { tasks: [] },
      "Пина: Если бюджет утвердят, обнови сайт кампании.",
    );
    expect(r.flags[0].code).toBe("LOST_TASK");
    expect(r.flags[0].severity).toBe("medium");
  });

  it("покрытие по описанию задачи (гранулярность подзадач) — без флага", () => {
    const r = matchCoverage(
      [ob({ action: "Подготовь сводный бюджет проекта", sourceQuote: "Подготовь сводный бюджет проекта" })],
      { tasks: [{ title: "Отчётность", description: "Включает сводный бюджет проекта и риски.", assignee: null, deadline: null }] },
      "Марк: Подготовь сводный бюджет проекта. Лея: Отчёт включает риски.",
    );
    expect(r.flags.filter((f) => f.code === "LOST_TASK")).toHaveLength(0);
  });

  it("под-требование из requirements покрывает обязательство — без флага", () => {
    const r = matchCoverage(
      [ob({ action: "Включить в расчёт логистику и риски", sourceQuote: "Включи в расчёт логистику и риски срыва сроков" })],
      {
        tasks: [{
          title: "Рассчитать два варианта размещения",
          description: "Сравнить стоимость.",
          requirements: ["Учесть логистику и риски срыва сроков", "Не выйти за бюджет"],
          assignee: "Лариса",
          deadline: "к среде",
        }],
      },
      "Лариса: Посчитай два варианта, включи логистику и риски срыва сроков, не выйди за бюджет.",
    );
    expect(r.flags.filter((f) => f.code === "LOST_TASK")).toHaveLength(0);
  });

  it("событие (kind=event) не порождает LOST_TASK", () => {
    const r = matchCoverage(
      [ob({ kind: "event", action: "Показ демо клиентам в офисе", sourceQuote: "В четверг показ демо клиентам в офисе" })],
      { tasks: [] },
      "Марк: В четверг показ демо клиентам в офисе.",
    );
    expect(r.flags).toHaveLength(0);
  });

  it("дубликаты обязательств дают один флаг", () => {
    const dup = { ...OB_BUDGET, id: "o2" };
    const r = matchCoverage([OB_BUDGET, dup], { tasks: [] }, FIXTURE_T);
    expect(r.flags.filter((f) => f.code === "LOST_TASK")).toHaveLength(1);
  });
});

describe("matchCoverage: галлюцинации", () => {
  it("задача без перекрытия с обязательствами и транскриптом — HALLUCINATION_SUSPECT", () => {
    const r = matchCoverage(
      [],
      { tasks: [{ title: "Модернизация склада в Казани", description: "Полный цикл работ.", assignee: null, deadline: null }] },
      "Дана: Готова презентация, отправила всем.",
    );
    expect(r.flags).toHaveLength(1);
    expect(r.flags[0].code).toBe("HALLUCINATION_SUSPECT");
    expect(r.flags[0].severity).toBe("high");
    expect(r.flags[0].taskIndex).toBe(0);
  });

  it("задача, подтверждённая транскриптом, не флагуется даже без обязательств", () => {
    const r = matchCoverage(
      [],
      { tasks: [{ title: "Презентация", description: "Отправить участникам.", assignee: "Дана", deadline: null }] },
      "Дана: Готова презентация, отправила всем.",
    );
    expect(r.flags).toHaveLength(0);
  });

  it("неогрундированное обязательство не покрывает задачу", () => {
    const r = matchCoverage(
      [ob({ action: "Модернизация склада в Казани", sourceQuote: "так решил совет директоров на вилле" })],
      { tasks: [{ title: "Модернизация склада в Казани", description: "Полный цикл работ.", assignee: null, deadline: null }] },
      "Дана: Готова презентация, отправила всем.",
    );
    // цитата вне транскрипта → обязательство отброшено → задача остаётся подозрительной
    expect(r.dropped).toHaveLength(1);
    expect(r.flags.some((f) => f.code === "HALLUCINATION_SUSPECT")).toBe(true);
  });
});

describe("matchCoverage: полнота исполнителя, срока и условия", () => {
  it("исполнитель не отражён в задаче — LOST_ASSIGNEE medium", () => {
    const r = matchCoverage([OB_BUDGET], { tasks: [{ ...TASK_BUDGET, assignee: null }] }, FIXTURE_T);
    expect(r.flags.map((f) => f.code)).toContain("LOST_ASSIGNEE");
    expect(r.flags.find((f) => f.code === "LOST_ASSIGNEE")?.severity).toBe("medium");
  });

  it("короткое имя исполнителя (3 буквы) совпадает — без LOST_ASSIGNEE", () => {
    // регрессия: короткие имена выпадали из ядер задачи (minLen 4),
    // а на стороне обязательства проверялись с minLen 3 — ложный флаг
    const obA = ob({
      kind: "task",
      action: "Собрать референсы для новой палитры",
      sourceQuote: "Аня, собери референсы по палитре",
      assigneeMention: "Аня",
    });
    const task = {
      title: "Референсы палитры",
      description: "Собрать референсы по палитре к пятнице",
      assignee: "Аня",
      deadline: null,
      status: "todo" as const,
      sourceQuote: "",
    };
    const r = matchCoverage([obA], { tasks: [task] }, FIXTURE_T);
    expect(r.flags.filter((f) => f.code === "LOST_ASSIGNEE")).toHaveLength(0);
  });

  it("падежная форма короткого имени («Жене» vs «Женя») совпадает — без LOST_ASSIGNEE", () => {
    const obA = ob({
      kind: "task",
      action: "Обновить справочник эндпоинтов",
      sourceQuote: "Жене — обнови справочник эндпоинтов",
      assigneeMention: "Жене",
    });
    const task = {
      title: "Обновить справочник эндпоинтов",
      description: "Перепроверить примеры запросов",
      assignee: "Женя",
      deadline: null,
      status: "todo" as const,
      sourceQuote: "",
    };
    const r = matchCoverage([obA], { tasks: [task] }, FIXTURE_T);
    expect(r.flags.filter((f) => f.code === "LOST_ASSIGNEE")).toHaveLength(0);
  });

  it("срок не отражён в задаче — LOST_DEADLINE_COVERAGE medium", () => {
    const r = matchCoverage([OB_BUDGET], { tasks: [TASK_BUDGET_NO_DL] }, FIXTURE_T);
    expect(r.flags.map((f) => f.code)).toContain("LOST_DEADLINE_COVERAGE");
    expect(r.flags.find((f) => f.code === "LOST_DEADLINE_COVERAGE")?.severity).toBe("medium");
  });

  it("dedupe против C2: уже найденный валидатором срок не дублируется", () => {
    const issues: ValidationIssue[] = [{
      code: "LOST_DEADLINE",
      severity: "high",
      taskIndex: 0,
      message: "Срок из транскрипта отсутствует в результате",
      evidence: "до пятницы",
      fix: { taskIndex: 0, deadline: "до пятницы" },
    }];
    const r = matchCoverage([OB_BUDGET], { tasks: [TASK_BUDGET_NO_DL] }, FIXTURE_T, issues);
    expect(r.flags.filter((f) => f.code === "LOST_DEADLINE_COVERAGE")).toHaveLength(0);
  });

  it("условие не отражено в задаче — LOST_CONDITION medium", () => {
    const r = matchCoverage(
      [ob({
        action: "Закажи серверы",
        sourceQuote: "Если совет утвердит смету, закажи серверы",
        deadlineMention: "в четверг",
        condition: "Если совет утвердит смету",
      })],
      { tasks: [{ title: "Закупка серверов", description: "Заказать серверы у поставщика.", assignee: null, deadline: null }] },
      "Лея: Если совет утвердит смету, закажи серверы в четверг.",
    );
    expect(r.flags.map((f) => f.code)).toContain("LOST_CONDITION");
    expect(r.flags.map((f) => f.code)).toContain("LOST_DEADLINE_COVERAGE");
  });

  it("условие, вошедшее в задачу, не флагуется", () => {
    const r = matchCoverage(
      [ob({
        action: "Закажи серверы",
        sourceQuote: "Если совет утвердит смету, закажи серверы",
        condition: "Если совет утвердит смету",
      })],
      { tasks: [{ title: "Закупка серверов", description: "После утверждения сметы советом.", assignee: null, deadline: null }] },
      "Лея: Если совет утвердит смету, закажи серверы.",
    );
    expect(r.flags).toHaveLength(0);
  });
});

/* Синтетический транскрипт общего вида (без отсылок к реальным сценариям). */
const FIXTURE_T = [
  "Марк: Подготовь сводный бюджет проекта и пришли мне до пятницы.",
  "Лея: Если совет утвердит смету, закажи серверы в четверг.",
  "Нина: Обновлю таблицу рисков до конца недели.",
].join("\n");
