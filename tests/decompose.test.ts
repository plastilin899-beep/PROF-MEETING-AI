import { describe, expect, it } from "vitest";

import {
  applyVerifyVerdicts,
  mergeDecomposed,
  mentionMatches,
  normalizeVerdict,
  normText,
  quotesOverlap,
  quotesSimilar,
  type DecomposeParts,
  verifyUserMessage,
} from "../lib/decompose";

const TRANSCRIPT = `Марк: Доброе утро. Начнём с макета — Лея, подготовь финальный макет до четверга.
Лея: Хорошо, сделаю макет к четвергу. Ещё мы договорились показ为客户 20-го.
Марк: Да, показ назначен на 20-е. Я забронирую переговорную и разошлю приглашения.
Лея: Отлично. Смету посчитаем после показа, если клиент утвердит концепцию.
Марк: Согласовано. Я пришлю отчёт по продажам к вечеру, это уже сделано.`;

const baseParts = (): DecomposeParts => ({
  meta: { title: "Макет и показ", participants: ["Марк", "Лея"] },
  summary: [
    { text: "Лея готовит финальный макет до четверга", sourceQuote: "Лея, подготовь финальный макет до четверга" },
    { text: "Показ назначен на 20-е", sourceQuote: "показ назначен на 20-е" },
  ],
  tasks: [
    {
      id: "o1",
      action: "Подготовить финальный макет",
      sourceQuote: "Лея, подготовь финальный макет до четверга",
      assigneeMention: "Лея",
      deadlineMention: "до четверга",
      condition: null,
    },
    {
      id: "o2",
      action: "Посчитать смету после показа",
      sourceQuote: "Смету посчитаем после показа, если клиент утвердит концепцию",
      assigneeMention: null,
      deadlineMention: "после показа",
      condition: "если клиент утвердит концепцию",
    },
  ],
  events: [
    {
      id: "e1",
      description: "Показ клиенту 20-го числа",
      sourceQuote: "показ назначен на 20-е",
      logistics: ["Я забронирую переговорную и разошлю приглашения"],
    },
  ],
  decisions: [{ id: "d1", text: "Смета после утверждения концепции", sourceQuote: "Согласовано" }],
  attributions: [
    {
      id: "a1",
      actionCore: "Подготовить финальный макет",
      sourceQuote: "Лея, подготовь финальный макет до четверга",
      assignee: "Лея",
      deadline: "до четверга",
      condition: null,
      dependsOn: null,
    },
  ],
});

describe("mergeDecomposed: базовая сборка", () => {
  it("собирает резюме из пунктов и задачи в порядке цитат в транскрипте", () => {
    const m = mergeDecomposed(baseParts(), TRANSCRIPT);
    expect(m.isPartial).toBe(false);
    expect(m.partial).toHaveLength(0);
    expect(m.result.summary).toContain("• Лея готовит финальный макет");
    expect(m.result.tasks).toHaveLength(2);
    expect(m.result.tasks[0].finalId).toBe("T-001");
    // o1 (цитата в первой реплике) раньше o2 (в четвёртой)
    expect(m.trace[0].sourceObId).toBe("o1");
    expect(m.result.tasks[0].task.assignee).toBe("Лея");
    expect(m.result.tasks[0].task.deadline).toBe("до четверга");
    expect(m.result.tasks[1].task.requirements).toContain("если клиент утвердит концепцию");
  });

  it("каждая задача имеет трассировку: OB-id, цитата, grounding", () => {
    const m = mergeDecomposed(baseParts(), TRANSCRIPT);
    for (const t of m.trace) {
      expect(t.finalId).toMatch(/^T-\d{3}$/);
      expect(t.sourceObId).toMatch(/^o\d/);
      expect(t.quoteGrounded).toBe(true);
    }
  });

  it("отсутствующая часть — partial, полный анализ не засчитан", () => {
    const p = baseParts();
    p.events = null;
    const m = mergeDecomposed(p, TRANSCRIPT);
    expect(m.isPartial).toBe(true);
    expect(m.partial).toEqual(["events"]);
  });

  it("пересечение цитат: дубликат обязательства отсеивается с аудитом", () => {
    const p = baseParts();
    p.tasks = [
      ...baseParts().tasks!,
      { id: "o3", action: "Подготовить финальный макет к четвергу", sourceQuote: "подготовь финальный макет до четверга", assigneeMention: null, deadlineMention: null, condition: null },
    ];
    const m = mergeDecomposed(p, TRANSCRIPT);
    expect(m.result.tasks).toHaveLength(2);
    expect(m.deduped).toEqual([{ sourceObId: "o3", action: "Подготовить финальный макет к четвергу" }]);
  });
});

describe("mergeDecomposed: конфликт классификации задача/событие", () => {
  it("пересечение цитаты с событием создаёт конфликт, но НЕ удаляет задачу", () => {
    const p = baseParts();
    // «Показ» — событие, но добавим его и как поручение: конфликт зон.
    p.tasks = [
      ...p.tasks!,
      { id: "o4", action: "Провести показ концепции", sourceQuote: "показ назначен на 20-е", assigneeMention: null, deadlineMention: "20-е", condition: null },
    ];
    const m = mergeDecomposed(p, TRANSCRIPT);
    expect(m.result.tasks.map((t) => t.task.title)).toContain("Провести показ концепции");
    const c = m.conflicts.find((x) => x.type === "classification" && x.taskObId === "o4");
    expect(c).toBeDefined();
    expect(c?.verdict).toBeNull();
    expect(m.unresolved).toHaveLength(m.conflicts.length);
  });

  it("верификация event → задача исключается с аудит-следом", () => {
    const p = baseParts();
    p.tasks = [
      ...p.tasks!,
      { id: "o4", action: "Провести показ концепции", sourceQuote: "показ назначен на 20-е", assigneeMention: null, deadlineMention: "20-е", condition: null },
    ];
    const draft = mergeDecomposed(p, TRANSCRIPT);
    const conflict = draft.conflicts.find((x) => x.taskObId === "o4")!;
    const final = applyVerifyVerdicts(draft, [
      { conflictId: conflict.conflictId, resolution: "event", assigneeMention: null, deadlineMention: null, sourceQuote: "показ назначен на 20-е", reason: "календарное событие" },
    ]);
    expect(final.result.tasks.map((t) => t.task.title)).not.toContain("Провести показ концепции");
    expect(final.excluded).toHaveLength(1);
    expect(final.excluded[0].verdict.resolution).toBe("event");
    expect(final.unresolved).toHaveLength(0);
  });

  it("верификация task → задача остаётся", () => {
    const p = baseParts();
    p.tasks = [
      ...p.tasks!,
      { id: "o4", action: "Провести показ концепции", sourceQuote: "показ назначен на 20-е", assigneeMention: "Марк", deadlineMention: "20-е", condition: null },
    ];
    const draft = mergeDecomposed(p, TRANSCRIPT);
    const conflict = draft.conflicts.find((x) => x.taskObId === "o4")!;
    const final = applyVerifyVerdicts(draft, [
      { conflictId: conflict.conflictId, resolution: "task", assigneeMention: null, deadlineMention: null, sourceQuote: "показ назначен на 20-е", reason: "договорённость о действии" },
    ]);
    expect(final.result.tasks.map((t) => t.task.title)).toContain("Провести показ концепции");
    expect(final.excluded).toHaveLength(0);
  });

  it("без вердикта задача остаётся с пометкой unresolved", () => {
    const p = baseParts();
    p.tasks = [
      ...p.tasks!,
      { id: "o4", action: "Провести показ концепции", sourceQuote: "показ назначен на 20-е", assigneeMention: null, deadlineMention: null, condition: null },
    ];
    const draft = mergeDecomposed(p, TRANSCRIPT);
    const final = applyVerifyVerdicts(draft, []);
    expect(final.result.tasks.map((t) => t.task.title)).toContain("Провести показ концепции");
    expect(final.unresolved).toHaveLength(1);
    expect(final.conflicts[0].applied).toBe(false);
  });
});

describe("mergeDecomposed: независимая атрибуция (D3 против D6)", () => {
  it("согласие исполнителя и срока — без конфликта, источник D6-consent", () => {
    const m = mergeDecomposed(baseParts(), TRANSCRIPT);
    expect(m.conflicts).toHaveLength(0);
    expect(m.trace[0].assigneeSource).toBe("D6-consent");
    expect(m.trace[0].deadlineSource).toBe("D6-consent");
  });

  it("расхождение исполнителя — конфликт; вердикт VERIFY применяется к задаче", () => {
    const p = baseParts();
    p.attributions = [
      { ...p.attributions![0], assignee: "Марк" },
    ];
    const draft = mergeDecomposed(p, TRANSCRIPT);
    const conflict = draft.conflicts.find((x) => x.type === "assignee");
    expect(conflict).toBeDefined();
    const final = applyVerifyVerdicts(draft, [
      { conflictId: conflict!.conflictId, resolution: "task", assigneeMention: "Лея", deadlineMention: null, sourceQuote: "Лея, подготовь финальный макет", reason: "поручение адресовано Лее" },
    ]);
    expect(final.result.tasks[0].task.assignee).toBe("Лея");
    expect(final.trace[0].assigneeSource).toBe("VERIFY");
  });

  it("расхождение срока — конфликт; без вердикта остаётся формулировка D3", () => {
    const p = baseParts();
    p.attributions = [{ ...p.attributions![0], deadline: "к пятнице" }];
    const draft = mergeDecomposed(p, TRANSCRIPT);
    expect(draft.conflicts.find((x) => x.type === "deadline")).toBeDefined();
    const final = applyVerifyVerdicts(draft, []);
    expect(final.result.tasks[0].task.deadline).toBe("до четверга");
    expect(final.unresolved).toHaveLength(1);
  });

  it("dependsOn из D6 попадает в requirements, если отличается от условия D3", () => {
    const p = baseParts();
    p.attributions = [
      { ...p.attributions![0], dependsOn: "после утверждения макета владельцем" },
    ];
    const m = mergeDecomposed(p, TRANSCRIPT);
    expect(m.result.tasks[0].task.requirements).toContain("после утверждения макета владельцем");
  });
});

describe("сопоставление цитат и атрибуций", () => {
  it("quotesOverlap: подстрока, ≥2 общих токенов; один общий токен — не конфликт", () => {
    expect(quotesOverlap("подготовь финальный макет до четверга", "подготовь финальный макет")).toBe(true);
    expect(quotesOverlap("макет до четверга", "четверг — макет готов")).toBe(true);
    expect(quotesOverlap("макет до четверга", "смета после показа")).toBe(false);
    // Требование владельца: упоминание события в поручении (одно общее слово)
    // не делает цитаты конфликтующими.
    expect(quotesOverlap("Смету посчитаем после показа", "показ назначен на 20-е")).toBe(false);
  });

  it("quotesSimilar: дедуп — подстрока или плотное покрытие, но не одно слово", () => {
    expect(quotesSimilar("подготовь финальный макет до четверга", "подготовь финальный макет")).toBe(true);
    expect(quotesSimilar("Смету посчитаем после показа", "показ назначен на 20-е")).toBe(false);
  });

  it("mentionMatches: падежи коротких имён, разные имена, null-семантика", () => {
    expect(mentionMatches("Жене", "Женя")).toBe(true);
    expect(mentionMatches("Аня", "Ане")).toBe(true);
    expect(mentionMatches("Марк", "Лея")).toBe(false);
    expect(mentionMatches(null, null)).toBe(true);
    expect(mentionMatches(null, "Марк")).toBe(false);
    expect(mentionMatches("Марк", null)).toBe(false);
  });

  it("normText приводит регистр, ё и пунктуацию", () => {
    expect(normText("Подготовь, Ёлку!")).toBe("подготовь елку");
  });
});

describe("верификация: промпт и вердикт", () => {
  it("verifyUserMessage содержит транскрипт, спор и оба мнения", () => {
    const msg = verifyUserMessage("транскрипт встречи", {
      conflictId: "c1",
      type: "classification",
      action: "Провести показ",
      opinionA: "task",
      opinionB: "event: показ 20-го (e1)",
    });
    expect(msg).toContain("<transcript>");
    expect(msg).toContain("транскрипт встречи");
    expect(msg).toContain("event: показ 20-го (e1)");
    expect(msg).toContain("classification");
  });

  it("normalizeVerdict обрезает поля и превращает '' в null", () => {
    const v = normalizeVerdict(
      { resolution: "task", assigneeMention: "  Лея  ", deadlineMention: "", sourceQuote: "цитата", reason: "потому что так в транскрипте и сказано" },
      "c2",
    );
    expect(v).toEqual({
      conflictId: "c2",
      resolution: "task",
      assigneeMention: "Лея",
      deadlineMention: null,
      sourceQuote: "цитата",
      reason: "потому что так в транскрипте и сказано",
    });
  });
});

describe("ограничения сборки", () => {
  it("более 20 задач: первые 20 по порядку, overflow зафиксирован", () => {
    const p = baseParts();
    // Цитаты с попарно непересекающимися токенами (дедупликация не сработает).
    const many = Array.from({ length: 25 }, (_, i) => {
      const tok = `zz${String(i + 1).padStart(2, "0")}`;
      return {
        id: `o${i + 10}`,
        action: `Действие ${tok}`,
        sourceQuote: tok,
        assigneeMention: null,
        deadlineMention: null,
        condition: null,
      };
    });
    p.tasks = many;
    p.events = null; // без кросс-конфликтов
    const transcript = many.map((t) => t.sourceQuote).join(" ");
    const m = mergeDecomposed(p, transcript);
    expect(m.result.tasks).toHaveLength(20);
    expect(m.tasksOverflow).toBe(5);
  });
});
