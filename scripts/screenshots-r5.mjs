// R5.12: скриншоты финального продукта — блок «Требует проверки» (Desktop/Mobile).
// Запуск: node scripts/screenshots-r5.mjs  (сервер на 127.0.0.1:3100, ответ /api/summarize подменяется — 0 ₽)
import { chromium } from "file:///Users/user/.npm/_npx/d6c95a2c1e52845a/node_modules/playwright/index.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = "/Users/user/Projects/PROF-MEETING-AI";
const OUT = path.join(ROOT, "docs", "screenshots-r5");
const BASE = "http://localhost:3100";
mkdirSync(OUT, { recursive: true });

const TEXT =
  "Синк по переезду CRM, 11:00.\nСтарую базу клиентов обещали выгрузить до конца недели.\nМария проверит целостность справочников после выгрузки базы.\nБорис обновит документацию по экспорту до пятницы.";

// reviewFlags сгенерированы реальным прогоном детектора (scripts/r512-flag-fixture.ts).
const RESULT = {
  summary:
    "Команда переезжает со старой CRM: базу клиентов обещали выгрузить до конца недели, Мария проверит справочники после выгрузки, Борис обновит документацию по экспорту до пятницы.",
  tasks: [
    {
      title: "Выгрузить базу клиентов из старой CRM",
      description: "Базу обещали выгрузить до конца недели — от неё зависит сверка.",
      requirements: ["Полный список клиентов с историей покупок"],
      assignee: null,
      deadline: null,
    },
    {
      title: "Проверить целостность данных клиентов",
      description: "Мария проверит целостность справочников после выгрузки базы.",
      requirements: [],
      assignee: "Мария",
      deadline: null,
    },
    {
      title: "Обновить документацию по экспорту",
      description: "Актуализировать раздел про формат выгрузки в клиентской базе знаний.",
      requirements: [],
      assignee: "Борис",
      deadline: "до пятницы",
    },
  ],
  reviewFlags: [
    {
      taskIndex: 0,
      title: "Выгрузить базу клиентов из старой CRM",
      assignee: null,
      reasons: [
        "Исполнитель не назван",
        "Похоже на обещание без конкретного исполнителя («обещали»)",
        "Другие задачи ссылаются на неё как на условие",
        "В тексте встречи об этом сказано без указания исполнителя",
      ],
      dependentTasks: ["Проверить целостность данных клиентов"],
    },
  ],
};

const CLEAN = { ...RESULT, reviewFlags: [] };

const VIEWPORTS = [
  ["Desktop-1440", { width: 1440, height: 900 }],
  ["Mobile-390", { width: 390, height: 844 }],
];

let failures = 0;
const check = (ok, name, note = "") => {
  if (!ok) failures += 1;
  console.log(ok ? "PASS" : "FAIL", name, note);
};

const routeResult = (route) =>
  route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(RESULT) });
const routeClean = (route) =>
  route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(CLEAN) });

const browser = await chromium.launch();

// --- Результат с блоком «Требует проверки», Desktop и Mobile ---
for (const [name, viewport] of VIEWPORTS) {
  const page = await browser.newPage({ viewport });
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(OUT, `01-start-${name}.png`), fullPage: true });

  await page.fill("#meeting-text", TEXT);
  await page.route("**/api/summarize", routeResult);
  await page.click(".btn-primary");
  await page.getByText("Резюме встречи").waitFor();
  await page.getByText("Требует проверки").waitFor();
  await page.waitForTimeout(1000);

  const block = await page.evaluate(() => {
    const el = document.querySelector(".review-block");
    if (!el) return null;
    const items = [...document.querySelectorAll(".review-item")];
    return {
      heading: el.querySelector(".review-heading")?.textContent ?? null,
      reasons: [...el.querySelectorAll(".review-item-reasons li")].map((li) => li.textContent),
      dep: el.querySelector(".review-item-dep")?.textContent ?? null,
      itemAnimations: items.map((i) => getComputedStyle(i).animationName),
      itemDelays: items.map((i) => getComputedStyle(i).animationDelay),
      badgeColor: getComputedStyle(el.querySelector(".review-badge")).color,
    };
  });

  check(block !== null, `${name}:review-block-rendered`);
  check(block?.heading === "Требует проверки", `${name}:review-heading`, block?.heading ?? "no block");
  check(
    (block?.reasons.length ?? 0) === 4,
    `${name}:review-reasons`,
    String(block?.reasons.length),
  );
  check(
    (block?.dep ?? "").includes("Проверить целостность данных клиентов"),
    `${name}:review-dependent-tasks`,
    block?.dep ?? "none",
  );
  check(
    (block?.itemAnimations[0] ?? "").includes("row-in") &&
      (block?.itemDelays[0] ?? "").includes("0.11"),
    `${name}:motion-v2-stagger`,
    `${block?.itemAnimations.join(",")} / ${block?.itemDelays.join(",")}`,
  );

  await page.screenshot({ path: path.join(OUT, `03-result-review-${name}.png`), fullPage: true });
  if (name.startsWith("Desktop")) {
    await page.locator(".review-block").screenshot({
      path: path.join(OUT, "05-review-block-Desktop.png"),
    });
  }
  await page.close();
}

// --- Чистый результат: блок не рендерится ---
{
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.fill("#meeting-text", "Аня подготовит макет до среды. Борис проверит форму.");
  await page.route("**/api/summarize", routeClean);
  await page.click(".btn-primary");
  await page.getByText("Резюме встречи").waitFor();
  await page.waitForTimeout(600);
  const hasBlock = await page.locator(".review-block").count();
  check(hasBlock === 0, "clean-result:no-review-block", `count=${hasBlock}`);
  await page.screenshot({ path: path.join(OUT, "04-result-clean-Desktop.png"), fullPage: true });
  await page.close();
}

await browser.close();
writeFileSync(
  path.join(OUT, "manifest.json"),
  JSON.stringify(
    {
      date: "2026-12-19",
      base: BASE,
      note: "R5.12: блок «Требует проверки» (детектор «зависимость → задача»), Desktop/Mobile, clean-состояние",
      reviewFlagsSource: "scripts/r512-flag-fixture.ts (реальный прогон детектора)",
    },
    null,
    2,
  ),
);
console.log(failures === 0 ? "ALL PASS" : `FAILURES: ${failures}`);
process.exit(failures > 0 ? 1 : 0);
