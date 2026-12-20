"use client";

import { useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";

import { copyText } from "@/lib/clipboard";
import {
  actualizedDependentTitles,
  applyManualEdit,
  buildProtocolText,
  buildProtocolBlocks,
  collectParticipants,
  formatDeadline,
  missingFields,
  partitionTasks,
  unresolvedFlagReasons,
  type EditedField,
  type IndexedTask,
  type ManualEdits,
  type TaskFormPatch,
  type TaskManualEdit,
} from "@/lib/protocol";
import {
  buildAssignPatch,
  buildEditPatch,
  canSubmitAssign,
  canSubmitEdit,
  isIsoDate,
  type AssignFormValues,
  type EditFormValues,
} from "@/lib/task-form";
import { buildMeetingDocx } from "@/lib/docx-writer";
import type { MeetingResult, MeetingTask } from "@/lib/schemas";

import {
  AlertIcon,
  CheckIcon,
  CopyIcon,
  CrossIcon,
  DownloadIcon,
} from "./Icons";

type CopyState = "idle" | "copied" | "error";

interface ResultPanelProps {
  result: MeetingResult;
  headingRef: RefObject<HTMLHeadingElement | null>;
}

interface TaskFormState {
  index: number;
  mode: "assign" | "edit";
}

const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** Скачивание через Blob: работает и на plain HTTP (приёмка через Tailscale). */
function downloadBlob(filename: string, data: BlobPart, type: string) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function ResultPanel({ result, headingRef }: ResultPanelProps) {
  const [edits, setEdits] = useState<ManualEdits>({});
  const [form, setForm] = useState<TaskFormState | null>(null);
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const [printRequested, setPrintRequested] = useState(false);
  const fallbackRef = useRef<HTMLTextAreaElement | null>(null);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { assigned, unassigned, excluded } = partitionTasks(result, edits);
  const participants = collectParticipants(result, edits);
  const protocolText = buildProtocolText(result, edits);

  const totalActive = assigned.length + unassigned.length;
  const allAssigned = unassigned.length === 0 && totalActive > 0;

  useEffect(() => {
    setCopyState("idle");
    return () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
    };
  }, [result]);

  // PDF через печать: форму закрываем заранее (handlePdf), здесь страница
  // уже отрисована без форм — печатаем актуальный вид.
  useEffect(() => {
    if (!printRequested) return;
    setPrintRequested(false);
    window.print();
  }, [printRequested]);

  // «Изменить» из блока «Требует проверки»: форма открывается у задачи —
  // доводим её в кадр (при reduced-motion браузер использует auto).
  useEffect(() => {
    if (!form) return;
    const target = document.querySelector(`[data-task-index="${form.index}"]`);
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target?.scrollIntoView({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
  }, [form]);

  function mergeEdit(index: number, patch: TaskManualEdit) {
    setEdits((current) => ({ ...current, [index]: { ...current[index], ...patch } }));
  }

  /** Слияние патча формы с правками задачи; пометки «уточнено» — актуальный дифф с исходником. */
  function saveForm(patch: TaskFormPatch) {
    if (!form) return;
    const { index } = form;
    const current = edits[index] ?? {};
    const next: TaskManualEdit = { ...current, ...patch };
    const original = result.tasks[index];
    const merged = applyManualEdit(original, next);
    const fields: EditedField[] = [];
    if (merged.title !== original.title) fields.push("title");
    if (merged.assignee !== original.assignee) fields.push("assignee");
    if (merged.deadline !== original.deadline) fields.push("deadline");
    if (merged.description !== original.description) fields.push("description");
    if (merged.requirements !== original.requirements) fields.push("requirements");
    next.editedFields = fields;
    setEdits((currentEdits) => ({ ...currentEdits, [index]: next }));
    setForm(null);
  }

  async function handleCopy() {
    if (resetTimer.current) clearTimeout(resetTimer.current);
    const outcome = await copyText(buildProtocolText(result, edits));
    // «Скопировано» — только при фактическом успехе; иначе резервное поле.
    if (outcome.ok) {
      setCopyState("copied");
      resetTimer.current = setTimeout(() => setCopyState("idle"), 2_200);
    } else {
      setCopyState("error");
      requestAnimationFrame(() => {
        fallbackRef.current?.focus();
        fallbackRef.current?.select();
      });
    }
  }

  function handleDocx() {
    const bytes = buildMeetingDocx(buildProtocolBlocks(result, edits));
    downloadBlob("meeting-protocol.docx", bytes as BlobPart, DOCX_MIME);
  }

  function handlePdf() {
    setForm(null);
    setPrintRequested(true);
  }

  // Счётчик у заголовка — активные задачи протокола, исключённые не считаются.
  const taskCount = totalActive;
  const hasTasks = taskCount > 0;
  const openFlags = (result.reviewFlags ?? []).flatMap((flag) => {
    const edit = edits[flag.taskIndex];
    if (edit?.confirmed || edit?.excluded) return [];
    const task = applyManualEdit(result.tasks[flag.taskIndex], edit);
    return [
      {
        ...flag,
        title: task.title,
        assignee: task.assignee,
        reasons: unresolvedFlagReasons(flag, task, edit),
        dependentTasks: actualizedDependentTitles(result, edits, flag.dependentTasks),
      },
    ];
  });

  function taskBadge(entry: { flagged: boolean; edit?: TaskManualEdit }) {
    if (!entry.flagged || entry.edit?.confirmed) return null;
    return (
      <span className="task-flag-badge">
        <AlertIcon className="icon icon--sm" aria-hidden="true" />
        проверить
      </span>
    );
  }

  /** Статус «распределена» — задача получила исполнителя вручную (R5.22). */
  function distributedBadge(entry: IndexedTask) {
    const manuallyAssigned =
      entry.task.assignee !== null && entry.edit?.editedFields?.includes("assignee") === true;
    if (!manuallyAssigned) return null;
    return (
      <span className="task-status-badge">
        <CheckIcon className="icon icon--sm" aria-hidden="true" />
        распределена
      </span>
    );
  }

  function editedBadge(edit: TaskManualEdit | undefined, field: EditedField) {
    if (!edit?.editedFields?.includes(field)) return null;
    return <span className="task-edited-badge">уточнено</span>;
  }

  return (
    <section className="result-panel" aria-label="Итоги встречи">
      <div className="result-grid">
        <div className="summary-block">
          <h2 id="summary-heading" className="panel-title" tabIndex={-1} ref={headingRef}>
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
              {totalActive > 0 && (
                <span
                  className={`assign-counter${allAssigned ? " is-done" : ""}`}
                  role="status"
                >
                  {allAssigned
                    ? "Все задачи распределены"
                    : `Распределено ${assigned.length} из ${totalActive}`}
                </span>
              )}
            </div>
          </div>

          {hasTasks ? (
            <>
              {assigned.length > 0 && (
                <table className="tasks-table" aria-labelledby="tasks-heading">
                  <thead>
                    <tr>
                      <th scope="col">Задача</th>
                      <th scope="col">Ответственный</th>
                      <th scope="col">Срок</th>
                      <th scope="col">
                        <span className="sr-only">Действия</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {assigned.map((entry) =>
                      form?.index === entry.index && form.mode === "edit" ? (
                        <tr key={`edit-${entry.index}`} className="task-edit-row">
                          <td colSpan={4}>
                            <TaskForm
                              original={result.tasks[entry.index]}
                              current={entry.task}
                              participants={participants}
                              mode="edit"
                              onCancel={() => setForm(null)}
                              onSave={saveForm}
                            />
                          </td>
                        </tr>
                      ) : (
                        <tr
                          key={`${entry.task.title}-${entry.index}`}
                          data-task-index={entry.index}
                          style={{ "--row-index": entry.index } as CSSProperties}
                        >
                          <td data-label="Задача" className="task-cell">
                            <span className="task-title-row">
                              <span className="task-title">{entry.task.title}</span>
                              {distributedBadge(entry)}
                              {taskBadge(entry)}
                              {editedBadge(entry.edit, "title")}
                            </span>
                            {entry.task.description && (
                              <span className="task-desc">
                                {entry.task.description}
                                {editedBadge(entry.edit, "description")}
                              </span>
                            )}
                            {entry.task.requirements.length > 0 && (
                              <>
                                <ul className="task-reqs">
                                  {entry.task.requirements.map((requirement, reqIndex) => (
                                    <li key={reqIndex}>{requirement}</li>
                                  ))}
                                </ul>
                                {editedBadge(entry.edit, "requirements")}
                              </>
                            )}
                          </td>
                          <td data-label="Ответственный" className="task-assignee">
                            {entry.task.assignee}
                            {editedBadge(entry.edit, "assignee")}
                          </td>
                          <td data-label="Срок" className="task-deadline">
                            {formatDeadline(entry.task.deadline ?? "")}
                            {editedBadge(entry.edit, "deadline")}
                          </td>
                          <td data-label="Действия" className="task-actions">
                            <button
                              type="button"
                              className="btn-ghost btn-ghost--small"
                              onClick={() => setForm({ index: entry.index, mode: "edit" })}
                            >
                              <span>Изменить</span>
                            </button>
                          </td>
                        </tr>
                      ),
                    )}
                  </tbody>
                </table>
              )}

              {unassigned.length > 0 && (
                <section className="assign-block" aria-labelledby="assign-heading">
                  <div className="assign-head">
                    <h3 id="assign-heading" className="assign-heading">
                      Требуют распределения
                    </h3>
                    <p className="assign-note">
                      Ответственный не назван на встрече — это не ошибка анализа.
                      Назначьте исполнителя или уточните формулировку задачи.
                    </p>
                  </div>
                  <ul className="assign-list">
                    {unassigned.map((entry) => (
                      <li
                        key={`assign-${entry.index}`}
                        className="assign-card"
                        data-task-index={entry.index}
                        style={{ "--row-index": entry.index } as CSSProperties}
                      >
                        {form?.index === entry.index ? (
                          <TaskForm
                            original={result.tasks[entry.index]}
                            current={entry.task}
                            participants={participants}
                            mode={form.mode}
                            onCancel={() => setForm(null)}
                            onSave={saveForm}
                          />
                        ) : (
                          <>
                            <div className="assign-card__head">
                              <span className="task-title-row">
                                <span className="task-title">{entry.task.title}</span>
                                {taskBadge(entry)}
                                {editedBadge(entry.edit, "title")}
                              </span>
                              {entry.task.description && (
                                <p className="task-desc">
                                  {entry.task.description}
                                  {editedBadge(entry.edit, "description")}
                                </p>
                              )}
                              {entry.task.requirements.length > 0 && (
                                <>
                                  <ul className="task-reqs">
                                    {entry.task.requirements.map((requirement, reqIndex) => (
                                      <li key={reqIndex}>{requirement}</li>
                                    ))}
                                  </ul>
                                  {editedBadge(entry.edit, "requirements")}
                                </>
                              )}
                            </div>
                            <p className="assign-card__gaps">
                              {missingFields(entry.task).join(" · ")}
                            </p>
                            {entry.task.deadline && (
                              <p className="assign-card__known">
                                Срок: {formatDeadline(entry.task.deadline)}
                                {editedBadge(entry.edit, "deadline")}
                              </p>
                            )}
                            <div className="assign-card__actions">
                              <button
                                type="button"
                                className="btn-ghost btn-ghost--small is-emphasis"
                                onClick={() => setForm({ index: entry.index, mode: "assign" })}
                              >
                                <span>Распределить задачу</span>
                              </button>
                              <button
                                type="button"
                                className="btn-ghost btn-ghost--small"
                                onClick={() => setForm({ index: entry.index, mode: "edit" })}
                              >
                                <span>Изменить</span>
                              </button>
                            </div>
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {openFlags.length > 0 && (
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
                        конкретным людям. Подтвердите, измените или исключите —
                        задачи сами не удаляются.
                      </p>
                    </div>
                  </div>
                  <ul className="review-list">
                    {openFlags.map((flag, flagIndex) => (
                      <li
                        key={`${flag.taskIndex}-${flag.title}`}
                        className="review-item"
                        style={{ "--row-index": flagIndex } as CSSProperties}
                      >
                        <div className="review-item-head">
                          <span className="review-item-title">{flag.title}</span>
                          {flag.assignee && (
                            <span className="review-item-assignee">{flag.assignee}</span>
                          )}
                        </div>
                        {flag.reasons.length > 0 ? (
                          <ul className="review-item-reasons">
                            {flag.reasons.map((reason) => (
                              <li key={reason}>{reason}</li>
                            ))}
                          </ul>
                        ) : (
                          <p className="review-item-resolved">
                            Причины о неясном исполнителе устранены ручным
                            уточнением — подтвердите или исключите задачу.
                          </p>
                        )}
                        {flag.dependentTasks.length > 0 && (
                          <p className="review-item-dep">
                            Связанные задачи: {flag.dependentTasks.join("; ")}
                          </p>
                        )}
                        <div className="review-actions">
                          <button
                            type="button"
                            className="btn-ghost btn-ghost--small"
                            onClick={() => mergeEdit(flag.taskIndex, { confirmed: true })}
                          >
                            <CheckIcon className="icon icon--sm" aria-hidden="true" />
                            <span>Подтвердить</span>
                          </button>
                          <button
                            type="button"
                            className="btn-ghost btn-ghost--small"
                            onClick={() => setForm({ index: flag.taskIndex, mode: "edit" })}
                          >
                            <span>Изменить</span>
                          </button>
                          <button
                            type="button"
                            className="btn-ghost btn-ghost--small is-danger"
                            onClick={() => mergeEdit(flag.taskIndex, { excluded: true })}
                          >
                            <CrossIcon className="icon icon--sm" aria-hidden="true" />
                            <span>Исключить</span>
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {excluded.length > 0 && (
                <div className="excluded-block" role="status">
                  <p className="excluded-note">
                    Исключено из протокола: {excluded.length}. Задачи не удаляются
                    до нового анализа — можно вернуть.
                  </p>
                  <ul className="excluded-list">
                    {excluded.map((entry) => (
                      <li key={`excluded-${entry.index}`}>
                        <span className="excluded-title">{entry.task.title}</span>
                        <button
                          type="button"
                          className="btn-ghost btn-ghost--small"
                          onClick={() => mergeEdit(entry.index, { excluded: false })}
                        >
                          <span>Вернуть</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          ) : (
            <div className="empty-tasks" role="status">
              <span className="empty-tasks__icon" aria-hidden="true">
                <CheckIcon className="icon" />
              </span>
              <div>
                <p className="empty-tasks__title">По итогам встречи новые задачи не назначены.</p>
                <p className="empty-tasks__text">
                  Конкретных поручений и сроков в тексте нет. Резюме встречи
                  сохранено выше.
                </p>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="result-actions">
        <button
          type="button"
          className={`btn-ghost${copyState === "copied" ? " is-copied" : ""}`}
          onClick={() => void handleCopy()}
        >
          {copyState === "copied" ? (
            <CheckIcon className="icon icon--sm" aria-hidden="true" />
          ) : (
            <CopyIcon className="icon icon--sm" aria-hidden="true" />
          )}
          <span>{copyState === "copied" ? "Скопировано" : "Скопировать итоги"}</span>
        </button>

        {hasTasks && (
          <button type="button" className="btn-ghost" onClick={handleDocx}>
            <DownloadIcon className="icon icon--sm" aria-hidden="true" />
            <span>Скачать DOCX</span>
          </button>
        )}

        <button type="button" className="btn-ghost" onClick={handlePdf}>
          <DownloadIcon className="icon icon--sm" aria-hidden="true" />
          <span>Сохранить PDF</span>
        </button>

        {copyState === "error" && (
          <div className="copy-fallback" role="status">
            <p className="copy-note">
              Автоматическое копирование недоступно — страница открыта по HTTP
              либо браузер запретил доступ к буферу. Текст ниже выделен,
              скопируйте вручную или сохраните файлом:
            </p>
            <textarea
              ref={fallbackRef}
              className="copy-fallback__text"
              readOnly
              rows={8}
              aria-label="Протокол встречи для ручного копирования"
              value={protocolText}
            />
            <div className="copy-fallback__actions">
              <button
                type="button"
                className="btn-ghost btn-ghost--small"
                onClick={() =>
                  downloadBlob(
                    "meeting-protocol.txt",
                    protocolText,
                    "text/plain;charset=utf-8",
                  )
                }
              >
                <DownloadIcon className="icon icon--sm" aria-hidden="true" />
                <span>Скачать TXT</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Печатная версия (PDF): тот же buildProtocolBlocks, что для буфера и DOCX,
          поэтому содержимое трёх экспортов совпадает. На экране скрыт. */}
      <ProtocolPrintView result={result} edits={edits} />
    </section>
  );
}

/**
 * Рабочий протокол для печати/PDF: резюме, задачи с ответственными и сроками,
 * оставшиеся уточнения и неразрешённые замечания. Без инструкций веб-интерфейса.
 */
function ProtocolPrintView({ result, edits }: { result: MeetingResult; edits: ManualEdits }) {
  const blocks = buildProtocolBlocks(result, edits);
  return (
    <div className="protocol-print">
      <h1 className="protocol-print__doc-title">Протокол встречи</h1>
      {blocks.map((block, blockIndex) => {
        switch (block.kind) {
          case "heading":
            return (
              <h2 key={blockIndex} className="protocol-print__heading">
                {block.text}
              </h2>
            );
          case "paragraph":
            return (
              <p key={blockIndex} className="protocol-print__text">
                {block.text}
              </p>
            );
          case "task": {
            const details = [
              block.assignee ? `Ответственный: ${block.assignee}` : null,
              block.deadline ? `Срок: ${formatDeadline(block.deadline)}` : null,
            ].filter(Boolean);
            return (
              <div key={blockIndex} className="protocol-print__task">
                <p className="protocol-print__task-title">
                  {block.number}. {block.title}
                </p>
                {block.description && (
                  <p className="protocol-print__text">{block.description}</p>
                )}
                {block.requirements.length > 0 && (
                  <ul className="protocol-print__reqs">
                    {block.requirements.map((requirement, reqIndex) => (
                      <li key={reqIndex}>Условие: {requirement}</li>
                    ))}
                  </ul>
                )}
                {details.length > 0 && (
                  <p className="protocol-print__details">{details.join(" · ")}</p>
                )}
              </div>
            );
          }
          case "note":
            return (
              <p key={blockIndex} className="protocol-print__note">
                {block.text}
              </p>
            );
          case "flag":
            return (
              <div key={blockIndex} className="protocol-print__flag">
                <p>
                  • {block.title}
                  {block.assignee && ` (исполнитель: ${block.assignee})`} — возможно,
                  это условие или договорённость, а не поручение.
                </p>
                <ul className="protocol-print__reasons">
                  {block.reasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
                {block.dependentTasks.length > 0 && (
                  <p className="protocol-print__text">
                    Затрагивает задачи: {block.dependentTasks.join("; ")}.
                  </p>
                )}
              </div>
            );
          default:
            return null;
        }
      })}
    </div>
  );
}

/**
 * Формы задачи (R5.22): два независимых сценария.
 *  - «assign» — распределение: название, обязательный ответственный, срок.
 *    Единственное место, где появляется исполнитель.
 *  - «edit» — содержание: название, описание, условия, формулировка срока,
 *    дата срока. Поля исполнителя нет, поэтому правка не меняет статус
 *    распределения и не назначает исполнителя.
 * Предзаполнение — от актуальной задачи (с прошлыми правками), патч — дифф с
 * исходником модели, поэтому повторное открытие не теряет данные, а отмена
 * не изменяет результат.
 */
function TaskForm({
  original,
  current,
  participants,
  mode,
  onSave,
  onCancel,
}: {
  original: MeetingTask;
  current: MeetingTask;
  participants: string[];
  mode: "assign" | "edit";
  onSave: (patch: TaskFormPatch) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(current.title);
  const [assignee, setAssignee] = useState(current.assignee ?? "");
  const [description, setDescription] = useState(current.description);
  const [requirements, setRequirements] = useState(current.requirements.join("\n"));
  const [formulation, setFormulation] = useState(
    current.deadline && !isIsoDate(current.deadline) ? current.deadline : "",
  );
  const [deadline, setDeadline] = useState(
    current.deadline && isIsoDate(current.deadline) ? current.deadline : "",
  );
  const [touched, setTouched] = useState({ deadline: false, formulation: false });

  const deadlineTouched = touched.deadline;
  const assignValues: AssignFormValues = { title, assignee, deadline, deadlineTouched };
  const editValues: EditFormValues = {
    title,
    description,
    requirements,
    formulation,
    deadline,
    deadlineTouched,
    formulationTouched: touched.formulation,
  };

  const patch =
    mode === "assign"
      ? buildAssignPatch(original, assignValues)
      : buildEditPatch(original, editValues);
  const hasPatch = Object.keys(patch).length > 0;
  const canSubmit =
    mode === "assign" ? canSubmitAssign(assignValues) : canSubmitEdit(editValues, hasPatch);

  return (
    <form
      className="task-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSubmit) onSave(patch);
      }}
    >
      <label className="task-form__field">
        <span className="task-form__label">Название</span>
        <input
          type="text"
          className="task-form__input"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          required
        />
      </label>

      {mode === "assign" ? (
        <div className="task-form__field">
          <label className="task-form__label" htmlFor="task-form-assignee">
            Ответственный — обязательно
          </label>
          <input
            id="task-form-assignee"
            type="text"
            className="task-form__input"
            value={assignee}
            onChange={(event) => setAssignee(event.target.value)}
            placeholder="Имя или роль"
            aria-required="true"
          />
          {participants.length > 0 && (
            <div className="task-form__chips" aria-label="Участники из результатов встречи">
              {participants.map((name) => (
                <button
                  key={name}
                  type="button"
                  className="task-form__chip"
                  onClick={() => setAssignee(name)}
                >
                  {name}
                </button>
              ))}
            </div>
          )}
          {!canSubmit && (
            <p className="task-form__hint">Чтобы назначить задачу, укажите ответственного.</p>
          )}
        </div>
      ) : (
        <>
          <label className="task-form__field">
            <span className="task-form__label">Описание</span>
            <textarea
              className="task-form__input task-form__input--area"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="Что именно сделать — из текста встречи"
              rows={3}
            />
          </label>

          <label className="task-form__field">
            <span className="task-form__label">Условия</span>
            <textarea
              className="task-form__input task-form__input--area"
              value={requirements}
              onChange={(event) => setRequirements(event.target.value)}
              placeholder="Одно условие в строке"
              rows={3}
            />
            <p className="task-form__hint">Каждая строка — отдельное условие выполнения.</p>
          </label>
        </>
      )}

      <div className="task-form__field">
        {mode === "edit" && (
          <label className="task-form__label" htmlFor="task-form-formulation">
            Формулировка срока
          </label>
        )}
        {mode === "edit" && (
          <input
            id="task-form-formulation"
            type="text"
            className="task-form__input"
            value={formulation}
            onChange={(event) => {
              setFormulation(event.target.value);
              setTouched((currentTouched) => ({ ...currentTouched, formulation: true }));
            }}
            placeholder="Как назван на встрече: «до четверга»"
          />
        )}
        <label
          className="task-form__label"
          htmlFor="task-form-deadline"
        >
          Срок{mode === "edit" ? " — дата" : ""}
        </label>
        <input
          id="task-form-deadline"
          type="date"
          className="task-form__input task-form__input--date"
          value={deadline}
          onChange={(event) => {
            setDeadline(event.target.value);
            setTouched((currentTouched) => ({ ...currentTouched, deadline: true }));
          }}
        />
        {!isIsoDate(current.deadline) && current.deadline && (
          <p className="task-form__hint">
            На встрече срок назван текстом: «{current.deadline}». Он сохранится, если не
            ввести дату; дата имеет приоритет.
          </p>
        )}
        {mode === "assign" && !current.deadline && (
          <p className="task-form__hint">Срок необязателен, если не был назван на встрече.</p>
        )}
      </div>

      <div className="task-form__actions">
        <button
          type="submit"
          className="btn-ghost btn-ghost--small is-emphasis"
          disabled={!canSubmit}
        >
          <span>{mode === "assign" ? "Назначить задачу" : "Сохранить"}</span>
        </button>
        <button type="button" className="btn-ghost btn-ghost--small" onClick={onCancel}>
          <span>Отмена</span>
        </button>
      </div>
    </form>
  );
}
