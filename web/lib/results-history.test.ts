import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { GET } from "@/app/api/health/route";
import { loadBrowserThroughputHistory } from "./browser-throughput-data";
import { getResultsDir, loadHistoricalLeaderboard } from "./data";
import { readResultsHistory, RESULTS_HISTORY_DIRNAME, writeResultsHistory } from "./results-history";
import { RESULTS_INDEX_FILENAME, writeResultsIndex, type ResultsIndex } from "./results-store";

const index: ResultsIndex = {
  repo: "o/r",
  commit: "abc",
  files: [
    "browser-throughput/steel/2026-11-23/c1/results.jsonl",
    "hello-browser/notte/2026-11-22/_meta.json",
    "hello-browser/notte/2026-11-22/c10/results.jsonl",
    "hello-browser/steel/2026-03-01/results.jsonl",
  ],
};

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "results-history-"));
}

test("writes one summary per recorded concurrency and removes stale ones", async () => {
  const root = tempDir();
  const dir = path.join(root, "history");
  const loaders = {
    "hello-browser": async (concurrency: number) => ({ lifecycle: concurrency }),
    "browser-throughput": async (concurrency: number) => ({ throughput: concurrency }),
  };
  try {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "hello-browser-c99.json"), "{}");
    await writeResultsHistory(index, loaders, dir);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["browser-throughput-c1.json", "hello-browser-c1.json", "hello-browser-c10.json"]);
    assert.deepEqual(readResultsHistory("hello-browser", 10, dir), { lifecycle: 10 });
    assert.equal(readResultsHistory("hello-browser", 25, dir), null);

    assert.deepEqual(await writeResultsHistory(null, loaders, dir), []);
    assert.equal(fs.existsSync(dir), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a function without results on disk serves the same histories and health with GitHub unreachable", async () => {
  const root = tempDir();
  const cwd = process.cwd();
  const originalFetch = globalThis.fetch;
  const web = path.join(root, "web");
  try {
    fs.mkdirSync(web);
    const built = writeResultsIndex(getResultsDir(), path.join(web, RESULTS_INDEX_FILENAME), { repo: "o/r", commit: () => "abc" });
    await writeResultsHistory(built, {
      "hello-browser": (concurrency) => loadHistoricalLeaderboard("hello-browser", concurrency),
      "browser-throughput": (concurrency) => loadBrowserThroughputHistory(concurrency),
    }, path.join(web, RESULTS_HISTORY_DIRNAME));
    const lifecycle = await loadHistoricalLeaderboard("hello-browser", 1);
    const throughput = await loadBrowserThroughputHistory(1);
    assert.ok(lifecycle.providers.length > 0 && throughput.providers.length > 0);

    process.chdir(web);
    const requests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return new Response("rate limited", { status: 429 });
    }) as typeof fetch;

    const json = (value: unknown) => JSON.parse(JSON.stringify(value));
    assert.deepEqual(await loadHistoricalLeaderboard("hello-browser", 1), json(lifecycle));
    assert.deepEqual(await loadBrowserThroughputHistory(1), json(throughput));
    // The verdict depends on the clock; a failed load would throw or answer 400.
    for (const query of ["", "?concurrency=10", "?provider=all"]) {
      const response = await GET(new Request(`http://localhost/api/health${query}`));
      assert.ok([200, 503].includes(response.status), `${query}: ${response.status}`);
      assert.ok((await response.json()).series.length > 0, query);
    }
    assert.deepEqual(requests, []);
  } finally {
    process.chdir(cwd);
    globalThis.fetch = originalFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
