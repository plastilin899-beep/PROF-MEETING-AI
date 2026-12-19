/**
 * R5.10 — детали машинных вердиктов по спорным встречам: почему категория сработала.
 * Бесплатно, без LLM.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURES, FIXTURES_K, FIXTURES_L, normalizeForMatch } from "./ab-fixtures";
import { evaluateMeeting, type MeetingVerdict } from "./ab-evaluate";

const ROOT = "docs/llm-research";
const ALL = [...FIXTURES, ...FIXTURES_K, ...FIXTURES_L];
const A_DIRS = [join(ROOT, "r56-results/R56A"), join(ROOT, "r58-results/a-fill")];
const FOCUS = new Set(["K4", "K6", "K7", "L3", "L8", "L9", "L10"]);

function loadA(n: string): RecordAlikeLight | null {
  for (const dir of A_DIRS) {
    try {
      return JSON.parse(readFileSync(join(dir, `${n}.json`), "utf8"));
    } catch { /* next */ }
  }
  return null;
}
interface RecordAlikeLight { result?: { summary?: string; tasks?: unknown[] } }

type TaskLight = { assignee?: string | null; title?: string; description?: string; deadline?: string | null; requirements?: string[] };

for (const exp of ALL) {
  if (!FOCUS.has(exp.n)) continue;
  const a = loadA(exp.n);
  const tasks = (a?.result?.tasks ?? []) as TaskLight[];
  const v: MeetingVerdict = evaluateMeeting(exp, {
    ok: true, attempts: 1, latencyMs: 0, promptTokens: 0, completionTokens: 0,
    costRub: 0, finishReasons: [], result: { summary: a?.result?.summary ?? "", tasks: tasks as never },
  });
  console.log(`\n===== ${exp.n} =====`);
  for (const tv of v.taskVerdicts ?? []) {
    console.log(`  эталон[${tv.id}] ${tv.status} → задача#${tv.matchedTaskIndex ?? "—"}${tv.missedReqs.length ? ` missedReqs: ${JSON.stringify(tv.missedReqs)}` : ""}`);
  }
  for (const [k, val] of Object.entries(v as unknown as Record<string, unknown>)) {
    if (Array.isArray(val) && val.length && k !== "taskVerdicts") console.log(`  ${k}: ${JSON.stringify(val).slice(0, 400)}`);
  }
  console.log(`  --- задачи A (полный текст) ---`);
  tasks.forEach((t, i) => {
    console.log(`  [${i}] ${t.assignee ?? "null"} «${t.title}» dl=${t.deadline ?? "—"}`);
    for (const r of t.requirements ?? []) console.log(`      req: ${r}`);
    if (t.description) console.log(`      desc: ${t.description.slice(0, 200)}`);
  });
  console.log(`  summary A: ${(a?.result?.summary ?? "").slice(0, 300)}`);
  void normalizeForMatch;
}
