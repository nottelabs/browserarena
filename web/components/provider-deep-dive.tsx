"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { Bar, BarChart, CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";
import { ExternalLink } from "lucide-react";
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";
import { BenchmarkSectionHeader } from "@/components/benchmarks/section-header";
import { BenchmarkTablePanel } from "@/components/benchmarks/table-panel";
import { BENCHMARK_TITLES } from "@/components/benchmarks/benchmark-title";
import styles from "@/components/benchmarks/benchmark.module.css";
import captchaStyles from "@/components/benchmarks/captcha.module.css";
import { ProxyViolinChart } from "@/components/proxy-violin-chart";
import { track, withNotteUtm } from "@/lib/analytics";
import { calendarDates, filterDatesToRange, HISTORY_RANGES, isIsolatedPoint, type HistoryRangeKey } from "@/lib/history-range";
import { hasSuccessfulRuns } from "@/lib/ranking";
import { proxyProviderColor } from "@/lib/proxy-violin";
import { SUCCESS_WORDS } from "@/lib/captcha-leaderboard";
import { AGENT_ACTION_LABELS, AGENT_ACTION_TYPES } from "@/lib/browser-throughput-shared";
import { durationAxis, formatDuration, formatDurationRange, formatDurationTick, histogramBins, niceAxis } from "@/lib/chart-scale";
import type { HistoricalProviderPoint } from "@/lib/data-shared";
import type { ProviderInfo } from "@/lib/providers";
import type { ActionPercentiles, PhaseSamples, ProviderCaptcha, ProviderLifecycle, ProviderProxy, ProviderThroughput } from "@/lib/provider-page-data";
import { COUNTRY_NAMES, PROXY_COUNTRIES } from "../../src/benchmarks/proxy-get/schema";

type LatencyView = "median" | "p95" | "p99";
type LifecycleMetric = "total" | "create" | "connect" | "goto" | "release";
type ThroughputMetric = "aps" | "task" | "screenshot";
type ProxyMetric = "get" | "byte" | "cost";
/** What a series measures: a duration in ms, a rate such as actions/s, or a cost in USD. */
type Unit = "ms" | "rate" | "usd";

const LIFECYCLE_METRICS: { key: LifecycleMetric; label: string }[] = [
  { key: "total", label: "Total" },
  { key: "create", label: "Create" },
  { key: "connect", label: "Connect" },
  { key: "goto", label: "Goto" },
  { key: "release", label: "Release" },
];

const THROUGHPUT_METRICS: { key: ThroughputMetric; label: string }[] = [
  { key: "aps", label: "Actions/s" },
  { key: "task", label: "Task" },
  { key: "screenshot", label: "Screenshot" },
];

const PROXY_METRICS: { key: ProxyMetric; label: string }[] = [
  { key: "get", label: "Complete GET" },
  { key: "byte", label: "First byte" },
  { key: "cost", label: "Cost / success" },
];

const PHASE_KEY: Record<LatencyView, Record<LifecycleMetric, keyof HistoricalProviderPoint>> = {
  median: { total: "totalTimeMs", create: "medianCreationMs", connect: "medianConnectMs", goto: "medianGotoMs", release: "medianReleaseMs" },
  p95: { total: "p95TotalMs", create: "p95CreationMs", connect: "p95ConnectMs", goto: "p95GotoMs", release: "p95ReleaseMs" },
  p99: { total: "p99TotalMs", create: "p99CreationMs", connect: "p99ConnectMs", goto: "p99GotoMs", release: "p99ReleaseMs" },
};

const buttonClass = (active: boolean) =>
  `shrink-0 rounded-[3px] border px-3 py-1.5 text-[0.68rem] font-medium transition-colors ${
    active
      ? "border-foreground bg-foreground text-background"
      : "border-foreground/25 bg-background text-muted-foreground hover:border-foreground/50 hover:text-foreground"
  }`;

const formatDay = (ymd: string) => {
  const [, month, day] = ymd.split("-");
  return month && day ? `${month}/${day}` : ymd;
};

const formatCost = (value: number) => `$${value.toFixed(5)}`;
const formatRate = (value: number) => value.toFixed(2);
const formatRateTick = (value: number) => String(Number(value.toFixed(2)) || 0);
const formatValue = (unit: Unit, value: number) => unit === "ms" ? formatDuration(value) : unit === "usd" ? formatCost(value) : formatRate(value);

function axisFor(unit: Unit, values: number[]) {
  if (unit === "ms") return durationAxis(values);
  return { ...niceAxis(values), format: unit === "usd" ? formatCost : formatRateTick };
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(Math.ceil(p * sorted.length) - 1, sorted.length - 1);
  return sorted[Math.max(0, index)];
}

function summary(values: number[]) {
  return {
    median: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    p99: percentile(values, 0.99),
  };
}

function MetricButtons<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: { key: T; label: string }[];
  onChange: (key: T) => void;
}) {
  return <div className="mt-3 flex flex-wrap gap-1.5" aria-label={label}>
    {options.map((option) => <button key={option.key} type="button" aria-pressed={option.key === value} onClick={() => onChange(option.key)} className={buttonClass(option.key === value)}>{option.label}</button>)}
  </div>;
}

function SeriesLine({ rows, color, metricLabel, unit }: {
  rows: { label: string; value: number | null; gap?: boolean }[];
  color: string;
  metricLabel: string;
  unit: Unit;
}) {
  // A workload change is a null point, so the line stops instead of joining the two targets.
  const plotted = rows.flatMap((row, index) => row.gap ? [{ label: `\u200b${index}`, value: null }, row] : [row]);
  const config = { value: { label: metricLabel, color } } satisfies ChartConfig;
  const values = plotted.map((row) => row.value);
  const axis = axisFor(unit, values.filter((value): value is number => typeof value === "number"));
  return <ChartContainer config={config} className="aspect-auto! h-[260px] w-full">
    <LineChart data={plotted} margin={{ left: 0, right: 16, top: 8 }}>
      <CartesianGrid vertical={false} strokeDasharray="2 2" />
      <XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={8} minTickGap={16} tickFormatter={(value) => String(value).startsWith("\u200b") ? "" : String(value)} />
      <YAxis tickLine={false} axisLine={false} tickMargin={8} width={60} domain={axis.domain} ticks={axis.ticks} interval={0} tickFormatter={(value) => axis.format(Number(value))} />
      <ChartTooltip content={<ChartTooltipContent formatter={(value) => <div className="flex w-full items-center justify-between gap-4">
        <span className="text-muted-foreground">{metricLabel}</span>
        <span className="font-mono font-medium tabular-nums text-foreground">{formatValue(unit, Number(value))}</span>
      </div>} />} />
      <Line
        type="monotone"
        dataKey="value"
        stroke="var(--color-value)"
        strokeWidth={2}
        isAnimationActive={false}
        dot={({ key, cx, cy, index }) => typeof cx === "number" && typeof cy === "number" && (plotted.length <= 14 || isIsolatedPoint(values, index ?? 0))
          ? <circle key={key} cx={cx} cy={cy} r={2} fill="var(--color-value)" />
          : <g key={key} />}
        connectNulls={false}
      />
    </LineChart>
  </ChartContainer>;
}

function Distribution({ values, color, unit, noun }: {
  values: number[];
  color: string;
  unit: Exclude<Unit, "usd">;
  noun: string;
}) {
  const bins = histogramBins(values);
  const top = bins.at(-1)?.end ?? 0;
  // Every bin label shares the unit of the slowest bin edge.
  const tick = (value: number) => unit === "ms" ? formatDurationTick(value, top) : formatRateTick(value);
  const rows = bins.map((bin) => ({
    label: bin.open ? `≥ ${tick(bin.start)}` : tick(bin.start),
    range: bin.open ? `≥ ${tick(bin.start)}` : unit === "ms" ? formatDurationRange(bin.start, bin.end, top) : `${tick(bin.start)}–${tick(bin.end)}`,
    count: bin.count,
  }));
  const config = { count: { label: noun, color } } satisfies ChartConfig;
  if (!rows.length) return <p className="py-16 text-center text-sm text-muted-foreground">No successful runs on this day.</p>;
  const peak = Math.max(1, ...rows.map((row) => row.count));
  return <ChartContainer config={config} className="aspect-auto! h-[260px] w-full">
    <BarChart data={rows} margin={{ left: 0, right: 8, top: 8 }}>
      <CartesianGrid vertical={false} strokeDasharray="2 2" />
      <XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={8} minTickGap={12} />
      <YAxis tickLine={false} axisLine={false} tickMargin={8} width={32} allowDecimals={false} domain={[0, peak]} />
      <ChartTooltip content={<ChartTooltipContent labelFormatter={(_, payload) => String(payload?.[0]?.payload?.range ?? "")} />} />
      <Bar dataKey="count" fill="var(--color-count)" isAnimationActive={false} radius={2} />
    </BarChart>
  </ChartContainer>;
}

function RangeButtons({ range, setRange, benchmark }: { range: HistoryRangeKey; setRange: (range: HistoryRangeKey) => void; benchmark: "session-performance" | "browser-throughput" | "proxy-performance" }) {
  return <div className="flex flex-wrap gap-1.5" aria-label="History range">
    {HISTORY_RANGES.map((option) => <button key={option.key} type="button" aria-pressed={option.key === range} onClick={() => { setRange(option.key); track("history_range_selected", { benchmark, range: option.key }); }} className={buttonClass(option.key === range)}>{option.label}</button>)}
  </div>;
}

function LifecycleSection({ data, color }: { data: ProviderLifecycle | null; color: string }) {
  const [range, setRange] = useState<HistoryRangeKey>("1w");
  const [metric, setMetric] = useState<LifecycleMetric>("total");
  const [view, setView] = useState<LatencyView>("median");
  const dates = useMemo(() => calendarDates(data?.points.map((point) => point.date) ?? []), [data]);
  const activeRange = HISTORY_RANGES.find((option) => option.key === range) ?? HISTORY_RANGES[0];
  const visible = useMemo(() => filterDatesToRange(dates, activeRange.days, dates[0] ?? "1970-01-01"), [activeRange.days, dates]);
  const samples = data?.samples[metric] ?? [];
  const stats = summary(samples);
  const rows = visible.map((date) => {
    const point = data?.points.find((item) => item.date === date);
    const raw = point && hasSuccessfulRuns(point) ? point[PHASE_KEY[view][metric]] : null;
    return { label: formatDay(date), value: typeof raw === "number" ? raw : null };
  });
  return <section id="lifecycle" className="mb-12 scroll-mt-24">
    <BenchmarkSectionHeader chart title="Browser Lifecycle" description={data ? `Showing ${visible.length} run ${visible.length === 1 ? "date" : "dates"} from the ${activeRange.label.toLowerCase()}.` : "No lifecycle runs for this provider."} controls={data ? <RangeButtons range={range} setRange={setRange} benchmark="session-performance" /> : undefined} />
    {data && <div className={styles.charts}>
      <section>
        <div data-benchmark-panel="history" className="flex h-full flex-col">
          <div data-panel-header>
            <h3 className="text-[0.72rem] font-semibold uppercase tracking-widest text-foreground">{LIFECYCLE_METRICS.find((item) => item.key === metric)?.label}</h3>
            <p className="text-muted-foreground">{data.runs ? `${((data.successes / data.runs) * 100).toFixed(1)}% success · ${data.successes}/${data.runs} runs${data.day ? ` · ${formatDay(data.day)}` : ""}` : "No measured runs on this day."} Lower is better.</p>
            <MetricButtons label="Lifecycle phase" value={metric} options={LIFECYCLE_METRICS} onChange={(key) => { setMetric(key); track("history_metric_selected", { benchmark: "session-performance", metric: key }); }} />
            <MetricButtons label="Percentile" value={view} options={(["median", "p95", "p99"] as const).map((key) => ({ key, label: `${key === "median" ? "Median" : key.toUpperCase()} ${stats[key] == null ? "—" : formatDuration(stats[key])}` }))} onChange={(key) => { setView(key); track("percentile_selected", { benchmark: "session-performance", percentile: key }); }} />
          </div>
          <SeriesLine rows={rows} color={color} metricLabel={LIFECYCLE_METRICS.find((item) => item.key === metric)?.label ?? "Latency"} unit="ms" />
        </div>
      </section>
      <section>
        <div data-benchmark-panel="distribution" className="flex h-full flex-col">
          <div data-panel-header>
            <h3 className="text-[0.72rem] font-semibold uppercase tracking-widest text-foreground">Sessions</h3>
            <p className="text-muted-foreground">{data.day ? `${formatDay(data.day)} · ` : ""}Successful {metric === "total" ? "sessions" : `${metric} times`}. Each bar is a count.</p>
          </div>
          <Distribution values={samples} color={color} unit="ms" noun="Sessions" />
        </div>
      </section>
    </div>}
  </section>;
}

function ThroughputSection({ data, color }: { data: ProviderThroughput | null; color: string }) {
  const [range, setRange] = useState<HistoryRangeKey>("1w");
  const [metric, setMetric] = useState<ThroughputMetric>("aps");
  const [view, setView] = useState<LatencyView>("median");
  const dates = useMemo(() => calendarDates(data?.points.map((point) => point.date) ?? []), [data]);
  const activeRange = HISTORY_RANGES.find((option) => option.key === range) ?? HISTORY_RANGES[0];
  const visible = useMemo(() => filterDatesToRange(dates, activeRange.days, dates[0] ?? "1970-01-01"), [activeRange.days, dates]);
  const samples = metric === "aps" ? data?.actionsPerSecond ?? [] : metric === "task" ? data?.taskMs ?? [] : data?.screenshotMs ?? [];
  const stats = summary(samples);
  const unit: Unit = metric === "aps" ? "rate" : "ms";
  const rows = visible.map((date) => {
    const point = data?.points.find((item) => item.date === date);
    const triple = !point ? null : metric === "aps" ? point.actionsPerSecond : metric === "task" ? point.taskMs : point.screenshotMs;
    return { label: formatDay(date), value: triple && triple.samples > 0 ? triple[view] : null };
  });
  const actionRows = AGENT_ACTION_TYPES.map((type) => {
    const action: ActionPercentiles | undefined = data?.actions[type];
    return { action: AGENT_ACTION_LABELS[type], value: action && action.samples > 0 ? action[view] : null };
  });
  const actionAxis = durationAxis(actionRows.flatMap((row) => row.value == null ? [] : [row.value]));
  return <section id="throughput" className="mb-12 scroll-mt-24">
    <BenchmarkSectionHeader chart title="Browser Throughput" description={data ? `Showing ${visible.length} run ${visible.length === 1 ? "date" : "dates"} from the ${activeRange.label.toLowerCase()}.` : "No throughput runs for this provider."} controls={data ? <RangeButtons range={range} setRange={setRange} benchmark="browser-throughput" /> : undefined} />
    {data && <div className={styles.charts}>
      <section>
        <div data-benchmark-panel="history" className="flex h-full flex-col">
          <div data-panel-header>
            <h3 className="text-[0.72rem] font-semibold uppercase tracking-widest text-foreground">{THROUGHPUT_METRICS.find((item) => item.key === metric)?.label}</h3>
            <p className="text-muted-foreground">{data.runs ? `${((data.successes / data.runs) * 100).toFixed(1)}% success · ${data.successes}/${data.runs} sessions${data.day ? ` · ${formatDay(data.day)}` : ""}` : "No measured sessions on this day."} {metric === "aps" ? "Higher is better." : "Lower is better."}</p>
            <MetricButtons label="Throughput metric" value={metric} options={THROUGHPUT_METRICS} onChange={(key) => { setMetric(key); track("history_metric_selected", { benchmark: "browser-throughput", metric: key }); }} />
            <MetricButtons label="Percentile" value={view} options={(["median", "p95", "p99"] as const).map((key) => ({ key, label: `${key === "median" ? "Median" : key.toUpperCase()} ${stats[key] == null ? "—" : formatValue(unit, stats[key])}` }))} onChange={(key) => { setView(key); track("percentile_selected", { benchmark: "browser-throughput", percentile: key }); }} />
          </div>
          <SeriesLine rows={rows} color={color} metricLabel={THROUGHPUT_METRICS.find((item) => item.key === metric)?.label ?? "Throughput"} unit={unit} />
        </div>
      </section>
      <section>
        <div data-benchmark-panel="distribution" className="flex h-full flex-col">
          <div data-panel-header>
            <h3 className="text-[0.72rem] font-semibold uppercase tracking-widest text-foreground">{metric === "screenshot" ? "Screenshot actions" : "Sessions"}</h3>
            <p className="text-muted-foreground">{data.day ? `${formatDay(data.day)} · ` : ""}{metric === "screenshot" ? "Successful screenshots." : "Successful sessions."} Each bar is a count.</p>
          </div>
          <Distribution values={samples} color={color} unit={unit} noun={metric === "screenshot" ? "Screenshots" : "Sessions"} />
        </div>
      </section>
      <section data-chart-span="row">
        <div data-benchmark-panel="ranking" className="flex flex-col">
          <div data-panel-header>
            <h3 className="text-[0.72rem] font-semibold uppercase tracking-widest text-foreground">Per-action latency</h3>
            <p className="text-muted-foreground">{view === "median" ? "Median" : view.toUpperCase()} of each action{data.day ? ` on ${formatDay(data.day)}` : ""}. Lower is better.</p>
          </div>
          <ChartContainer config={{ value: { label: "Latency", color } }} className="aspect-auto! h-[280px] w-full">
            <BarChart data={actionRows} margin={{ left: 0, right: 8, top: 8 }}>
              <CartesianGrid vertical={false} strokeDasharray="2 2" />
              <XAxis dataKey="action" tickLine={false} axisLine={false} tickMargin={8} />
              <YAxis tickLine={false} axisLine={false} tickMargin={8} width={60} domain={actionAxis.domain} ticks={actionAxis.ticks} interval={0} tickFormatter={(value) => actionAxis.format(Number(value))} />
              <ChartTooltip content={<ChartTooltipContent formatter={(value) => <div className="flex w-full items-center justify-between gap-4">
                <span className="text-muted-foreground">{view === "median" ? "Median" : view.toUpperCase()}</span>
                <span className="font-mono font-medium tabular-nums text-foreground">{formatDuration(Number(value))}</span>
              </div>} />} />
              <Bar dataKey="value" fill={color} isAnimationActive={false} radius={2} />
            </BarChart>
          </ChartContainer>
        </div>
      </section>
    </div>}
  </section>;
}

function ProxySection({ data, color, slug }: { data: ProviderProxy; color: string; slug: string }) {
  const [range, setRange] = useState<HistoryRangeKey>("1m");
  const [metric, setMetric] = useState<ProxyMetric>("get");
  const dates = data.history.map((day) => day.date);
  const activeRange = HISTORY_RANGES.find((option) => option.key === range) ?? HISTORY_RANGES[0];
  const visible = useMemo(() => filterDatesToRange(dates, activeRange.days, dates[0] ?? "1970-01-01"), [activeRange.days, dates]);
  const unit: Unit = metric === "cost" ? "usd" : "ms";
  const rows = (() => {
    const plotted: { label: string; value: number | null; gap?: boolean }[] = [];
    let previousKey: string | null = null;
    for (const date of visible) {
      const day = data.history.find((item) => item.date === date);
      const value = !day ? null : metric === "get" ? day.medianGetMs : metric === "byte" ? day.medianFirstByteMs : day.costPerSuccessUsd;
      const gap = Boolean(day?.workloadKey && previousKey && day.workloadKey !== previousKey);
      if (day?.workloadKey) previousKey = day.workloadKey;
      plotted.push({ label: formatDay(date), value, gap });
    }
    return plotted;
  })();
  return <section id="proxy" className="scroll-mt-24">
    <BenchmarkSectionHeader chart title="Proxy Performance" description={data.status === "absent" ? "No proxy runs for this provider." : `${COUNTRY_NAMES[data.country]}. ${data.history.length ? `Showing ${visible.length} run ${visible.length === 1 ? "date" : "dates"} from the ${activeRange.label.toLowerCase()}.` : ""}`} controls={<div className="flex flex-wrap items-center gap-1.5">
      {PROXY_COUNTRIES.map((country) => <Link key={country} href={`/provider/${slug}?country=${country}#proxy`} prefetch={true} aria-current={country === data.country ? "page" : undefined} className={buttonClass(country === data.country)}>{country}</Link>)}
      {data.history.length > 0 && <RangeButtons range={range} setRange={setRange} benchmark="proxy-performance" />}
    </div>} />
    {data.status === "unsupported" && <p className="rounded-[3px] border-[1.5px] border-foreground bg-background px-4 py-6 text-sm text-muted-foreground">{data.note}</p>}
    {data.status === "measured" && <div className={styles.charts}>
      <section>
        <div data-benchmark-panel="history" className="flex h-full flex-col">
          <div data-panel-header>
            <h3 className="text-[0.72rem] font-semibold uppercase tracking-widest text-foreground">{PROXY_METRICS.find((item) => item.key === metric)?.label}</h3>
            <p className="text-muted-foreground">{metric === "cost" ? "Estimated cost per successful GET." : "Median latency by run date. Lower is better."}</p>
            <MetricButtons label="Proxy metric" value={metric} options={PROXY_METRICS} onChange={(key) => { setMetric(key); track("history_metric_selected", { benchmark: "proxy-performance", metric: key }); }} />
          </div>
          {rows.some((row) => row.value != null) ? <SeriesLine rows={rows} color={color} metricLabel={PROXY_METRICS.find((item) => item.key === metric)?.label ?? "Proxy"} unit={unit} /> : <p className="py-16 text-center text-sm text-muted-foreground">No measured downloads in this range.</p>}
        </div>
      </section>
      <section>
        {data.stats ? <ProxyViolinChart providers={[data.stats]} countryName={COUNTRY_NAMES[data.country]} timeoutMs={data.stats.samples[0]?.timeout_ms ?? 30000} /> : <div data-benchmark-panel="distribution" className="flex h-full items-center justify-center"><p className="text-sm text-muted-foreground">No downloads on the latest day.</p></div>}
      </section>
    </div>}
  </section>;
}

const formatRunDate = (value: string) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" }).format(new Date(value));
const captchaSeconds = (ms: number | null) => ms === null ? "–" : `${(ms / 1000).toFixed(1)}s`;
const captchaPercent = (successes: number, attempted: number) => attempted ? `${Math.round(successes / attempted * 100)}%` : "–";

function CaptchaSection({ data, name }: { data: ProviderCaptcha; name: string }) {
  const { campaign, row, columns } = data;
  const measured = data.status === "measured" && campaign && row;
  const description = measured
    ? `${campaign.latest ? "Latest run" : "Last run with this provider"} ${formatRunDate(campaign.startedAt)} · ${campaign.rounds} fresh sessions per CAPTCHA.`
    : data.status === "unsupported" ? "No native CAPTCHA solving." : "No CAPTCHA runs for this provider.";
  return <section id="captcha" className="mt-12 scroll-mt-24">
    <BenchmarkSectionHeader chart title={BENCHMARK_TITLES.captcha} description={description} />
    {data.status === "unsupported" && <p className="rounded-[3px] border-[1.5px] border-foreground bg-background px-4 py-6 text-sm text-muted-foreground">{data.note}</p>}
    {measured && <>
      <p className="mb-3 text-sm text-muted-foreground">
        <strong className="font-semibold text-foreground">{captchaPercent(row.successes, row.attempted)}</strong> success · {row.successes} of {row.attempted} attempts
        {row.rank !== null && <> · ranked <strong className="font-semibold text-foreground">#{row.rank}</strong> of {data.ranked}</>}
        {row.medianMs !== null && <> · median {captchaSeconds(row.medianMs)}</>}
      </p>
      <BenchmarkTablePanel label={`${name} CAPTCHA results`}>
        <div className={`${styles.tableScroll} ${captchaStyles.region}`} role="region" aria-label={`${name} CAPTCHA results by type`} tabIndex={0}>
          <table className="w-full text-left text-[0.78rem] tabular-nums" style={{ minWidth: 640 }}>
            <caption className="sr-only">{`${name} CAPTCHA results for the campaign started ${formatRunDate(campaign.startedAt)}, by CAPTCHA type.`}</caption>
            <thead><tr>{["#", "CAPTCHA", "Success signal", "Rounds", "Success", "Median"].map((label) => <th key={label} scope="col" className="whitespace-nowrap">{label}</th>)}</tr></thead>
            <tbody>{columns.map((column, index) => {
              const result = row.results.find((item) => item.type === column.id);
              if (!result) return null;
              const word = SUCCESS_WORDS[column.signal];
              return <tr key={column.id} style={{ cursor: "default" }}>
                <td>{index + 1}</td>
                <th scope="row" className="whitespace-nowrap">{column.label}</th>
                <td className="text-muted-foreground">{column.signal_label}</td>
                <td>
                  <ol className={captchaStyles.rounds} aria-label="Rounds" style={{ marginLeft: "auto" }}>{result.rounds.map((round) =>
                    <li key={round.key} data-outcome={round.outcome} data-label={round.label} aria-label={round.label} tabIndex={0} />)}</ol>
                </td>
                <td title={`${result.successes} of ${result.attempted} ${word}${result.notRun ? `, ${result.notRun} not run` : ""}`}>
                  {result.successes} / {result.attempted}
                  {result.cleanupErrors > 0 && <span className={captchaStyles.stat}>{result.cleanupErrors} cleanup failure{result.cleanupErrors === 1 ? "" : "s"}</span>}
                </td>
                <td>{captchaSeconds(result.medianMs)}</td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      </BenchmarkTablePanel>
    </>}
  </section>;
}

export function ProviderDeepDive({ provider, slug, lifecycle, throughput, proxy, captcha }: {
  provider: ProviderInfo;
  slug: string;
  lifecycle: ProviderLifecycle | null;
  throughput: ProviderThroughput | null;
  proxy: ProviderProxy;
  captcha: ProviderCaptcha;
}) {
  const color = proxyProviderColor(provider.id);
  // Sections stream in after navigation, too late for the browser's own jump to
  // a link's hash such as #captcha from the CAPTCHA leaderboard.
  useEffect(() => {
    const id = decodeURIComponent(window.location.hash.slice(1));
    if (id) document.getElementById(id)?.scrollIntoView();
  }, []);
  return <>
    <header className="mb-8 flex items-center gap-3">
      {provider.logo && <span className={`inline-flex size-10 items-center justify-center overflow-hidden rounded-[3px] ${provider.id === "NOTTE" ? "bg-black p-[2px]" : ""}`}><img src={provider.logo} alt="" decoding="sync" className="size-full object-contain" /></span>}
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">{provider.displayName}</h1>
        <a href={withNotteUtm(provider.url, "leaderboard")} target="_blank" rel="noopener noreferrer" className="mt-1 inline-flex items-center gap-1 text-[0.75rem] text-muted-foreground hover:text-foreground">
          {provider.url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "")}
          <ExternalLink className="size-3" aria-hidden="true" />
        </a>
      </div>
    </header>
    <LifecycleSection data={lifecycle} color={color} />
    <ThroughputSection data={throughput} color={color} />
    <ProxySection data={proxy} color={color} slug={slug} />
    <CaptchaSection data={captcha} name={provider.displayName} />
  </>;
}
