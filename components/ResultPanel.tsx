"use client";

import { useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";

import { formatResultForCopy } from "@/lib/format";
import type { MeetingResult } from "@/lib/schemas";

import { CheckIcon, CopyIcon } from "./Icons";

type CopyState = "idle" | "copied" | "error";

interface ResultPanelProps {
  result: MeetingResult;
  headingRef: RefObject<HTMLHeadingElement | null>;
}

export function ResultPanel({ result, headingRef }: ResultPanelProps) {
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setCopyState("idle");
    return () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
    };
  }, [result]);

  async function handleCopy() {
    if (resetTimer.current) clearTimeout(resetTimer.current);
    try {
      await navigator.clipboard.writeText(formatResultForCopy(result));
      setCopyState("copied");
      resetTimer.current = setTimeout(() => setCopyState("idle"), 2_200);
    } catch {
      setCopyState("error");
    }
  }

  const taskCount = result.tasks.length;
  const hasTasks = taskCount > 0;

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
            <p className="copy-note" role="status">
              Не удалось скопировать автоматически. Выделите текст резюме и
              задач вручную.
            </p>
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
                    <td data-label="Задача" className="task-title">
                      {task.title}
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
        </div>
      </div>
    </section>
  );
}
