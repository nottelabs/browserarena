import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { runRecordedSession } from "./record.js";

test("recording consumer saves every tab after release, preserving single-file providers", async t => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "browserarena-recording-"));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  t.mock.method(console, "error", () => {});
  const page = { close: async () => {} };
  t.mock.method(chromium, "connectOverCDP", async () => ({
    contexts: () => [{ pages: () => [page] }], close: async () => {},
  }));
  for (const name of ["BROWSERBASE", "BROWSER_USE"] as const) for (const multi of [false, true]) {
    const dir = path.join(outDir, `${name}-${multi ? "multi" : "single"}`);
    let released = false;
    await runRecordedSession({
      name, computeCost: () => 0,
      create: async opts => {
        assert.equal(opts?.recording, true);
        return { id: "session-1", cdpUrl: "ws://fixture.invalid" };
      },
      release: async id => { assert.equal(id, "session-1"); released = true; },
      downloadRecording: async id => {
        assert.equal(id, "session-1");
        assert.equal(released, true);
        return {
          data: Buffer.from("first tab"), format: "mp4", extension: multi ? ".page-0.mp4" : ".mp4",
          ...(multi ? { additionalFiles: [{ data: Buffer.from("second tab"), extension: ".page-1.mp4" }] } : {}),
        };
      },
    }, { url: "https://example.com", outDir: dir, onPage: async () => {} });
    const savedDir = name === "BROWSERBASE" ? path.join(dir, "session-1") : dir;
    const files = fs.readdirSync(savedDir).sort();
    assert.equal(files.length, multi ? 2 : 1);
    assert.match(files[0], multi ? /^\d{4}-\d{2}-\d{2}\.page-0\.mp4$/ : /^\d{4}-\d{2}-\d{2}\.mp4$/);
    assert.equal(fs.readFileSync(path.join(savedDir, files[0]), "utf8"), "first tab");
    if (multi) {
      assert.match(files[1], /\.page-1\.mp4$/);
      assert.equal(fs.readFileSync(path.join(savedDir, files[1]), "utf8"), "second tab");
    }
  }
});

test("same-day Browserbase reruns with fewer tabs cannot mix sessions", async t => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "browserarena-rerun-"));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  t.mock.method(console, "error", () => {});
  t.mock.method(chromium, "connectOverCDP", async () => ({
    contexts: () => [{ pages: () => [{ close: async () => {} }] }], close: async () => {},
  }));
  for (const [id, tabs] of [["session-1", 3], ["session-2", 2]] as const) {
    await runRecordedSession({
      name: "BROWSERBASE", computeCost: () => 0,
      create: async () => ({ id, cdpUrl: "ws://fixture.invalid" }), release: async () => {},
      downloadRecording: async () => ({
        data: Buffer.from(id), extension: ".page-0.mp4", format: "mp4",
        additionalFiles: Array.from({ length: tabs - 1 }, (_, i) => ({ data: Buffer.from(id), extension: `.page-${i + 1}.mp4` })),
      }),
    }, { url: "https://example.com", outDir, onPage: async () => {} });
  }
  for (const [id, count] of [["session-1", 3], ["session-2", 2]] as const) {
    const files = fs.readdirSync(path.join(outDir, id));
    assert.equal(files.length, count);
    for (const file of files) assert.equal(fs.readFileSync(path.join(outDir, id, file), "utf8"), id);
  }
});
