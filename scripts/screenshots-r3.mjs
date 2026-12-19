// R3: скриншоты обновлённого интерфейса + видеозапись анимации кнопки (Motion V2).
// Запуск: node scripts/screenshots-r3.mjs  (сервер на 127.0.0.1:3100, ответ /api/summarize подменяется)
import { chromium } from "file:///Users/user/.npm/_npx/d6c95a2c1e52845a/node_modules/playwright/index.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = "/Users/user/Projects/PROF-MEETING-AI";
const OUT = path.join(ROOT, "docs", "screenshots-r3");
const VIDEO_DIR = path.join(OUT, "video");
const BASE = "http://127.0.0.1:3100";
mkdirSync(OUT, { recursive: true });
mkdirSync(VIDEO_DIR, { recursive: true });

const TEXT =
  "Совещание отдела разработки, 10:00.\nРелиз первой версии — в пятницу.\nАня, подготовь макет главной до среды.\nДмитрий сказал: подключу боевую базу с понедельника.";

const RESULT = {
  summary:
    "Команда согласовала релиз первой версии в пятницу. Аня готовит макет главной до среды, Дмитрий подключает боевую базу с понедельника.",
  tasks: [
    { title: "Подготовить макет главной", assignee: "Аня", deadline: "среда" },
    { title: "Подключить боевую базу данных", assignee: "Дмитрий", deadline: "понедельник" },
  ],
};

const VIEWPORTS = [
  ["Desktop-1440", { width: 1440, height: 900 }],
  ["Mobile-390", { width: 390, height: 844 }],
];

let failures = 0;
const check = (ok, name, note = "") => {
  if (!ok) failures += 1;
  console.log(ok ? "PASS" : "FAIL", name, note);
};

function routeHang(route) {
  // Держим запрос открытым: видно утопленное состояние кнопки и loading-панель
  return new Promise(() => {});
}

function routeResult(route) {
  route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(RESULT) });
}

const browser = await chromium.launch();

for (const [name, viewport] of VIEWPORTS) {
  // 01 Старт
  let page = await browser.newPage({ viewport });
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.screenshot({ path: path.join(OUT, `01-start-${name}.png`), fullPage: true });
  await page.close();

  // 02 Загрузка: утопленная кнопка + компактная панель обработки
  page = await browser.newPage({ viewport });
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.fill("#meeting-text", TEXT);
  await page.route("**/api/summarize", routeHang);
  await page.click(".btn-primary");
  await page.waitForSelector(".loading-panel");
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(OUT, `02-loading-${name}.png`), fullPage: true });

  // Проверка утопленного состояния во время анализа
  const down = await page.evaluate(() => {
    const btn = document.querySelector(".btn-primary");
    const cs = getComputedStyle(btn);
    return { transform: cs.transform, shadow: cs.boxShadow };
  });
  const isDown = down.transform.includes("0.972") && down.shadow.includes("inset");
  check(isDown, `button:pressed-while-loading:${name}`, down.transform);

  // 03 Результат: кнопка вернулась в обычное состояние
  await page.unroute("**/api/summarize");
  await page.route("**/api/summarize", routeResult);
  await page.click(".btn-primary");
  await page.getByText("Резюме встречи").waitFor();
  await page.waitForTimeout(1000);
  const up = await page.evaluate(() => {
    const btn = document.querySelector(".btn-primary");
    const cs = getComputedStyle(btn);
    return { transform: cs.transform, shadow: cs.boxShadow };
  });
  check(!up.transform.includes("0.972"), `button:released-after-done:${name}`, up.transform);
  await page.screenshot({ path: path.join(OUT, `03-result-${name}.png`), fullPage: true });
  await page.close();
}

// Видеозапись анимации кнопки: клик → утопление (loading) → возврат после результата
const videoPage = await browser.newPage({
  viewport: { width: 1280, height: 800 },
  recordVideo: { dir: VIDEO_DIR, size: { width: 1280, height: 800 } },
});
await videoPage.goto(BASE, { waitUntil: "networkidle" });
await videoPage.fill("#meeting-text", TEXT);
await videoPage.waitForTimeout(600);
await videoPage.route("**/api/summarize", routeHang);
await videoPage.click(".btn-primary"); // нажатие: погружение + оранжевый ободок
await videoPage.waitForSelector(".loading-panel");
await videoPage.waitForTimeout(2500); // утопленное состояние во время анализа
await videoPage.unroute("**/api/summarize");
await videoPage.route("**/api/summarize", routeResult);
await videoPage.click(".btn-primary"); // повтор → результат → возврат кнопки
await videoPage.getByText("Резюме встречи").waitFor();
await videoPage.waitForTimeout(2500); // плавный возврат в обычное состояние
await videoPage.close();
const saved = await videoPage.video()?.path();
console.log("VIDEO", saved);

await browser.close();
writeFileSync(
  path.join(OUT, "manifest.json"),
  JSON.stringify({ date: "2026-12-18", base: BASE, note: "R3: Motion V2 кнопка + компактный loading" }, null, 2),
);
process.exit(failures > 0 ? 1 : 0);
