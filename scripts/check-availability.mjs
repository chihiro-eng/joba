// 乗馬クラブクレイン予約サイト (https://member.crane.jp/crane/) のレッスン検索結果を
// 定期的にチェックし、監視対象のレッスンが「○（予約可）」になったらDiscordに通知する。
//
// このスクリプトは閲覧のみを行う。予約ボタン・キャンセル待ちボタンは一切押さない。
//
// 必要な環境変数:
//   CRANE_EMAIL          ログイン用メールアドレス
//   CRANE_PASSWORD       ログイン用パスワード
//   DISCORD_WEBHOOK_URL  通知先のDiscord Webhook URL
// 任意の環境変数:
//   CRANE_TARGET_LESSONS カンマ区切りの監視対象レッスン名（省略時は下記デフォルト）

import { chromium } from "playwright";
import fs from "node:fs/promises";
import path from "node:path";

const BASE = "https://member.crane.jp/crane";

const EMAIL = process.env.CRANE_EMAIL;
const PASSWORD = process.env.CRANE_PASSWORD;
const WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;

const TARGET_LESSON_NAMES = (
  process.env.CRANE_TARGET_LESSONS || "ベーシック駈歩Ａ,4級練習会"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const EXCLUDED_INSTRUCTORS = (
  process.env.CRANE_EXCLUDED_INSTRUCTORS || "緒方　洋樹"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const DUMP_ALL = process.env.CRANE_DUMP_ALL === "true";

const STATE_PATH = path.join(process.cwd(), "state", "availability-state.json");

function requireEnv() {
  const missing = [];
  if (!EMAIL) missing.push("CRANE_EMAIL");
  if (!PASSWORD) missing.push("CRANE_PASSWORD");
  if (!WEBHOOK_URL) missing.push("DISCORD_WEBHOOK_URL");
  if (missing.length) {
    throw new Error(`必要な環境変数が設定されていません: ${missing.join(", ")}`);
  }
}

async function loadState() {
  try {
    const raw = await fs.readFile(STATE_PATH, "utf-8");
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function saveState(state) {
  await fs.mkdir(path.dirname(STATE_PATH), { recursive: true });
  await fs.writeFile(STATE_PATH, JSON.stringify(state, null, 2) + "\n", "utf-8");
}

async function notifyDiscord(content) {
  const res = await fetch(WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  });
  if (!res.ok) {
    console.error(`Discord通知に失敗しました: ${res.status} ${await res.text()}`);
  }
}

// Discordの1メッセージ2000文字制限に収まるよう、見出し+各行+末尾のURLを
// 複数メッセージに分割して順番に送信する
async function notifyDiscordChunked(header, lines, footer) {
  const LIMIT = 1900;
  let chunk = [header];
  let chunkLen = header.length;

  for (const line of lines) {
    if (chunkLen + line.length + 1 > LIMIT) {
      await notifyDiscord(chunk.join("\n"));
      chunk = [];
      chunkLen = 0;
    }
    chunk.push(line);
    chunkLen += line.length + 1;
  }

  chunk.push(footer);
  await notifyDiscord(chunk.join("\n"));
}

// レッスン名ごとに通知を分けるため、対象レッスン名の順でグルーピングする
function groupByLesson(rows) {
  const grouped = new Map();
  for (const name of TARGET_LESSON_NAMES) grouped.set(name, []);
  for (const row of rows) {
    if (!grouped.has(row.lessonName)) grouped.set(row.lessonName, []);
    grouped.get(row.lessonName).push(row);
  }
  return grouped;
}

function isMaintenanceWindowJst() {
  // サイトは深夜0:00〜6:00の間ログインできないため、この時間帯は実行自体をスキップする
  // ※ Intl.DateTimeFormat(hour12:false)は環境によって深夜0時台を「24時」と
  //   返すことがあり、0時台だけ判定漏れするバグがあったため、
  //   UTC時刻からの単純な加算でJSTの時を求める（JSTは夏時間がないため常に+9時間で正しい）
  const jstHour = new Date(Date.now() + 9 * 60 * 60 * 1000).getUTCHours();
  return jstHour >= 0 && jstHour < 6;
}

async function withRetry(fn, attempts = 2) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      console.error(`試行${i}/${attempts}が失敗しました: ${err.message}`);
      if (i < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
  }
  throw lastErr;
}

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
    throw new Error(
      "ログインに失敗しました（メンテナンス中、または認証情報が誤っている可能性があります）"
    );
  }
}

async function searchLessons(page) {
  await page.goto(`${BASE}/lesson/search`, { waitUntil: "domcontentloaded" });

  // 検索可能な期間の上限・下限をフォームから読み取り、常に予約可能な全期間を対象にする
  const fromDate = await page.locator("#FromDate").getAttribute("min");
  const toDate = await page.locator("#ToDate").getAttribute("max");
  if (fromDate) await page.fill("#FromDate", fromDate);
  if (toDate) await page.fill("#ToDate", toDate);

  await Promise.all([
    page.waitForLoadState("domcontentloaded"),
    page.getByRole("button", { name: "検索" }).click(),
  ]);

  return page.evaluate(() => {
    // スマホ表示用に、各セルの先頭に列見出し（例:「レッスン名」）が
    // テキストとして埋め込まれているため取り除く
    const stripLabel = (text, label) =>
      text.trim().replace(new RegExp("^" + label), "").trim();

    const results = [];
    const container =
      document.querySelector("#lesson-list") ||
      document.querySelector("#reservation-list");
    if (!container) return results;

    let currentDate = null;
    for (const el of container.children) {
      if (el.tagName === "H4") {
        currentDate = el.textContent.trim();
      } else if (el.matches("table.lesson-table")) {
        for (const tr of el.querySelectorAll("tbody tr")) {
          const tds = tr.querySelectorAll("td");
          if (tds.length < 5) continue;
          results.push({
            date: currentDate,
            time: stripLabel(tds[0].textContent, "開始時間"),
            lessonName: stripLabel(tds[1].textContent, "レッスン名"),
            instructor: stripLabel(tds[2].textContent, "指導員名"),
            duration: stripLabel(tds[3].textContent, "所要時間"),
            status: stripLabel(tds[4].textContent, "空き状況"),
          });
        }
      }
    }
    return results;
  });
}

async function main() {
  requireEnv();

  if (isMaintenanceWindowJst()) {
    console.log("メンテナンス時間帯(0:00-6:00 JST)のためスキップします");
    return;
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
    // 一時的なネットワーク遅延・タイムアウトに備え、ログイン〜検索は2回まで試行する
    const rows = await withRetry(async () => {
      await login(page);
      return searchLessons(page);
    });
    const targets = rows.filter(
      (r) =>
        TARGET_LESSON_NAMES.includes(r.lessonName) &&
        !EXCLUDED_INSTRUCTORS.includes(r.instructor)
    );

    console.log(
      `検索結果: ${rows.length}件（監視対象名: ${TARGET_LESSON_NAMES.join(
        " / "
      )} / 除外指導員: ${EXCLUDED_INSTRUCTORS.join(" / ") || "なし"}）`
    );
    if (targets.length === 0 && rows.length > 0) {
      const nameMatched = rows.filter((r) =>
        TARGET_LESSON_NAMES.includes(r.lessonName)
      );
      if (nameMatched.length > 0) {
        console.log(
          `レッスン名は${nameMatched.length}件一致しましたが、全て除外指導員のため対象0件です。`
        );
      }
      const uniqueNames = [...new Set(rows.map((r) => r.lessonName))];
      console.log(
        "対象レッスンが1件も見つかりませんでした。レッスン名の表記が違う可能性があります。" +
          "検索結果に含まれるレッスン名一覧（1つずつ [] で囲んで表示、全角/半角の確認用）:"
      );
      console.log(uniqueNames.map((n) => `[${n}]`).join("\n"));
    }

    const prevState = await loadState();
    const nextState = {};
    const newlyAvailable = [];

    for (const row of targets) {
      const key = `${row.date}_${row.time}_${row.lessonName}_${row.instructor}`;
      nextState[key] = row.status;
      if (row.status === "○" && prevState[key] !== "○") {
        newlyAvailable.push(row);
      }
    }

    await saveState(nextState);

    if (DUMP_ALL) {
      // 手動実行時専用: 新規/既存を問わず、今○になっている対象レッスンをレッスン名ごとに分けて通知する
      const availableNow = targets.filter((r) => r.status === "○");
      const groupedAvailable = groupByLesson(availableNow);
      for (const [lessonName, items] of groupedAvailable) {
        if (items.length > 0) {
          const lines = items.map(
            (r) => `・${r.date} ${r.time}（${r.instructor}）`
          );
          await notifyDiscordChunked(
            `📋 現在○（予約可）の「${lessonName}」一覧（${items.length}件・手動確認分）`,
            lines,
            `${BASE}/lesson/search`
          );
        } else {
          await notifyDiscord(
            `📋 現在、「${lessonName}」に空き（○）はありません（手動確認分）`
          );
        }
      }
      console.log(`現在の空き一覧を送信しました: 合計${availableNow.length}件`);
      console.log("=== AVAILABLE_NOW_JSON_START ===");
      console.log(JSON.stringify(availableNow));
      console.log("=== AVAILABLE_NOW_JSON_END ===");
    } else if (newlyAvailable.length > 0) {
      const groupedNew = groupByLesson(newlyAvailable);
      for (const [lessonName, items] of groupedNew) {
        if (items.length === 0) continue;
        const lines = items.map(
          (r) => `・${r.date} ${r.time}（${r.instructor}）`
        );
        await notifyDiscordChunked(
          `🐴 「${lessonName}」に空きが出ました！`,
          lines,
          `${BASE}/lesson/search`
        );
      }
      console.log(`通知しました: 合計${newlyAvailable.length}件`);
    } else {
      console.log(
        `新規の空きはありませんでした（対象レッスン ${targets.length}件を確認）`
      );
    }
  } catch (err) {
    console.error(err);
    try {
      console.error(`失敗時のURL: ${page.url()}`);
      console.error(`失敗時のタイトル: ${await page.title()}`);
      const screenshotPath = path.join(process.cwd(), "error.png");
      await page.screenshot({ path: screenshotPath, fullPage: true });
      console.error(`スクリーンショットを保存しました: ${screenshotPath}`);
    } catch (screenshotErr) {
      console.error("スクリーンショットの取得にも失敗しました:", screenshotErr);
    }
    await notifyDiscord(
      `⚠️ レッスン監視でエラーが発生しました: ${err.message}`
    ).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main();
