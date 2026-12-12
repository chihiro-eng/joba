// 診断用の使い捨てスクリプト。
// /crane/reservation/index (予約一覧) のHTML構造がまだ分かっていないため、
// ログイン後にページの内容をそのままログへ出力して構造を確認する。
//
// 必要な環境変数:
//   CRANE_EMAIL
//   CRANE_PASSWORD

import { chromium } from "playwright";

const BASE = "https://member.crane.jp/crane";
const EMAIL = process.env.CRANE_EMAIL;
const PASSWORD = process.env.CRANE_PASSWORD;

async function login(page) {
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });

  const loginForm = page.locator("#loginForm form");
  const inputs = loginForm.locator("input:not([type=hidden])");
  await inputs.nth(0).fill(EMAIL);
  await inputs.nth(1).fill(PASSWORD);

  await Promise.all([
    page.waitForNavigation({ waitUntil: "domcontentloaded" }),
    page.getByRole("button", { name: "ログイン" }).click(),
  ]);

  const loggedIn = await page
    .locator('#logoutForm, a[href="/crane/account/logoff"]')
    .count();
  if (loggedIn === 0) {
    throw new Error("ログインに失敗しました");
  }
}

async function main() {
  if (!EMAIL || !PASSWORD) {
    throw new Error("CRANE_EMAIL / CRANE_PASSWORD が設定されていません");
  }

  const browser = await chromium.launch();
  const context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    locale: "ja-JP",
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();

  try {
    await login(page);

    await page.goto(`${BASE}/reservation/index`, { waitUntil: "domcontentloaded" });
    console.log("=== URL ===");
    console.log(page.url());
    console.log("=== TITLE ===");
    console.log(await page.title());

    const html = await page.evaluate(() => {
      const el =
        document.querySelector("#main-contents") || document.body;
      return el.outerHTML;
    });

    console.log("=== HTML START ===");
    // ログの可読性のため1000文字ずつ区切って出力する
    for (let i = 0; i < html.length; i += 1000) {
      console.log(html.slice(i, i + 1000));
    }
    console.log("=== HTML END ===");
    console.log(`HTML文字数: ${html.length}`);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
