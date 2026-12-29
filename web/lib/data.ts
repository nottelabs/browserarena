import fs from "fs";
import path from "path";
import { getMedianCostUsd, getPricePerHour, getPerSessionFee } from "./pricing";
import { HIDDEN_PROVIDER_IDS, PROVIDERS_BY_ID } from "./providers";
import { hasSuccessfulRuns, sortRanked } from "./ranking";
import { readResultsHistory } from "./results-history";
import { fsResultsStore, resultsStoreFor, type ResultsStore } from "./results-store";

export type {
  PercentileType,
  SortByType,
  ProviderFailurePattern,
  ProviderFailureInsights,
  ProviderStats,
  VmMeta,
  LeaderboardMetadata,
  LeaderboardResult,
  HistoricalLeaderboardResult,
  HistoricalProviderPoint,
  HistoricalProviderSeries,
  ProviderCdpEndpointInfo,
} from "./data-shared";

export { PROVIDER_CDP_ENDPOINT, vmMetaRegionLabel } from "./data-shared";

import type {
  PercentileType,
  SortByType,
  ProviderFailureInsights,
  ProviderFailurePattern,
  ProviderStats,
  VmMeta,
  LeaderboardMetadata,
  LeaderboardResult,
  HistoricalLeaderboardResult,
  HistoricalProviderPoint,
} from "./data-shared";

const RESULTS_GITHUB_REPO =
  process.env.RESULTS_GITHUB_REPO || "nottelabs/browserarena";
const RESULTS_GITHUB_BRANCH =
  process.env.RESULTS_GITHUB_BRANCH || "main";

interface BenchmarkEntry {
  created_at: string;
  id: string;
  session_creation_ms: number;
  session_connect_ms: number;
  page_goto_ms: number;
  session_release_ms: number;
  provider: string;
  concurrency?: number;
  /** Warm-up sessions are recorded too; every stat skips them. */
  warmup?: boolean;
  cold_start?: boolean;
  success: boolean;
  error_stage: string | null;
  error_message: string | null;
  error_screenshot_path?: string | null;
  cost_usd?: number | null;
  page_script_ms?: number | null;
  extract_ms?: number | null;
  crawl_ms?: number | null;
  form_ms?: number | null;
  total_work_ms?: number | null;
  _runDate?: string;
}

const PROVIDER_META = PROVIDERS_BY_ID;

/** Exported for the regression detector (`lib/regression.ts`). */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Measured sessions only: warm-ups are in the file, flagged, and never counted. */
function isMeasured(e: BenchmarkEntry): boolean {
  return e.warmup !== true;
}

function phaseSumMs(e: BenchmarkEntry): number {
  return (
    (e.session_creation_ms ?? 0) +
    (e.session_connect_ms ?? 0) +
    (e.page_goto_ms ?? 0) +
    entryScriptMs(e) +
    (e.session_release_ms ?? 0)
  );
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(Math.ceil(p * sorted.length) - 1, sorted.length - 1);
  return sorted[Math.max(0, idx)];
}

function entryScriptMs(e: BenchmarkEntry): number {
  const v = e.page_script_ms;
  return typeof v === "number" && !Number.isNaN(v) ? v : 0;
}

const FAILURE_PATTERN_CAP = 8;

const ANSI_ESCAPE_RE = /\u001B\[[0-9;]*m/g;
const PRIVATE_IP_RE = /\b(?:10(?:\.\d{1,3}){3}|127(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2})\b/g;
const WS_URL_RE = /wss?:\/\/[^\s)"']+/gi;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+\/=:-]+/gi;
const SECRET_PARAM_RE = /([?&](?:token|key|api[_-]?key|signature|sig|auth)=)[^&\s]+/gi;
const LONG_HEX_RE = /\b[a-f0-9]{24,}\b/gi;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi;
const HOME_PATH_RE = /\/(?:Users|home)\/[a-zA-Z0-9._-]+\//g;

function sanitizeFailureText(input: string): string {
  const stripped = input
    .replace(ANSI_ESCAPE_RE, "")
    .replace(BEARER_TOKEN_RE, "Bearer [redacted]")
    .replace(WS_URL_RE, "[redacted websocket url]")
    .replace(SECRET_PARAM_RE, "$1[redacted]")
    .replace(PRIVATE_IP_RE, "[redacted private ip]")
    .replace(UUID_RE, "[redacted id]")
    .replace(LONG_HEX_RE, "[redacted token]")
    .replace(HOME_PATH_RE, "/[redacted path]/");

  const lines = stripped
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const summary = lines[0] ?? "(no message)";
  return summary.length > 200 ? `${summary.slice(0, 197)}…` : summary;
}

function classifyFailure(message: string, stage: string | null): string {
  const normalized = message.toLowerCase();

  if (/429|rate limit|too many/i.test(normalized)) return "RATE_LIMIT";
  if (/401|403|unauthorized|forbidden/i.test(normalized)) return "AUTH_ERROR";
  if (/5\d\d|bad gateway|cluster is under heavy load|service unavailable/i.test(normalized))
    return "UPSTREAM_5XX";
  if (/4\d\d|bad request|not found/i.test(normalized)) return "UPSTREAM_4XX";
  if (/timeout|timed out|time out/i.test(normalized)) {
    if (stage === "connect_over_cdp") return "CONNECT_TIMEOUT";
    if (stage === "page_goto") return "NAVIGATION_TIMEOUT";
    return "TIMEOUT";
  }
  if (/websocket|cdp|connectovercdp/i.test(normalized)) return "CDP_CONNECT_ERROR";

  return "UNKNOWN";
}

function buildFailureInsights(
  entries: BenchmarkEntry[]
): ProviderFailureInsights | undefined {
  const failed = entries.filter((e) => !e.success);
  if (failed.length === 0) return undefined;

  const byStageMap = new Map<string, number>();
  const patternMap = new Map<
    string,
    {
      stage: string | null;
      messagePreview: string;
      fullMessage: string;
      count: number;
    }
  >();

  for (const e of failed) {
    const stageKey = e.error_stage?.trim() || "unknown";
    byStageMap.set(stageKey, (byStageMap.get(stageKey) ?? 0) + 1);

    const raw = e.error_message?.trim() ?? "";
    const fullMessage = sanitizeFailureText(raw);
    const messagePreview = fullMessage.length > 120 ? `${fullMessage.slice(0, 117)}…` : fullMessage;
    const dedupeKey = `${stageKey}::${fullMessage.slice(0, 400)}`;

    const prev = patternMap.get(dedupeKey);
    if (prev) {
      prev.count += 1;
    } else {
      patternMap.set(dedupeKey, {
        stage: e.error_stage,
        messagePreview,
        fullMessage,
        count: 1,
      });
    }
  }

  const byStage = [...byStageMap.entries()]
    .map(([stage, count]) => ({ stage, count }))
    .sort((a, b) => b.count - a.count);

  const patterns = [...patternMap.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, FAILURE_PATTERN_CAP);

  return { failureCount: failed.length, byStage, patterns };
}

export function getResultsDir(): string {
  return path.join(process.cwd(), "..", "results");
}

/**
 * A GitHub repository of results. The public one is read anonymously. A
 * private one (the team-only staging results) needs a token, and its
 * responses are never written to the shared fetch cache.
 */
export interface ResultsSource {
  repo: string;
  branch: string;
  token?: string;
}

export const PUBLIC_RESULTS_SOURCE: ResultsSource = {
  repo: RESULTS_GITHUB_REPO,
  branch: RESULTS_GITHUB_BRANCH,
};

function privateGitHubInit(token: string, accept: string): RequestInit {
  return {
    headers: { Authorization: `Bearer ${token}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28" },
    cache: "no-store",
  };
}

/** A failed GitHub read, with its HTTP status so callers can tell "not there" (404) from a real failure. */
export class GitHubReadError extends Error {
  constructor(readonly path: string, readonly status: number) {
    super(`Failed to fetch ${path}: ${status}`);
  }
}

export async function fetchFromGitHub(filePath: string, source: ResultsSource = PUBLIC_RESULTS_SOURCE): Promise<string> {
  const res = source.token
    ? await fetch(
        `https://api.github.com/repos/${source.repo}/contents/${filePath}?ref=${source.branch}`,
        privateGitHubInit(source.token, "application/vnd.github.raw+json"),
      )
    : await fetch(`https://raw.githubusercontent.com/${source.repo}/${source.branch}/${filePath}`, { next: { revalidate: 60 } });
  if (!res.ok) throw new GitHubReadError(filePath, res.status);
  return res.text();
}

interface GitHubContentItem {
  name: string;
  path: string;
  type: "file" | "dir";
}

/** `strict`: a failed read other than 404 throws instead of reading as an empty directory. */
export async function listFromGitHub(dirPath: string, source: ResultsSource = PUBLIC_RESULTS_SOURCE, strict = false): Promise<GitHubContentItem[]> {
  const url = `https://api.github.com/repos/${source.repo}/contents/${dirPath}?ref=${source.branch}`;
  const res = await fetch(url, source.token
    ? privateGitHubInit(source.token, "application/vnd.github+json")
    : { next: { revalidate: 60 } });
  if (strict && !res.ok && res.status !== 404) throw new GitHubReadError(dirPath, res.status);
  if (!res.ok) return [];
  const data = await res.json();
  if (!Array.isArray(data)) return [];
  return data.map((item: { name: string; path: string; type: string }) => ({
    name: item.name,
    path: item.path,
    type: item.type as "file" | "dir",
  }));
}

function parseJsonlLines(content: string): BenchmarkEntry[] {
  const entries: BenchmarkEntry[] = [];
  for (const line of content.trim().split("\n")) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const raw: any = JSON.parse(line);
      // Normalize legacy field name
      if (raw.total_agent_ms != null && raw.total_work_ms == null) {
        raw.total_work_ms = raw.total_agent_ms;
      }
      entries.push(raw as BenchmarkEntry);
    } catch {
      // skip malformed lines
    }
  }
  return entries;
}

async function loadEntriesFromGitHub(
  benchmark: "hello-browser" | "v0",
  date?: string,
  source: ResultsSource = PUBLIC_RESULTS_SOURCE
): Promise<{
  entries: BenchmarkEntry[];
  dateRange?: { min: string; max: string };
  providerRunDateMap: Map<string, string>;
  availableDates: string[];
}> {
  const providerMap = new Map<string, BenchmarkEntry[]>();
  const providerRunDateMap = new Map<string, string>();
  const availableDateSet = new Set<string>();
  const basePath = `results/${benchmark}`;

  // Structure: results/{benchmark}/{provider}/{date}/results.jsonl
  const providerDirs = await listFromGitHub(basePath, source);
  const dirs = providerDirs.filter(
    (e) => e.type === "dir" && !e.name.startsWith("_")
  );

  for (const dir of dirs) {
    const dateDirs = await listFromGitHub(`${basePath}/${dir.name}`, source);
    const dates = dateDirs
      .filter((e) => e.type === "dir" && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
      .map((e) => e.name)
      .sort()
      .reverse();

    for (const name of dates) availableDateSet.add(name);

    if (benchmark === "hello-browser") {
      // Latest run per provider, or the requested day when that provider has it.
      const latestDate = date && dates.includes(date) ? date : date ? undefined : dates[0];
      if (!latestDate) continue;

      const dateContents = await listFromGitHub(`${basePath}/${dir.name}/${latestDate}`, source);
      const concDirs = dateContents
        .filter((e) => e.type === "dir" && /^c\d+$/.test(e.name))
        .map((e) => e.name)
        .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));

      if (concDirs.length === 0) {
        try {
          const content = await fetchFromGitHub(`${basePath}/${dir.name}/${latestDate}/results.jsonl`, source);
          const lines = parseJsonlLines(content);
          for (const entry of lines) {
            entry._runDate = latestDate;
            const existing = providerMap.get(entry.provider) || [];
            existing.push(entry);
            providerMap.set(entry.provider, existing);
          }
        } catch { /* skip */ }
        continue;
      }

      for (const concDir of concDirs) {
        try {
          const content = await fetchFromGitHub(`${basePath}/${dir.name}/${latestDate}/${concDir}/results.jsonl`, source);
          const lines = parseJsonlLines(content);
          for (const entry of lines) {
            entry._runDate = latestDate;
            const existing = providerMap.get(entry.provider) || [];
            existing.push(entry);
            providerMap.set(entry.provider, existing);
          }
        } catch { /* skip */ }
      }
    } else {
      // v0: use latest date only
      const latestDate = dates[0];
      if (!latestDate) continue;

      try {
        const content = await fetchFromGitHub(`${basePath}/${dir.name}/${latestDate}/results.jsonl`, source);
        const lines = parseJsonlLines(content);
        for (const entry of lines) {
          const existing = providerMap.get(entry.provider) || [];
          existing.push(entry);
          providerMap.set(entry.provider, existing);
        }
        if (lines.length > 0) {
          providerRunDateMap.set(lines[0]!.provider, latestDate);
        }
      } catch { /* skip */ }
    }
  }

  const entries = Array.from(providerMap.values()).flat();
  let dateRange: { min: string; max: string } | undefined;
  if (entries.length > 0) {
    const dates = entries.map((e) => e.created_at).filter(Boolean).sort();
    dateRange = { min: dates[0]!, max: dates[dates.length - 1]! };
  }
  return { entries, dateRange, providerRunDateMap, availableDates: [...availableDateSet].sort() };
}

/** Bundled or deployed results: files on disk, or the build's index and GitHub (lib/results-store.ts). */
function localResultsStore(benchmark: "hello-browser" | "v0"): ResultsStore | null {
  const resultsDir = getResultsDir();
  // v0 is small and stays bundled.
  if (benchmark === "v0") return fs.existsSync(resultsDir) ? fsResultsStore(resultsDir) : null;
  return resultsStoreFor(benchmark, resultsDir);
}

function pushEntries(content: string, runDate: string, into: BenchmarkEntry[]): void {
  for (const line of content.trim().split("\n")) {
    try {
      const entry: BenchmarkEntry = JSON.parse(line);
      entry._runDate = runDate;
      into.push(entry);
    } catch { /* skip */ }
  }
}

async function loadEntriesFromStore(
  store: ResultsStore,
  benchmark: "hello-browser" | "v0",
  date?: string
): Promise<{
  entries: BenchmarkEntry[];
  dateRange?: { min: string; max: string };
  providerMetaMap: Map<string, VmMeta>;
  providerRunDateMap: Map<string, string>;
  availableDates: string[];
}> {
  const providerMap = new Map<string, BenchmarkEntry[]>();
  const providerMetaMap = new Map<string, VmMeta>();
  const providerRunDateMap = new Map<string, string>();
  const availableDateSet = new Set<string>();
  let dateRange: { min: string; max: string } | undefined;

  // Structure: results/{benchmark}/{provider}/{date}/results.jsonl
  const providerDirs = (await store.list(benchmark))
    .filter((e) => e.isDirectory && !e.name.startsWith("_"));

  // Read providers in parallel, then merge in directory order.
  const loaded = await Promise.all(providerDirs.map(async (dir) => {
    const providerPath = `${benchmark}/${dir.name}`;
    const dateDirs = (await store.list(providerPath))
      .filter((e) => e.isDirectory && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
      .map((e) => e.name)
      .sort()
      .reverse();
    const entries: BenchmarkEntry[] = [];
    let meta: string | null = null;
    let runDate: string | undefined;

    if (benchmark === "hello-browser") {
      // Latest run per provider, or the requested day when that provider has it.
      runDate = date && dateDirs.includes(date) ? date : date ? undefined : dateDirs[0];
      if (runDate) {
        const runDir = `${providerPath}/${runDate}`;
        const concDirs = (await store.list(runDir))
          .filter((e) => e.isDirectory && /^c\d+$/.test(e.name))
          .map((e) => e.name)
          .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
        const files = concDirs.length === 0
          ? [`${runDir}/results.jsonl`]
          : concDirs.map((concDir) => `${runDir}/${concDir}/results.jsonl`);
        const [contents, metaContent] = await Promise.all([
          Promise.all(files.map((file) => store.read(file))),
          store.read(`${runDir}/_meta.json`),
        ]);
        for (const content of contents) if (content != null) pushEntries(content, runDate, entries);
        meta = metaContent;
      }
    } else {
      // v0 and other benchmarks: use latest date only
      runDate = dateDirs[0];
      if (runDate) {
        const runDir = `${providerPath}/${runDate}`;
        const [content, metaContent] = await Promise.all([
          store.read(`${runDir}/results.jsonl`),
          store.read(`${runDir}/_meta.json`),
        ]);
        if (content != null) {
          for (const line of content.trim().split("\n")) {
            try {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const raw: any = JSON.parse(line);
              // Normalize legacy field name
              if (raw.total_agent_ms != null && raw.total_work_ms == null) {
                raw.total_work_ms = raw.total_agent_ms;
              }
              entries.push(raw as BenchmarkEntry);
            } catch { /* skip */ }
          }
        }
        meta = metaContent;
      }
    }
    return { dateDirs, entries, meta, runDate };
  }));

  for (const { dateDirs, entries, meta, runDate } of loaded) {
    for (const name of dateDirs) availableDateSet.add(name);
    let providerName: string | undefined;
    for (const entry of entries) {
      providerName = entry.provider;
      const existing = providerMap.get(entry.provider) || [];
      existing.push(entry);
      providerMap.set(entry.provider, existing);
    }
    if (!providerName) continue;
    if (benchmark !== "hello-browser" && runDate) providerRunDateMap.set(providerName, runDate);
    if (meta != null && (benchmark !== "hello-browser" || !providerMetaMap.has(providerName))) {
      try {
        providerMetaMap.set(providerName, JSON.parse(meta));
      } catch { /* skip */ }
    }
  }

  const allEntries = Array.from(providerMap.values()).flat();
  if (allEntries.length > 0) {
    const dates = allEntries.map((e) => e.created_at).filter(Boolean).sort();
    dateRange = { min: dates[0]!, max: dates[dates.length - 1]! };
  }

  return {
    entries: Array.from(providerMap.values()).flat(),
    dateRange,
    providerMetaMap,
    providerRunDateMap,
    availableDates: [...availableDateSet].sort(),
  };
}

async function readEntriesFromStore(store: ResultsStore, file: string, runDate: string): Promise<BenchmarkEntry[]> {
  const content = await store.read(file);
  if (content == null) return [];
  return parseJsonlLines(content).map((entry) => ({
    ...entry,
    _runDate: runDate,
  }));
}

function summarizeHistoricalPoint(
  allEntries: BenchmarkEntry[],
  date: string
): HistoricalProviderPoint | null {
  const entries = allEntries.filter(isMeasured);
  if (entries.length === 0) return null;

  const successful = entries.filter((e) => e.success);
  const successRate = (successful.length / entries.length) * 100;

  // ISO-8601 Zulu strings sort lexicographically, so string compare beats
  // allocating a Date per entry.
  let lastEntryAt: string | undefined;
  for (const e of entries) {
    if (e.created_at && (!lastEntryAt || e.created_at > lastEntryAt)) {
      lastEntryAt = e.created_at;
    }
  }

  const creationTimes = successful.map((e) => e.session_creation_ms ?? 0);
  const connectTimes = successful.map((e) => e.session_connect_ms ?? 0);
  const gotoTimes = successful.map((e) => e.page_goto_ms ?? 0);
  const scriptTimes = successful.map((e) => entryScriptMs(e) ?? 0);
  const releaseTimes = successful.map((e) => e.session_release_ms ?? 0);

  const medianCreationMs = median(creationTimes);
  const medianConnectMs = median(connectTimes);
  const medianGotoMs = median(gotoTimes);
  const medianScriptMs = median(scriptTimes);
  const medianReleaseMs = median(releaseTimes);

  const p90CreationMs = percentile(creationTimes, 0.90);
  const p90ConnectMs = percentile(connectTimes, 0.90);
  const p90GotoMs = percentile(gotoTimes, 0.90);
  const p90ScriptMs = percentile(scriptTimes, 0.90);
  const p90ReleaseMs = percentile(releaseTimes, 0.90);

  const p95CreationMs = percentile(creationTimes, 0.95);
  const p95ConnectMs = percentile(connectTimes, 0.95);
  const p95GotoMs = percentile(gotoTimes, 0.95);
  const p95ScriptMs = percentile(scriptTimes, 0.95);
  const p95ReleaseMs = percentile(releaseTimes, 0.95);

  const p99CreationMs = percentile(creationTimes, 0.99);
  const p99ConnectMs = percentile(connectTimes, 0.99);
  const p99GotoMs = percentile(gotoTimes, 0.99);
  const p99ScriptMs = percentile(scriptTimes, 0.99);
  const p99ReleaseMs = percentile(releaseTimes, 0.99);
  const sessionTotals = successful.map(phaseSumMs);

  return {
    date,
    lastEntryAt,
    totalRuns: entries.length,
    successRate,
    medianCreationMs,
    medianConnectMs,
    medianGotoMs,
    medianScriptMs,
    medianReleaseMs,
    p90CreationMs,
    p90ConnectMs,
    p90GotoMs,
    p90ScriptMs,
    p90ReleaseMs,
    p95CreationMs,
    p95ConnectMs,
    p95GotoMs,
    p95ScriptMs,
    p95ReleaseMs,
    p99CreationMs,
    p99ConnectMs,
    p99GotoMs,
    p99ScriptMs,
    p99ReleaseMs,
    // Headline: sum of phase medians. Tails: percentiles of per-session totals.
    totalTimeMs:
      medianCreationMs +
      medianConnectMs +
      medianGotoMs +
      medianScriptMs +
      medianReleaseMs,
    p90TotalMs: percentile(sessionTotals, 0.90),
    p95TotalMs: percentile(sessionTotals, 0.95),
    p99TotalMs: percentile(sessionTotals, 0.99),
  };
}

async function loadHistoricalLeaderboardFromStore(
  store: ResultsStore,
  benchmark: "hello-browser",
  concurrency?: number
): Promise<HistoricalLeaderboardResult> {
  const effectiveConcurrency = concurrency ?? 1;
  const dates = new Set<string>();
  const providers = (await store.list(benchmark))
    .filter((e) => e.isDirectory && !e.name.startsWith("_"));

  const perProvider = await Promise.all(providers.map(async (dir) => {
    const providerPath = `${benchmark}/${dir.name}`;
    const dateDirs = (await store.list(providerPath))
      .filter((e) => e.isDirectory && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
      .map((e) => e.name)
      .sort();

    // Every day of this provider at once; the store bounds remote requests.
    // Each day is summarized as soon as it is read, so its sessions can be freed.
    const days = await Promise.all(dateDirs.map(async (date) => {
      const runDir = `${providerPath}/${date}`;
      const hasConcDir = (await store.list(runDir)).some((e) => e.isDirectory && e.name === `c${effectiveConcurrency}`);
      const entries = hasConcDir
        ? await readEntriesFromStore(store, `${runDir}/c${effectiveConcurrency}/results.jsonl`, date)
        : effectiveConcurrency === 1
          ? await readEntriesFromStore(store, `${runDir}/results.jsonl`, date)
          : [];
      const filtered = entries.filter((entry) => !HIDDEN_PROVIDER_IDS.has(entry.provider));
      if (filtered.length === 0) return null;
      return { date, provider: filtered[0]!.provider, point: summarizeHistoricalPoint(filtered, date) };
    }));

    const points: HistoricalProviderPoint[] = [];
    let providerName: string | undefined;

    for (const day of days) {
      if (!day) continue;
      providerName = day.provider;
      if (!day.point) continue;
      dates.add(day.date);
      points.push(day.point);
    }
    return { providerName, points };
  }));

  const series = perProvider.flatMap(({ providerName, points }) => {
    if (!providerName || points.length === 0 || HIDDEN_PROVIDER_IDS.has(providerName)) {
      return [];
    }

    const meta = PROVIDER_META[providerName] || {
      displayName: providerName,
      url: "#",
    };

    return [{
      provider: providerName,
      displayName: meta.displayName,
      pricePerHour: getPricePerHour(providerName),
      perSessionFee: getPerSessionFee(providerName),
      points,
    }];
  });

  series.sort((a, b) => a.displayName.localeCompare(b.displayName));

  return {
    dates: [...dates].sort(),
    providers: series,
  };
}

async function loadHistoricalLeaderboardFromGitHub(
  benchmark: "hello-browser",
  concurrency?: number,
  source: ResultsSource = PUBLIC_RESULTS_SOURCE,
  strict = false
): Promise<HistoricalLeaderboardResult> {
  const basePath = `results/${benchmark}`;
  const effectiveConcurrency = concurrency ?? 1;
  const dates = new Set<string>();
  const series: HistoricalLeaderboardResult["providers"] = [];

  const providerDirs = await listFromGitHub(basePath, source, strict);
  const dirs = providerDirs.filter(
    (e) => e.type === "dir" && !e.name.startsWith("_")
  );

  for (const dir of dirs) {
    const dateDirs = await listFromGitHub(`${basePath}/${dir.name}`, source, strict);
    const runDates = dateDirs
      .filter((e) => e.type === "dir" && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
      .map((e) => e.name)
      .sort();

    const points: HistoricalProviderPoint[] = [];
    let providerName: string | undefined;

    for (const date of runDates) {
      const runPath = `${basePath}/${dir.name}/${date}`;
      const contents = await listFromGitHub(runPath, source, strict);
      const hasConcurrencyDirs = contents.some(
        (e) => e.type === "dir" && /^c\d+$/.test(e.name)
      );
      const resultPath = hasConcurrencyDirs
        ? `${runPath}/c${effectiveConcurrency}/results.jsonl`
        : effectiveConcurrency === 1
          ? `${runPath}/results.jsonl`
          : null;
      if (!resultPath) continue;

      try {
        const entries = parseJsonlLines(await fetchFromGitHub(resultPath, source)).map(
          (entry) => ({ ...entry, _runDate: date })
        );
        const filtered = entries.filter((entry) => !HIDDEN_PROVIDER_IDS.has(entry.provider));
        if (filtered.length === 0) continue;

        providerName = filtered[0]?.provider;
        const point = summarizeHistoricalPoint(filtered, date);
        if (!point) continue;
        dates.add(date);
        points.push(point);
      } catch (error) {
        // Skip missing concurrency levels and malformed runs. Strict callers
        // still fail on a read error, which would otherwise drop a day.
        if (strict && !(error instanceof GitHubReadError && error.status === 404)) throw error;
      }
    }

    if (!providerName || points.length === 0 || HIDDEN_PROVIDER_IDS.has(providerName)) {
      continue;
    }

    const meta = PROVIDER_META[providerName] || {
      displayName: providerName,
      url: "#",
    };
    series.push({
      provider: providerName,
      displayName: meta.displayName,
      pricePerHour: getPricePerHour(providerName),
      perSessionFee: getPerSessionFee(providerName),
      points,
    });
  }

  series.sort((a, b) => a.displayName.localeCompare(b.displayName));

  return {
    dates: [...dates].sort(),
    providers: series,
  };
}

const historicalInflight = new Map<string, Promise<HistoricalLeaderboardResult>>();
// Bounded: concurrency comes from public request parameters.
const remoteHistoricalCache = new Map<string, Promise<HistoricalLeaderboardResult>>();
const REMOTE_HISTORY_CACHE_LIMIT = 8;

function rememberRemoteHistory(key: string, result: Promise<HistoricalLeaderboardResult>): void {
  remoteHistoricalCache.set(key, result);
  if (remoteHistoricalCache.size > REMOTE_HISTORY_CACHE_LIMIT) {
    remoteHistoricalCache.delete(remoteHistoricalCache.keys().next().value!);
  }
  // A failed load is retried on the next request.
  result.catch(() => {
    if (remoteHistoricalCache.get(key) === result) remoteHistoricalCache.delete(key);
  });
}

export async function loadHistoricalLeaderboard(
  benchmark: "hello-browser" = "hello-browser",
  concurrency?: number,
  /** Reads this repository instead of the bundled or public results. */
  source?: ResultsSource,
  /** With `source`: fail on a read error instead of skipping that day. */
  options: { strict?: boolean } = {}
): Promise<HistoricalLeaderboardResult> {
  const strict = options.strict ?? false;
  // Provider pages and prefetched routes ask for the same history at once.
  const key = `${source?.repo ?? ""}:${benchmark}:${concurrency ?? ""}:${strict}`;
  const pending = historicalInflight.get(key);
  if (pending) return pending;
  const store = source ? null : localResultsStore(benchmark);
  // A deployment's remote results are fixed to its commit, so its history never changes.
  if (store?.kind === "remote") {
    const memo = remoteHistoricalCache.get(key);
    if (memo) return memo;
  }
  const result = (async () => {
    if (source) return loadHistoricalLeaderboardFromGitHub(benchmark, concurrency, source, strict);
    const built = store?.kind === "remote" ? readResultsHistory<HistoricalLeaderboardResult>(benchmark, concurrency ?? 1) : null;
    if (built) return built;
    if (store) return loadHistoricalLeaderboardFromStore(store, benchmark, concurrency);
    return loadHistoricalLeaderboardFromGitHub(benchmark, concurrency);
  })();
  if (store?.kind === "remote") rememberRemoteHistory(key, result);
  historicalInflight.set(key, result);
  try {
    return await result;
  } finally {
    historicalInflight.delete(key);
  }
}

function listBenchmarkDatesFromFs(benchmark: "v0"): string[] {
  const resultsDir = getResultsDir();
  const v0Dir = path.join(resultsDir, "v0");
  if (!fs.existsSync(v0Dir)) return [];
  return fs
    .readdirSync(v0Dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
    .map((e) => e.name)
    .sort()
    .reverse();
}

async function listBenchmarkDatesFromGitHub(benchmark: "v0"): Promise<string[]> {
  const items = await listFromGitHub("results/v0");
  return items
    .filter((e) => e.type === "dir" && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
    .map((e) => e.name)
    .sort()
    .reverse();
}

export async function listBenchmarkDates(
  benchmark: "v0"
): Promise<string[]> {
  const resultsDir = getResultsDir();
  if (fs.existsSync(resultsDir)) {
    return listBenchmarkDatesFromFs(benchmark);
  }
  return listBenchmarkDatesFromGitHub(benchmark);
}

export async function loadLeaderboard(
  benchmark: "hello-browser" | "v0" = "hello-browser",
  date?: string,
  _percentile: PercentileType = "median",
  sortBy: SortByType = "latency",
  concurrency?: number,
  /** Reads this repository instead of the bundled or public results. */
  source?: ResultsSource
): Promise<LeaderboardResult> {
  const v0Dates = await listBenchmarkDates("v0");
  const effectiveDate =
    benchmark === "v0" ? date || v0Dates[0] : date;

  const store = source ? null : localResultsStore(benchmark);
  const fsResult = store ? await loadEntriesFromStore(store, benchmark, effectiveDate) : null;
  const ghResult = !store ? await loadEntriesFromGitHub(benchmark, effectiveDate, source) : null;
  const allEntries = fsResult?.entries ?? ghResult?.entries ?? [];
  const dateRange = fsResult?.dateRange ?? ghResult?.dateRange;
  const providerMetaMap = fsResult?.providerMetaMap ?? new Map<string, VmMeta>();
  const providerRunDateMap =
    fsResult?.providerRunDateMap ?? ghResult?.providerRunDateMap ?? new Map<string, string>();

  // Discover available concurrency levels from entries
  const concurrencySet = new Set<number>();
  for (const e of allEntries) {
    concurrencySet.add(e.concurrency ?? 1);
  }
  const availableConcurrencyLevels = [...concurrencySet].sort((a, b) => a - b);

  // Filter entries by concurrency level (default to 1 for hello-browser)
  const effectiveConcurrency = concurrency ?? (benchmark === "hello-browser" ? 1 : undefined);
  const filteredEntries = (effectiveConcurrency != null
    ? allEntries.filter((e) => (e.concurrency ?? 1) === effectiveConcurrency)
    : allEntries
  ).filter((e) => !HIDDEN_PROVIDER_IDS.has(e.provider));

  // Use first available provider meta for the overall VM meta display
  const vmMeta = providerMetaMap.size > 0
    ? providerMetaMap.values().next().value
    : undefined;

  const providerMap = new Map<string, BenchmarkEntry[]>();
  for (const entry of filteredEntries) {
    const existing = providerMap.get(entry.provider) || [];
    existing.push(entry);
    providerMap.set(entry.provider, existing);
  }

  const stats: ProviderStats[] = [];

  for (const [provider, providerEntries] of providerMap) {
    const warmups = providerEntries.filter((e) => !isMeasured(e));
    const entries = providerEntries.filter(isMeasured);
    if (entries.length === 0) continue;
    const meta = PROVIDER_META[provider] || {
      displayName: provider,
      url: "#",
    };
    const successful = entries.filter((e) => e.success);
    const successRate = (successful.length / entries.length) * 100;

    // The cold start is the run's very first session. One per run-day. A
    // creation time is valid even when a later phase failed; the total needs
    // the whole session.
    const coldAll = warmups.filter((e) => e.cold_start === true);
    const coldCreated = coldAll.filter((e) => typeof e.session_creation_ms === "number");
    const coldComplete = coldAll.filter((e) => e.success);
    const coldStartCreationMs =
      coldCreated.length > 0 ? median(coldCreated.map((e) => e.session_creation_ms)) : null;
    const coldStartTotalMs = coldComplete.length > 0 ? median(coldComplete.map(phaseSumMs)) : null;

    const creationTimes = successful.map((e) => e.session_creation_ms ?? 0);
    const connectTimes = successful.map((e) => e.session_connect_ms ?? 0);
    const gotoTimes = successful.map((e) => e.page_goto_ms ?? 0);
    const scriptTimes = successful.map((e) => entryScriptMs(e) ?? 0);
    const releaseTimes = successful.map((e) => e.session_release_ms ?? 0);

    const medianCreationMs = median(creationTimes);
    const medianConnectMs = median(connectTimes);
    const medianGotoMs = median(gotoTimes);
    const medianScriptMs = median(scriptTimes);
    const medianReleaseMs = median(releaseTimes);

    const p90CreationMs = percentile(creationTimes, 0.90);
    const p90ConnectMs = percentile(connectTimes, 0.90);
    const p90GotoMs = percentile(gotoTimes, 0.90);
    const p90ScriptMs = percentile(scriptTimes, 0.90);
    const p90ReleaseMs = percentile(releaseTimes, 0.90);

    const p95CreationMs = percentile(creationTimes, 0.95);
    const p95ConnectMs = percentile(connectTimes, 0.95);
    const p95GotoMs = percentile(gotoTimes, 0.95);
    const p95ScriptMs = percentile(scriptTimes, 0.95);
    const p95ReleaseMs = percentile(releaseTimes, 0.95);

    const p99CreationMs = percentile(creationTimes, 0.99);
    const p99ConnectMs = percentile(connectTimes, 0.99);
    const p99GotoMs = percentile(gotoTimes, 0.99);
    const p99ScriptMs = percentile(scriptTimes, 0.99);
    const p99ReleaseMs = percentile(releaseTimes, 0.99);

    // v0 fields
    const extractTimes = successful.map((e) => e.extract_ms ?? 0);
    const crawlTimes = successful.map((e) => e.crawl_ms ?? 0);
    const formTimes = successful.map((e) => e.form_ms ?? 0);
    const workTimes = successful.map((e) => e.total_work_ms ?? 0);
    const medianExtractMs = median(extractTimes);
    const medianCrawlMs = median(crawlTimes);
    const medianFormMs = median(formTimes);
    const medianWorkMs = median(workTimes);

    // For v0, total = creation + connect + work + release
    // For hello-browser, total = creation + connect + goto + script + release
    const isV0 = medianWorkMs > 0;
    // The headline total is the sum of phase medians (what the site has
    // always shown and what the regression baselines are calibrated on). The
    // tails are percentiles of per-session totals: summing per-phase tails
    // describes a session that never happened, since the slow phases usually
    // belong to different sessions.
    const totalTimeMs = isV0
      ? medianCreationMs + medianConnectMs + medianWorkMs + medianReleaseMs
      : medianCreationMs + medianConnectMs + medianGotoMs + medianScriptMs + medianReleaseMs;
    const sessionTotals = successful.map((e) =>
      isV0
        ? (e.session_creation_ms ?? 0) + (e.session_connect_ms ?? 0) + (e.total_work_ms ?? 0) + (e.session_release_ms ?? 0)
        : phaseSumMs(e)
    );
    const p90TotalMs = percentile(sessionTotals, 0.90);
    const p95TotalMs = percentile(sessionTotals, 0.95);
    const p99TotalMs = percentile(sessionTotals, 0.99);

    const successfulEntries = entries.filter((e) => e.success);
    const durationsMs = successfulEntries.map(
      (e) =>
        e.session_creation_ms +
        e.session_connect_ms +
        e.page_goto_ms +
        entryScriptMs(e) +
        e.session_release_ms
    );
    let medianCostUsd: number | null = null;
    const withCostUsd = successfulEntries.filter(
      (e): e is typeof e & { cost_usd: number } =>
        typeof (e as { cost_usd?: number }).cost_usd === "number"
    );
    if (withCostUsd.length > 0) {
      const costs = withCostUsd.map((e) => e.cost_usd);
      const sorted = [...costs].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      medianCostUsd =
        sorted.length % 2 !== 0
          ? sorted[mid]!
          : (sorted[mid - 1]! + sorted[mid]!) / 2;
    } else if (durationsMs.length > 0) {
      medianCostUsd = getMedianCostUsd(provider, durationsMs);
    }

    // Derive runDate from filtered entries (handles different dates per concurrency level)
    const runDate = entries[0]?._runDate ?? providerRunDateMap.get(provider);
    const failureInsights = buildFailureInsights(entries);
    stats.push({
      provider,
      displayName: meta.displayName,
      url: meta.url,
      ...(meta.disclaimer ? { disclaimer: meta.disclaimer } : {}),
      ...(meta.browserRegion ? { browserRegion: meta.browserRegion } : {}),
      ...(runDate ? { runDate } : {}),
      vmMeta: providerMetaMap.get(provider),
      totalRuns: entries.length,
      concurrency: entries[0]?.concurrency ?? 1,
      successRate,
      ...(failureInsights ? { failureInsights } : {}),
      medianCreationMs,
      medianConnectMs,
      medianGotoMs,
      medianScriptMs,
      medianReleaseMs,
      p90CreationMs,
      p90ConnectMs,
      p90GotoMs,
      p90ScriptMs,
      p90ReleaseMs,
      p95CreationMs,
      p95ConnectMs,
      p95GotoMs,
      p95ScriptMs,
      p95ReleaseMs,
      p99CreationMs,
      p99ConnectMs,
      p99GotoMs,
      p99ScriptMs,
      p99ReleaseMs,
      totalTimeMs,
      p90TotalMs,
      p95TotalMs,
      p99TotalMs,
      sessionMs: sessionTotals,
      medianExtractMs,
      medianCrawlMs,
      medianFormMs,
      medianWorkMs,
      medianCostUsd,
      pricePerHour: getPricePerHour(provider),
      perSessionFee: getPerSessionFee(provider),
      warmupRuns: warmups.length,
      coldStartCreationMs,
      coldStartTotalMs,
      rank: 0,
    });
  }

  const totalKey =
    _percentile === "p99"
      ? "p99TotalMs"
      : _percentile === "p95"
        ? "p95TotalMs"
        : _percentile === "p90"
          ? "p90TotalMs"
          : "totalTimeMs";

  const compare = (a: ProviderStats, b: ProviderStats): number => {
    if (sortBy === "reliability") {
      if (b.successRate !== a.successRate) return b.successRate - a.successRate;
    } else if (sortBy === "price") {
      const ca = a.pricePerHour ?? Infinity;
      const cb = b.pricePerHour ?? Infinity;
      if (ca !== cb) return ca - cb;
      const fa = a.perSessionFee ?? 0;
      const fb = b.perSessionFee ?? 0;
      if (fa !== fb) return fa - fb;
    }
    return (a[totalKey] as number) - (b[totalKey] as number);
  };
  // A provider with no successful run has no timings, so its totals of 0
  // would sort it first. It goes after the others, in name order, unranked.
  const sorted = sortRanked(stats, hasSuccessfulRuns, compare, (a, b) =>
    a.displayName.localeCompare(b.displayName)
  );
  // Assign ranks with ties: providers sharing the same sort value get the same rank
  const getSortValue = (s: ProviderStats): number => {
    if (sortBy === "price") {
      const price = (s.pricePerHour ?? Infinity) * 1e6 + (s.perSessionFee ?? 0);
      return price;
    }
    if (sortBy === "reliability") {
      // Primary: success rate (desc), secondary: total latency (asc) for tiebreaking
      return -s.successRate * 1e9 + (s[totalKey] as number);
    }
    return s[totalKey] as number;
  };
  let currentRank = 1;
  sorted.forEach((s, i) => {
    if (!hasSuccessfulRuns(s)) {
      s.rank = 0;
      return;
    }
    if (i > 0 && getSortValue(s) !== getSortValue(sorted[i - 1])) {
      currentRank = i + 1;
    }
    s.rank = currentRank;
  });

  // Collect unique VM configs by region
  const uniqueVmMetas: VmMeta[] = [];
  const seenRegions = new Set<string>();
  for (const meta of providerMetaMap.values()) {
    const key = `${meta.cloud ?? ""}::${meta.region ?? ""}::${meta.instance_type ?? ""}`;
    if (!seenRegions.has(key)) {
      seenRegions.add(key);
      uniqueVmMetas.push(meta);
    }
  }

  const metadata: LeaderboardMetadata = {
    availableDates: benchmark === "hello-browser"
      ? (fsResult?.availableDates ?? ghResult?.availableDates ?? [])
      : v0Dates,
    availableConcurrencyLevels,
    vmMeta,
    vmMetas: uniqueVmMetas.length > 0 ? uniqueVmMetas : undefined,
  };
  if (effectiveDate && (benchmark !== "hello-browser" || metadata.availableDates?.includes(effectiveDate))) {
    metadata.date = effectiveDate;
  }
  if (dateRange) {
    metadata.dateRange = dateRange;
  }

  return { providers: sorted, metadata };
}
