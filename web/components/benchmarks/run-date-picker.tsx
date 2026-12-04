"use client";

import { useEffect, useState } from "react";
import { track, type Benchmark } from "@/lib/analytics";
import { PrefetchLinks, useBenchmarkNavigation } from "./benchmark-navigation";

const formatDate = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

export function RunDatePicker({
  dates,
  selectedDate,
  benchmark,
  pathname,
  query = {},
  partialDates = [],
  param = "date",
  runs,
}: {
  dates: string[];
  selectedDate: string;
  benchmark: Benchmark;
  pathname: string;
  query?: Record<string, string>;
  partialDates?: string[];
  /** Query parameter that selects a run. */
  param?: string;
  /** Runs that are not one per date, newest first; replaces `dates`. */
  runs?: { value: string; label: string }[];
}) {
  const { pending, navigate } = useBenchmarkNavigation();
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => { setHydrated(true); }, []);
  if (!selectedDate) return null;
  const labels = new Map(runs?.map((run) => [run.value, run.label]));
  const options = runs ? runs.map((run) => run.value) : [...new Set(dates.length ? dates : [selectedDate])].sort().reverse();
  const label = (date: string) => labels.get(date) ?? `${formatDate(date)}${partialDates.includes(date) ? " (partial)" : ""}`;
  if (options.length < 2) return <span data-run-date="">{label(selectedDate)}</span>;
  const hrefs = options.filter((date) => date !== selectedDate).slice(0, 8).map((date) => {
    const params = new URLSearchParams(query);
    params.set(param, date);
    return `${pathname}?${params}`;
  });
  return (
    <>
    <PrefetchLinks hrefs={hrefs} />
    <select
      aria-label="Run date"
      data-run-date=""
      disabled={!hydrated || pending}
      value={options.includes(selectedDate) ? selectedDate : options[0]}
      onChange={(event) => {
        const params = new URLSearchParams(query);
        params.set(param, event.target.value);
        track("run_day_selected", { benchmark, date: event.target.value });
        navigate(`${pathname}?${params}`);
      }}
    >
      {options.map((date) => <option key={date} value={date}>{label(date)}</option>)}
    </select>
    </>
  );
}
