import { describe, expect, it } from "vitest";

import { validateMeetingResult } from "@/lib/validate";
import { applyDeterministicFixes, guardDiff } from "@/lib/repair";
import { isValidationEnabled, runValidation } from "@/lib/validation";
import type { MeetingResult } from "@/lib/schemas";

const TRANSCRIPT =
  "Анна: Собери финансовую часть отчёта: выручка 12,4 млн. Кирилл: Посчитаю стоимость привлечения клиента до пятницы. " +
  "Анна: Весь отчёт нужен до 25-го, покажу черновик в среду.";

const task = (over: Partial<MeetingResult["tasks"][number]> = {}): MeetingResult["tasks"][number] => ({
  title: "Собрать финансовую часть отчёта",
  description: "Выручка, расходы, прибыль с расшифровкой.",
  requirements: [],
  assignee: "Анна",
  deadline: null,
  ...over,
});

describe("validateMeetingResult — C2 потерянные сроки", () => {
  it("поднимает LOST_DEADLINE с детерминированной правкой для однозначного случая", () => {
    const result: MeetingResult = {
      summary: "Итоги.",
      tasks: [
        task({
          title: "Созвониться с подрядчиком",
          description: "Созвонюсь с ними завтра в 16:00 и зафиксирую правки.",
        }),
        task({
          title: "Посчитать стоимость привлечения клиента",
          description: "По трём каналам.",
          assignee: "Кирилл",
          deadline: "до пятницы",
        }),
      ],
    };
    const t = "Тимур: Я созвонюсь с ними завтра в 16:00 и зафиксирую правки.";
    const report = validateMeetingResult(t, result);
    const lost = report.issues.filter((i) => i.code === "LOST_DEADLINE");
    expect(lost).toHaveLength(1);
    expect(lost[0].severity).toBe("high");
    expect(lost[0].fix).toEqual({ taskIndex: 0, deadline: "завтра в 16:00" });
  });

  it("не поднимает LOST для сроков событий (вебинар, бронь переговорной)", () => {
    const result: MeetingResult = { summary: "Итоги.", tasks: [task({ title: "Подготовить демо-стенд" })] };
    const t =
      "Ольга: Напоминаю: вебинар в четверг в 17:00, ссылку участникам пришлю завтра. " +
      "Переговорную на вторник я забронирую. Во вторник показываем продукт компании.";
    const report = validateMeetingResult(t, result);
    expect(report.issues.filter((i) => i.code === "LOST_DEADLINE")).toHaveLength(0);
  });

  it("срок-подэтап внутри задачи с установленным сроком не считается потерей", () => {
    const result: MeetingResult = {
      summary: "Итоги.",
      tasks: [
        task({
          title: "Подготовить квартальный отчёт",
          description: "Собрать финансовую часть, перед отправкой показать черновик.",
          requirements: ["черновик — в среду", "финальный отчёт — до 25-го"],
          deadline: "до 25-го",
        }),
      ],
    };
    const t = "Анна: Весь отчёт нужен до 25-го, покажу черновик в среду.";
    const report = validateMeetingResult(t, result);
    expect(report.issues.filter((i) => i.code === "LOST_DEADLINE" && i.severity === "high")).toHaveLength(0);
  });

  it("условный срок не переносится детерминированно и понижен до medium", () => {
    const result: MeetingResult = { summary: "Итоги.", tasks: [task({ title: "Собрать финансовую часть отчёта" })] };
    const t = "Анна: Если бюджет утвердят, стартуем в понедельник.";
    const report = validateMeetingResult(t, result);
    const lost = report.issues.filter((i) => i.code === "LOST_DEADLINE" && i.severity === "medium");
    expect(lost.length).toBe(1);
    expect(lost[0].fix).toBeUndefined();
  });

  it("перенесённый срок (демо было на вторник — теперь на четверг) не считается потерей", () => {
    const result: MeetingResult = { summary: "Итоги.", tasks: [task({ title: "Подготовить демо-стенд", deadline: "на четверг" })] };
    const t = "Ольга: Демо было запланировано на вторник, но мы перенесли показ на четверг.";
    const report = validateMeetingResult(t, result);
    expect(report.issues.filter((i) => i.code === "LOST_DEADLINE")).toHaveLength(0);
  });
});

describe("validateMeetingResult — C1 грундированность срока", () => {
  it("числовой срок вне текста — high", () => {
    const result: MeetingResult = { summary: "Итоги.", tasks: [task({ deadline: "до 32-го" })] };
    const report = validateMeetingResult(TRANSCRIPT, result);
    const c1 = report.issues.filter((i) => i.code === "DEADLINE_UNGROUNDED");
    expect(c1).toHaveLength(1);
    expect(c1[0].severity).toBe("high");
  });

  it("словесный срок, отсутствующий в тексте, — medium (вероятен перефраз)", () => {
    const result: MeetingResult = { summary: "Итоги.", tasks: [task({ deadline: "после возвращения из отпуска" })] };
    const report = validateMeetingResult(TRANSCRIPT, result);
    const c1 = report.issues.filter((i) => i.code === "DEADLINE_UNGROUNDED");
    expect(c1).toHaveLength(1);
    expect(c1[0].severity).toBe("medium");
  });

  it("раскрытая отсылка («к четвергу» вместо «в тот же срок») грундирована", () => {
    const result: MeetingResult = { summary: "Итоги.", tasks: [task({ deadline: "до пятницы" })] };
    const report = validateMeetingResult(TRANSCRIPT, result);
    expect(report.issues.filter((i) => i.code === "DEADLINE_UNGROUNDED")).toHaveLength(0);
  });
});

describe("validateMeetingResult — C3 грундированность исполнителя", () => {
  it("падежные формы распознаются («Анне» в тексте, «Анна» в задаче)", () => {
    const result: MeetingResult = { summary: "Итоги.", tasks: [task({ assignee: "Анна" })] };
    const t = "Анне поручили собрать финансовую часть отчёта.";
    const report = validateMeetingResult(t, result);
    expect(report.issues.filter((i) => i.code === "ASSIGNEE_UNGROUNDED")).toHaveLength(0);
  });

  it("выдуманный исполнитель — high", () => {
    const result: MeetingResult = { summary: "Итоги.", tasks: [task({ assignee: "Клим Самокрылов" })] };
    const report = validateMeetingResult(TRANSCRIPT, result);
    const c3 = report.issues.filter((i) => i.code === "ASSIGNEE_UNGROUNDED");
    expect(c3).toHaveLength(1);
    expect(c3[0].severity).toBe("high");
  });

  it("обобщение роли с грундированной частью — medium", () => {
    const result: MeetingResult = { summary: "Итоги.", tasks: [task({ assignee: "каждый участник" })] };
    const t = "Глеб: Пусть каждый пришлёт хотя бы одну идею до конца месяца.";
    const report = validateMeetingResult(t, result);
    const c3 = report.issues.filter((i) => i.code === "ASSIGNEE_UNGROUNDED");
    expect(c3).toHaveLength(1);
    expect(c3[0].severity).toBe("medium");
  });

  it("смешение латиницы и кириллицы (IT-отдел / ИТ-отдел) не даёт ложного срабатывания", () => {
    const result: MeetingResult = { summary: "Итоги.", tasks: [task({ assignee: "ИТ-отдел", title: "Передать документы" })] };
    const t = "Нина: Доступы даст IT-отдел после подписания договора.";
    const report = validateMeetingResult(t, result);
    expect(report.issues.filter((i) => i.code === "ASSIGNEE_UNGROUNDED")).toHaveLength(0);
  });
});

describe("validateMeetingResult — C4 признаки объединения", () => {
  it("два разных срока в одном поле deadline — MERGE_SUSPECT (medium)", () => {
    const result: MeetingResult = {
      summary: "Итоги.",
      tasks: [task({ deadline: "до пятницы и до 25-го" })],
    };
    const report = validateMeetingResult(TRANSCRIPT, result);
    const c4 = report.issues.filter((i) => i.code === "MERGE_SUSPECT");
    expect(c4).toHaveLength(1);
    expect(c4[0].severity).toBe("medium");
  });
});

describe("guardDiff", () => {
  const before: MeetingResult = {
    summary: "Итоги.",
    tasks: [
      task({ title: "Задача A" }),
      task({ title: "Задача B", deadline: "до пятницы" }),
    ],
  };

  it("пропускает правки только разрешённых задач", () => {
    const after: MeetingResult = {
      summary: "Итоги.",
      tasks: [before.tasks[0], { ...before.tasks[1], assignee: "Кирилл" }],
    };
    expect(guardDiff(before, after, [1])).toEqual({ ok: true });
  });

  it("отклоняет изменение числа задач", () => {
    const after: MeetingResult = { summary: "Итоги.", tasks: [before.tasks[0]] };
    expect(guardDiff(before, after, [0, 1])).toMatchObject({ ok: false });
  });

  it("отклоняет изменение summary", () => {
    const after: MeetingResult = { summary: "Другое.", tasks: before.tasks };
    expect(guardDiff(before, after, [0, 1])).toMatchObject({ ok: false });
  });

  it("отклоняет правку задачи вне списка проблем", () => {
    const after: MeetingResult = {
      summary: "Итоги.",
      tasks: [{ ...before.tasks[0], deadline: "до 25-го" }, before.tasks[1]],
    };
    expect(guardDiff(before, after, [1])).toMatchObject({ ok: false });
  });
});

describe("applyDeterministicFixes", () => {
  it("переносит срок только в задачу с пустым deadline", () => {
    const result: MeetingResult = {
      summary: "Итоги.",
      tasks: [
        task({ title: "Созвон", description: "Созвонюсь с ними завтра в 16:00 и зафиксирую правки." }),
        task({ title: "Другая", deadline: "до пятницы" }),
      ],
    };
    const issues = validateMeetingResult(
      "Тимур: Я созвонюсь с ними завтра в 16:00 и зафиксирую правки.",
      result,
    ).issues;
    const fixed = applyDeterministicFixes(result, issues);
    expect(fixed.applied).toBe(1);
    expect(fixed.result.tasks[0].deadline).toBe("завтра в 16:00");
    expect(fixed.result.tasks[1].deadline).toBe("до пятницы");
  });
});

describe("runValidation — конвейер", () => {
  const cleanResult: MeetingResult = {
    summary: "Итоги.",
    tasks: [task({ deadline: "до 25-го" })],
  };
  const cleanTranscript = "Анна: Собери финансовую часть отчёта: выручка 12,4 млн. Анна: Весь отчёт нужен до 25-го.";

  it("чистый результат — clean", async () => {
    const outcome = await runValidation(cleanTranscript, cleanResult);
    expect(outcome.status).toBe("clean");
    expect(outcome.repairAttempted).toBe(false);
  });

  it("Tier 1 исправляет однозначный срок без LLM", async () => {
    const lost: MeetingResult = {
      summary: "Итоги.",
      tasks: [
        task({
          title: "Созвониться с подрядчиком",
          description: "Созвонюсь с ними завтра в 16:00 и зафиксирую правки.",
          assignee: "Тимур",
        }),
      ],
    };
    const t = "Тимур: Я созвонюсь с ними завтра в 16:00 и зафиксирую правки.";
    const outcome = await runValidation(t, lost);
    expect(outcome.status).toBe("fixed");
    expect(outcome.deterministicFixes).toBe(1);
    expect(outcome.result.tasks[0].deadline).toBe("завтра в 16:00");
    expect(outcome.repairAttempted).toBe(false);
  });

  it("неразрешённая проблема без LLM-коррекции — unresolved, исходный результат", async () => {
    const bad: MeetingResult = { summary: "Итоги.", tasks: [task({ assignee: "Клим Самокрылов" })] };
    const outcome = await runValidation(TRANSCRIPT, bad);
    expect(outcome.status).toBe("unresolved");
    expect(outcome.result).toEqual(bad);
  });

  it("успешная LLM-коррекция проходит guard и даёт fixed", async () => {
    const noDeadlineTranscript = "Анна: Собери финансовую часть отчёта с расшифровкой.";
    const bad: MeetingResult = { summary: "Итоги.", tasks: [task({ assignee: "Клим Самокрылов" })] };
    const repaired: MeetingResult = { summary: "Итоги.", tasks: [task({ assignee: "Анна" })] };
    const outcome = await runValidation(noDeadlineTranscript, bad, {
      repair: async () => repaired,
    });
    expect(outcome.status).toBe("fixed");
    expect(outcome.result).toEqual(repaired);
    expect(outcome.repairRejectedReason).toBeUndefined();
  });

  it("коррекция, ломающая чужие задачи, отклоняется guard-диффом", async () => {
    const noDeadlineTranscript = "Анна: Собери финансовую часть отчёта с расшифровкой.";
    const bad: MeetingResult = { summary: "Итоги.", tasks: [task({ assignee: "Клим Самокрылов" })] };
    const tampered: MeetingResult = { summary: "Переделано.", tasks: [] };
    const outcome = await runValidation(noDeadlineTranscript, bad, {
      repair: async () => tampered,
    });
    expect(outcome.status).toBe("unresolved");
    expect(outcome.result).toEqual(bad);
    expect(outcome.repairRejectedReason).toBeTruthy();
  });

  it("выключатель конфигурации работает", () => {
    expect(isValidationEnabled({ VALIDATION_DISABLED: "1" })).toBe(false);
    expect(isValidationEnabled({ VALIDATION_DISABLED: "true" })).toBe(false);
    expect(isValidationEnabled({ VALIDATION_DISABLED: "0" })).toBe(true);
    expect(isValidationEnabled({})).toBe(true);
  });
});
