// Скриншоты интерфейса r2 (загрузка файлов, «Очистить») + интерактивные проверки.
// Запуск: node scripts/screenshots-r2.mjs  (сервер должен работать на 127.0.0.1:3100)
// Ответ /api/summarize подменяется через page.route — платных вызовов нет.
import { chromium } from "file:///Users/user/.npm/_npx/d6c95a2c1e52845a/node_modules/playwright/index.mjs";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = "/Users/user/Projects/PROF-MEETING-AI";
const OUT = path.join(ROOT, "docs", "screenshots-r2");
const BASE = "http://127.0.0.1:3100";
const DOCX = path.join(ROOT, "tests", "fixtures", "sample.docx");
const DOCX_B64 = readFileSync(DOCX).toString("base64");
mkdirSync(OUT, { recursive: true });

const VIEWPORTS = [
  ["Desktop-1440", { width: 1440, height: 900 }],
  ["Mobile-390", { width: 390, height: 844 }],
];

const TEXT = [
  "Совещание отдела разработки, 10:00.",
  "Релиз первой версии — в пятницу.",
  "Аня, подготовь макет главной до среды.",
  "Дмитрий сказал: подключу боевую базу с понедельника.",
].join("\n");

const RESULT = {
  summary:
    "Команда согласовала релиз первой версии в пятницу. Аня готовит макет главной до среды, Дмитрий подключает боевую базу с понедельника.",
  tasks: [
    { title: "Подготовить макет главной", assignee: "Аня", deadline: "среда" },
    { title: "Подключить боевую базу данных", assignee: "Дмитрий", deadline: "понедельник" },
  ],
};

const results = [];
const pass = (name, note = "") => {
  results.push({ name, status: "PASS", note });
  console.log("PASS", name, note);
};
const fail = (name, note = "") => {
  results.push({ name, status: "FAIL", note });
  console.log("FAIL", name, note);
};

function routeVariant(variant) {
  return async (route) => {
    if (variant === "hang") {
      await new Promise(() => {}); // держим запрос открытым до закрытия страницы
      return;
    }
    if (variant === "error") {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "MODEL_UNAVAILABLE",
            message: "Провайдер недоступен, попробуйте ещё раз через минуту.",
            retryable: true,
          },
        }),
      });
      return;
    }
    if (variant === "empty") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          summary: "Статусная встреча: команда обсудила ход работ, новые поручения не появились.",
          tasks: [],
        }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(RESULT) });
  };
}

async function newPage(browser, viewport) {
  const page = await browser.newPage({ viewport });
  await page.goto(BASE, { waitUntil: "networkidle" });
  return page;
}

async function checkOverflow(page, label) {
  const delta = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  if (delta > 1) fail(`overflow:${label}`, `scrollWidth - clientWidth = ${delta}`);
  else pass(`overflow:${label}`);
}

async function runViewport(vpName, viewport) {
  const browser = await chromium.launch();

  // 01 Старт
  let page = await newPage(browser, viewport);
  await page.screenshot({ path: path.join(OUT, `01-start-${vpName}.png`), fullPage: true });
  await checkOverflow(page, `01/${vpName}`);
  await page.close();

  // 02 Файл загружен
  page = await newPage(browser, viewport);
  await page.setInputFiles("input[type=file]", DOCX);
  await page.waitForSelector("#meeting-message.field-alert");
  await page.waitForTimeout(400); // даём alert-in анимации завершиться до снимка
  await page.screenshot({ path: path.join(OUT, `02-file-loaded-${vpName}.png`), fullPage: true });
  await checkOverflow(page, `02/${vpName}`);
  await page.close();

  // 03 Активная drop-зона
  page = await newPage(browser, viewport);
  await page.evaluate((b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(
      new File([bytes], "sample.docx", {
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
    );
    document
      .querySelector(".composer__dropzone")
      .dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, DOCX_B64);
  await page.waitForSelector(".drop-overlay", { state: "visible" });
  await page.screenshot({ path: path.join(OUT, `03-drop-overlay-${vpName}.png`), fullPage: true });
  await checkOverflow(page, `03/${vpName}`);
  await page.close();

  // 04 Загрузка (запрос висит)
  page = await newPage(browser, viewport);
  await page.fill("#meeting-text", TEXT);
  await page.route("**/api/summarize", routeVariant("hang"));
  await page.click(".btn-primary");
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(OUT, `04-loading-${vpName}.png`), fullPage: true });
  await checkOverflow(page, `04/${vpName}`);
  await page.close();

  // 05 Результат
  page = await newPage(browser, viewport);
  await page.fill("#meeting-text", TEXT);
  await page.route("**/api/summarize", routeVariant("result"));
  await page.click(".btn-primary");
  await page.getByText("Резюме встречи").waitFor();
  await page.waitForTimeout(1000); // каскадная анимация строк таблицы (до ~530 мс)
  await page.screenshot({ path: path.join(OUT, `05-result-${vpName}.png`), fullPage: true });
  await checkOverflow(page, `05/${vpName}`);
  await page.close();

  // 06 Ошибка
  page = await newPage(browser, viewport);
  await page.fill("#meeting-text", TEXT);
  await page.route("**/api/summarize", routeVariant("error"));
  await page.click(".btn-primary");
  await page.waitForSelector(".field-alert");
  await page.screenshot({ path: path.join(OUT, `06-error-${vpName}.png`), fullPage: true });
  await checkOverflow(page, `06/${vpName}`);
  await page.close();

  // 07 Нет задач
  page = await newPage(browser, viewport);
  await page.fill("#meeting-text", TEXT);
  await page.route("**/api/summarize", routeVariant("empty"));
  await page.click(".btn-primary");
  await page.getByText("не обсуждали задачи").waitFor();
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(OUT, `07-empty-tasks-${vpName}.png`), fullPage: true });
  await checkOverflow(page, `07/${vpName}`);
  await page.close();

  await browser.close();
}

async function runChecks() {
  const browser = await chromium.launch();
  const viewport = { width: 1440, height: 900 };

  // 1. Загрузка DOCX: текст в редакторе + пометка о числе символов
  {
    const page = await newPage(browser, viewport);
    await page.setInputFiles("input[type=file]", DOCX);
    await page.waitForSelector("#meeting-message.field-alert");
    const value = await page.inputValue("#meeting-text");
    const notice = await page.textContent("#meeting-message");
    const ok = value.includes("Протокол встречи отдела разработки") && notice.includes("загружен") && notice.includes("символов");
    ok ? pass("docx:upload") : fail("docx:upload", `value=${value.length}ch notice=${notice}`);
    await page.close();
  }

  // 2. DOC: понятный отказ
  {
    writeFileSync("/tmp/r2-legacy.doc", "legacy binary");
    const page = await newPage(browser, viewport);
    await page.setInputFiles("input[type=file]", "/tmp/r2-legacy.doc");
    await page.waitForSelector(".field-alert");
    const msg = await page.textContent("#meeting-message");
    /DOC/.test(msg) ? pass("doc:rejected") : fail("doc:rejected", msg);
    await page.close();
  }

  // 3. PDF: отказ по формату
  {
    writeFileSync("/tmp/r2-deck.pdf", "%PDF-1.4 test");
    const page = await newPage(browser, viewport);
    await page.setInputFiles("input[type=file]", "/tmp/r2-deck.pdf");
    await page.waitForSelector(".field-alert");
    const msg = await page.textContent("#meeting-message");
    /TXT, MD или DOCX/.test(msg) ? pass("pdf:rejected") : fail("pdf:rejected", msg);
    await page.close();
  }

  // 4. Файл больше 2 МБ
  {
    writeFileSync("/tmp/r2-big.txt", "а".repeat(3 * 1024 * 1024));
    const page = await newPage(browser, viewport);
    await page.setInputFiles("input[type=file]", "/tmp/r2-big.txt");
    await page.waitForSelector(".field-alert");
    const msg = await page.textContent("#meeting-message");
    /больше .*МБ/.test(msg) ? pass("size:rejected") : fail("size:rejected", msg);
    await page.close();
  }

  // 5. Drag & drop: реальное событие drop с DOCX-файлом
  {
    const page = await newPage(browser, viewport);
    await page.evaluate((b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], "sample.docx"));
      document
        .querySelector(".composer__dropzone")
        .dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    }, DOCX_B64);
    await page.waitForSelector("#meeting-message.field-alert");
    const value = await page.inputValue("#meeting-text");
    value.includes("Протокол встречи отдела разработки")
      ? pass("dragdrop:docx")
      : fail("dragdrop:docx", `textarea=${value.length}ch`);
    await page.close();
  }

  // 6. «Очистить»: сброс текста, результата и статуса
  {
    const page = await newPage(browser, viewport);
    await page.fill("#meeting-text", TEXT);
    await page.route("**/api/summarize", routeVariant("result"));
    await page.click(".btn-primary");
    await page.getByText("Резюме встречи").waitFor();
    await page.getByText("Очистить", { exact: true }).click();
    const value = await page.inputValue("#meeting-text");
    const resultGone = (await page.getByText("Резюме встречи").count()) === 0;
    const clearGone = (await page.getByText("Очистить", { exact: true }).count()) === 0;
    const ok = value === "" && resultGone && clearGone;
    ok ? pass("clear:resets-all") : fail("clear:resets-all", `value=${value.length} result=${resultGone} btn=${clearGone}`);
    await page.close();
  }

  await browser.close();
}

const [, , mode] = process.argv;
if (mode !== "checks") {
  for (const [vpName, viewport] of VIEWPORTS) await runViewport(vpName, viewport);
}
await runChecks();

writeFileSync(path.join(OUT, "manifest.json"), JSON.stringify({ date: "2026-12-18", base: BASE, results }, null, 2));
const failed = results.filter((r) => r.status === "FAIL");
console.log(`\nИтого: ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length > 0 ? 1 : 0);
