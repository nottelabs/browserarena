import "dotenv/config";
import assert from "node:assert/strict";
import test from "node:test";
import { chromium, type Browser } from "playwright-core";
import { CloudbrowserProvider } from "../providers/cloudbrowser.js";
import { requireEnv } from "../utils/env.js";
import { sanitizeErrorMessage } from "../utils/sanitize.js";

// Explicitly invoked with npm run test:cloudbrowser. The test creates one browser.
test("Cloudbrowser live API creates, connects, navigates, and releases a browser", {
  timeout: 240_000,
}, async () => {
  const key = requireEnv("CLOUDBROWSER_API_KEY");
  const provider = new CloudbrowserProvider();
  const session = await provider.create();
  let browser: Browser | undefined;
  try {
    browser = await chromium.connectOverCDP(session.cdpUrl, { timeout: 20_000 });
    const context = browser.contexts()[0];
    assert.ok(context, "Cloudbrowser must expose a Chrome context over CDP");
    const page = await context.newPage();
    await page.goto("data:text/html,<title>BrowserArena lifecycle smoke</title>", {
      waitUntil: "domcontentloaded",
      timeout: 15_000,
    });
    assert.equal(await page.title(), "BrowserArena lifecycle smoke");
  } catch (error) {
    throw new Error(sanitizeErrorMessage(error instanceof Error ? error.message : String(error)));
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      await provider.release(session.id);
      const check = await fetch(`https://cloudbrowser.tv/api/v1/browsers/${encodeURIComponent(session.id)}`, {
        headers: { Authorization: `Bearer ${key}` },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      assert.equal(check.status, 404, "the released Cloudbrowser resource must no longer exist");
    }
  }
});
