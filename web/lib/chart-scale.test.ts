/**
 * Unit tests for the shared latency axis, tooltip and histogram helpers.
 *
 *   cd web && npm test
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  durationAxis,
  formatDuration,
  formatDurationRange,
  formatDurationTick,
  histogramBins,
  niceStep,
} from "./chart-scale";

test("niceStep rounds up to 1, 2, 2.5 or 5 times a power of ten", () => {
  assert.equal(niceStep(3.75), 5);
  assert.equal(niceStep(24.3), 25);
  assert.equal(niceStep(891), 1000);
  assert.equal(niceStep(0.18), 0.2);
  assert.equal(niceStep(100), 100);
  assert.equal(niceStep(0), 1);
});

test("formatDuration keeps millisecond precision below one second", () => {
  assert.equal(formatDuration(56.4), "56 ms");
  assert.equal(formatDuration(4.24), "4.2 ms");
  assert.equal(formatDuration(999.4), "999 ms");
  assert.equal(formatDuration(999.6), "1.00s");
  assert.equal(formatDuration(3456), "3.46s");
});

test("sub-second axes tick in milliseconds", () => {
  const axis = durationAxis([56, 72, 90]);
  assert.deepEqual(axis.domain, [0, 100]);
  assert.deepEqual(axis.ticks, [0, 25, 50, 75, 100]);
  assert.deepEqual(axis.ticks.map(axis.format), ["0ms", "25ms", "50ms", "75ms", "100ms"]);
});

test("second-scale axes tick in seconds without padded decimals", () => {
  const axis = durationAxis([2400, 3300]);
  assert.deepEqual(axis.domain, [0, 4000]);
  assert.deepEqual(axis.ticks.map(axis.format), ["0s", "1s", "2s", "3s", "4s"]);
  const tight = durationAxis([1200]);
  assert.deepEqual(tight.ticks.map(tight.format), ["0s", "0.5s", "1s", "1.5s"]);
});

test("an empty axis still has a usable range", () => {
  const axis = durationAxis([]);
  assert.deepEqual(axis.domain, [0, 1000]);
  assert.deepEqual(axis.ticks.map(axis.format), ["0s", "0.25s", "0.5s", "0.75s", "1s"]);
});

test("tick and range units follow the scale, not the value", () => {
  assert.equal(formatDurationTick(500, 4000), "0.5s");
  assert.equal(formatDurationTick(500, 900), "500ms");
  assert.equal(formatDurationRange(40, 45, 75), "40–45 ms");
  assert.equal(formatDurationRange(1500, 2000, 3000), "1.5–2s");
});

test("histogram bins start at the fastest sample, not at zero", () => {
  const values = [
    ...Array(2).fill(32),
    ...Array(18).fill(42),
    ...Array(46).fill(53),
    ...Array(29).fill(61),
    ...Array(5).fill(140),
  ];
  const bins = histogramBins(values);
  const step = bins[0]!.end - bins[0]!.start;
  assert.ok(bins[0]!.start <= 32 && bins[0]!.start > 32 - step, `first bin starts at ${bins[0]!.start}`);
  assert.ok(bins[0]!.count > 0);
  assert.ok(bins.every((bin) => Math.abs(bin.end - bin.start - step) < 1e-9));
  assert.equal(bins.reduce((sum, bin) => sum + bin.count, 0), values.length);
  // The slow tail shares the last bin instead of stretching the axis to 140 ms.
  assert.equal(bins.at(-1)!.open, true);
  assert.ok(bins.at(-1)!.start < 140);
  assert.ok(bins.at(-1)!.count >= 5);
});

test("histogram counts every sample exactly once", () => {
  const values = Array.from({ length: 200 }, (_, index) => 0.3 + index * 0.0137);
  const bins = histogramBins(values);
  assert.equal(bins.reduce((sum, bin) => sum + bin.count, 0), values.length);
  assert.ok(bins.length >= 5 && bins.length <= 12, `${bins.length} bins`);
});

test("histogram shows the tail when most samples are identical", () => {
  const values = [...Array(95).fill(50), 100, 200, 300, 400, 500];
  const bins = histogramBins(values);
  assert.ok(bins.length > 1);
  assert.equal(bins.at(-1)!.open, false);
  assert.equal(bins.reduce((sum, bin) => sum + bin.count, 0), values.length);
});

test("histogram of identical samples is a single bin", () => {
  const bins = histogramBins([50, 50, 50]);
  assert.equal(bins.length, 1);
  assert.equal(bins[0]!.count, 3);
  assert.equal(bins[0]!.open, false);
  assert.deepEqual(histogramBins([]), []);
});
