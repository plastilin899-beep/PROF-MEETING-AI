"use client";

import { useEffect, useRef, useState } from "react";

import { extractTextFromFile } from "@/lib/documents";
import { apiErrorSchema, meetingResultSchema, type MeetingResult } from "@/lib/schemas";
import { MAX_INPUT_CHARS } from "@/lib/schemas";

import { LoadingPanel } from "./LoadingPanel";
import { MeetingForm, type FormStatus } from "./MeetingForm";
import { ResultPanel } from "./ResultPanel";

const SAMPLE_TEXT =
  "Договорились выпустить первую версию в пятницу. Аня подготовит макет. Борис проверит форму. Александр согласует бюджет до четверга.";

/**
 * R5.16: вход до 50 000 символов обрабатывается дольше — клиент ждёт
 * наравне с худшим серверным конвейером (3 × 90 с + ретраи ≈ 272 с) в
 * пределах maxDuration = 300. Пользователь может отменить вручную;
 * при таймауте и отмене текст встречи сохраняется.
 * R5.17: клиентский таймаут на 30 с больше maxDuration платформы — при
 * одновременном срабатывании платформа успевает ответить контролируемым
 * 504 раньше, чем клиент оборвёт запрос, и пользователь увидит понятную
 * ошибку, а не общий сброс соединения.
 */
const CLIENT_TIMEOUT_MS = 330_000;
const FALLBACK_ERROR = "Не удалось обработать встречу. Попробуйте ещё раз.";

interface ErrorState {
  message: string;
}

export function MeetingAnalyzer() {
  const [text, setText] = useState("");
  const [status, setStatus] = useState<FormStatus>("idle");
  const [result, setResult] = useState<MeetingResult | null>(null);
  const [error, setError] = useState<ErrorState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileBusy, setFileBusy] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const requestSeq = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const resultHeadingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    return () => abortRef.current?.abort("unmount");
  }, []);

  const overLimitBy = Math.max(0, text.length - MAX_INPUT_CHARS);
  const canSubmit =
    text.trim().length > 0 && overLimitBy === 0 && status !== "loading";

  function handleTextChange(value: string) {
    setText(value);
    setNotice(null);
    setFileError(null);
    if (status !== "loading") {
      setStatus("idle");
      setResult(null);
      setError(null);
    }
  }

  function handleExample() {
    if (status === "loading" || fileBusy) return;
    setText(SAMPLE_TEXT);
    setStatus("idle");
    setResult(null);
    setError(null);
    setNotice(null);
    setFileError(null);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }

  function handleClear() {
    if (status === "loading" || fileBusy) return;
    setText("");
    setStatus("idle");
    setResult(null);
    setError(null);
    setNotice(null);
    setFileError(null);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }

  async function handleFileSelected(file: File | null) {
    if (status === "loading" || fileBusy) return;
    if (!file) {
      setFileError("Перетащите именно файл — TXT, MD или DOCX, а не папку.");
      setNotice(null);
      return;
    }
    setFileBusy(true);
    setError(null);
    setNotice(null);
    setFileError(null);
    try {
      const outcome = await extractTextFromFile(file);
      if (outcome.ok) {
        setText(outcome.text);
        setStatus("idle");
        setResult(null);
        setNotice(
          `Файл «${outcome.name}» загружен: извлечено ${outcome.chars.toLocaleString("ru-RU")} символов. Проверьте текст и нажмите «Подвести итоги».`,
        );
      } else {
        setFileError(outcome.message);
        requestAnimationFrame(() => textareaRef.current?.focus());
      }
    } finally {
      setFileBusy(false);
    }
  }

  function handleCancel() {
    if (status !== "loading") return;
    abortRef.current?.abort("cancel");
  }

  function handleSubmit() {
    if (status === "loading" || fileBusy) return;

    if (text.trim().length === 0) {
      setNotice("Введите текст встречи — без него не получится собрать итоги.");
      setError(null);
      textareaRef.current?.focus();
      return;
    }

    if (text.length > MAX_INPUT_CHARS) {
      setNotice(null);
      textareaRef.current?.focus();
      return;
    }

    void runRequest();
  }

  async function runRequest() {
    abortRef.current?.abort("replaced");
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeq.current;

    setStatus("loading");
    setError(null);
    setNotice(null);
    setResult(null);

    const timeoutId = window.setTimeout(
      () => controller.abort("timeout"),
      CLIENT_TIMEOUT_MS,
    );

    try {
      const response = await fetch("/api/summarize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: controller.signal,
      });

      const payload: unknown = await response.json().catch(() => null);
      if (seq !== requestSeq.current) return;

      if (!response.ok) {
        const parsedError = apiErrorSchema.safeParse(payload);
        setError({
          message: parsedError.success
            ? parsedError.data.error.message
            : FALLBACK_ERROR,
        });
        setStatus("error");
        return;
      }

      const parsedResult = meetingResultSchema.safeParse(payload);
      if (!parsedResult.success) {
        setError({
          message: "Сервис вернул неожиданный ответ. Попробуйте ещё раз.",
        });
        setStatus("error");
        return;
      }

      setResult(parsedResult.data);
      setStatus("success");
      window.setTimeout(() => {
        resultHeadingRef.current?.focus({ preventScroll: true });
      }, 60);
    } catch (caught) {
      if (seq !== requestSeq.current) return;

      if (controller.signal.aborted) {
        if (controller.signal.reason === "timeout") {
          setError({
            message: "Модель не ответила вовремя. Попробуйте ещё раз.",
          });
          setStatus("error");
        } else if (controller.signal.reason === "cancel") {
          setStatus("idle");
          setNotice("Обработка отменена. Текст сохранён.");
          requestAnimationFrame(() => textareaRef.current?.focus());
        }
        return;
      }

      setError({
        message:
          "Не удалось связаться с сервером. Проверьте подключение и попробуйте ещё раз.",
      });
      setStatus("error");
    } finally {
      window.clearTimeout(timeoutId);
      if (seq === requestSeq.current) abortRef.current = null;
    }
  }

  return (
    <div className="analyzer" aria-busy={status === "loading"}>
      <MeetingForm
        text={text}
        status={status}
        error={error?.message ?? null}
        fileError={fileError}
        notice={notice}
        overLimitBy={overLimitBy}
        canSubmit={canSubmit}
        canClear={text.length > 0 || result !== null}
        fileBusy={fileBusy}
        textareaRef={textareaRef}
        onTextChange={handleTextChange}
        onSubmit={handleSubmit}
        onCancel={handleCancel}
        onExample={handleExample}
        onClear={handleClear}
        onFileSelected={(file) => void handleFileSelected(file)}
      />

      {status === "loading" && <LoadingPanel />}

      {status === "success" && result && (
        <ResultPanel result={result} headingRef={resultHeadingRef} />
      )}

      {status !== "success" && status !== "loading" && (
        <p className="trust-note">
          <span className="trust-note__dot" aria-hidden="true" />
          Ответственные и сроки появятся, только если их назвали на встрече.
        </p>
      )}
    </div>
  );
}
