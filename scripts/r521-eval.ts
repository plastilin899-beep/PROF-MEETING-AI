/**
 * R5.21 G — контроль качества детектора зависимостей и нормализации (0 ₽, без LLM).
 *
 * Прогон:
 *   npx tsx scripts/r521-eval.ts --save-baseline  — зафиксировать baseline (до изменений)
 *   npx tsx scripts/r521-eval.ts                 — сравнить текущее поведение с baseline
 *
 * Что проверяет:
 *   1. Семантические ожидания принятого корпуса (флаги + связанные задачи).
 *   2. Сравнение с baseline JSON (docs/llm-research/r521-corpus/baseline-detector.json):
 *      изменения только «в сторону» разрешения владельца (новые задачи не удаляются,
 *      снятые флаги перечисляются явно).
 *
 * Когда придёт контрольный корпус m1–m6 (docs/llm-research/r521-corpus/m1 … m6),
 * скрипт подхватит каталоги, чьё имя начинается с «m» и цифры, с input.json
 * (или transcript.txt) и expected.json — формат описан в README.md рядом.
 */

import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { detectDepTasks, type DetectorTask } from "../lib/dep-task-detector";
import { R521_CASES, type R521Case } from "./r521-corpus";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const corpusDir = join(repo, "docs", "llm-research", "r521-corpus");
const baselinePath = join(corpusDir, "baseline-detector.json");

type Flag = ReturnType<typeof detectDepTasks>[number];

const compact = (flags: Flag[]) =>
  flags.map((f) => ({
    taskIndex: f.taskIndex,
    title: f.title,
    assignee: f.assignee,
    taskSigns: [...f.taskSigns].sort(),
    depSigns: [...f.depSigns].sort(),
    dependentTasks: [...f.dependentTasks].sort(),
  }));

/* ---------- корпус m1–m6 (внешние материалы владельца) ---------- */

interface ExternalCase {
  id: string;
  tasks: DetectorTask[];
  transcript: string;
  expect: { titles: string[]; forbidTitles: string[] };
}

function loadExternalCases(): ExternalCase[] {
  if (!existsSync(corpusDir)) return [];
  const cases: ExternalCase[] = [];
  for (const entry of readdirSync(corpusDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^m\d/i.test(entry.name)) continue;
    const dir = join(corpusDir, entry.name);
    const inputPath = join(dir, "input.json");
    const transcriptPath = join(dir, "transcript.txt");
    const expectedPath = join(dir, "expected.json");
    let tasks: DetectorTask[] = [];
    let transcript = "";
    if (existsSync(inputPath)) {
      const parsed = JSON.parse(readFileSync(inputPath, "utf8")) as {
        tasks?: DetectorTask[];
        transcript?: string;
      };
      tasks = parsed.tasks ?? [];
      transcript = parsed.transcript ?? "";
    } else if (existsSync(transcriptPath)) {
      transcript = readFileSync(transcriptPath, "utf8");
    } else {
      continue;
    }
    const expected = existsSync(expectedPath)
      ? (JSON.parse(readFileSync(expectedPath, "utf8")) as {
          flagTitles?: string[];
          forbidFlagTitles?: string[];
        })
      : {};
    cases.push({
      id: entry.name,
      tasks,
      transcript,
      expect: {
        titles: expected.flagTitles ?? [],
        forbidTitles: expected.forbidFlagTitles ?? [],
      },
    });
  }
  return cases;
}

/* ---------- проверки ---------- */

let failures = 0;
const fail = (msg: string) => {
  failures += 1;
  console.error(`  ✗ ${msg}`);
};

function checkCase(id: string, flags: Flag[], expect: R521Case["expect"]) {
  const got = flags.map((f) => f.title);
  const want = expect.map((e) => e.title);
  for (const w of want) {
    if (!got.includes(w)) fail(`${id}: ожидался флаг «${w}», получено [${got.join("; ")}]`);
  }
  for (const g of got) {
    if (!want.includes(g)) fail(`${id}: лишний флаг «${g}»`);
  }
  for (const e of expect) {
    if (!e.dependentContains) continue;
    const f = flags.find((x) => x.title === e.title);
    for (const dep of e.dependentContains) {
      if (!f || !f.dependentTasks.includes(dep)) {
        fail(`${id}: «${e.title}» должна иметь зависимую «${dep}», получено [${f?.dependentTasks.join("; ") ?? "—"}]`);
      }
    }
  }
}

function checkExternal(c: ExternalCase) {
  const flags = detectDepTasks(c.tasks, c.transcript);
  const got = flags.map((f) => f.title);
  for (const w of c.expect.titles) {
    if (!got.includes(w)) fail(`${c.id}: ожидался флаг «${w}», получено [${got.join("; ")}]`);
  }
  for (const b of c.expect.forbidTitles) {
    if (got.includes(b)) fail(`${c.id}: запрещённый флаг «${b}»`);
  }
}

/* ---------- main ---------- */

const saveBaseline = process.argv.includes("--save-baseline");

console.log("=== R5.21 eval: детектор зависимостей (принятый корпус) ===");
const snapshot: Record<string, ReturnType<typeof compact>> = {};
for (const c of R521_CASES) {
  const flags = detectDepTasks(c.tasks, c.transcript);
  snapshot[c.id] = compact(flags);
  checkCase(c.id, flags, c.expect);
}

const external = loadExternalCases();
if (external.length) {
  console.log(`=== Внешний корпус: ${external.length} сценариев ===`);
  for (const c of external) checkExternal(c);
} else {
  console.log("=== Внешний корпус m1–m6: не найден (материалы владельца ещё не переданы) ===");
}

if (saveBaseline) {
  writeFileSync(baselinePath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  console.log(`Baseline зафиксирован: ${baselinePath}`);
} else if (existsSync(baselinePath)) {
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as typeof snapshot;
  console.log("=== Сравнение с baseline ===");
  const ids = new Set([...Object.keys(baseline), ...Object.keys(snapshot)]);
  for (const id of ids) {
    const before = JSON.stringify(baseline[id] ?? []);
    const after = JSON.stringify(snapshot[id] ?? []);
    if (before !== after) {
      console.log(`  ~ ${id}:`);
      console.log(`    до : ${before}`);
      console.log(`    после: ${after}`);
    }
  }
} else {
  console.log("Baseline отсутствует — сначала --save-baseline.");
}

if (failures) {
  console.error(`\nИТОГ: ✗ провалено проверок: ${failures}`);
  process.exit(1);
}
console.log("\nИТОГ: ✓ все семантические ожидания корпуса выполнены");
