import { describe, expect, it } from "vitest";

import { buildDocumentXml, buildMeetingDocx, crc32 } from "@/lib/docx-writer";
import { parseDocx } from "@/lib/docx";
import { buildProtocolBlocks } from "@/lib/protocol";
import type { MeetingResult } from "@/lib/schemas";

const RESULT: MeetingResult = {
  summary: "Команда договорилась выпустить первую версию в пятницу.",
  tasks: [
    {
      title: "Подготовить макет",
      description: "Главную страницу в новом стиле.",
      requirements: ["Показать три состояния"],
      assignee: "Аня",
      deadline: "2026-12-24",
    },
    {
      title: "Проверить форму",
      description: "",
      requirements: [],
      assignee: null,
      deadline: null,
    },
  ],
  reviewFlags: [
    {
      taskIndex: 1,
      title: "Проверить форму",
      assignee: null,
      reasons: ["Исполнитель не назван"],
      dependentTasks: [],
    },
  ],
};

describe("crc32", () => {
  it("совпадает с эталонным вектором CRC-32", () => {
    const data = new TextEncoder().encode("123456789");
    expect(crc32(data)).toBe(0xcbf43926);
  });
});

describe("buildMeetingDocx", () => {
  it("это ZIP-архив с правильной сигнатурой", () => {
    const bytes = buildMeetingDocx(buildProtocolBlocks(RESULT, {}));
    expect(bytes[0]).toBe(0x50); // "P"
    expect(bytes[1]).toBe(0x4b); // "K"
  });

  it("roundtrip: parseDocx возвращает текст протокола", async () => {
    const bytes = buildMeetingDocx(buildProtocolBlocks(RESULT, {}));
    const text = await parseDocx(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const lines = text.split("\n");
    expect(lines[0]).toBe("Резюме встречи");
    expect(text).toContain("Команда договорилась выпустить первую версию в пятницу.");
    expect(text).toContain("1. Подготовить макет");
    expect(text).toContain("Ответственный: Аня · Срок: 24.12.2026");
    expect(text).toContain("Условие: Показать три состояния");
    expect(text).toContain("Требуют распределения");
    expect(text).toContain("1. Проверить форму");
    expect(text).toContain("· не назначен ответственный; не указан срок.");
    expect(lines.length).toBeGreaterThan(8);
  });

  it("roundtrip после ручных правок: исключённая задача не попадает в документ", async () => {
    const bytes = buildMeetingDocx(buildProtocolBlocks(RESULT, { 1: { excluded: true } }));
    const text = await parseDocx(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    expect(text).not.toContain("Проверить форму");
    expect(text).toContain("1. Подготовить макет");
  });

  it("спецсимволы XML экранируются", async () => {
    const result: MeetingResult = {
      summary: "Обсудили «бюджет» и <сроки> & риски.",
      tasks: [
        {
          title: "Задача с <кавычками> & спецсимволами",
          description: "",
          requirements: [],
          assignee: 'Отдел "А"',
          deadline: null,
        },
      ],
    };
    const bytes = buildMeetingDocx(buildProtocolBlocks(result, {}));
    const text = await parseDocx(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    expect(text).toContain("Задача с <кавычками> & спецсимволами");
    expect(text).toContain('Ответственный: Отдел "А"');
  });

  it("document.xml содержит корневой элемент OOXML", () => {
    const xml = buildDocumentXml([{ kind: "heading", text: "Резюме встречи" }]);
    expect(xml).toContain('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">');
    expect(xml).toContain("<w:body>");
    expect(xml).toContain("</w:sectPr>");
  });

  it("длинный протокол на 20 задач: кириллица, длинные строки и спецсимволы без обрезки", async () => {
    const TOPICS = [
      "редизайн главной страницы и навигационного меню в новом стиле Controlled Energy",
      "миграция клиентской базы в новый CRM-контур с проверкой дублей и истории сделок",
      "аудит текущих рекламных кампаний: объявления, ставки, минус-слова и качество посадочных",
      "подготовка отчёта по итогам квартала с таблицами по выручке, расходам и прогнозу",
      "обновление пользовательской документации и инструкций в базе знаний поддержки",
      "ревью пул-реквестов по бэклогу аутентификации: refresh-токены и сессии устройств",
      "проверка доступности API после релиза: p95-латентность, ошибки, ретраи и лимиты",
      "согласование юридических формулировок в оферте: ответственность, гарантии, форс-мажор",
      "настройка резервного копирования PostgreSQL с проверкой восстановления из дампа",
      "инвентаризация рабочих токенов и ключей: что устарело, что перевыпустить, где хранить",
    ];
    const NAMES = ["Анна", "Борис", "Виктория", "Григорий", "Дарья", "Евгений", "Жанна", "Захар"];
    const longResult: MeetingResult = {
      summary:
        "Длинная встреча с разбором двадцати поручений: «квартальный план», сроки <жёсткие> & бюджет утверждён частично — детали в задачах ниже.",
      tasks: Array.from({ length: 20 }, (_, index) => ({
        title: `Поручение №${index + 1}: ${TOPICS[index % TOPICS.length]}`,
        description:
          index === 1
            ? "Первая строка деталей поручения.\nВторая строка деталей поручения.\nТретья строка деталей поручения."
            : `Детали поручения ${index + 1}: согласовать объём работ с командой, «риски» зафиксировать ` +
              "в трекере, подготовить смету и показать промежуточный результат владельцу до конца недели; " +
              "если возникнут блокеры — сразу эскалировать, не ждать статус-встречи.",
        requirements:
          index % 2 === 0
            ? [`Критерий приёмки ${index + 1}: результат проверен на реальных данных`, "Смета согласована"]
            : [],
        assignee: index % 3 === 0 ? null : NAMES[index % NAMES.length],
        deadline: index % 4 === 0 ? null : `2026-12-${String(21 + (index % 9)).padStart(2, "0")}`,
      })),
      reviewFlags: [
        {
          taskIndex: 0,
          title: "Поручение №1",
          assignee: null,
          reasons: ["Исполнитель не назван", "Является условием выполнения двух других задач"],
          dependentTasks: ["Поручение №2", "Поручение №4"],
        },
        {
          taskIndex: 9,
          title: "Поручение №10",
          assignee: "Дарья",
          reasons: ["Похоже на обещание без конкретного исполнителя («займёмся»)"],
          dependentTasks: [],
        },
      ],
    };

    const bytes = buildMeetingDocx(buildProtocolBlocks(longResult, {}));
    const text = await parseDocx(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    );

    for (let index = 0; index < 20; index += 1) {
      expect(text).toContain(`№${index + 1}: ${TOPICS[index % TOPICS.length]}`);
    }
    expect(text).toContain("«квартальный план», сроки <жёсткие> & бюджет утверждён частично");
    expect(text).toContain("Затрагивает задачи: Поручение №2; Поручение №4.");
    expect(text).toContain("Является условием выполнения двух других задач");
    // Переносы строк внутри описания сохраняются как разрывы строк.
    expect(text).toContain(
      "Первая строка деталей поручения.\nВторая строка деталей поручения.\nТретья строка деталей поручения.",
    );
    // Ничего не обрезано: последний параграф документа — полный текст последней причины.
    expect(text.trimEnd().endsWith("Похоже на обещание без конкретного исполнителя («займёмся»)")).toBe(true);
  });
});
