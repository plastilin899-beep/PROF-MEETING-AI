import type { MeetingResult } from "./schemas";

/** Текст для буфера обмена: резюме и задачи, включая пустой список задач. */
export function formatResultForCopy(result: MeetingResult): string {
  const lines: string[] = ["Резюме встречи", result.summary, "", "Задачи"];

  if (result.tasks.length === 0) {
    lines.push("На встрече не обсуждали задачи.");
    return lines.join("\n");
  }

  result.tasks.forEach((task, index) => {
    const details = [
      task.assignee ? `ответственный: ${task.assignee}` : null,
      task.deadline ? `срок: ${task.deadline}` : null,
    ].filter(Boolean);
    const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
    lines.push(`${index + 1}. ${task.title}${suffix}`);
  });

  return lines.join("\n");
}

/** Число с пробелами между разрядами: 10 000. */
export function formatCount(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}
