"use client";

import { useRef, useState, type ChangeEvent, type DragEvent, type KeyboardEvent, type RefObject } from "react";

import { formatCount } from "@/lib/format";
import { ACCEPT_ATTRIBUTE, MAX_FILE_BYTES } from "@/lib/documents";
import { MAX_INPUT_CHARS } from "@/lib/schemas";

import { AlertIcon, ArrowRightIcon, CrossIcon, FileIcon, SpinnerIcon } from "./Icons";

export type FormStatus = "idle" | "loading" | "success" | "error";

interface MeetingFormProps {
  text: string;
  status: FormStatus;
  error: string | null;
  fileError: string | null;
  notice: string | null;
  overLimitBy: number;
  canSubmit: boolean;
  canClear: boolean;
  fileBusy: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onTextChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
  onExample: () => void;
  onClear: () => void;
  onFileSelected: (file: File | null) => void;
}

function formatBytes(bytes: number): string {
  return bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} МБ` : `${Math.round(bytes / 1024)} КБ`;
}

export function MeetingForm({
  text,
  status,
  error,
  fileError,
  notice,
  overLimitBy,
  canSubmit,
  canClear,
  fileBusy,
  textareaRef,
  onTextChange,
  onSubmit,
  onCancel,
  onExample,
  onClear,
  onFileSelected,
}: MeetingFormProps) {
  const isBusy = status === "loading";
  const overLimit = overLimitBy > 0;
  const empty = text.trim().length === 0;
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepth = useRef(0);

  const fieldMessage = overLimit
    ? `Текст длиннее ${formatCount(MAX_INPUT_CHARS)} символов на ${formatCount(overLimitBy)}. Сократите его — вставка не обрезается автоматически.`
    : error ?? fileError ?? notice;

  const isEmptyHint = !fieldMessage && empty;
  const hasMessage = Boolean(fieldMessage) || isEmptyHint;
  const isInvalid = overLimit || Boolean(error) || Boolean(fileError);
  const actionsLocked = isBusy || fileBusy;

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      onSubmit();
    }
  }

  function openFilePicker() {
    if (actionsLocked) return;
    fileInputRef.current?.click();
  }

  function handleInputChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) onFileSelected(file);
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    if (actionsLocked) return;
    event.preventDefault();
    dragDepth.current += 1;
    setDragActive(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    if (actionsLocked) return;
    event.preventDefault();
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    const nextTarget = event.relatedTarget;
    if (nextTarget && event.currentTarget.contains(nextTarget as Node)) return;
    dragDepth.current = 0;
    setDragActive(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    dragDepth.current = 0;
    setDragActive(false);
    if (actionsLocked) return;
    const file = event.dataTransfer.files?.[0];
    if (file) {
      onFileSelected(file);
      return;
    }
    // Перетащили папку или несовместимый объект — сообщаем владельцу состояния.
    onFileSelected(null);
  }

  let buttonLabel = "Подвести итоги";
  if (isBusy) buttonLabel = "Анализируем…";
  else if (status === "error") buttonLabel = "Повторить";

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
      aria-busy={isBusy || fileBusy || undefined}
      noValidate
    >
      <div className="composer__head">
        <label htmlFor="meeting-text" className="composer__label">
          Текст встречи
        </label>
        <span className="composer__hint">Расшифровка, заметки или файл TXT / MD / DOCX</span>
      </div>

      <div
        className={`composer__dropzone${dragActive ? " is-drag" : ""}`}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <textarea
          id="meeting-text"
          ref={textareaRef}
          className="composer__textarea"
          value={text}
          onChange={(event) => onTextChange(event.target.value)}
          onKeyDown={handleKeyDown}
          readOnly={isBusy}
          rows={3}
          spellCheck
          placeholder="Вставьте текст встречи: договорённости, поручения, сроки…"
          aria-invalid={isInvalid || undefined}
          aria-describedby={`meeting-counter${hasMessage ? " meeting-message" : ""}`}
        />
        <div className="drop-overlay" aria-hidden="true">
          <FileIcon className="icon" />
          <span>Отпустите файл — текст появится в поле</span>
        </div>
      </div>

      {fieldMessage ? (
        <p
          id="meeting-message"
          className={`field-alert${error || fileError || overLimit || empty ? "" : " field-alert--notice"}`}
          role={error || fileError || overLimit || empty ? "alert" : "status"}
        >
          <AlertIcon className="icon icon--sm" />
          <span>{fieldMessage}</span>
        </p>
      ) : isEmptyHint ? (
        <p id="meeting-message" className="field-hint">
          Введите текст встречи или загрузите файл — без текста не получится собрать итоги.
        </p>
      ) : null}

      <input
        ref={fileInputRef}
        type="file"
        accept={ACCEPT_ATTRIBUTE}
        className="sr-only"
        tabIndex={-1}
        onChange={handleInputChange}
        aria-hidden="true"
      />

      <div className="composer__footer">
        <div className="composer__meta">
          <span
            id="meeting-counter"
            className={`char-count${overLimit ? " is-over" : ""}`}
          >
            {formatCount(text.length)} / {formatCount(MAX_INPUT_CHARS)} символов
          </span>
          <span className="meta-sep" aria-hidden="true">
            /
          </span>
          {isBusy ? (
            <button
              type="button"
              className="link-action link-action--cancel"
              onClick={onCancel}
            >
              Отменить
            </button>
          ) : (
            <>
              <button
                type="button"
                className="link-action"
                onClick={openFilePicker}
                disabled={fileBusy}
              >
                {fileBusy && <SpinnerIcon className="spinner icon icon--sm" />}
                <span>{fileBusy ? "Читаем файл…" : "Загрузить файл"}</span>
              </button>
              {canClear && (
                <>
                  <span className="meta-sep" aria-hidden="true">
                    /
                  </span>
                  <button
                    type="button"
                    className="link-action"
                    onClick={onClear}
                    disabled={fileBusy}
                  >
                    <CrossIcon className="icon icon--sm" />
                    <span>Очистить</span>
                  </button>
                </>
              )}
            </>
          )}
          <span className="upload-hint">
            Перетащите файл в поле или выберите на устройстве · TXT, MD, DOCX до {formatBytes(MAX_FILE_BYTES)}
          </span>
        </div>

        <button
          type="submit"
          className="btn-primary"
          disabled={actionsLocked || !canSubmit}
          data-loading={isBusy || undefined}
        >
          <span className="btn-primary__face">
            {isBusy && <SpinnerIcon className="spinner icon icon--sm" />}
            <span>{buttonLabel}</span>
            {!isBusy && <ArrowRightIcon className="icon icon--sm" />}
          </span>
        </button>
      </div>
    </form>
  );
}
