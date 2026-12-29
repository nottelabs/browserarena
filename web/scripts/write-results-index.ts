/**
 * Writes web/.results-index.json: every hello-browser and browser-throughput
 * results file in this checkout, with the commit it belongs to. Deployed
 * functions do not bundle those files (next.config.ts) and use this index to
 * fetch them from GitHub at that commit; see lib/results-store.ts.
 *
 * Also writes web/.results-history/: the daily history of each benchmark, so
 * those functions do not fetch every run to build it; see lib/results-history.ts.
 */

import { execFileSync } from "node:child_process";
import path from "node:path";
import { loadBrowserThroughputHistory } from "../lib/browser-throughput-data";
import { loadHistoricalLeaderboard } from "../lib/data";
import { RESULTS_HISTORY_DIRNAME, writeResultsHistory } from "../lib/results-history";
import { RESULTS_INDEX_FILENAME, writeResultsIndex } from "../lib/results-store";

const webDir = path.resolve(import.meta.dirname, "..");
const repo = process.env.RESULTS_GITHUB_REPO
  || (process.env.VERCEL_GIT_REPO_OWNER && process.env.VERCEL_GIT_REPO_SLUG
    ? `${process.env.VERCEL_GIT_REPO_OWNER}/${process.env.VERCEL_GIT_REPO_SLUG}`
    : "nottelabs/browserarena");
const commit = () => process.env.VERCEL_GIT_COMMIT_SHA
  || execFileSync("git", ["rev-parse", "HEAD"], { cwd: webDir, encoding: "utf-8" }).trim();

const index = writeResultsIndex(path.resolve(webDir, "..", "results"), path.join(webDir, RESULTS_INDEX_FILENAME), { repo, commit });
console.log(index
  ? `[results-index] ${index.files.length} files at ${index.repo}@${index.commit.slice(0, 12)}`
  : "[results-index] no lifecycle or throughput results; no index written");

async function writeHistories(): Promise<void> {
  // The loaders read ../results from the working directory, which npm sets to web/.
  const histories = await writeResultsHistory(index, {
    "hello-browser": (concurrency) => loadHistoricalLeaderboard("hello-browser", concurrency),
    "browser-throughput": (concurrency) => loadBrowserThroughputHistory(concurrency),
  }, path.join(webDir, RESULTS_HISTORY_DIRNAME));
  console.log(`[results-history] ${histories.map((file) => path.basename(file)).join(", ") || "none written"}`);
}

writeHistories().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
