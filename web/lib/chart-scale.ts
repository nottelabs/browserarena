// Axis, tooltip and histogram helpers shared by the latency charts.
// Durations are milliseconds throughout. Sub-second scales stay in
// milliseconds, so a 56 ms phase never reads as "0.1s" or "0.0s".

const NICE_FACTORS = [1, 2, 2.5, 5, 10];

/** Rounds a raw step up to 1, 2, 2.5 or 5 times a power of ten. */
export function niceStep(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const factor = NICE_FACTORS.find((candidate) => raw / pow <= candidate * (1 + 1e-9)) ?? 10;
  return factor * pow;
}

// Number(...) drops trailing zeros; `|| 0` turns -0 into 0.
const trim = (value: number, digits: number) => String(Number(value.toFixed(digits)) || 0);

/** One measured duration, for tooltips and labels. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  if (Math.abs(ms) < 10) return `${trim(ms, 1)} ms`;
  if (Math.abs(Math.round(ms)) < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

/**
 * A tick on a duration scale whose top is `scaleMax` ms: one unit for every
 * tick, only the decimals each tick needs. Compact ("400ms", "1.5s") so a
 * narrow axis never wraps the unit onto a second line.
 */
export function formatDurationTick(ms: number, scaleMax: number): string {
  return scaleMax < 1000 ? `${trim(ms, 1)}ms` : `${trim(ms / 1000, 2)}s`;
}

/** A duration interval such as "40–45 ms" or "1.5–2s". */
export function formatDurationRange(start: number, end: number, scaleMax: number): string {
  return scaleMax < 1000
    ? `${trim(start, 1)}–${trim(end, 1)} ms`
    : `${trim(start / 1000, 2)}–${trim(end / 1000, 2)}s`;
}

export type Axis = {
  domain: [number, number];
  ticks: number[];
};

/** A zero-based axis with round ticks and a top tick just above the largest value. */
export function niceAxis(values: number[], tickCount = 4, emptyTop = 1): Axis {
  const observed = Math.max(0, ...values.filter((value) => Number.isFinite(value)));
  const max = observed > 0 ? observed * 1.08 : emptyTop;
  const step = niceStep(max / tickCount);
  const top = Math.max(step, Math.ceil(max / step - 1e-9) * step);
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, index) => index * step);
  return { domain: [0, top], ticks };
}

export type DurationAxis = Axis & { format: (ms: number) => string };

/** A zero-based duration axis whose ticks share one unit: milliseconds below one second, seconds above. */
export function durationAxis(values: number[], tickCount = 4): DurationAxis {
  const axis = niceAxis(values, tickCount, 1000);
  return { ...axis, format: (ms) => formatDurationTick(ms, axis.domain[1]) };
}

export type HistogramBin = {
  start: number;
  end: number;
  count: number;
  /** The last bin also holds every sample above the 90th percentile. */
  open: boolean;
};

/**
 * Bins from the fastest sample up to the 90th percentile. Bins start at the
 * fastest sample rather than at zero, so a 40–70 ms spread fills the chart
 * instead of sitting behind four empty bins. Slower samples share the last bin.
 */
export function histogramBins(values: number[], targetBins = 8): HistogramBin[] {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!sorted.length) return [];
  const min = sorted[0]!;
  const max = sorted[sorted.length - 1]!;
  const p90 = sorted[Math.max(0, Math.ceil(0.9 * sorted.length) - 1)]!;
  // When most samples are identical, the tail is the only spread to show.
  const cap = p90 > min ? p90 : max;
  const span = cap - min;
  const step = niceStep(span > 0 ? span / targetBins : Math.max(Math.abs(min), 1) / targetBins);
  const first = Math.floor(min / step + 1e-9) * step;
  const bins: HistogramBin[] = [];
  for (let index = 0; index < 100; index += 1) {
    const start = first + index * step;
    const end = first + (index + 1) * step;
    const last = end > cap;
    // The outer bins are unbounded, so float error at an edge never drops a sample.
    const count = sorted.filter((value) => (index === 0 || value >= start) && (last || value < end)).length;
    bins.push({ start, end, count, open: last && max >= end });
    if (last) break;
  }
  return bins;
}
