"use client";

import type { KeyboardEvent, RefObject } from "react";

import { formatCount } from "@/lib/format";
import { MAX_INPUT_CHARS } from "@/lib/schemas";

import { AlertIcon, ArrowRightIcon, SpinnerIcon } from "./Icons";

export type FormStatus = "idle" | "loading" | "success" | "error";

interface MeetingFormProps {
  text: string;
  status: FormStatus;
  error: string | null;
  notice: string | null;
  overLimitBy: number;
  canSubmit: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onTextChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
  onExample: () => void;
}

export function MeetingForm({
  text,
  status,
  error,
  notice,
  overLimitBy,
  canSubmit,
  textareaRef,
  onTextChange,
  onSubmit,
  onCancel,
  onExample,
}: MeetingFormProps) {
  const isBusy = status === "loading";
  const overLimit = overLimitBy > 0;
  const empty = text.trim().length === 0;

  const fieldMessage = overLimit
    ? `Текст длиннее ${formatCount(MAX_INPUT_CHARS)} символов на ${formatCount(overLimitBy)}. Сократите его — вставка не обрезается автоматически.`
    : error ?? notice;

  const isEmptyHint = !fieldMessage && empty;
  const hasMessage = Boolean(fieldMessage) || isEmptyHint;
  const isInvalid = overLimit || Boolean(error);

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      onSubmit();
    }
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
      aria-busy={isBusy}
      noValidate
    >
      <div className="composer__head">
        <label htmlFor="meeting-text" className="composer__label">
          Текст встречи
        </label>
        <span className="composer__hint">Расшифровка или заметки</span>
      </div>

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

      {fieldMessage ? (
        <p
          id="meeting-message"
          className="field-alert"
          role={error || overLimit || empty ? "alert" : "status"}
        >
          <AlertIcon className="icon icon--sm" />
          <span>{fieldMessage}</span>
        </p>
      ) : isEmptyHint ? (
        <p id="meeting-message" className="field-hint">
          Введите текст встречи — без него не получится собрать итоги.
        </p>
      ) : null}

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
            <button type="button" className="link-action" onClick={onExample}>
              Вставить пример
            </button>
          )}
        </div>

        <button
          type="submit"
          className="btn-primary"
          disabled={isBusy || !canSubmit}
          data-loading={isBusy || undefined}
        >
          {isBusy && <SpinnerIcon className="spinner icon icon--sm" />}
          <span>{buttonLabel}</span>
          {!isBusy && <ArrowRightIcon className="icon icon--sm" />}
        </button>
      </div>
    </form>
  );
}
