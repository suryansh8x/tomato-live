#!/usr/bin/env node
/**
 * Headless UI smoke test for the Tomato Live frontend.
 *
 *   BASE_URL=http://127.0.0.1:8787 node scripts/ui-smoke.mjs
 *
 * Needs `playwright-core` and a Chromium build. Set CHROME_PATH to point at one, or have a
 * Playwright browser cached in ~/.cache/ms-playwright (the script finds it automatically).
 * Everything runs against an isolated shard (UI_SHARD, default "ui-smoke") that is reset
 * before and after the run, so it never touches your default city data.
 *
 * Optional: SHOTS_DIR=/tmp/tomato-ui-shots writes screenshots along the way.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

const BASE = (process.env.BASE_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
const SHARD = process.env.UI_SHARD || "ui-smoke";
const SHOTS = process.env.SHOTS_DIR || "";
const CITY = `city=${encodeURIComponent(SHARD)}`;

function findChromium() {
  const candidates = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  const cache = path.join(os.homedir(), ".cache", "ms-playwright");
  if (fs.existsSync(cache)) {
    for (const dir of fs.readdirSync(cache)) {
      if (dir.startsWith("chromium_headless_shell-")) {
        candidates.push(path.join(cache, dir, "chrome-headless-shell-linux64", "chrome-headless-shell"));
      }
      if (dir.startsWith("chromium-")) {
        candidates.push(path.join(cache, dir, "chrome-linux64", "chrome"));
      }
    }
  }
  candidates.push(
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  );
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || undefined;
}

async function resetShard() {
  const res = await fetch(`${BASE}/api/eval/reset`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-City-Id": SHARD },
    body: "{}",
  });
  if (!res.ok && res.status !== 404) throw new Error(`reset failed: HTTP ${res.status}`);
}

let stepNo = 0;
function pass(label) {
  stepNo += 1;
  console.log(`  ✓ ${String(stepNo).padStart(2, "0")} ${label}`);
}

let browser;
let failures = 0;
try {
  console.log(`Tomato Live UI smoke · ${BASE} · shard "${SHARD}"`);
  await resetShard();
  const executablePath = findChromium();
  if (!executablePath) {
    console.error("No Chromium binary found. Set CHROME_PATH or run `npx playwright install chromium`.");
    process.exit(2);
  }
  browser = await chromium.launch({ executablePath, args: ["--no-sandbox"] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  const browserErrors = [];
  page.on("pageerror", (error) => browserErrors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") browserErrors.push(`console: ${message.text()}`);
  });
  const shot = async (name) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  };

  // 1. Console: empty shard → order journey scenario → live drawer → completed order.
  await page.goto(`${BASE}/?${CITY}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".kpi-row", { timeout: 15000 });
  await page.waitForFunction(
    () => /city is quiet/i.test(document.querySelector(".map-empty")?.textContent || ""),
    { timeout: 15000 },
  );
  pass("Dispatch console loads an empty shard (auto demo admin sign-in)");
  await shot("01-ops-empty");

  await page.locator(".map-empty .btn-primary").click();
  await page.waitForSelector(".drawer", { timeout: 15000 });
  pass("Order journey scenario opens the live order drawer");
  await page.waitForTimeout(3200);
  await shot("02-ops-live-drawer");
  await page.waitForFunction(
    () => /Completed/.test(document.querySelector(".run-dock.is-expanded .run-head-text span")?.textContent || ""),
    { timeout: 45000 },
  );
  pass("Order journey completes (payment → accept → ready → rider → pickup → delivered)");
  await page.waitForSelector(".run-dock.is-expanded .run-foot .btn-tomato", { timeout: 4000 });
  await shot("03-ops-journey-done");

  // 2. Track: live dashboard, SSE snapshot, grounded AI answer.
  await page.locator(".run-dock.is-expanded .run-foot .btn-tomato").click();
  await page.waitForSelector(".track-status-card", { timeout: 12000 });
  await page.waitForFunction(() => /Delivered/i.test(document.querySelector(".track-headline")?.textContent || ""), { timeout: 10000 });
  pass("Track page opens from the run console and shows the delivered order");
  if (await page.locator(".track-toolbar .btn-surface").isDisabled()) throw new Error("tracking link should be shareable for a customer order");
  await page.locator(".chat-chips .chip").first().click();
  await page.waitForFunction(() => document.querySelectorAll(".chat-msg-assistant").length >= 2, { timeout: 10000 });
  await page.waitForSelector(".chat-grounded", { timeout: 4000 });
  pass("Grounded AI support answers “Where is my order?” on the tracking page");
  await shot("04-track-delivered");

  // 3. Rider app: online console → auto-accept + auto-ride → test order delivered.
  await page.goto(`${BASE}/rider?${CITY}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".rider-id-card", { timeout: 12000 });
  await page.waitForTimeout(600);
  const toggles = page.locator(".toggle-row");
  await toggles.nth(0).click();
  await toggles.nth(1).click();
  await page.locator(".automation-actions .btn").click();
  await page.waitForFunction(
    () => /DELIVERED\s+[1-9]/i.test(document.querySelector(".shift-stats")?.innerText || ""),
    undefined,
    { timeout: 35000 },
  );
  const riderStats = (await page.locator(".shift-stats").innerText()).replace(/\s+/g, " ");
  if (!/Delivered\s+[1-9]/i.test(riderStats)) throw new Error(`unexpected rider stats: ${riderStats}`);
  pass("Rider app auto-accepted an offer, rode, and delivered a test order");
  await shot("05-rider-delivered");

  // 4. Lab: scenario cards + actor forge + shard reset.
  await page.goto(`${BASE}/lab?${CITY}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".scenario-card", { timeout: 12000 });
  const cards = await page.locator(".scenario-card").count();
  if (cards !== 3) throw new Error(`expected 3 scenario cards, got ${cards}`);
  pass("Scenario lab renders all three scripted scenarios");
  await page.locator(".shard-tools-card").scrollIntoViewIfNeeded();
  await page.locator(".danger-trigger").click();
  await page.locator(".danger-actions .btn-danger").click();
  await page.waitForSelector(".toast-success", { timeout: 10000 });
  await page.waitForFunction(
    () => /0 orders/i.test(document.querySelector(".shard-counts")?.textContent || ""),
    { timeout: 10000 },
  );
  pass("Shard reset wipes the isolated test shard");
  await shot("06-lab-reset");

  if (browserErrors.length > 0) throw new Error(`browser errors:\n${browserErrors.join("\n")}`);
  console.log(`\nUI smoke passed — ${stepNo} checks, 0 browser errors.`);
} catch (error) {
  failures = 1;
  console.error(`\nUI smoke failed: ${error instanceof Error ? error.message : String(error)}`);
  if (error instanceof Error && error.stack) console.error(error.stack.split("\n").slice(1, 5).join("\n"));
} finally {
  if (browser) await browser.close().catch(() => {});
  await resetShard().catch(() => {});
}
process.exit(failures);
