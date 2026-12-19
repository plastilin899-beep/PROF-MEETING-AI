/**
 * Извлечение текста из DOCX без внешних зависимостей.
 *
 * DOCX — это ZIP-архив с word/document.xml (OOXML). Парсер читает central
 * directory ZIP, распаковывает нужную запись через DecompressionStream
 * (Chromium 80+, Safari 16.4+, Firefox 113+, Node 18+) и склеивает текст
 * из элементов <w:t>, добавляя переводы строк по параграфам <w:p>.
 *
 * Ограничение: поддерживаются методы сжатия stored (0) и deflate (8) —
 * только они разрешены спецификацией DOCX; гиперссылки, таблицы и картинки
 * не нужны для задачи, текст ячеек и подписей извлекается как обычный поток.
 */

type ZipEntry = {
  name: string;
  compression: number;
  localHeaderOffset: number;
};

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;

function readZipEntries(buffer: ArrayBuffer): ZipEntry[] {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  // Ищем End of Central Directory с конца; комментарий архива может быть до 65 535 байт.
  const maxBack = Math.min(bytes.length - 22, 22 + 65_535);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= bytes.length - maxBack; i -= 1) {
    if (view.getUint32(i, true) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) {
    throw new Error("Не похоже на DOCX: ZIP-оглавление не найдено");
  }

  const entryCount = view.getUint16(eocd + 10, true);
  const centralOffset = view.getUint32(eocd + 16, true);

  const decoder = new TextDecoder();
  const entries: ZipEntry[] = [];
  let cursor = centralOffset;

  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== CENTRAL_SIGNATURE) {
      throw new Error("Не похоже на DOCX: повреждённое ZIP-оглавление");
    }
    const compression = view.getUint16(cursor + 10, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    entries.push({ name, compression, localHeaderOffset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

async function readEntry(buffer: ArrayBuffer, entry: ZipEntry): Promise<Uint8Array> {
  const view = new DataView(buffer);
  const headerOffset = entry.localHeaderOffset;
  if (headerOffset + 30 > buffer.byteLength || view.getUint32(headerOffset, true) !== 0x04034b50) {
    throw new Error("Не похоже на DOCX: повреждённая запись ZIP");
  }
  const nameLength = view.getUint16(headerOffset + 26, true);
  const extraLength = view.getUint16(headerOffset + 28, true);
  const dataStart = headerOffset + 30 + nameLength + extraLength;
  const compressedSize = view.getUint32(headerOffset + 18, true);

  if (entry.compression === 0) {
    return new Uint8Array(buffer, dataStart, compressedSize);
  }
  if (entry.compression !== 8) {
    throw new Error("Не похоже на DOCX: неподдерживаемое сжатие ZIP");
  }

  const stream = new Blob([buffer.slice(dataStart, dataStart + compressedSize)])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(new Uint8Array(value));
    }
  } finally {
    reader.releaseLock();
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Текст из OOXML: открывающий <w:p> — перевод строки (кроме начала текста),
 * <w:t> — текст, <w:tab/> — табуляция, <w:br/> — разрыв строки. Префикс
 * пространства имён не фиксируется (обычно w:, но допускаем любой).
 */
export function extractTextFromDocumentXml(xml: string): string {
  let text = "";
  const tagRe = /<(\/?)([\w:]+)((?:\s[^>]*)?)(\/?)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(xml)) !== null) {
    const [, closing, rawName, , selfClosing] = match;
    if (closing) continue;
    const name = rawName.includes(":") ? rawName.slice(rawName.indexOf(":") + 1) : rawName;

    if (name === "p") {
      if (text.length > 0) text += "\n";
    } else if (name === "br") {
      text += "\n";
    } else if (name === "tab") {
      text += "\t";
    } else if (name === "t" && !selfClosing) {
      const end = xml.indexOf("</", tagRe.lastIndex);
      if (end === -1) break;
      text += decodeXmlEntities(xml.slice(tagRe.lastIndex, end));
      tagRe.lastIndex = end;
    }
  }
  return text;
}

function normalizeText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function parseDocx(buffer: ArrayBuffer): Promise<string> {
  const entries = readZipEntries(buffer);
  const entry =
    entries.find((candidate) => candidate.name === "word/document.xml") ??
    entries.find((candidate) => /^word\/document\.xml$/i.test(candidate.name));
  if (!entry) {
    throw new Error("В файле нет word/document.xml — это не DOCX-документ");
  }
  const xmlBytes = await readEntry(buffer, entry);
  const xml = new TextDecoder().decode(xmlBytes);
  return normalizeText(extractTextFromDocumentXml(xml));
}
