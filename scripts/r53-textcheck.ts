/**
 * R5.3: программная проверка соответствия сроков и исполнителей исходному
 * тексту встречи БЕЗ дополнительной генерации. Работает по уже полученным
 * результатам прогонов (run1 = r52-results/R52, run2 = r53-results/R53).
 *
 * Три проверки на каждую задачу:
 *  1) исполнитель упомянут в исходном тексте (grounding);
 *  2) срок подтверждается текстом: хотя бы один содержательный токен срока
 *     встречается в тексте (дата, день недели, «завтра/вечер», слово ≥4 букв
 *     вне стоп-листа предлогов);
 *  3) подсказка потери срока: deadline пуст, но в description/requirements
 *     есть явные маркеры срока (дата, время, «до 25-го», «завтра в 16:00»).
 *
 * Ограничение (честно): проверка ловит негрундированные значения и следы
 * потерянных сроков, но НЕ ловит неверную атрибуцию (реальная дата из текста,
 * приписанная не тому поручению — случай K6-finance «до 25-го»).
 *
 * Запуск: npx tsx scripts/r53-textcheck.ts
 */
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");
const RUNS: Array<{ name: string; dir: string }> = [
  { name: "run1 (R5.2)", dir: path.join(ROOT, "docs", "llm-research", "r52-results", "R52") },
  { name: "run2 (R5.3)", dir: path.join(ROOT, "docs", "llm-research", "r53-results", "R53") },
];
const CORPUS_FILES = [
  path.join(ROOT, "docs", "llm-research", "CORPUS.md"),
  path.join(ROOT, "docs", "llm-research", "CORPUS-K.md"),
  path.join(ROOT, "docs", "llm-research", "CORPUS-L.md"),
];

type Meeting = { n: string; title: string; text: string };

function parseCorpus(paths: string[]): Meeting[] {
  const meetings: Meeting[] = [];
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
      meetings.push({ n, title: match[3].trim(), text: body.trim() });
    }
  }
  return meetings;
}

const corpus = parseCorpus(CORPUS_FILES);
const textOf = new Map(corpus.map((m) => [m.n, m.text]));

function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е");
}

const STOP = new Set([
  "после","до","как","при","для","тогда","этого","обеда","вечера","утра","дня",
  "только","ближе","примерно","около","не","и","в","на","по","за","к","с","со",
  "конца","началу","начале","в течение","первой","второй","половине","середине",
]);

/** Содержательные токены срока: слова ≥4 букв вне стоп-листа + все числовые группы. */
function deadlineTokens(deadline: string): string[] {
  const words = norm(deadline)
    .replace(/[^a-zа-я0-9\s]+/gi, " ")
    .split(/\s+/)
    .filter(Boolean);
  const content = words.filter((w) => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w));
  const digits = norm(deadline).match(/\d+(?:[-–]\d+)?/g) ?? [];
  return [...new Set([...digits, ...content])];
}

const DEADLINE_MARKERS: RegExp[] = [
  /\d{1,2}[:.]\d{2}/, // 16:00
  /(?:^|\s)(?:до|к)\s+\d{1,2}/, // до 25-го, к 18-му
  /\d{1,2}[-\s]*(?:январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр|октябр|ноябр|декабр)/,
  /(?:завтра|послезавтра|сегодня)/,
  /(?:понедель|вторник|сред[ау]|четверг|пятниц|суббот|воскресен)/,
  /(?:до|к)\s+(?:обеда|обеду|вечера|вечеру|утра|конца)/,
];

type Flag = { meeting: string; task: string; check: string; detail: string };

for (const run of RUNS) {
  const flags: Flag[] = [];
  let tasksTotal = 0;
  const ids = corpus.map((m) => m.n);
  for (const id of ids) {
    const file = path.join(run.dir, `${id}.json`);
    if (!existsSync(file)) continue;
    const rec = JSON.parse(readFileSync(file, "utf8")) as {
      ok: boolean;
      result?: { tasks: Array<{ title: string; description: string; requirements: string[]; assignee: string | null; deadline: string | null }> };
    };
    if (!rec.ok || !rec.result) continue;
    const src = norm(textOf.get(id) ?? "");
    for (const t of rec.result.tasks) {
      tasksTotal += 1;
      const label = t.title;

      // 1) исполнитель
      if (t.assignee) {
        const words = norm(t.assignee).split(/\s+/).filter((w) => w.length >= 3);
        const missing = words.filter((w) => !src.includes(w));
        if (missing.length > 0) {
          flags.push({ meeting: id, task: label, check: "исполнитель", detail: `не найдено в тексте: ${missing.join(", ")}` });
        }
      }

      // 2) срок подтверждается текстом
      if (t.deadline) {
        const tokens = deadlineTokens(t.deadline);
        if (tokens.length > 0) {
          const hits = tokens.filter((w) => src.includes(w));
          if (hits.length === 0) {
            flags.push({ meeting: id, task: label, check: "срок", detail: `ни один токен срока не найден в тексте: [${tokens.join(", ")}] (deadline: «${t.deadline}»)` });
          }
        }
      }

      // 3) след потерянного срока
      if (!t.deadline) {
        const hay = norm(`${t.description} ${t.requirements.join(" ")}`);
        const marker = DEADLINE_MARKERS.find((re) => re.test(hay));
        if (marker) {
          flags.push({ meeting: id, task: label, check: "потеря срока?", detail: `deadline пуст, но в description/requirements есть маркер срока (${marker})` });
        }
      }
    }
  }
  console.log(`\n=== ${run.name}: задач ${tasksTotal}, флагов ${flags.length} ===`);
  for (const f of flags) {
    console.log(`  №${f.meeting} «${f.task}» [${f.check}] ${f.detail}`);
  }
}
