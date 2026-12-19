/**
 * R5.19 — сборка DOCX-протокола без внешних зависимостей.
 *
 * DOCX — это ZIP с word/document.xml (OOXML). Пишем архив методом stored
 * (без сжатия — Word, LibreOffice и Google Docs открывают такой файл
 * напрямую), CRC32 считаем сами. Документ содержит только параграфы с
 * выделением жирным и размером — этого достаточно для протокола встречи.
 *
 * Проверяется roundtrip-тестом: buildMeetingDocx → существующий парсер
 * parseDocx (lib/docx.ts) возвращает тот же текст.
 */

import { formatDeadline } from "./protocol";
import type { ProtocolBlock } from "./protocol";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Параграф OOXML: жирный заголовок или обычный текст; перенос строки внутри текста — разрыв. */
function paragraph(text: string, options: { bold?: boolean; sizeHalfPoints?: number } = {}): string {
  const size = options.sizeHalfPoints ?? 22;
  const rPr = options.bold ? `<w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr>` : `<w:rPr><w:sz w:val="${size}"/></w:rPr>`;
  const [first, ...rest] = text.split("\n");
  const runs = [`<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(first)}</w:t></w:r>`];
  for (const line of rest) {
    runs.push(`<w:r>${rPr}<w:br/><w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r>`);
  }
  return `<w:p>${runs.join("")}</w:p>`;
}

function taskParagraphs(block: Extract<ProtocolBlock, { kind: "task" }>): string[] {
  const out: string[] = [paragraph(`${block.number}. ${block.title}`, { bold: true })];
  if (block.description) out.push(paragraph(block.description));
  for (const requirement of block.requirements) {
    out.push(paragraph(`Условие: ${requirement}`));
  }
  const details = [
    block.assignee ? `Ответственный: ${block.assignee}` : null,
    block.deadline ? `Срок: ${formatDeadline(block.deadline)}` : null,
  ].filter(Boolean);
  if (details.length > 0) out.push(paragraph(details.join(" · ")));
  return out;
}

function flagParagraphs(block: Extract<ProtocolBlock, { kind: "flag" }>): string[] {
  const who = block.assignee ? ` (исполнитель: ${block.assignee})` : "";
  const out = [paragraph(`• ${block.title}${who} — возможно, это условие или договорённость, а не поручение.`)];
  for (const reason of block.reasons) {
    out.push(paragraph(`   ${reason}`));
  }
  if (block.dependentTasks.length > 0) {
    out.push(paragraph(`   Затрагивает задачи: ${block.dependentTasks.join("; ")}.`));
  }
  return out;
}

const CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';

const ROOT_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';

/** Протокол → параграфы document.xml. */
export function buildDocumentXml(blocks: ProtocolBlock[]): string {
  const body: string[] = [];
  for (const block of blocks) {
    switch (block.kind) {
      case "heading":
        body.push(paragraph(block.text, { bold: true, sizeHalfPoints: 28 }));
        break;
      case "paragraph":
        body.push(paragraph(block.text));
        break;
      case "note":
        body.push(paragraph(block.text));
        break;
      case "task":
        body.push(...taskParagraphs(block));
        break;
      case "flag":
        body.push(...flagParagraphs(block));
        break;
    }
  }
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body>${body.join("")}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr></w:body></w:document>`
  );
}

interface ZipInput {
  name: string;
  data: Uint8Array;
}

/** ZIP-архив без сжатия: локальные заголовки + central directory + EOCD. */
export function buildZip(files: ZipInput[]): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const crc = crc32(file.data);

    const local = new Uint8Array(30 + nameBytes.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true); // версия распаковки: 2.0 (stored)
    localView.setUint16(6, 0, true); // флаги
    localView.setUint16(8, 0, true); // метод: stored
    localView.setUint16(10, 0, true); // время
    localView.setUint16(12, 0x21, true); // дата: 1980-01-01
    localView.setUint32(14, crc, true);
    localView.setUint32(18, file.data.length, true);
    localView.setUint32(22, file.data.length, true);
    localView.setUint16(26, nameBytes.length, true);
    localView.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    chunks.push(local, file.data);

    const centralEntry = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(centralEntry.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true); // версия создателя
    centralView.setUint16(6, 20, true); // версия распаковки
    centralView.setUint16(8, 0, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(12, 0, true);
    centralView.setUint16(14, 0x21, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, file.data.length, true);
    centralView.setUint32(24, file.data.length, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint32(42, offset, true);
    centralEntry.set(nameBytes, 46);
    central.push(centralEntry);

    offset += local.length + file.data.length;
  }

  const centralSize = central.reduce((sum, entry) => sum + entry.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, files.length, true);
  eocdView.setUint16(10, files.length, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, offset, true);

  const total = offset + centralSize + 22;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of [...chunks, ...central, eocd]) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out;
}

/** Протокол встречи → готовый .docx (байты файла). */
export function buildMeetingDocx(blocks: ProtocolBlock[]): Uint8Array {
  const encoder = new TextEncoder();
  return buildZip([
    { name: "[Content_Types].xml", data: encoder.encode(CONTENT_TYPES) },
    { name: "_rels/.rels", data: encoder.encode(ROOT_RELS) },
    { name: "word/document.xml", data: encoder.encode(buildDocumentXml(blocks)) },
  ]);
}
