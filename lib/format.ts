import type { MeetingResult, ReviewFlag } from "./schemas";

/** Общая сборка строк задач: название, описание, условия, ответственный, срок. */
function taskLines(
  result: MeetingResult,
  renderTask: (index: number, task: MeetingResult["tasks"][number]) => string[],
): string[] {
  const lines: string[] = ["Резюме встречи", result.summary, "", "Задачи"];

  if (result.tasks.length === 0) {
    lines.push("По итогам встречи новые задачи не назначены.");
    return lines;
  }

  result.tasks.forEach((task, index) => lines.push(...renderTask(index + 1, task)));
  return lines;
}

/** Строки блока «Требует проверки»: помеченные задачи с причинами (простой текст). */
function reviewLines(flags: ReviewFlag[]): string[] {
  if (flags.length === 0) return [];
  const lines = ["", "Требует проверки"];
  for (const flag of flags) {
    const who = flag.assignee ? ` (исполнитель: ${flag.assignee})` : "";
    lines.push(
      `- ${flag.title}${who} — возможно, это условие или договорённость, а не поручение.`,
    );
    for (const reason of flag.reasons) lines.push(`   · ${reason}`);
    if (flag.dependentTasks.length > 0) {
      lines.push(`   · Связанные задачи: ${flag.dependentTasks.join("; ")}`);
    }
  }
  return lines;
}

/** Markdown-блок «Требует проверки»: вложенный список с причинами. */
function reviewMarkdown(flags: ReviewFlag[]): string {
  const lines = ["## Требует проверки"];
  for (const flag of flags) {
    const who = flag.assignee ? ` (исполнитель: ${flag.assignee})` : "";
    lines.push(`- **${flag.title}**${who} — возможно, это условие или договорённость, а не поручение.`);
    for (const reason of flag.reasons) lines.push(`  - ${reason}`);
    if (flag.dependentTasks.length > 0) {
      lines.push(`  - Связанные задачи: ${flag.dependentTasks.join("; ")}`);
    }
  }
  return lines.join("\n");
}

/** Простой текст для буфера обмена: резюме, задачи и пометки на проверку. */
export function formatResultForCopy(result: MeetingResult): string {
  const tasks = taskLines(result, (index, task) => {
    const lines = [`${index}. ${task.title}`];
    if (task.description) lines.push(`   ${task.description}`);
    for (const requirement of task.requirements) lines.push(`   Условие: ${requirement}`);
    const details = [
      task.assignee ? `ответственный: ${task.assignee}` : null,
      task.deadline ? `срок: ${task.deadline}` : null,
    ].filter(Boolean);
    if (details.length > 0) lines.push(`   ${details.join(", ")}`);
    return lines;
  });

  return [
    ...tasks,
    ...reviewLines(result.reviewFlags ?? []),
  ].join("\n");
}

/** Markdown для скачивания: структура сохраняется (список, вложенные пункты). */
export function formatResultForMarkdown(result: MeetingResult): string {
  const header = `Резюме встречи\n${result.summary}`;

  const blocks = result.tasks.map((task, index) => {
    const lines = [`### ${index + 1}. ${task.title}`];
    if (task.description) lines.push(task.description);
    for (const requirement of task.requirements) lines.push(`- Условие: ${requirement}`);
    const details = [
      task.assignee ? `Ответственный: ${task.assignee}` : null,
      task.deadline ? `Срок: ${task.deadline}` : null,
    ].filter(Boolean);
    if (details.length > 0) lines.push(details.join(" · "));
    return lines.join("\n");
  });

  if (result.tasks.length === 0) {
    const empty = `${header}\n\nЗадачи\n\nПо итогам встречи новые задачи не назначены.`;
    return result.reviewFlags?.length
      ? `${empty}\n\n${reviewMarkdown(result.reviewFlags)}`
      : empty;
  }

  const base = [header, "Задачи", ...blocks].join("\n\n");
  return result.reviewFlags?.length
    ? `${base}\n\n${reviewMarkdown(result.reviewFlags)}`
    : base;
}

/** Число с пробелами между разрядами: 10 000. */
export function formatCount(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}
