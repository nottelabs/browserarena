/**
 * Daily history summaries written at build time (scripts/write-results-index.ts)
 * and bundled with every function. Without them a deployed function has to
 * fetch every provider's every run from GitHub (thousands of files) to build a
 * history, which GitHub rate-limits.
 */

import fs from "fs";
import path from "path";
import type { RemoteBenchmark, ResultsIndex } from "./results-store";

export const RESULTS_HISTORY_DIRNAME = ".results-history";

const defaultDir = () => path.join(process.cwd(), RESULTS_HISTORY_DIRNAME);

const historyFile = (dir: string, benchmark: RemoteBenchmark, concurrency: number) =>
  path.join(dir, `${benchmark}-c${concurrency}.json`);

/** The build's history for a benchmark, or null when it recorded none at this concurrency. */
export function readResultsHistory<T>(benchmark: RemoteBenchmark, concurrency: number, dir = defaultDir()): T | null {
  const file = historyFile(dir, benchmark, concurrency);
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf-8")) as T) : null;
}

/** Concurrency levels with at least one run. Runs stored without a `c<N>` directory are c1. */
function recordedConcurrencies(index: ResultsIndex, benchmark: RemoteBenchmark): number[] {
  const levels = new Set<number>();
  for (const file of index.files) {
    const [name, , , level, leaf] = file.split("/");
    if (name !== benchmark) continue;
    if (level === "results.jsonl") levels.add(1);
    else if (leaf === "results.jsonl" && /^c\d+$/.test(level!)) levels.add(Number(level!.slice(1)));
  }
  return [...levels].sort((a, b) => a - b);
}

/** Replaces every summary in `dir`. Without an index there is nothing to summarize, and stale ones are removed. */
export async function writeResultsHistory(
  index: ResultsIndex | null,
  loaders: Record<RemoteBenchmark, (concurrency: number) => Promise<unknown>>,
  dir = defaultDir()
): Promise<string[]> {
  fs.rmSync(dir, { recursive: true, force: true });
  if (!index) return [];
  fs.mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const benchmark of Object.keys(loaders) as RemoteBenchmark[]) {
    for (const concurrency of recordedConcurrencies(index, benchmark)) {
      const file = historyFile(dir, benchmark, concurrency);
      fs.writeFileSync(file, JSON.stringify(await loaders[benchmark](concurrency)));
      written.push(file);
    }
  }
  return written;
}
