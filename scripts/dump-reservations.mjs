// 診断/連携用の使い捨てスクリプト。
// /crane/reservation/index (予約一覧) から予約情報（確定済み・キャンセル待ち両方）を
// JSONとしてログへ出力する。Googleカレンダーへの反映は別途このJSONを元に手動で行う。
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

    const reservations = await page.evaluate(() => {
      // HTML側の改行・連続空白を単一の半角スペースにまとめる（名前の区切りは保持する）
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const results = [];
      const container = document.querySelector("#reservation-list");
      if (!container) return results;

      let currentDate = null;
      for (const el of container.children) {
        if (el.tagName === "H4") {
          currentDate = norm(el.textContent);
        } else if (el.matches("table.lesson-table")) {
          for (const tr of el.querySelectorAll("tbody tr")) {
            const tds = tr.querySelectorAll("td");
            if (tds.length < 9) continue;
            const cellText = (td) => {
              const p = td.querySelector("p");
              return norm(p ? p.textContent : td.textContent);
            };
            const actionCell = tds[8];
            const cancelLink = actionCell.querySelector("a[href]");
            const statusCell = tds[6];
            const status = statusCell.querySelector("p.cancel")
              ? "キャンセル待ち"
              : "確定";
            results.push({
              date: currentDate,
              club: cellText(tds[0]),
              time: cellText(tds[1]),
              lessonName: cellText(tds[2]),
              instructor: cellText(tds[3]),
              duration: cellText(tds[4]),
              horse: cellText(tds[5]),
              status,
              reservedVia: cellText(tds[7]),
              cancelUrl: cancelLink ? cancelLink.getAttribute("href") : null,
              reservationNo: cancelLink
                ? new URL(cancelLink.getAttribute("href"), location.origin).searchParams.get(
                    "ReservationNo"
                  )
                : null,
            });
          }
        }
      }
      return results;
    });

    console.log(`予約件数: ${reservations.length}`);
    console.log("=== RESERVATIONS_JSON_START ===");
    console.log(JSON.stringify(reservations));
    console.log("=== RESERVATIONS_JSON_END ===");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
