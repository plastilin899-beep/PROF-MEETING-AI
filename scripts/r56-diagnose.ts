/**
 * R5.6 диагностика флагов coverage (офлайн): для указанных встреч выводит
 * обязательства (kind/action/поля) и все флаги matchCoverage с указанием,
 * на какую задачу претендовало покрытие. Инструмент разбора FP/FN.
 *
 * Запуск: npx tsx scripts/r56-diagnose.ts --recs=r52-results/R52 10 2 K1
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";

import { FIXTURES, FIXTURES_K, FIXTURES_L, type MeetingExpect } from "./ab-fixtures";
import { evaluateMeeting, type RecordAlike } from "./ab-evaluate";
import type { Obligation } from "../lib/extract";
import { matchCoverage } from "../lib/coverage";
import { validateMeetingResult, type ValidationIssue } from "../lib/validate";
import type { MeetingResult } from "../lib/schemas";

const ROOT = path.resolve(import.meta.dirname, "..");
const CORPUS_FILES = [
  path.join(ROOT, "docs", "llm-research", "CORPUS.md"),
  path.join(ROOT, "docs", "llm-research", "CORPUS-K.md"),
  path.join(ROOT, "docs", "llm-research", "CORPUS-L.md"),
];

function parseCorpus(paths: string[]): Map<string, string> {
  const byN = new Map<string, string>();
  const re = /^## (?:Встреча (\d+)|([HKL]\d+)) — (.+)$/gm;
  for (const corpusPath of paths) {
    const raw = readFileSync(corpusPath, "utf8");
    let match: RegExpExecArray | null;
    while ((match = re.exec(raw)) !== null) {
      const n = match[1] ?? match[2];
      const start = match.index + match[0].length;
      const nextHeading = raw.indexOf("\n## ", start);
      let body = raw.slice(start, nextHeading === -1 ? raw.length : nextHeading);
      body = body.replace(/^[\s\S]*?Проверяет:[^\n]*\n/, "");
      const expectationIdx = body.indexOf("**Ожидание");
      if (expectationIdx !== -1) body = body.slice(0, expectationIdx);
      byN.set(n, body.trim());
    }
  }
  return byN;
}

function main() {
  const argv = process.argv.slice(2);
  const recsIdx = argv.findIndex((a) => a.startsWith("--recs="));
  const recsRel = recsIdx >= 0 ? argv[recsIdx].slice(7) : "r52-results/R52";
  const allIdx = argv.findIndex((a) => a.startsWith("--all-flags="));
  const allCode = allIdx >= 0 ? argv[allIdx].slice(12) : null;
  const nums = allCode
    ? readdirSync(path.join(ROOT, "docs", "llm-research", recsRel))
        .filter((f) => f.endsWith(".json"))
        .map((f) => f.replace(".json", ""))
        .sort()
    : argv.filter((_, i) => i !== recsIdx && i !== allIdx);
  const transcripts = parseCorpus(CORPUS_FILES);
  const fixtures = new Map<string, MeetingExpect>(
    [...FIXTURES, ...FIXTURES_K, ...FIXTURES_L].map((f) => [f.n, f]),
  );
  const recsDir = path.join(ROOT, "docs", "llm-research", recsRel);

  for (const n of nums) {
    const recPath = path.join(recsDir, `${n}.json`);
    const extPath = path.join(ROOT, "docs", "llm-research", "r56-results", "extracted", `${n}.json`);
    if (!existsSync(recPath) || !existsSync(extPath)) {
      console.log(`--- ${n}: записи не найдены`);
      continue;
    }
    const rec = JSON.parse(readFileSync(recPath, "utf8")) as Record<string, unknown>;
    const ext = JSON.parse(readFileSync(extPath, "utf8")) as { obligations: Obligation[] };
    const transcript = transcripts.get(n) ?? "";
    const fixture = fixtures.get(n);
    const result = rec.result as MeetingResult;
    const verdict = fixture
      ? evaluateMeeting(fixture, { finishReasons: [], ...rec } as unknown as RecordAlike)
      : null;
    const issues: ValidationIssue[] = validateMeetingResult(transcript, result).issues;
    const r = matchCoverage(ext.obligations, result, transcript, issues);
    if (allCode && !r.flags.some((f) => f.code === allCode)) continue;

    console.log(`\n=== ${n} (задач ${result.tasks.length}, обязательств ${ext.obligations.length}, dropped ${r.dropped.length})`);
    console.log(`GT: lostTasks ${verdict?.lostTasks ?? "?"}, hallucinated ${verdict?.hallucinated.length ?? "?"}, assigneeErr ${verdict?.assigneeErrors.length ?? "?"}, deadlineErr ${verdict?.deadlineErrors.length ?? "?"}, lostCond ${verdict?.lostConditions.length ?? "?"}`);

    for (const [i, t] of result.tasks.entries()) {
      console.log(`  T${i}: ${t.title.slice(0, 60)} | исп=${t.assignee ?? "-"} | срок=${t.deadline ?? "-"}`);
    }
    if (r.dropped.length > 0) {
      for (const d of r.dropped) console.log(`  DROPPED (цитата вне транскрипта): ${d.action.slice(0, 60)} | q: ${d.sourceQuote.slice(0, 60)}`);
    }
    for (const ob of ext.obligations) {
      console.log(`  O[${ob.id}] ${ob.kind}: ${ob.action.slice(0, 70)} | исп=${ob.assigneeMention ?? "-"} | срок=${ob.deadlineMention ?? "-"} | усл=${ob.condition ?? "-"}`);
    }
    for (const f of r.flags) {
      console.log(`  FLAG ${f.code}/${f.severity} (ob=${f.obligationId}, task=${f.taskIndex}): ${f.message.slice(0, 90)}`);
    }
  }
}

main();
