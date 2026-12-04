/**
 * Backtest of the regression detector against the real committed results.
 *
 * These assertions are the calibration record. If you change a threshold in
 * `DEFAULT_CONFIG`, this test tells you exactly which historical incidents you
 * started or stopped catching. Treat a diff here as a decision, not a chore.
 *
 *   cd web && npm test
 */

import test from "node:test";
import assert from "node:assert/strict";

import { loadHistoricalLeaderboard } from "./data";
import type { HistoricalProviderPoint } from "./data-shared";
import {
  breachingMetricsAt,
  escalatedMetricsAt,
  evaluateSeries,
  DEFAULT_CONFIG,
  type MetricKey,
  type RegressionConfig,
} from "./regression";

const CONCURRENCY = 1;

// The rules as first calibrated: 2 of 3 run-days, no one-day fast path.
const NO_FAST_PATH: Partial<RegressionConfig> = { fastPath: false };

// The cron commits new results every day. Freeze the history at the date these
// assertions were calibrated on, so tomorrow's run cannot change the backtest.
const SNAPSHOT_DATE = "2026-09-09";

async function pointsFor(
  provider: string,
  snapshotDate = SNAPSHOT_DATE,
  concurrency = CONCURRENCY
): Promise<HistoricalProviderPoint[]> {
  const history = await loadHistoricalLeaderboard("hello-browser", concurrency);
  const series = history.providers.find((p) => p.provider === provider);
  assert.ok(series, `no history for ${provider}`);
  return series.points.filter((p) => p.date <= snapshotDate);
}

/** Replays the edge-triggered dedup and returns "<date>/<metrics>" per open event. */
function openEvents(
  points: HistoricalProviderPoint[],
  config?: Partial<RegressionConfig>
): string[] {
  const events: string[] = [];
  for (let i = 0; i < points.length; i++) {
    const today = breachingMetricsAt(points, i, config);
    if (today === null) continue;
    const yesterday = breachingMetricsAt(points, i - 1, config);
    const opened = [...today].filter((m) => !yesterday?.has(m));
    if (opened.length) events.push(`${points[i].date}/${opened.join("+")}`);
  }
  return events;
}

function breachingOn(
  points: HistoricalProviderPoint[],
  date: string,
  config?: Partial<RegressionConfig>
): Set<MetricKey> | null {
  const index = points.findIndex((p) => p.date === date);
  assert.ok(index >= 0, `no run on ${date}`);
  return breachingMetricsAt(points, index, config);
}

test("Notte: the 2026-09-05 release regression opens exactly one alert", async () => {
  const points = await pointsFor("NOTTE");

  // The whole incident produces ONE Slack message, not one per day for five
  // days. The fast path opens it on its first day (25ms -> 1071ms); 2 of 3
  // alone opened it a day later. It also opens the 08-29 spike (below).
  assert.deepEqual(openEvents(points), [
    "2026-08-20/goto",
    "2026-08-29/creation+goto",
    "2026-09-05/release",
  ]);
  assert.deepEqual(openEvents(points, NO_FAST_PATH), ["2026-08-20/goto", "2026-09-06/release"]);
});

test("Notte: 2026-08-29 one-day spike alerts on the day and recovers the next", async () => {
  const points = await pointsFor("NOTTE");

  // creation 132 -> 960, goto 85 -> 622, back to normal on 08-30. 2 of 3 alone
  // stays silent here. The fast path reports it the same day, and it closes on
  // 08-30: the price of not waiting a day on a 770ms run (2026-12-04), accepted
  // on purpose.
  assert.deepEqual([...breachingOn(points, "2026-08-29")!].sort(), ["creation", "goto"]);
  for (const date of ["2026-08-30", "2026-08-31"]) {
    assert.deepEqual([...breachingOn(points, date)!], [], `still open on ${date}`);
  }
  for (const date of ["2026-08-29", "2026-08-30", "2026-08-31"]) {
    assert.deepEqual([...breachingOn(points, date, NO_FAST_PATH)!], [], `2 of 3 alerted on ${date}`);
  }
});

test("Notte: 2026-09-01 connect blip does not alert", async () => {
  const points = await pointsFor("NOTTE");
  for (const date of ["2026-09-01", "2026-09-02", "2026-09-03"]) {
    assert.deepEqual([...breachingOn(points, date)!], [], `alerted on ${date}`);
  }
});

test("Notte: onset day 2026-09-05 needs the fast path", async () => {
  const points = await pointsFor("NOTTE");

  // 1 of 3 recent days breaching, so 2 of 3 waits a day. The jump (25ms ->
  // 1071ms) clears the fast path's 2x and 300ms.
  assert.deepEqual([...breachingOn(points, "2026-09-05")!], ["release"]);
  assert.deepEqual([...breachingOn(points, "2026-09-05", NO_FAST_PATH)!], []);
});

test("Notte: the 2026-12-04 one-day jump opens on the day it ran", async () => {
  // c1 total 327ms -> 770ms and c10 creation 303ms -> 801ms, both on one run.
  // No phase clears the fast path at c1, so the c1 alert names the total.
  const c1 = await pointsFor("NOTTE", "2026-12-04", 1);
  assert.deepEqual([...breachingOn(c1, "2026-12-04")!], ["total"]);
  assert.deepEqual([...breachingOn(c1, "2026-12-04", NO_FAST_PATH)!], []);

  const series = evaluateSeries(
    c1,
    { provider: "NOTTE", displayName: "Notte", concurrency: 1 },
    new Date("2026-12-04T12:00:00Z")
  );
  const total = series.breaches.find((b) => b.metric === "total");
  assert.ok(total, "expected a total breach");
  assert.equal(total.fast, true);
  // The alert quotes the run that jumped, not the 3-day median around it.
  assert.equal(Math.round(total.latest), 770);
  assert.ok(total.ratio >= DEFAULT_CONFIG.fastRatio, `ratio ${total.ratio}`);

  const c10 = await pointsFor("NOTTE", "2026-12-04", 10);
  const c10Breaches = breachingOn(c10, "2026-12-04")!;
  assert.ok(c10Breaches.has("creation"), "expected c10 creation to open");
  assert.ok(!breachingOn(c10, "2026-12-03")!.has("creation"), "creation was not open the day before");
});

test("Notte: from 09-06 the release breach stays open and is not re-alerted", async () => {
  const points = await pointsFor("NOTTE");

  for (const date of ["2026-09-06", "2026-09-07", "2026-09-08", "2026-09-09"]) {
    assert.deepEqual(
      [...breachingOn(points, date)!],
      ["release"],
      `expected a lone release breach on ${date}`
    );
  }

  // The breach opened on 09-05; the rest are silent.
  const after0905 = openEvents(points).filter((e) => e > "2026-09-05/z");
  assert.deepEqual(after0905, []);

  // It stays at the same level, so it is never reported as worse either.
  for (const date of ["2026-09-06", "2026-09-07", "2026-09-08", "2026-09-09"]) {
    const index = points.findIndex((p) => p.date === date);
    assert.deepEqual(escalatedMetricsAt(points, index), [], `escalated on ${date}`);
  }
});

test("Notte: the alert names the culprit phase, not the derived total", async () => {
  const points = await pointsFor("NOTTE");
  const breaching = breachingOn(points, "2026-09-09")!;

  // total (383ms -> 1426ms) breaches too, but is suppressed so one root cause
  // produces one alert.
  assert.ok(breaching.has("release"));
  assert.ok(!breaching.has("total"));
});

test("Notte: the regression cannot poison its own baseline", async () => {
  const points = await pointsFor("NOTTE");
  const index = points.findIndex((p) => p.date === "2026-09-09");
  const series = evaluateSeries(
    points.slice(0, index + 1),
    { provider: "NOTTE", displayName: "Notte", concurrency: CONCURRENCY },
    new Date("2026-09-09T12:00:00Z")
  );

  const release = series.breaches.find((b) => b.metric === "release");
  assert.ok(release, "expected a release breach");

  // Four regressed days sit inside the baseline window by 09-09, but the
  // baseline is a median over 28 days, so it holds at the pre-regression value.
  assert.ok(
    release.baseline < 60,
    `baseline drifted to ${release.baseline}ms — poisoning guard failed`
  );
  assert.ok(release.ratio > 10, `expected a large ratio, got ${release.ratio}`);
  assert.equal(release.onsetDate, "2026-09-05");
  assert.equal(series.status, "degraded");
});

test("Tilion: cold start, then noise floor, then the real jump", async () => {
  const points = await pointsFor("TILION");

  // Only 12 run-days of history. The first 9 cannot be judged at all, and
  // `unknown` never pages — this is the cold-start guarantee for a newly
  // added provider.
  assert.equal(breachingOn(points, "2026-09-03"), null);

  // release sits at 6-8ms for days: ratios touch 1.3x but the delta is ~2ms,
  // so the absolute floor keeps it quiet.
  assert.deepEqual([...breachingOn(points, "2026-09-07")!], []);

  // 6.5ms -> 134ms is huge, but it is one day. Still silent, by design.
  assert.deepEqual([...breachingOn(points, "2026-09-08")!], []);

  // Second bad day: release (-> 85ms) and the success-rate collapse to 58%.
  const latest = breachingOn(points, "2026-09-09")!;
  assert.ok(latest.has("release"), "expected the real release jump to breach");
  assert.ok(latest.has("successRate"), "expected the success-rate collapse to breach");
});

test("stale data is reported as stale, and staleness outranks degraded", async () => {
  const points = await pointsFor("NOTTE");

  // Same regressed data, evaluated a week later: the actionable fact becomes
  // the dead cron, not the latency.
  const series = evaluateSeries(
    points,
    { provider: "NOTTE", displayName: "Notte", concurrency: CONCURRENCY },
    new Date("2026-09-16T12:00:00Z")
  );
  assert.equal(series.status, "stale");
  assert.ok(series.ageHours! > DEFAULT_CONFIG.stalenessHours);

  // A stale series still carries breaches, computed from its last known data.
  // Anything reporting on breaches must therefore check `status` first, or it
  // will describe old numbers as an active regression in the same breath as
  // saying the data is stale.
  assert.ok(series.breaches.length > 0, "expected stale series to retain breaches");
});

test("cold start reports unknown and never pages", async () => {
  const points = await pointsFor("NOTTE");
  const short = points.slice(0, DEFAULT_CONFIG.minBaselineDays + DEFAULT_CONFIG.recentDays - 1);

  const series = evaluateSeries(
    short,
    { provider: "NEW", displayName: "New Provider", concurrency: CONCURRENCY },
    new Date(`${short[short.length - 1].date}T12:00:00Z`)
  );
  assert.equal(series.status, "unknown");
  assert.equal(series.reason, "insufficient_history");
  assert.deepEqual(series.breaches, []);

  assert.equal(breachingMetricsAt(short, short.length - 1), null);
});

test("Browser Use: a breach whose latest day dipped under the threshold still has an onset", async () => {
  // 2026-10-10 and 10-11 breached `connect`; 10-12 recovered to just under the
  // threshold. K-of-N still calls it breached, so the onset must point at the
  // last breaching run, not come back null because today happened to be clean.
  const points = await pointsFor("BROWSER_USE", "2026-10-12");

  const series = evaluateSeries(
    points,
    { provider: "BROWSER_USE", displayName: "Browser Use", concurrency: CONCURRENCY },
    new Date("2026-10-12T12:00:00Z")
  );
  const connect = series.breaches.find((b) => b.metric === "connect");
  assert.ok(connect, "expected connect to be breached");
  assert.deepEqual(
    connect.recent.map((r) => r.breached),
    [true, true, false]
  );
  assert.equal(connect.onsetDate, "2026-10-10");
  assert.equal(connect.breachAgeDays, 2);
  assert.match(series.summary, /since 2026-10-/);

  // A metric with no breaching day in the recent window must not report an
  // onset from older history.
  for (const m of series.metrics) {
    if (m.recent.some((r) => r.breached)) continue;
    assert.equal(m.onsetDate, null, `${m.metric} is clean but has an onset`);
    assert.equal(m.breachAgeDays, 0);
  }
});

test("onset reaches back past the recent window when the latest day is clean", async () => {
  const template = (await pointsFor("NOTTE"))[0];
  const day = (n: number, creation: number): HistoricalProviderPoint => ({
    ...template,
    date: `2026-01-${String(n).padStart(2, "0")}`,
    lastEntryAt: undefined,
    medianCreationMs: creation,
  });
  // 10 clean days, then 3 breaching days, then one clean day. The recent
  // window (days 12-14) breaches 2 of 3, and the episode began on day 11.
  const points = [
    ...Array.from({ length: 10 }, (_, i) => day(i + 1, 100)),
    day(11, 300),
    day(12, 300),
    day(13, 300),
    day(14, 100),
  ];

  const series = evaluateSeries(
    points,
    { provider: "SYNTH", displayName: "Synthetic", concurrency: CONCURRENCY },
    new Date("2026-01-14T12:00:00Z")
  );
  const creation = series.breaches.find((b) => b.metric === "creation");
  assert.ok(creation, "expected creation to be breached");
  assert.equal(creation.onsetDate, "2026-01-11");
  assert.equal(creation.breachAgeDays, 3);
});

function synthetic(template: HistoricalProviderPoint, creations: number[]): HistoricalProviderPoint[] {
  return creations.map((creation, i) => ({
    ...template,
    date: `2026-01-${String(i + 1).padStart(2, "0")}`,
    lastEntryAt: undefined,
    medianCreationMs: creation,
  }));
}

function escalationsByDay(points: HistoricalProviderPoint[]): string[] {
  return points.flatMap((p, i) =>
    escalatedMetricsAt(points, i).map(
      (e) => `${p.date}/${e.metric} ${e.previousWorst}->${e.latest} since ${e.onsetDate}`
    )
  );
}

test("an open regression that keeps getting worse is reported again", async () => {
  const template = (await pointsFor("NOTTE"))[0];
  // Opens at 300 (2 of 3 on day 12), holds, then 500, 520 and 800.
  const points = synthetic(template, [
    ...Array(10).fill(100),
    300, 300, 300, 300,
    500, // 1.67x and +200 over the worst day so far: worse
    520, // under 1.5x of 500: quiet
    800, // 1.54x and +280 over 520: worse again
  ]);

  assert.deepEqual(openEvents(points), ["2026-01-12/creation"]);
  assert.deepEqual(escalationsByDay(points), [
    "2026-01-15/creation 300->500 since 2026-01-12",
    "2026-01-17/creation 520->800 since 2026-01-12",
  ]);
});

test("escalation compares with the runs that opened the breach", async () => {
  const template = (await pointsFor("NOTTE"))[0];
  // 390 is under the fast path (+290), so the breach opens on 180 (2 of 3).
  // 300 is worse than 180 but not than 390: quiet.
  const points = synthetic(template, [...Array(10).fill(100), 390, 180, 300]);
  assert.deepEqual(openEvents(points), ["2026-01-12/creation"]);
  assert.deepEqual(escalationsByDay(points), []);

  // A closed episode's peak does not count: 1000 opens and recovers, 400 opens
  // again (2 of 3 with the 1000 run), and 650 is worse than this episode's 400.
  const again = synthetic(template, [...Array(10).fill(100), 1000, 100, 400, 650]);
  assert.deepEqual(openEvents(again), ["2026-01-11/creation", "2026-01-13/creation"]);
  assert.deepEqual(escalationsByDay(again), ["2026-01-14/creation 400->650 since 2026-01-13"]);
});

test("escalation needs an open breach the day before", async () => {
  const template = (await pointsFor("NOTTE"))[0];

  // A fast-path open is an open event, not an escalation, even when it is huge.
  const jump = synthetic(template, [...Array(10).fill(100), 100, 100, 2000]);
  assert.deepEqual(openEvents(jump), ["2026-01-13/creation"]);
  assert.deepEqual(escalationsByDay(jump), []);

  // Small absolute steps on a fast metric stay quiet: 80 -> 120 is 1.5x but +40.
  const small = synthetic(template, [...Array(10).fill(20), 80, 80, 80, 120]);
  assert.deepEqual(openEvents(small), ["2026-01-12/creation"]);
  assert.deepEqual(escalationsByDay(small), []);
});

test("no-data series is unknown, not a false alarm", () => {
  const series = evaluateSeries(
    [],
    { provider: "EMPTY", displayName: "Empty", concurrency: CONCURRENCY },
    new Date()
  );
  assert.equal(series.status, "unknown");
  assert.equal(series.reason, "no_data");
});
