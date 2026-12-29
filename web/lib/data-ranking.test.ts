import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadLeaderboard } from "./data";

const DATE = "2026-12-29";

function run(provider: string, success: boolean, phaseMs: number) {
  return {
    created_at: `${DATE}T00:00:00Z`, id: `${provider}-fixture`, provider, concurrency: 1, success,
    session_creation_ms: success ? phaseMs : 0, session_connect_ms: success ? phaseMs : 0,
    page_goto_ms: success ? phaseMs : 0, session_release_ms: success ? phaseMs : 0,
    ...(success ? {} : { error_stage: "session_creation", error_message: "quota exceeded" }),
  };
}

async function withResults(
  runs: Record<string, ReturnType<typeof run>[]>,
  body: () => Promise<void>
): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "leaderboard-ranking-"));
  const previous = process.cwd();
  fs.mkdirSync(path.join(root, "web"));
  for (const [provider, entries] of Object.entries(runs)) {
    const directory = path.join(root, "results", "hello-browser", provider.toLowerCase(), DATE, "c1");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "results.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  }
  try {
    process.chdir(path.join(root, "web"));
    await body();
  } finally {
    process.chdir(previous);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const SORTS = ["latency", "reliability", "price"] as const;
const PERCENTILES = ["median", "p90", "p95", "p99"] as const;

test("providers whose every run failed are listed last with rank 0 for every sort and percentile", async () => {
  await withResults({
    STEEL: [run("STEEL", false, 0), run("STEEL", false, 0)],
    TILION: [run("TILION", true, 50), run("TILION", true, 50)],
    KERNEL: [run("KERNEL", true, 50), run("KERNEL", false, 0)],
    SPECSTREAM: [run("SPECSTREAM", false, 0)],
    NOTTE: [run("NOTTE", true, 80), run("NOTTE", true, 80)],
  }, async () => {
    for (const sortBy of SORTS) {
      for (const pct of PERCENTILES) {
        const { providers } = await loadLeaderboard("hello-browser", DATE, pct, sortBy, 1);
        const label = `${sortBy}/${pct}`;
        assert.equal(providers.length, 5, label);
        const ranked = providers.slice(0, 3);
        const unranked = providers.slice(3);
        assert.ok(ranked.every((p) => p.successRate > 0), label);
        assert.equal(ranked[0]!.rank, 1, label);
        assert.ok(ranked.every((p) => p.rank >= 1), label);
        // Failed providers keep their failure information, in name order.
        assert.deepEqual(unranked.map((p) => p.provider), ["SPECSTREAM", "STEEL"], label);
        for (const p of unranked) {
          assert.equal(p.rank, 0, label);
          assert.equal(p.successRate, 0, label);
          assert.ok(p.failureInsights, label);
        }
      }
    }
  });
});

test("ties between providers with successful runs still share a rank", async () => {
  await withResults({
    STEEL: [run("STEEL", false, 0)],
    TILION: [run("TILION", true, 50)],
    KERNEL: [run("KERNEL", true, 50)],
    NOTTE: [run("NOTTE", true, 80)],
  }, async () => {
    const { providers } = await loadLeaderboard("hello-browser", DATE, "median", "latency", 1);
    assert.deepEqual(
      providers.map((p) => [p.provider === "TILION" || p.provider === "KERNEL" ? "tied" : p.provider, p.rank]),
      [["tied", 1], ["tied", 1], ["NOTTE", 3], ["STEEL", 0]]
    );
  });
});

test("order and ranks are unchanged when every provider has a successful run", async () => {
  await withResults({
    TILION: [run("TILION", true, 50)],
    NOTTE: [run("NOTTE", true, 80)],
    STEEL: [run("STEEL", true, 30), run("STEEL", false, 0)],
  }, async () => {
    const latency = await loadLeaderboard("hello-browser", DATE, "median", "latency", 1);
    assert.deepEqual(latency.providers.map((p) => [p.provider, p.rank]), [["STEEL", 1], ["TILION", 2], ["NOTTE", 3]]);
    const reliability = await loadLeaderboard("hello-browser", DATE, "median", "reliability", 1);
    assert.deepEqual(reliability.providers.map((p) => [p.provider, p.rank]), [["TILION", 1], ["NOTTE", 2], ["STEEL", 3]]);
  });
});
