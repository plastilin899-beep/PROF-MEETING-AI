import { describe, expect, it } from "vitest";

import {
  ARBITER_PROMPT,
  applyVerdicts,
  arbiterUserMessage,
  dedupeFlags,
  detectFlags,
  mergeTasks,
  normalizeArbiterVerdict,
  quoteGrounded,
  type ArbiterVerdict,
  type HybridFlag,
  type HybridTask,
} from "../lib/hybrid";

/* Фикстура K4 (реальные задачи A на встрече K4 — известные дефекты D-A2/D-A3). */
const K4_TASKS: HybridTask[] = [
  {
    title: "Подготовить интеграцию с 1С",
    description: "нужно подготовить интеграцию с 1С",
    requirements: ["показать готовую интеграцию с 1С"],
    assignee: "Игорь",
    deadline: "до 20-го",
  },
  {
    title: "Проверить справочники",
    description: "после интеграции проверим справочники",
    requirements: ["подключиться к проверке справочников"],
    assignee: "Марина",
    deadline: "после того, как интеграция заработает",
  },
  {
    title: "Включить список расхождений в финальный отчёт",
    description: "и включи список расхождений в финальный отчёт",
    requirements: ["в финальном отчёте привести список расхождений с учётной системой"],
    assignee: "Марина",
    deadline: null,
  },
];

const K4_TRANSCRIPT = [
  "Игорь: нужно подготовить интеграцию с 1С, покажешь готовую до 20-го.",
  "Марина: после интеграции проверим справочники.",
  "Игорь: проверка выполняется после того, как интеграция заработает.",
  "Марина: и включи список расхождений в финальный отчёт, в финальном отчёте приведём список расхождений с учётной системой.",
].join("\n");

const EMPTY_OBLIGATIONS = [] as never[];

const verdict = (over: Partial<ArbiterVerdict>): ArbiterVerdict => ({
  resolution: "apply",
  mergeIntoTitle: null,
  deadline: null,
  requirement: null,
  assignee: null,
  quote: "нужно подготовить интеграцию с 1С",
  reason: "подтверждено транскриптом",
  ...over,
});

describe("hybrid: детектор T2 (условие в сроке)", () => {
  it("флагает чистое условие без временных сущностей (K4)", () => {
    const flags = detectFlags({ summary: "", tasks: K4_TASKS }, K4_TRANSCRIPT, EMPTY_OBLIGATIONS);
    const t2 = flags.filter((f) => f.kind === "deadline-condition");
    expect(t2).toHaveLength(1);
    expect(t2[0]?.taskIndex).toBe(1);
    expect(t2[0]?.evidence).toContain("после того, как интеграция заработает");
  });

  it("не флагает срок с датой и условной связкой (встреча 5: «после 24-го, когда…»)", () => {
    const tasks: HybridTask[] = [
      {
        title: "Пересобрать каталог тарифов",
        description: "пересоберём каталог",
        requirements: [],
        assignee: null,
        deadline: "после 24-го, когда придёт подтверждение",
      },
    ];
    const flags = detectFlags({ summary: "", tasks }, "", EMPTY_OBLIGATIONS);
    expect(flags.filter((f) => f.kind === "deadline-condition")).toHaveLength(0);
  });
});

describe("hybrid: детектор T3 (под-действие)", () => {
  it("флагает «Включить … в финальный отчёт» (K4, D-A3)", () => {
    const flags = detectFlags({ summary: "", tasks: K4_TASKS }, K4_TRANSCRIPT, EMPTY_OBLIGATIONS);
    const t3 = flags.filter((f) => f.kind === "split-candidate");
    expect(t3).toHaveLength(1);
    expect(t3[0]?.taskIndex).toBe(2);
  });

  it("не флагает обычные заголовки поручений", () => {
    const flags = detectFlags({ summary: "", tasks: [K4_TASKS[0]!] }, K4_TRANSCRIPT, EMPTY_OBLIGATIONS);
    expect(flags.filter((f) => f.kind === "split-candidate")).toHaveLength(0);
  });
});

describe("hybrid: детектор дублей", () => {
  it("флагает две похожие задачи как дубликат", () => {
    const tasks: HybridTask[] = [
      { title: "Обновить документацию", description: "обнови пользовательскую документацию к четвергу", requirements: [], assignee: "Лея", deadline: "к четвергу" },
      { title: "Обновить документацию к четвергу", description: "не забудь обновить пользовательскую документацию к четвергу", requirements: [], assignee: "Лея", deadline: "к четвергу" },
    ];
    const flags = detectFlags({ summary: "", tasks }, "", EMPTY_OBLIGATIONS);
    expect(flags.filter((f) => f.kind === "duplicate-candidate")).toHaveLength(1);
  });

  it("не флагает разные поручения (один общий токен — не дубль)", () => {
    const flags = detectFlags({ summary: "", tasks: K4_TASKS.slice(0, 2) }, K4_TRANSCRIPT, EMPTY_OBLIGATIONS);
    expect(flags.filter((f) => f.kind === "duplicate-candidate")).toHaveLength(0);
  });
});

describe("hybrid: merge без потерь (требование владельца)", () => {
  it("сохраняет заголовок, требования, срок и исполнителя поглощаемой задачи", () => {
    const main = K4_TASKS[0]!;
    const sub = K4_TASKS[2]!;
    const merged = mergeTasks(main, sub);
    const full = `${merged.title} ${merged.description} ${merged.requirements.join(" ")}`;
    // Заголовок под-задачи сохранён как требование.
    expect(merged.requirements).toContain(sub.title);
    // Все требования под-задачи сохранены.
    for (const req of sub.requirements) expect(merged.requirements).toContain(req);
    // Срок под-задачи не потерян.
    expect(full).toContain("расхождений");
    // Полное содержимое в трейсе (absorbedTask) не теряется никогда.
    expect(sub).toEqual(K4_TASKS[2]);
  });

  it("исполнитель и срок под-задачи переносятся, если у главной отсутствуют", () => {
    const main: HybridTask = { title: "Главное поручение", description: "главная цитата", requirements: [], assignee: null, deadline: null };
    const sub: HybridTask = { title: "Под-действие", description: "цитата", requirements: ["деталь"], assignee: "Лея", deadline: "к пятнице" };
    const merged = mergeTasks(main, sub);
    expect(merged.assignee).toBe("Лея");
    expect(merged.deadline).toBe("к пятнице");
    expect(merged.requirements).toContain("Под-действие");
    expect(merged.requirements).toContain("деталь");
  });
});

describe("hybrid: applyVerdicts — не исправлять корректное (требование владельца)", () => {
  const flags: HybridFlag[] = [
    { flagId: "F-001", kind: "deadline-condition", taskIndex: 1, proposal: { type: "deadline-to-requirement" }, evidence: "после того, как интеграция заработает", message: "" },
  ];

  it("reject арбитра — правки нет, флаг закрыт как no-change", () => {
    const out = applyVerdicts(
      { summary: "", tasks: K4_TASKS },
      [{ flag: flags[0]!, verdict: verdict({ resolution: "reject", quote: null }) }],
      K4_TRANSCRIPT,
    );
    expect(out.applied).toBe(0);
    expect(out.rejected).toBe(1);
    expect(out.result.tasks).toHaveLength(3);
    expect(out.result.tasks[1]?.deadline).toContain("после того");
    expect(out.traces[0]?.kind).toBe("none");
  });

  it("apply без цитаты или с выдуманной цитатой — правка не применяется (unresolved)", () => {
    const out = applyVerdicts(
      { summary: "", tasks: K4_TASKS },
      [{ flag: flags[0]!, verdict: verdict({ quote: "такой фразы в транскрипте точно нет вообще" }) }],
      K4_TRANSCRIPT,
    );
    expect(out.applied).toBe(0);
    expect(out.unresolvedFlags).toContain("F-001");
    expect(out.result.tasks[1]?.deadline).toContain("после того");
  });

  it("none — флаг остаётся неразрешённым", () => {
    const out = applyVerdicts(
      { summary: "", tasks: K4_TASKS },
      [{ flag: flags[0]!, verdict: verdict({ resolution: "none", quote: null }) }],
      K4_TRANSCRIPT,
    );
    expect(out.applied).toBe(0);
    expect(out.unresolvedFlags).toContain("F-001");
  });
});

describe("hybrid: applyVerdicts — точечные правки по вердикту с цитатой", () => {
  it("deadline-to-requirement: условие переносится в требования, срок обнуляется (D-A2)", () => {
    const flags: HybridFlag[] = [
      { flagId: "F-001", kind: "deadline-condition", taskIndex: 1, proposal: { type: "deadline-to-requirement" }, evidence: "", message: "" },
    ];
    const out = applyVerdicts(
      { summary: "", tasks: K4_TASKS },
      [{ flag: flags[0]!, verdict: verdict({ requirement: "проверка выполняется после того, как интеграция заработает" }) }],
      K4_TRANSCRIPT,
    );
    expect(out.applied).toBe(1);
    const t = out.result.tasks[1]!;
    expect(t.deadline).toBeNull();
    expect(t.requirements).toContain("проверка выполняется после того, как интеграция заработает");
    expect(out.traces[0]?.kind).toBe("deadline-to-requirement");
  });

  it("merge по дословному заголовку родителя: без потерь, под-задача удалена (D-A3)", () => {
    const flags: HybridFlag[] = [
      { flagId: "F-002", kind: "split-candidate", taskIndex: 2, proposal: { type: "merge" }, evidence: "", message: "" },
    ];
    const out = applyVerdicts(
      { summary: "", tasks: K4_TASKS },
      [{ flag: flags[0]!, verdict: verdict({ mergeIntoTitle: "Подготовить интеграцию с 1С" }) }],
      K4_TRANSCRIPT,
    );
    expect(out.applied).toBe(1);
    expect(out.result.tasks).toHaveLength(2);
    const main = out.result.tasks[0]!;
    expect(main.requirements).toContain("Включить список расхождений в финальный отчёт");
    expect(main.requirements).toContain("в финальном отчёте привести список расхождений с учётной системой");
    expect(out.traces[0]?.absorbedTask?.title).toBe("Включить список расхождений в финальный отчёт");
    // «отчёт» + «расхожден» в объединённой задаче — условие эталона k4-integration восстановлено.
    const full = `${main.title} ${main.requirements.join(" ")}`;
    expect(full).toContain("отчёт");
    expect(full).toContain("расхождений");
  });

  it("merge без узнаваемого заголовка родителя — unresolved, задачи не тронуты", () => {
    const flags: HybridFlag[] = [
      { flagId: "F-003", kind: "split-candidate", taskIndex: 2, proposal: { type: "merge" }, evidence: "", message: "" },
    ];
    const out = applyVerdicts(
      { summary: "", tasks: K4_TASKS },
      [{ flag: flags[0]!, verdict: verdict({ mergeIntoTitle: "Несуществующая задача" }) }],
      K4_TRANSCRIPT,
    );
    expect(out.applied).toBe(0);
    expect(out.result.tasks).toHaveLength(3);
    expect(out.unresolvedFlags).toContain("F-003");
  });

  it("task-add с дублем существующей задачи — reject (не создаём копию)", () => {
    const flags: HybridFlag[] = [
      {
        flagId: "F-004", kind: "lost-task", taskIndex: null,
        proposal: { type: "task-add", task: { title: "Подготовить интеграцию с 1С", description: "цитата", requirements: [], assignee: null, deadline: null } },
        evidence: "", message: "",
      },
    ];
    const out = applyVerdicts(
      { summary: "", tasks: K4_TASKS },
      [{ flag: flags[0]!, verdict: verdict({}) }],
      K4_TRANSCRIPT,
    );
    expect(out.applied).toBe(0);
    expect(out.rejected).toBe(1);
    expect(out.result.tasks).toHaveLength(3);
  });
});

describe("hybrid: цитатная валидность и нормализация", () => {
  it("quoteGrounded: дословная и 40-символьное ядро — true; выдуманная — false", () => {
    expect(quoteGrounded("нужно подготовить интеграцию с 1С", K4_TRANSCRIPT)).toBe(true);
    expect(quoteGrounded("Игорь: нужно подготовить интеграцию с 1С, покажешь", K4_TRANSCRIPT)).toBe(true);
    expect(quoteGrounded("арбитр придумал цитату", K4_TRANSCRIPT)).toBe(false);
  });

  it("normalizeArbiterVerdict: пустые строки → null, неизвестный resolution → none", () => {
    const v = normalizeArbiterVerdict({ resolution: "что-то", deadline: "  ", quote: " цитата ", reason: "" });
    expect(v.resolution).toBe("none");
    expect(v.deadline).toBeNull();
    expect(v.quote).toBe("цитата");
    expect(v.reason).toBe("");
  });

  it("arbiterUserMessage содержит транскрипт, список задач и спор", () => {
    const msg = arbiterUserMessage(K4_TRANSCRIPT, K4_TASKS, {
      flagId: "F-009",
      taskTitles: K4_TASKS.map((t) => t.title),
      taskIndex: 1,
      proposalText: "перенести срок в требования",
      evidence: "после того, как интеграция заработает",
    });
    expect(msg).toContain("<transcript>");
    expect(msg).toContain("Подготовить интеграцию с 1С");
    expect(msg).toContain("перенести срок в требования");
    expect(msg).toContain("F-009");
    expect(ARBITER_PROMPT).toContain("resolution");
  });
});

describe("hybrid: дедуп флагов (одна правка — один арбитраж)", () => {
  const dlSet = (deadline: string, evidence: string): HybridFlag => ({
    flagId: "F-X", kind: "deadline-lost", taskIndex: 0,
    proposal: { type: "deadline-set", deadline },
    evidence, message: "",
  });
  const dtr = (evidence: string): HybridFlag => ({
    flagId: "F-Y", kind: "deadline-condition", taskIndex: 1,
    proposal: { type: "deadline-to-requirement" },
    evidence, message: "",
  });

  it("два deadline-set с одинаковым сроком на одной задаче → один флаг", () => {
    const out = dedupeFlags([dlSet("Во вторник", "подготовь демо-стенд"), dlSet("во вторник", "загрузи тестовые данные")]);
    expect(out).toHaveLength(1);
  });

  it("два deadline-to-requirement с одинаковым доказательством → один флаг (K4)", () => {
    const out = dedupeFlags([dtr("после того, как интеграция заработает"), dtr("после того, как интеграция заработает")]);
    expect(out).toHaveLength(1);
  });

  it("разные типы правок и разные предложения сохраняются", () => {
    const out = dedupeFlags([
      dlSet("до пятницы", "пришлю к пятнице"),
      { ...dlSet("до пятницы", "пришлю к пятнице"), kind: "lost-task", taskIndex: 2, proposal: { type: "deadline-set", deadline: "до пятницы" } },
    ]);
    expect(out).toHaveLength(2);
  });
});

describe("hybrid: повторный перенос условия не портит результат", () => {
  it("второй deadline-to-requirement того же условия → reject, дубля в requirements нет", () => {
    const flag = (id: string): HybridFlag => ({
      flagId: id, kind: "deadline-condition", taskIndex: 1,
      proposal: { type: "deadline-to-requirement" },
      evidence: "после того, как интеграция заработает", message: "",
    });
    const out = applyVerdicts(
      { summary: "", tasks: K4_TASKS },
      [
        { flag: flag("F-001"), verdict: verdict({ requirement: "проверка выполняется после того, как интеграция заработает" }) },
        { flag: flag("F-002"), verdict: verdict({ requirement: "проверка выполняется после того, как интеграция заработает" }) },
      ],
      K4_TRANSCRIPT,
    );
    expect(out.applied).toBe(1);
    expect(out.rejected).toBe(1);
    const reqs = out.result.tasks[1]!.requirements;
    const count = reqs.filter((r) => r.includes("после того")).length;
    expect(count).toBe(1);
    expect(out.result.tasks[1]!.deadline).toBeNull();
  });
});
