// R4: скриншоты новой структуры задач + пять состояний кнопки (Motion V2).
// Запуск: node scripts/screenshots-r4.mjs  (сервер на 127.0.0.1:3100, ответ /api/summarize подменяется)
import { chromium } from "file:///Users/user/.npm/_npx/d6c95a2c1e52845a/node_modules/playwright/index.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = "/Users/user/Projects/PROF-MEETING-AI";
const OUT = path.join(ROOT, "docs", "screenshots-r4");
const FRAMES = path.join(OUT, "frames");
const VIDEO_DIR = path.join(OUT, "video");
const BASE = "http://localhost:3100";
mkdirSync(OUT, { recursive: true });
mkdirSync(FRAMES, { recursive: true });
mkdirSync(VIDEO_DIR, { recursive: true });

const TEXT =
  "Совещание отдела разработки, 10:00.\nРелиз первой версии — в пятницу.\nАня, подготовь макет главной до среды. Используй новый шрифт и покажи три состояния кнопки.\nДмитрий сказал: подключу боевую базу с понедельника, перед этим проверю резервные копии.";

const RESULT = {
  summary:
    "Команда согласовала релиз первой версии в пятницу. Аня готовит макет главной до среды, Дмитрий подключает боевую базу с понедельника после проверки резервных копий.",
  tasks: [
    {
      title: "Подготовить макет главной",
      description: "Обновить главную страницу продукта по новому стилю.",
      requirements: ["Использовать новый шрифт", "Показать три состояния кнопки"],
      assignee: "Аня",
      deadline: "до среды",
    },
    {
      title: "Проверить резервные копии",
      description: "Убедиться, что свежие резервные копии баз доступны и восстанавливаются.",
      requirements: ["Проверка до подключения боевой базы"],
      assignee: "Дмитрий",
      deadline: "до понедельника",
    },
    {
      title: "Подключить боевую базу данных",
      description: "Переключить стенд на боевую базу после проверки копий.",
      requirements: [],
      assignee: "Дмитрий",
      deadline: "с понедельника",
    },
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

const routeHang = () => new Promise(() => {});
const routeResult = (route) =>
  route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(RESULT) });

const btnState = (page) =>
  page.evaluate(() => {
    const btn = document.querySelector(".btn-primary");
    const cs = getComputedStyle(btn);
    const spinner = btn.querySelector(".spinner");
    return {
      transform: cs.transform,
      shadow: cs.boxShadow,
      disabled: btn.disabled,
      loading: btn.dataset.loading === "true",
      spinnerColor: spinner ? getComputedStyle(spinner).color : null,
    };
  });

const browser = await chromium.launch();

// --- Кадры пяти состояний кнопки (desktop) ---
{
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(BASE, { waitUntil: "networkidle" });

  const clipBtn = async (file) => {
    const box = await page.locator(".btn-primary").boundingBox();
    await page.screenshot({
      path: path.join(FRAMES, file),
      fullPage: true,
      clip: { x: box.x - 40, y: box.y - 30, width: box.width + 80, height: box.height + 60 },
    });
  };

  // 1. EMPTY: поля пустые — кнопка неактивная, но аккуратная
  const empty = await btnState(page);
  check(empty.disabled && !empty.loading, "button:empty-disabled", `disabled=${empty.disabled}`);
  await clipBtn("1-empty.png");

  // 2. READY: текст введён — глубокий голубой с умеренным электроголубым свечением
  await page.fill("#meeting-text", TEXT);
  await page.waitForTimeout(300);
  const ready = await btnState(page);
  check(!ready.disabled, "button:ready-enabled");
  check(
    ready.shadow.includes("2, 151, 222") && ready.shadow.includes("0px 4px 0px"),
    "button:ready-glow",
    ready.shadow.slice(0, 90),
  );
  await clipBtn("2-ready.png");

  // 3. PRESS: выраженное утапливание — 4px вниз, внутренние тени, оранжевая полость
  await page.route("**/api/summarize", routeHang);
  const box = await page.locator(".btn-primary").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(220); // переход 70 мс + запас
  const pressed = await btnState(page);
  check(
    pressed.transform.includes("0.972") && pressed.transform.includes("4"),
    "button:press-sink",
    pressed.transform,
  );
  check(
    pressed.shadow.includes("inset") && pressed.shadow.includes("252, 115, 77"),
    "button:press-orange-cavity",
  );
  await clipBtn("3-pressed.png");
  await page.mouse.up(); // отпускаем → отправка → LOADING

  // 4. LOADING: кнопка вернулась вверх, оранжевого нет, мягкое неоново-голубое свечение
  await page.waitForSelector(".loading-panel");
  await page.waitForTimeout(400);
  const loading = await btnState(page);
  check(loading.loading && !loading.transform.includes("0.972"), "button:loading-returned-up", loading.transform);
  check(!loading.shadow.includes("252, 115, 77"), "button:loading-no-orange");
  check(
    loading.shadow.includes("2, 151, 222") && loading.shadow.includes("0px 4px 0px"),
    "button:loading-neon",
    loading.shadow.slice(0, 90),
  );
  check(
    loading.spinnerColor?.replace(/\s/g, "").includes("252,115,77"),
    "button:loading-spinner-coral",
    loading.spinnerColor ?? "no spinner",
  );
  await page.screenshot({ path: path.join(OUT, "02-loading-Desktop-1280.png"), fullPage: true });
  await clipBtn("4-loading.png");

  // 5. COMPLETE: результат пришёл — кнопка плавно вернулась в READY
  await page.unroute("**/api/summarize");
  await page.route("**/api/summarize", routeResult);
  await page.click(".btn-primary");
  await page.getByText("Резюме встречи").waitFor();
  await page.waitForTimeout(600);
  const complete = await btnState(page);
  check(!complete.loading && !complete.disabled, "button:complete-back-to-ready");
  await clipBtn("5-complete.png");

  // Новая структура задачи в результате
  const taskStructure = await page.evaluate(() => ({
    titles: [...document.querySelectorAll(".task-title")].length,
    descs: [...document.querySelectorAll(".task-desc")].length,
    reqItems: [...document.querySelectorAll(".task-reqs li")].length,
  }));
  check(
    taskStructure.titles === 3 && taskStructure.descs === 3 && taskStructure.reqItems === 3,
    "result:task-title-description-requirements",
    JSON.stringify(taskStructure),
  );
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(OUT, "03-result-Desktop-1280.png"), fullPage: true });

  // Копирование: localhost — secure context, Clipboard API работает
  await page.click(".btn-ghost");
  await page.getByText("Скопировано").waitFor({ timeout: 3000 });
  check(true, "copy:clipboard-api-success");
  await page.screenshot({ path: path.join(OUT, "07-copy-success.png"), fullPage: false });

  // Резерв: execCommand отказывает — появляется fallback-блок с файлами
  await page.evaluate(() => {
    document.execCommand = () => false;
  });
  await page.click(".btn-ghost");
  await page.waitForSelector(".copy-fallback");
  await page.waitForTimeout(300); // авто-выделение идёт через requestAnimationFrame
  const fallback = await page.evaluate(() => ({
    note: document.querySelector(".copy-note")?.textContent?.slice(0, 40) ?? null,
    textareaValue: document.querySelector(".copy-fallback__text")?.value ?? "",
    buttons: [...document.querySelectorAll(".copy-fallback__actions button")].map((b) => b.textContent?.trim()),
    textareaSelected: document.activeElement === document.querySelector(".copy-fallback__text"),
  }));
  check(
    fallback.textareaValue.includes("Резюме встречи") && fallback.textareaValue.includes("Условие:"),
    "copy:fallback-full-text",
  );
  check(
    fallback.buttons.join("|").includes("TXT") && fallback.buttons.join("|").includes("Markdown"),
    "copy:fallback-download-buttons",
    fallback.buttons.join(", "),
  );
  check(fallback.textareaSelected, "copy:fallback-autoselect");
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, "08-copy-fallback.png"), fullPage: false });

  // Скачивание файлов
  const [txtDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.click(".copy-fallback__actions button:nth-of-type(1)"),
  ]);
  check(txtDownload.suggestedFilename() === "meeting-summary.txt", "copy:download-txt", txtDownload.suggestedFilename());
  const [mdDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.click(".copy-fallback__actions button:nth-of-type(2)"),
  ]);
  check(mdDownload.suggestedFilename() === "meeting-summary.md", "copy:download-md", mdDownload.suggestedFilename());

  await page.close();
}

// --- Скриншоты Desktop и Mobile ---
for (const [name, viewport] of VIEWPORTS) {
  let page = await browser.newPage({ viewport });
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(OUT, `01-start-${name}.png`), fullPage: true });

  await page.fill("#meeting-text", TEXT);
  await page.route("**/api/summarize", routeHang);
  await page.click(".btn-primary");
  await page.waitForSelector(".loading-panel");
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(OUT, `02-loading-${name}.png`), fullPage: true });

  await page.unroute("**/api/summarize");
  await page.route("**/api/summarize", routeResult);
  await page.click(".btn-primary");
  await page.getByText("Резюме встречи").waitFor();
  await page.waitForTimeout(1000);

  if (name.startsWith("Mobile")) {
    // Мобильная типографика: название полужирное крупнее, описание и условия мельче
    const mobile = await page.evaluate(() => {
      const title = document.querySelector(".task-title");
      const desc = document.querySelector(".task-desc");
      const req = document.querySelector(".task-reqs li");
      return {
        titleWeight: getComputedStyle(title).fontWeight,
        titleSize: getComputedStyle(title).fontSize,
        descSize: getComputedStyle(desc).fontSize,
        reqSize: getComputedStyle(req).fontSize,
      };
    });
    check(
      mobile.titleWeight === "600" &&
        parseFloat(mobile.titleSize) > parseFloat(mobile.descSize) &&
        parseFloat(mobile.descSize) > parseFloat(mobile.reqSize),
      "mobile:task-typography-hierarchy",
      JSON.stringify(mobile),
    );
  }

  await page.screenshot({ path: path.join(OUT, `03-result-${name}.png`), fullPage: true });
  await page.close();
}

// --- Видео: полный цикл пяти состояний ---
const videoPage = await browser.newPage({
  viewport: { width: 1280, height: 800 },
  recordVideo: { dir: VIDEO_DIR, size: { width: 1280, height: 800 } },
});
await videoPage.goto(BASE, { waitUntil: "networkidle" });
await videoPage.waitForTimeout(1200); // EMPTY
await videoPage.fill("#meeting-text", TEXT);
await videoPage.waitForTimeout(1200); // READY
await videoPage.route("**/api/summarize", routeHang);
const vBox = await videoPage.locator(".btn-primary").boundingBox();
await videoPage.mouse.move(vBox.x + vBox.width / 2, vBox.y + vBox.height / 2);
await videoPage.mouse.down();
await videoPage.waitForTimeout(900); // PRESS (удержание)
await videoPage.mouse.up();
await videoPage.waitForSelector(".loading-panel");
await videoPage.waitForTimeout(2600); // LOADING: кнопка вверх, неоново-голубое свечение
await videoPage.unroute("**/api/summarize");
await videoPage.route("**/api/summarize", routeResult);
await videoPage.click(".btn-primary");
await videoPage.getByText("Резюме встречи").waitFor();
await videoPage.waitForTimeout(2600); // COMPLETE: возврат
await videoPage.close();
const videoPath = await videoPage.video()?.path();
console.log("VIDEO", videoPath);

await browser.close();
writeFileSync(
  path.join(OUT, "manifest.json"),
  JSON.stringify(
    {
      date: "2026-12-18",
      base: BASE,
      note: "R4: структура задачи title/description/requirements, копирование с резервом, 5 состояний кнопки",
    },
    null,
    2,
  ),
);
console.log(failures === 0 ? "ALL PASS" : `FAILURES: ${failures}`);
process.exit(failures > 0 ? 1 : 0);
