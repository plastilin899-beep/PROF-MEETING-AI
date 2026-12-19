/**
 * R5.16: сверка результатов прогонов с эталонами (до-модельными).
 * Сопоставление стем-базированное: каждое слово ключевого слова усекается
 * до 5 символов (min 4) — устойчиво к формам глаголов («сверит»/«Сверить»).
 * Проверки: полнота, исполнители, сроки (deadline), флаг зависимости,
 * лишние задачи, дубликаты.
 * Запуск: npx tsx scripts/r516-verify.ts
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = join(dirname(fileURLToPath(import.meta.url)), "..", "docs", "llm-research", "r516-long");

interface ExpectedTask {
  id: string;
  keywords: string[];
  assignee: string | null;
  dueKeywords: string[];
}
interface Expected {
  expectedTasks: ExpectedTask[];
  expectedReviewFlags: Array<{ id: string; keywords: string[] }>;
}
interface ResultTask {
  title: string;
  assignee: string | null;
  deadline: string | null;
  description?: string | null;
}
interface ResultFlag {
  title: string;
  reasons: string[];
  dependentTasks?: string[];
}

const norm = (s: string): string =>
  s.toLowerCase().replace(/ё/g, "е").replace(/[^a-zа-я0-9\s]/gi, " ").replace(/\s+/g, " ").trim();

/** Стемы слов ключевого слова: каждое слово до 5 символов. */
const stems = (kw: string): string[] =>
  norm(kw).split(" ").map((w) => (w.length > 5 ? w.slice(0, 5) : w)).filter((w) => w.length >= 4);

const keywordHit = (hay: string, kw: string): boolean => {
  const st = stems(kw);
  return st.every((s) => hay.includes(s));
};

for (const slug of ["10k", "25k", "50k"]) {
  const expected: Expected = JSON.parse(readFileSync(join(BASE, `expected-${slug}.json`), "utf8"));
  const result = JSON.parse(readFileSync(join(BASE, `result-${slug}.json`), "utf8")) as {
    tasks: ResultTask[];
    reviewFlags?: ResultFlag[];
  };
  const tasks = result.tasks;
  const used = new Set<number>();
  const rows: Array<{
    id: string;
    status: "ok" | "variant" | "lost";
    assignee: string;
    deadline: string;
  }> = [];

  for (const exp of expected.expectedTasks) {
    let foundAt = -1;
    let variantAt = -1;
    for (let i = 0; i < tasks.length; i += 1) {
      if (used.has(i)) continue;
      const hay = norm(`${tasks[i].title} ${tasks[i].description ?? ""}`);
      const kwHit = exp.keywords.some((kw) => keywordHit(hay, kw));
      if (!kwHit) continue;
      if (exp.assignee === null) {
        // Эталон: исполнитель не назван. Совпадение с группой — вариант, не потеря.
        if (tasks[i].assignee === null) {
          foundAt = i;
          break;
        }
        if (variantAt < 0) variantAt = i;
      } else {
        const assignee = tasks[i].assignee;
        if (assignee !== null && exp.assignee !== null && norm(assignee) === norm(exp.assignee)) {
          foundAt = i;
          break;
        }
      }
    }
    const at = foundAt >= 0 ? foundAt : variantAt;
    if (at >= 0) {
      used.add(at);
      const dl = tasks[at].deadline ?? "";
      const dlOk =
        exp.dueKeywords.length === 0
          ? true
          : exp.dueKeywords.some((kw) => norm(dl).includes(norm(kw)));
      rows.push({
        id: exp.id,
        status: foundAt >= 0 ? "ok" : "variant",
        assignee: tasks[at].assignee ?? "—",
        deadline: dlOk ? dl || "—" : `ПРОМАХ (${dl || "пусто"})`,
      });
    } else {
      rows.push({ id: exp.id, status: "lost", assignee: "—", deadline: "—" });
    }
  }

  const ok = rows.filter((r) => r.status === "ok").length;
  const variants = rows.filter((r) => r.status === "variant").length;
  const lost = rows.filter((r) => r.status === "lost").length;
  const extra = tasks
    .map((t, i) => ({ t, i }))
    .filter(({ i }) => !used.has(i))
    .map(({ t, i }) => `#${i} «${t.title}» (${t.assignee ?? "—"})`);
  const titleCounts = new Map<string, number>();
  for (const t of tasks) {
    const k = norm(t.title);
    titleCounts.set(k, (titleCounts.get(k) ?? 0) + 1);
  }
  const dupes = [...titleCounts.entries()].filter(([, c]) => c > 1);

  const dlMisses = rows.filter((r) => r.deadline.startsWith("ПРОМАХ")).length;
  let flagDetail = "нет флага";
  for (const expFlag of expected.expectedReviewFlags) {
    const flagged = (result.reviewFlags ?? []).find((f) =>
      expFlag.keywords.some((kw) => keywordHit(norm(f.title), kw)),
    );
    if (flagged) {
      const dep2 = expected.expectedTasks.find((t) => t.id.endsWith("dep2"));
      const depLinked = (flagged.dependentTasks ?? []).some((d) =>
        dep2 ? keywordHit(norm(d), dep2.keywords[0]) : false,
      );
      flagDetail = `есть (причин: ${flagged.reasons.length}, связь с условной задачей: ${depLinked ? "да" : "нет"})`;
    }
  }

  console.log(`\n=== ${slug} ===`);
  for (const r of rows) {
    const mark = r.status === "ok" ? "✓" : r.status === "variant" ? "◐ вариант" : "✗ ПОТЕРЯНА";
    console.log(` ${mark} ${r.id} | исполнитель: ${r.assignee} | срок: ${r.deadline}`);
  }
  console.log(` полнота: ${ok}/${rows.length} + ${variants} вариант(а) | потери: ${lost}`);
  console.log(` флаг зависимости: ${flagDetail}`);
  console.log(` лишние/галлюцинации: ${extra.length === 0 ? "нет" : extra.join("; ")}`);
  console.log(` дубликаты: ${dupes.length === 0 ? "нет" : dupes.map(([k, c]) => `${k}×${c}`).join("; ")}`);
  console.log(` сроки — промахи: ${dlMisses}`);
}
