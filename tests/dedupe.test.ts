import { describe, expect, it } from "vitest";

import { dedupeTaskDetails } from "@/lib/dedupe";

function task(overrides: Partial<Parameters<typeof dedupeTaskDetails>[0]> = {}) {
  return {
    title: "Проверить целостность справочников",
    description: "Мария проверит справочники после выгрузки базы клиентов.",
    requirements: [] as string[],
    assignee: null as string | null,
    deadline: null as string | null,
    ...overrides,
  };
}

describe("dedupeTaskDetails (R5.17)", () => {
  it("убирает пункт, дословно повторяющий описание", () => {
    const result = dedupeTaskDetails(
      task({
        requirements: [
          "Мария проверит справочники после выгрузки базы клиентов",
          "Проверить полноту контактных данных",
        ],
      }),
    );
    expect(result.requirements).toEqual(["Проверить полноту контактных данных"]);
  });

  it("убирает пункт, полностью содержащийся в описании", () => {
    const result = dedupeTaskDetails(
      task({
        description:
          "После выгрузки базы проверить целостность справочников и полноту контактных данных.",
        requirements: [
          "проверить целостность справочников",
          "Составить отчёт о расхождениях",
        ],
      }),
    );
    expect(result.requirements).toEqual(["Составить отчёт о расхождениях"]);
  });

  it("сохраняет пункт, который содержит описание и добавляет новое", () => {
    const result = dedupeTaskDetails(
      task({
        description: "Проверить целостность справочников",
        requirements: [
          "Проверить целостность справочников и составить отчёт о расхождениях",
        ],
      }),
    );
    expect(result.requirements).toHaveLength(1);
  });

  it("убирает дубли пунктов между собой, оставляя первый", () => {
    const result = dedupeTaskDetails(
      task({
        requirements: [
          "Сверить отчёты с данными CRM",
          "Сверить  отчёты  с  данными CRM.",
          "«Сверить отчёты с данными CRM»",
          "Назначить ответственного за сверку",
        ],
      }),
    );
    expect(result.requirements).toEqual([
      "Сверить отчёты с данными CRM",
      "Назначить ответственного за сверку",
    ]);
  });

  it("учитывает регистр, пунктуацию и ё/е при сравнении", () => {
    const result = dedupeTaskDetails(
      task({
        description: "Проверить полноту контактных данных.",
        requirements: ["проверить полноту контактных данных", "Обновить отчёт"],
      }),
    );
    expect(result.requirements).toEqual(["Обновить отчёт"]);
  });

  it("убирает пункт, дословно повторяющий название задачи", () => {
    const result = dedupeTaskDetails(
      task({ requirements: ["Проверить целостность справочников", "Проверить сроки"] }),
    );
    expect(result.requirements).toEqual(["Проверить сроки"]);
  });

  it("убирает пункт, дословно повторяющий исполнителя или срок из столбцов", () => {
    const result = dedupeTaskDetails(
      task({
        assignee: "Мария",
        deadline: "пятница",
        requirements: ["Мария", "пятница", "Сверить отчёты"],
      }),
    );
    expect(result.requirements).toEqual(["Сверить отчёты"]);
  });

  it("убирает пункт, полностью содержащийся в названии задачи (R5.21)", () => {
    const result = dedupeTaskDetails(
      task({
        title: "Проверить форму заявки и ответить клиенту",
        requirements: ["Проверить форму заявки", "Ответить клиенту по телефону"],
      }),
    );
    expect(result.requirements).toEqual(["Ответить клиенту по телефону"]);
  });

  it("сохраняет пункт, который содержит название и добавляет новое (обратное вхождение)", () => {
    const result = dedupeTaskDetails(
      task({
        title: "Проверить форму",
        requirements: ["Проверить форму и приложить скриншоты"],
      }),
    );
    expect(result.requirements).toEqual(["Проверить форму и приложить скриншоты"]);
  });

  it("короткие пункты удаляет только при точном равенстве, не по вхождению", () => {
    const result = dedupeTaskDetails(
      task({
        description: "Проверить полноту данных о клиентах и выгрузить отчёт.",
        requirements: ["полнота данных"],
      }),
    );
    expect(result.requirements).toEqual(["полнота данных"]);
  });

  it("пустой список подробностей остаётся пустым, описание не меняется", () => {
    const source = task({ requirements: [] });
    const result = dedupeTaskDetails(source);
    expect(result.requirements).toEqual([]);
    expect(result.description).toBe(source.description);
    expect(result.title).toBe(source.title);
  });

  it("сохраняет исходные формулировки оставшихся пунктов и их порядок", () => {
    const requirements = ["Сверить отчёты с данными CRM", "  Назначить владельца процесса  "];
    const result = dedupeTaskDetails(task({ requirements }));
    expect(result.requirements).toEqual(requirements);
  });
});
