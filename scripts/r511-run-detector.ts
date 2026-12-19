/**
 * R5.11 — прогон детектора «зависимость → задача» на 38 замороженных записях A.
 * Бесплатно, без LLM. Задачи не изменяются и не удаляются — только флаги.
 * Метрики: флаги на L8/L9/L10 (истинные), ложные флаги на остальных 35 (цель — 0).
 */
import { readFileSync, existsSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { FIXTURES, FIXTURES_K, FIXTURES_L } from "./ab-fixtures";
import { detectDepTasks, type DetectorTask } from "../lib/dep-task-detector";

const ROOT = "docs/llm-research";
const ALL = [...FIXTURES, ...FIXTURES_K, ...FIXTURES_L];
const CORPUS_FILES = [
  join(ROOT, "CORPUS.md"), join(ROOT, "CORPUS-K.md"), join(ROOT, "CORPUS-L.md"),
];

type Task = { title?: string; description?: string; requirements?: string[]; assignee?: string | null };

function loadAFinal(): Map<string, Task[]> {
  const byN = new Map<string, Task[]>();
  const put = (n: string, tasks: Task[] | null | undefined): void => {
    if (tasks && !byN.has(n)) byN.set(n, tasks);
  };
  const r56dir = join(ROOT, "r56-results/R56A");
  for (const f of readdirSync(r56dir).filter((x) => /^(\d+|[HKL]\d+)\.json$/.test(x))) {
    const rec = JSON.parse(readFileSync(join(r56dir, f), "utf8")) as { n?: string; result?: { tasks?: Task[] } };
    if (rec.result) put(rec.n ?? f.replace(".json", ""), rec.result.tasks);
  }
  const abA = "ab-results/A";
  for (const f of existsSync(abA) ? readdirSync(abA).filter((x) => /^(\d+|[HKL]\d+)\.json$/.test(x)) : []) {
    const rec = JSON.parse(readFileSync(join(abA, f), "utf8")) as { n?: string; ok?: boolean; result?: { tasks?: Task[] } };
    if (rec.ok !== false && rec.result) put(rec.n ?? f.replace(".json", ""), rec.result.tasks);
  }
  const fillDir = join(ROOT, "r58-results/a-fill");
  for (const f of readdirSync(fillDir).filter((x) => /^([HKL]\d+)\.json$/.test(x))) {
    const rec = JSON.parse(readFileSync(join(fillDir, f), "utf8")) as { n?: string; ok?: boolean; result?: { tasks?: Task[] } };
    if (rec.ok && rec.result) put(rec.n ?? f.replace(".json", ""), rec.result.tasks);
  }
  return byN;
}

/** Транскрипты корпуса: блок «## Встреча N — …» до следующего «## ». */
function loadTranscripts(): Map<string, string> {
  const map = new Map<string, string>();
  for (const file of CORPUS_FILES) {
    const raw = readFileSync(file, "utf8");
    const re = /^## (?:Встреча (\d+)|([HKL]\d+)) — .*$([\s\S]*?)(?=^## |\*\*Ожидание|$)/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      const n = m[1] ?? m[2];
      map.set(n, (map.get(n) ?? "") + m[3]);
    }
  }
  return map;
}

const a = loadAFinal();
const transcripts = loadTranscripts();
const results: Record<string, unknown> = {};
let tp = 0, fp = 0, flaggedMeetings = 0;

for (const exp of ALL) {
  const tasks = a.get(exp.n);
  const transcript = transcripts.get(exp.n) ?? "";
  if (!tasks) {
    console.log(`${exp.n}: нет записи A`);
    continue;
  }
  const flags = detectDepTasks(tasks as DetectorTask[], transcript);
  results[exp.n] = { tasks: tasks.length, flags };
  if (flags.length) {
    flaggedMeetings++;
    const isKnown = ["L8", "L9", "L10"].includes(exp.n);
    if (isKnown) tp += flags.length; else fp += flags.length;
    for (const f of flags) {
      console.log(`${exp.n}: флаг «${f.title}» (${f.assignee ?? "null"}) — ${f.taskSigns.join("; ")} | ${f.depSigns.join("; ")} | потребители: ${f.dependentTasks.join(", ")}`);
    }
  }
}

console.log(`\n=== Метрики R5.11 ===`);
console.log(`Встреч с флагами: ${flaggedMeetings} из 38`);
console.log(`Истинные флаги (L8/L9/L10): ${tp}/3`);
console.log(`Ложные флаги на 35 корректных встречах: ${fp} (цель 0)`);

mkdirSync(join(ROOT, "r59-results"), { recursive: true });
writeFileSync(join(ROOT, "r59-results/r511-detector.json"), JSON.stringify({ results, tp, fp, flaggedMeetings }, null, 2));
console.log(`Сохранено: ${ROOT}/r59-results/r511-detector.json`);
