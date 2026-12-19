/**
 * Загрузка документов на клиенте: валидация формата и размера, извлечение
 * текста. Исходный файл никуда не отправляется — на сервер и модель уходит
 * только извлечённый текст из редактора, как и при ручном вводе.
 */

import { parseDocx } from "./docx";

/** Максимальный размер файла: текстовым задачам хватает, большие DOCX (с картинками) отклоняем. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Потолок извлечённого текста: защищает интерфейс от гигантских документов. */
export const MAX_EXTRACTED_CHARS = 200_000;

export const ACCEPTED_EXTENSIONS = [".txt", ".md", ".markdown", ".docx"] as const;

export const ACCEPT_ATTRIBUTE = `${ACCEPTED_EXTENSIONS.join(",")},text/plain,text/markdown,application/vnd.openxmlformats-officedocument.wordprocessingml.document`;

export type DocumentResult =
  | { ok: true; text: string; name: string; chars: number }
  | { ok: false; message: string };

const DOC_HINT =
  "Старый формат DOC не поддерживается: сохранить документ как DOCX в Word, LibreOffice или Google Docs, затем загрузить снова.";

function hasAcceptedExtension(name: string): boolean {
  const lower = name.toLowerCase();
  return ACCEPTED_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
}

export async function extractTextFromFile(file: File): Promise<DocumentResult> {
  if (!hasAcceptedExtension(file.name)) {
    const lower = file.name.toLowerCase();
    return {
      ok: false,
      message: lower.endsWith(".doc")
        ? DOC_HINT
        : `Формат «${file.name.split(".").pop() || "без расширения"}» не поддерживается. Загрузите TXT, MD или DOCX.`,
    };
  }

  if (file.size > MAX_FILE_BYTES) {
    return {
      ok: false,
      message: `Файл больше ${formatSize(MAX_FILE_BYTES)} (${formatSize(file.size)}). Загрузите документ поменьше или скопируйте текст вручную.`,
    };
  }

  try {
    let text: string;
    if (lowerName(file.name).endsWith(".docx")) {
      const buffer = await file.arrayBuffer();
      text = await parseDocx(buffer);
      if (text.trim() === "") {
        return { ok: false, message: `В документе «${file.name}» не найден текст.` };
      }
    } else {
      const raw = await file.text();
      text = raw.replace(/^\uFEFF/, "");
    }

    if (text.length > MAX_EXTRACTED_CHARS) {
      return {
        ok: false,
        message: `В файле ${text.length.toLocaleString("ru-RU")} символов — это больше ${MAX_EXTRACTED_CHARS.toLocaleString("ru-RU")}. Откройте документ у себя и вставьте нужную часть текста вручную.`,
      };
    }

    return { ok: true, text, name: file.name, chars: text.length };
  } catch {
    return {
      ok: false,
      message: `Не удалось прочитать «${file.name}». Возможно, файл повреждён — попробуйте пересохранить его в DOCX или TXT.`,
    };
  }
}

function lowerName(name: string): string {
  return name.toLowerCase();
}
