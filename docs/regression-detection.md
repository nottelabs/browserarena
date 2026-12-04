# Regression detection

## Why this exists

On 2026-09-05 Notte's `session_release_ms` median jumped **25ms → 1071ms** and
stayed there. Nobody noticed for five days. Nothing in this repo watched for
latency regressions, success-rate drops, or a benchmark cron that had silently
died.

## The endpoint

```
https://www.browserarena.ai/api/health
```

**Use the `www.` host.** The apex 307-redirects, and monitors that don't follow
redirects record the 307 as either up or down — both wrong.

| Param | Default | Values |
|---|---|---|
| `provider` | `notte` | any provider slug (`browser-use`) or key (`BROWSER_USE`), or `all` |
| `concurrency` | `1` | `1`, `10` |
| `benchmark` | `hello-browser` | `hello-browser` |

The HTTP status carries the signal, so Better Stack / Checkly / Cronitor /
UptimeRobot alert on it with no custom code:

| Status | HTTP | Meaning |
|---|---|---|
| `ok` | 200 | within baseline |
| `unknown` | 200 | not enough history to judge — **never pages** |
| `degraded` | 503 | a sustained regression, or one run over the fast-path thresholds |
| `stale` | 503 | no results for >36h — the cron is probably dead |

Every response also carries `X-Health-Status` and `X-Health-Age-Hours` for
monitors that match on headers rather than JSON.

Responses are CDN-cached — 300s when healthy, 60s when degraded. A regression
stays open for days, and an uncached 503 would mean every uptime check
re-parses the full result history for the duration of the incident. Caching a
failure is safe here because results only change on redeploy and each Vercel
deployment gets its own cache, so a stale 503 cannot outlive the fix.

### Putting an uptime monitor on it

Point the monitor at `https://www.browserarena.ai/api/health` and let it alert
on any non-2xx. Nothing else needs configuring. Two things worth setting:

- **Check every 3-5 minutes, not every 30 seconds.** The underlying data changes
  once a day, so faster polling buys nothing.
- **Request timeout of 10s or more.** Steady-state responses are ~150ms, but a
  cold start has to read the full history.

Note that during a sustained regression the monitor stays red for as long as the
breach is open, then goes green on its own once the baseline washes out (see
*Known limitation*) — a green monitor means "no longer anomalous", not
necessarily "fixed".

```console
$ curl -s -o /dev/null -w '%{http_code}\n' https://www.browserarena.ai/api/health
503
$ curl -s https://www.browserarena.ai/api/health | jq -r .summary
Notte session release 26ms -> 1.07s (41.2x) since 2026-09-05
```

## How detection works

The hard requirement is telling a **sustained step change** apart from a
**one-day spike**. On 2026-08-29 Notte's creation time went 132ms → 960ms and
goto 85ms → 622ms, then returned to normal the next day. A day-over-day check
fires on that, trains everyone to ignore the channel, and *still* misses the
real 09-05 regression.

So a metric is only in breach when **all** of the following hold:

- **Baseline** — median of daily medians over the last **28 run-days**, ending
  **3 days before** the recent window. A persisting regression can never
  contribute to the baseline it is measured against. Median, not mean, so one
  1745ms spike day can't drag it.
- **Persistence** — at least **2 of the last 3 run-days** breach. This is the
  rule that kills spikes.
- **Dual threshold** — a day breaches only if `current / baseline ≥ 1.5` **and**
  `current - baseline ≥ 50ms`. The ratio alone fires on a 6ms → 10ms wobble; the
  absolute floor alone fires on anything slow but stable.
- **Enough history** — under 7 baseline days reports `unknown`, which never pages.

Two rules sit on top of that:

- **Fast path** — a latency metric also breaches on the latest run-day alone
  when that run is `≥ 2×` the baseline **and** `≥ 300ms` above it. The message
  quotes that run's value and says it is not yet confirmed by a second day. If
  the next day is back to normal, the breach closes with a recovery message.
- **Escalation** — a latency breach that was already open the day before is
  reported again, as a "Worse" message, when the latest run is `≥ 1.5×` **and**
  `≥ 100ms` above the worst day of the episode so far. Comparing with the worst
  day, not the day it opened, keeps this stateless: each escalation raises the
  bar for the next one, and a regression that stays at one level is reported
  once.

Windows are counted in *run-days*, not calendar days: providers have gaps, and
calendar arithmetic would silently produce short windows on either side of one.

`total` is suppressed when a phase already breached, so one root cause produces
one alert naming the culprit phase rather than two saying the same thing.

Success rate breaches on a drop of ≥5 points that also lands below 95%.
Staleness (>36h since the last recorded run) outranks `degraded`: if the cron
died, the latency numbers are stale too and the actionable fact is the cron.

### Why there is a fast path

With one benchmark run per day, `2 of 3` cannot resolve faster than one day
after onset. Until 2026-12-04 there was no fast path, so one-day spikes like
2026-08-29 (creation 132ms → 960ms, goto 85ms → 622ms) stayed silent. Then a
2026-12-04 run went from 327ms to 770ms total at c1 (and 303ms → 801ms creation
at c10) and nobody heard about it. A jump that large is worth a message the
same day even if it turns out to be one bad run, so the fast path was added and
the 08-29 spike now alerts too. Its thresholds (2× and 300ms) are well above the
`2 of 3` ones, so day-to-day noise stays quiet.

### Calibration

Replayed over Notte's c1 history up to 2026-09-09 (121 run-days), these
thresholds produce **three** alerts: `2026-08-20/goto`, `2026-08-29/creation+goto`
(fast path, closed the next day) and `2026-09-05/release` (fast path, on the day
of onset). Without the fast path it was two: `2026-08-20/goto` and
`2026-09-06/release`. 09-01 stays silent either way.

Up to 2026-12-04, the fast path adds two c1 alerts (08-29 and 12-04) and five
c10 ones (07-31, 08-05, 08-29, 09-18, 12-04; all session creation), and moves
09-05 a day earlier at both levels. Escalation fires on none of that history: no
open regression has got 1.5× worse after its first message.

`web/lib/regression.test.ts` pins this. If you change a threshold, that test
tells you which historical incidents you started or stopped catching — treat a
diff there as a decision, not a chore.

### Known limitation

The baseline window slides, so a regression that persists past roughly half the
baseline window (~15 run-days) becomes the new normal and the endpoint returns
to `ok`. That's intentional. The open/close events in Slack are the durable
record of when an episode started.

## Slack alerts

`.github/workflows/regression-alert.yml` runs on every `results/**` commit and
on a daily schedule.

Dedup is **edge-triggered and stateless**: the detector is a pure function of
committed data, so diffing "what is breaching today" against "what was
breaching yesterday" yields exact open/close events. No state file, no
commit-back to `main` (which would race the runners' push-retry loop), nothing
to evict. The five-day Notte incident produces exactly one message. Escalations use the
same idea: today's breaches against the episode's earlier days.

Several pushes land under `results/` each day (proxy-get batches, throughput
runs, the second region), and each one re-runs the detector on the same latest
run-day. On a push, the workflow lists the files it changed
(`CHANGED_RESULT_FILES`), and a provider's events are posted only by the push
that added its latest hello-browser run-day (`web/lib/new-run-days.ts`).
Manual and scheduled runs report every edge, so `--as-of` replays are
unchanged.

| Trigger | Mode | Purpose |
|---|---|---|
| push to `main` touching `results/**` | `edge` | new regressions, regressions getting worse, and recoveries |
| daily cron, 12:00 UTC | `staleness` | dead cron — no commit means no push event |
| Monday cron, 13:00 UTC | `digest` | backstop for an edge lost to a missed run |

Alerting is scoped to Notte by default; the detector evaluates every provider
regardless, and the scope is a config change (`ALERT_PROVIDERS=NOTTE,TILION` or
`--providers`). Staleness is checked per provider, not globally — the runners
are split across two EC2 boxes (`us-east` publishes 8 providers, `us-west`
publishes Notte alone), so a global "did anything land today" check would miss
one box dying entirely.

Both concurrency levels (c1 and c10) are checked. Staleness is reported once
rather than per level, since a dead cron is a property of the runner.

The `staleness` run also checks the daily CAPTCHA campaign (`results/captcha/`):
when the newest campaign finished more than 36 hours earlier it posts one
message, whatever the provider scope, and repeats it daily until a campaign
lands. A halted campaign leaves `.captcha-runs/needs-review` on the US West
runner and blocks later runs until it is cleared (see
[CAPTCHA daily run](captcha.md#daily-run)); from 2026-11-13 to 2026-11-19 that
happened with no alert.

Set the `SLACK_WEBHOOK_URL` repo secret to enable posting. In a fork, or with
`--dry-run`, the script prints the payload instead. In the upstream repo the
workflow sets `ALERT_REQUIRE_WEBHOOK=true`, so a missing or rotated secret fails
the run loudly instead of degrading into a green workflow that reaches nobody —
which would be the same silent failure this system exists to catch.

## Staging

Notte staging (`NOTTE_STAGING`, private results repo) is not in the alert
workflow above. Instead, the nightly staging summary
(`.github/workflows/staging-summary.yml`) runs the same `evaluateSeries` on
staging's own lifecycle history for c1 (staging does not run c10), with the
default thresholds, and adds a "Staging vs its own history" section; a breach
turns the post red and leads its headline. The summary posts only when
something is red. Staleness is not reported there, since the summary already
flags a missed run. Until staging has `minBaselineDays + recentDays` (10)
run-days it shows "not judged yet". Throughput is not covered: the detector
only reads lifecycle history.

## Running it by hand

```bash
cd web
npm test                                              # the backtest
npm run check-regressions -- --dry-run                # today, print don't post
npm run check-regressions -- --as-of 2026-09-06 --dry-run   # replay a past day
npm run check-regressions -- --providers all --dry-run
```

`--as-of` truncates history to that date and reproduces that day's decision
exactly, which is how the calibration above was derived.
