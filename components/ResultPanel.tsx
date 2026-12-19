"use client";

import { useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";

import { copyText } from "@/lib/clipboard";
import { formatResultForCopy, formatResultForMarkdown } from "@/lib/format";
import type { MeetingResult } from "@/lib/schemas";

import { AlertIcon, CheckIcon, CopyIcon, DownloadIcon } from "./Icons";

type CopyState = "idle" | "copied" | "error";

interface ResultPanelProps {
  result: MeetingResult;
  headingRef: RefObject<HTMLHeadingElement | null>;
}

/** Скачивание файла через Blob: работает и на plain HTTP (Tailscale-приёмка). */
function downloadText(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function ResultPanel({ result, headingRef }: ResultPanelProps) {
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const fallbackRef = useRef<HTMLTextAreaElement | null>(null);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setCopyState("idle");
    return () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
    };
  }, [result]);

  async function handleCopy() {
    if (resetTimer.current) clearTimeout(resetTimer.current);
    const outcome = await copyText(formatResultForCopy(result));
    // «Скопировано» показываем только при фактическом успехе.
    if (outcome.ok) {
      setCopyState("copied");
      resetTimer.current = setTimeout(() => setCopyState("idle"), 2_200);
    } else {
      setCopyState("error");
      // Резерв: полный текст в выделяемом поле, выделение сразу.
      requestAnimationFrame(() => {
        const helper = fallbackRef.current;
        if (helper) {
          helper.focus();
          helper.select();
        }
      });
    }
  }

  const taskCount = result.tasks.length;
  const hasTasks = taskCount > 0;
  const reviewFlags = result.reviewFlags ?? [];

  return (
    <section className="result-panel" aria-label="Итоги встречи">
      <div className="result-grid">
        <div className="summary-block">
          <h2
            id="summary-heading"
            className="panel-title"
            tabIndex={-1}
            ref={headingRef}
          >
            Резюме встречи
          </h2>
          <p className="summary-text">{result.summary}</p>
        </div>

        <div className="tasks-block">
          <div className="tasks-head">
            <div className="tasks-title-row">
              <h2 id="tasks-heading" className="panel-title">
                Задачи
              </h2>
              <span className="task-count" aria-label={`Задач: ${taskCount}`}>
                {taskCount}
              </span>
            </div>
            <button
              type="button"
              className={`btn-ghost${copyState === "copied" ? " is-copied" : ""}`}
              onClick={() => void handleCopy()}
              aria-live="polite"
            >
              {copyState === "copied" ? (
                <CheckIcon className="icon icon--sm" />
              ) : (
                <CopyIcon className="icon icon--sm" />
              )}
              <span>
                {copyState === "copied" ? "Скопировано" : "Скопировать итоги"}
              </span>
            </button>
          </div>

          {copyState === "error" && (
            <div className="copy-fallback" role="status">
              <p className="copy-note">
                Автоматическое копирование недоступно (страница открыта по HTTP
                либо браузер запретил доступ к буферу). Текст ниже выделен —
                скопируйте вручную, или сохраните файлом:
              </p>
              <textarea
                ref={fallbackRef}
                className="copy-fallback__text"
                readOnly
                rows={8}
                aria-label="Итоги встречи для ручного копирования"
                defaultValue={formatResultForCopy(result)}
              />
              <div className="copy-fallback__actions">
                <button
                  type="button"
                  className="btn-ghost btn-ghost--small"
                  onClick={() =>
                    downloadText("meeting-summary.txt", formatResultForCopy(result))
                  }
                >
                  <DownloadIcon className="icon icon--sm" />
                  <span>Скачать TXT</span>
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-ghost--small"
                  onClick={() =>
                    downloadText("meeting-summary.md", formatResultForMarkdown(result))
                  }
                >
                  <DownloadIcon className="icon icon--sm" />
                  <span>Скачать Markdown</span>
                </button>
              </div>
            </div>
          )}

          {hasTasks ? (
            <table className="tasks-table" aria-labelledby="tasks-heading">
              <thead>
                <tr>
                  <th scope="col">Задача</th>
                  <th scope="col">Ответственный</th>
                  <th scope="col">Срок</th>
                </tr>
              </thead>
              <tbody>
                {result.tasks.map((task, index) => (
                  <tr
                    key={`${task.title}-${index}`}
                    style={{ "--row-index": index } as CSSProperties}
                  >
                    <td data-label="Задача" className="task-cell">
                      <span className="task-title">{task.title}</span>
                      {task.description && (
                        <span className="task-desc">{task.description}</span>
                      )}
                      {task.requirements.length > 0 && (
                        <ul className="task-reqs">
                          {task.requirements.map((requirement, reqIndex) => (
                            <li key={reqIndex}>{requirement}</li>
                          ))}
                        </ul>
                      )}
                    </td>
                    <td
                      data-label="Ответственный"
                      className={task.assignee ? "task-assignee" : "is-empty"}
                    >
                      {task.assignee ?? (
                        <>
                          <span aria-hidden="true">—</span>
                          <span className="sr-only">
                            Ответственный не указан
                          </span>
                        </>
                      )}
                    </td>
                    <td
                      data-label="Срок"
                      className={task.deadline ? "task-deadline" : "is-empty"}
                    >
                      {task.deadline ?? (
                        <>
                          <span aria-hidden="true">—</span>
                          <span className="sr-only">Срок не указан</span>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="empty-tasks" role="status">
              <span className="empty-tasks__icon" aria-hidden="true">
                <CheckIcon className="icon" />
              </span>
              <div>
                <p className="empty-tasks__title">
                  На встрече не обсуждали задачи.
                </p>
                <p className="empty-tasks__text">
                  Конкретных поручений и сроков в тексте нет. Резюме встречи
                  сохранено выше.
                </p>
              </div>
            </div>
          )}

          {reviewFlags.length > 0 && (
            <section className="review-block" aria-labelledby="review-heading">
              <div className="review-head">
                <span className="review-badge" aria-hidden="true">
                  <AlertIcon className="icon icon--sm" />
                </span>
                <div>
                  <h3 id="review-heading" className="review-heading">
                    Требует проверки
                  </h3>
                  <p className="review-note">
                    Возможно, это условия или договорённости, а не поручения
                    конкретным людям. Задачи не изменены — проверьте их перед
                    постановкой в работу.
                  </p>
                </div>
              </div>
              <ul className="review-list">
                {reviewFlags.map((flag, index) => (
                  <li
                    key={`${flag.taskIndex}-${flag.title}`}
                    className="review-item"
                    style={{ "--row-index": index } as CSSProperties}
                  >
                    <div className="review-item-head">
                      <span className="review-item-title">{flag.title}</span>
                      {flag.assignee && (
                        <span className="review-item-assignee">{flag.assignee}</span>
                      )}
                    </div>
                    <ul className="review-item-reasons">
                      {flag.reasons.map((reason) => (
                        <li key={reason}>{reason}</li>
                      ))}
                    </ul>
                    {flag.dependentTasks.length > 0 && (
                      <p className="review-item-dep">
                        Связанные задачи: {flag.dependentTasks.join("; ")}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
    </section>
  );
}
