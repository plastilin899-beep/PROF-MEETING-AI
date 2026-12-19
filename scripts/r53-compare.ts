/**
 * R5.3: воспроизводимость двух полных прогонов 38 сценариев (run1 = r52-results/R52,
 * run2 = r53-results/R53). Сравнение по каждому поручению, исполнителю, сроку,
 * условию и зависимости: для каждого эталонного поручения берутся сматченные
 * задачи обоих прогонов и сравниваются поля.
 *
 * Запуск: npx tsx scripts/r53-compare.ts
 */
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

import { FIXTURES, FIXTURES_K, FIXTURES_L, type MeetingExpect } from "./ab-fixtures";
import { evaluateMeeting, type RecordAlike } from "./ab-evaluate";

const ROOT = path.resolve(__dirname, "..");
// По умолчанию — пара R5.3 (run1 = r52-results/R52, run2 = r53-results/R53);
// для R5.4: --run1=r54-glm53-run1 --run2=r54-glm53-run2 (каталоги в r53-results).
const opt = (name: string): string | null => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : null;
};
const RUN1 = opt("run1")
  ? path.join(ROOT, "docs", "llm-research", "r53-results", opt("run1") as string)
  : path.join(ROOT, "docs", "llm-research", "r52-results", "R52");
const RUN2 = opt("run2")
  ? path.join(ROOT, "docs", "llm-research", "r53-results", opt("run2") as string)
  : path.join(ROOT, "docs", "llm-research", "r53-results", "R53");

function normStr(s: string | null | undefined): string | null {
  if (s === null || s === undefined) return null;
  return s
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^a-zа-я0-9]+/gi, " ")
    .trim();
}

type Rec = RecordAlike & { costRub: number; latencyMs: number; attempts: number };

function loadRec(dir: string, id: string): Rec | null {
  const file = path.join(dir, `${id}.json`);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as Rec;
}

const allFixtures: MeetingExpect[] = FIXTURES.concat(FIXTURES_K, FIXTURES_L);

type EntityDiff = {
  id: string;
  meeting: string;
  field: string;
  run1: string;
  run2: string;
};

const diffs: EntityDiff[] = [];

// Защита от побочного прогона: печать начинается с заголовка сравнения,
// любые строки «--- Вариант ---» до него — признак случайного импорта-исполнения.

let meetingsTotal = 0;
let meetingsTaskCountEqual = 0;
let meetingsCoverageEqual = 0;
let entitiesBoth = 0;
let entitiesBothAndStrictEqual = 0;
let entitiesCoverageDiff = 0;
let assigneeComparable = 0;
let assigneeEqual = 0;
let deadlineComparable = 0;
let deadlineEqual = 0;
let reqGroupsComparable = 0;
let reqGroupsEqual = 0;
let depGroupsComparable = 0;
let depGroupsEqual = 0;

function actualOf(rec: Rec, ti: number | undefined) {
  if (ti === undefined || !rec.result) return { assignee: null, deadline: null, text: "" };
  const t = rec.result.tasks[ti];
  if (!t) return { assignee: null, deadline: null, text: "" };
  return {
    assignee: t.assignee ?? null,
    deadline: t.deadline ?? null,
    text: `${t.title} ${t.description} ${t.requirements.join(" ")}`.toLowerCase().replace(/ё/g, "е"),
  };
}

for (const exp of allFixtures) {
  const r1 = loadRec(RUN1, exp.n);
  const r2 = loadRec(RUN2, exp.n);
  if (!r1 || !r2 || !r1.ok || !r2.ok) {
    console.log(`№${exp.n}: прогон отсутствует или неуспешен (run1=${!!r1}, run2=${!!r2})`);
    continue;
  }
  meetingsTotal += 1;
  const v1 = evaluateMeeting(exp, r1);
  const v2 = evaluateMeeting(exp, r2);
  const c1 = r1.result?.tasks.length ?? 0;
  const c2 = r2.result?.tasks.length ?? 0;
  if (c1 === c2) meetingsTaskCountEqual += 1;

  // Покрытие сущностей: matched в run1 vs run2
  const matched = (v: ReturnType<typeof evaluateMeeting>) =>
    v.taskVerdicts.filter((tv) => tv.status === "matched" || tv.status === "merged-ok");
  const ids1 = new Set(matched(v1).map((tv) => tv.id));
  const ids2 = new Set(matched(v2).map((tv) => tv.id));
  let coverageDiffHere = false;
  for (const id of new Set([...ids1, ...ids2])) {
    if (ids1.has(id) && ids2.has(id)) continue;
    coverageDiffHere = true;
    entitiesCoverageDiff += 1;
    diffs.push({
      id,
      meeting: exp.n,
      field: "сущность",
      run1: ids1.has(id) ? "найдена" : "ОТСУТСТВУЕТ",
      run2: ids2.has(id) ? "найдена" : "ОТСУТСТВУЕТ",
    });
  }
  if (!coverageDiffHere) meetingsCoverageEqual += 1;

  const tv1 = matched(v1);
  const tv2 = matched(v2);
  for (const a of tv1) {
    const b = tv2.find((x) => x.id === a.id);
    if (!b) continue;
    entitiesBoth += 1;
    const ra = actualOf(r1, a.matchedTaskIndex);
    const rb = actualOf(r2, b.matchedTaskIndex);

    let strictEqual = true;
    if (normStr(ra.assignee) !== normStr(rb.assignee)) {
      strictEqual = false;
      diffs.push({ id: a.id, meeting: exp.n, field: "исполнитель", run1: ra.assignee ?? "—", run2: rb.assignee ?? "—" });
    }
    if (ra.assignee !== null || rb.assignee !== null) {
      assigneeComparable += 1;
      if (normStr(ra.assignee) === normStr(rb.assignee)) assigneeEqual += 1;
    }
    if (normStr(ra.deadline) !== normStr(rb.deadline)) {
      strictEqual = false;
      diffs.push({ id: a.id, meeting: exp.n, field: "срок", run1: ra.deadline ?? "—", run2: rb.deadline ?? "—" });
    }
    if (ra.deadline !== null || rb.deadline !== null) {
      deadlineComparable += 1;
      if (normStr(ra.deadline) === normStr(rb.deadline)) deadlineEqual += 1;
    }

    // Условия и зависимости: сверка исхода (пройдено/нет) по каждому И-набору
    const e = exp.tasks.find((t) => t.id === a.id);
    if (e) {
      const outcome = (groups: string[][][] | undefined, text: string) =>
        (groups ?? []).map((r) => r.every((alts) => alts.some((k) => text.includes(k.toLowerCase().replace(/ё/g, "е")))));
      const reqs1 = outcome(e.reqs ?? [], ra.text);
      const reqs2 = outcome(e.reqs ?? [], rb.text);
      reqGroupsComparable += reqs1.length;
      reqGroupsEqual += reqs1.filter((x, i) => x === reqs2[i]).length;
      const deps1 = outcome(e.deps ?? [], ra.text);
      const deps2 = outcome(e.deps ?? [], rb.text);
      depGroupsComparable += deps1.length;
      depGroupsEqual += deps1.filter((x, i) => x === deps2[i]).length;
      if (JSON.stringify(reqs1) !== JSON.stringify(reqs2) || JSON.stringify(deps1) !== JSON.stringify(deps2)) {
        strictEqual = false;
        diffs.push({
          id: a.id,
          meeting: exp.n,
          field: "условия/зависимости",
          run1: `reqs=[${reqs1.map((x) => (x ? "+" : "-")).join("")}] deps=[${deps1.map((x) => (x ? "+" : "-")).join("")}]`,
          run2: `reqs=[${reqs2.map((x) => (x ? "+" : "-")).join("")}] deps=[${deps2.map((x) => (x ? "+" : "-")).join("")}]`,
        });
      }
    }
    if (strictEqual) entitiesBothAndStrictEqual += 1;
  }
}

console.log(`=== Воспроизводимость run1 (${path.basename(RUN1)}) vs run2 (${path.basename(RUN2)}), 38 сценариев ===\n`);
console.log(`Встреч сравнено: ${meetingsTotal}`);
console.log(`Число задач встрече совпало: ${meetingsTaskCountEqual}/${meetingsTotal} (${((100 * meetingsTaskCountEqual) / meetingsTotal).toFixed(1)}%)`);
console.log(`Набор найденных сущностей совпал: ${meetingsCoverageEqual}/${meetingsTotal} (${((100 * meetingsCoverageEqual) / meetingsTotal).toFixed(1)}%)`);
console.log(`Расхождения покрытия сущностей: ${entitiesCoverageDiff}`);
console.log(`Сущности найдены в обоих прогонах: ${entitiesBoth}`);
console.log(`  — строго идентичные (исполнитель + срок + исходы условий/зависимостей): ${entitiesBothAndStrictEqual} (${((100 * entitiesBothAndStrictEqual) / Math.max(1, entitiesBoth)).toFixed(1)}%)`);
console.log(`Исполнитель сравним (непуст хотя бы в одном): ${assigneeComparable}, совпало строкой: ${assigneeEqual} (${((100 * assigneeEqual) / Math.max(1, assigneeComparable)).toFixed(1)}%)`);
console.log(`Срок сравним (непуст хотя бы в одном): ${deadlineComparable}, совпало строкой: ${deadlineEqual} (${((100 * deadlineEqual) / Math.max(1, deadlineComparable)).toFixed(1)}%)`);
console.log(`Группы условий сравнимы: ${reqGroupsComparable}, одинаковый исход: ${reqGroupsEqual} (${((100 * reqGroupsEqual) / Math.max(1, reqGroupsComparable)).toFixed(1)}%)`);
console.log(`Группы зависимостей сравнимы: ${depGroupsComparable}, одинаковый исход: ${depGroupsEqual} (${((100 * depGroupsEqual) / Math.max(1, depGroupsComparable)).toFixed(1)}%)`);

console.log(`\n=== Постатейные расхождения (${diffs.length}) ===`);
for (const d of diffs) {
  console.log(`  №${d.meeting} ${d.id} [${d.field}]: run1 «${d.run1}» → run2 «${d.run2}»`);
}

// Стоимость/латентность прогонов
const ids = allFixtures.map((f) => f.n);
let c1s = 0;
let c2s = 0;
const lat1: number[] = [];
const lat2: number[] = [];
for (const id of ids) {
  const a = loadRec(RUN1, id);
  const b = loadRec(RUN2, id);
  if (a?.ok) {
    c1s += a.costRub;
    lat1.push(a.latencyMs);
  }
  if (b?.ok) {
    c2s += b.costRub;
    lat2.push(b.latencyMs);
  }
}
const med = (xs: number[]) => {
  const s = [...xs].sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const p95 = (xs: number[]) => {
  const s = [...xs].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.round(0.95 * s.length) - 1)];
};
console.log(`\nСтоимость: run1 ${c1s.toFixed(4)}₽, run2 ${c2s.toFixed(4)}₽`);
console.log(
  `Латентность: run1 медиана ${(med(lat1) / 1000).toFixed(1)}с p95 ${(p95(lat1) / 1000).toFixed(1)}с | run2 медиана ${(med(lat2) / 1000).toFixed(1)}с p95 ${(p95(lat2) / 1000).toFixed(1)}с`,
);
