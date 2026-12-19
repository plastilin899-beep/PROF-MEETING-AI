import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  ACCEPT_ATTRIBUTE,
  ACCEPTED_EXTENSIONS,
  MAX_EXTRACTED_CHARS,
  MAX_FILE_BYTES,
  extractTextFromFile,
} from "@/lib/documents";
import { extractTextFromDocumentXml, parseDocx } from "@/lib/docx";

const fixturesDir = path.resolve(__dirname, "fixtures");

describe("extractTextFromFile — текстовые форматы", () => {
  it("извлекает TXT и убирает BOM", async () => {
    const file = new File(["\uFEFFВстреча команды\nОбсудили релиз"], "notes.txt", {
      type: "text/plain",
    });
    const result = await extractTextFromFile(file);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toBe("Встреча команды\nОбсудили релиз");
      expect(result.chars).toBe(result.text.length);
    }
  });

  it("извлекает Markdown", async () => {
    const file = new File(["# Планёрка\n- пункты"], "план.md", { type: "text/markdown" });
    const result = await extractTextFromFile(file);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.text).toContain("Планёрка");
  });

  it("отклоняет неизвестный формат", async () => {
    const result = await extractTextFromFile(new File(["x"], "scan.pdf"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("не поддерживается");
  });

  it("объясняет, что старый DOC не поддерживается, и предлагает DOCX", async () => {
    const result = await extractTextFromFile(new File(["x"], "protocol.doc"));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain("DOC");
      expect(result.message).toContain("DOCX");
    }
  });

  it("отклоняет файл больше лимита размера", async () => {
    const big = new File([new Uint8Array(MAX_FILE_BYTES + 1)], "big.txt");
    const result = await extractTextFromFile(big);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("Файл больше");
  });

  it("отклоняет извлечённый текст выше потолка символов", async () => {
    const huge = new File(["x".repeat(MAX_EXTRACTED_CHARS + 1)], "huge.txt");
    const result = await extractTextFromFile(huge);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("символов");
  });
});

describe("extractTextFromFile — DOCX", () => {
  it("извлекает текст из sample.docx: параграфы, сущности, табуляция", async () => {
    const bytes = readFileSync(path.join(fixturesDir, "sample.docx"));
    const file = new File([bytes], "sample.docx", {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    const result = await extractTextFromFile(file);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    const lines = result.text.split("\n");
    expect(lines[0]).toBe("Протокол встречи отдела разработки");
    expect(result.text).toContain("Итог & план: выпустить версию в пятницу");
    expect(result.text).toContain("Дмитрий: подключу боевую базу <с понедельника>");
    expect(result.text).toContain("Аня\tБорис");
  });

  it("сообщает о документе без текста", async () => {
    const bytes = readFileSync(path.join(fixturesDir, "empty.docx"));
    const result = await extractTextFromFile(new File([bytes], "empty.docx"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("не найден текст");
  });

  it("сообщает понятную ошибку для повреждённого DOCX", async () => {
    const bytes = new Uint8Array(512).map((_, i) => (i * 37) % 251);
    const result = await extractTextFromFile(new File([bytes], "broken.docx"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("Не удалось прочитать");
  });
});

describe("parseDocx и извлечение XML", () => {
  it("читает document.xml из архива", async () => {
    const bytes = readFileSync(path.join(fixturesDir, "sample.docx"));
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    const text = await parseDocx(buffer);
    expect(text).toContain("Протокол встречи отдела разработки");
  });

  it("декодирует XML-сущности, включая числовые", () => {
    const xml =
      "<w:document><w:body><w:p><w:r><w:t>A &amp; B &lt;C&gt; &#171;цитата&#187;</w:t></w:r></w:p></w:body></w:document>";
    expect(extractTextFromDocumentXml(xml)).toBe("A & B <C> «цитата»");
  });

  it("работает с любым префиксом пространства имён", () => {
    const xml = "<doc><body><p><r><t>Текст</t></r></p></body></doc>";
    expect(extractTextFromDocumentXml(xml)).toBe("Текст");
  });
});

describe("константы загрузки", () => {
  it("лимит файла — 2 МБ, потолок символов — 200 000", () => {
    expect(MAX_FILE_BYTES).toBe(2 * 1024 * 1024);
    expect(MAX_EXTRACTED_CHARS).toBe(200_000);
  });

  it("принимаются только TXT, MD и DOCX", () => {
    expect(ACCEPTED_EXTENSIONS).toEqual([".txt", ".md", ".markdown", ".docx"]);
    expect(ACCEPT_ATTRIBUTE).toContain(".docx");
    expect(ACCEPT_ATTRIBUTE).not.toContain(".doc,");
  });
});
