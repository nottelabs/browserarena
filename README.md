# The Browser Arena

Open-source, reproducible benchmarks for cloud browser providers.

How long does it take to spin up a browser in the cloud, use it, and tear it down? This project measures that across every major provider, same test, same machine, same conditions, and ranks them on reliability, latency, and cost.

Live results at [browserarena.ai](https://browserarena.ai).

## Background

Steel built the first version of this benchmark ([steel-dev/browserbench](https://github.com/steel-dev/browserbench)) and tested five providers. We extended it: more providers, a scoring system, a public leaderboard, and a structure that can grow with new benchmarks over time.

## How it works

Each provider goes through the same test: create a browser session, connect via CDP, navigate to a page, and release. All tests run from the same EC2 instances so network conditions are comparable. Results show median values across all successful runs.

```
Create session → Connect via CDP → Navigate page → Release session
     (API)          (Playwright)       (goto)           (API)
```

### Test environment

| Region | Instance | OS | Node |
|---|---|---|---|
| AWS us-east-1 | t3.micro | linux x64 | v20.20.0 |
| AWS us-west-1 | t3.micro | linux x64 | v18.20.8 |
| AWS us-east-2 | t3.medium | linux x64 | v22.23.5 |
| AWS us-west-2 | t3.small | linux x64 | v22.22.2 |

The us-east-2 runner benchmarks Browser Use from the same region as its browsers. Browser Use's results come from us-east-2 since 2026-11-13; earlier days were run from us-east-1.

It also benchmarks Anchor Browser, whose API, CDP endpoint (`connect.anchorbrowser.io`) and browsers are in us-east-2. Anchor Browser's earlier days were run from us-east-1; each day's `_meta.json` records the runner's region.

The us-west-2 runner benchmarks Lightpanda from the same region as its browsers (`uswest.cloud.lightpanda.io` is in us-west-2). Lightpanda's results come from us-west-2 since 2026-12-08; earlier days were run from us-west-1.

### Providers

| Provider | Region | Website |
|---|---|---|
| Notte | us-west-1 | [notte.cc](https://www.notte.cc) |
| Tilion (beta) | us-east-1 | [tilion.dev](https://tilion.dev) |
| Browserbase | us-west-2 | [browserbase.com](https://www.browserbase.com) |
| Steel | us-east-1 | [steel.dev](https://www.steel.dev) |
| Kernel | us-east-1 | [kernel.sh](https://www.kernel.sh) |
| Hyperbrowser | us-east-1 | [hyperbrowser.ai](https://www.hyperbrowser.ai) |
| Anchor Browser | us-east-2 | [anchorbrowser.io](https://www.anchorbrowser.io) |
| Browser Use | us-east-2 | [browser-use.com](https://www.browser-use.com) |
| Lightpanda | us-west-2 | [lightpanda.io](https://lightpanda.io) |
| String | Azure eastus2 | [usestring.ai](https://usestring.ai) |
| SpecStream | Madrid (eu-es) | [specstream.ai](https://specstream.ai) |

Missing a provider? [Open a PR](https://github.com/nottelabs/browserarena/pulls).

### TinyFish Browser

Set `TINYFISH_API_KEY` and select `--provider=tinyfish` to run the Browser API
adapter with your existing Playwright benchmarks:

```bash
npm run bench -- --provider=tinyfish --runs=100 --concurrency=1
npm run bench -- --benchmark=browser-throughput --provider=tinyfish --runs=100 --concurrency=1
```

The adapter starts at `about:blank`, disables TinyFish's default residential
proxy for lifecycle and throughput comparisons, and explicitly terminates each
session through the API. Country-targeted proxy measurements are not yet verified.
TinyFish's published account limit is five concurrent browser sessions; confirm
your account limit before requesting higher concurrency. Its browser region is
not documented, so no region is assigned here. Cost is estimated
at $0.002 per started minute ($0.12/hour), which TinyFish bills by the minute.
See the [Browser API reference](https://docs.tinyfish.ai/browser-api/reference)
and [pricing](https://www.tinyfish.ai/pricing). The US West schedule includes
TinyFish. Set its key in the runner's `.env` or a separate `.env.tinyfish` file
with permissions `0600`. Scheduled TinyFish runs use concurrency 1;
`TINYFISH_CONCURRENCY` selects other levels once the account limit is verified.
This setting is separate from `--concurrency`, which controls the other providers.

`npm test` covers the TinyFish adapter and benchmark lifecycle using a local API
fixture and real Chromium. With `TINYFISH_API_KEY` set in your environment or
`.env`, run `npm run test:tinyfish` for a live integration test. It creates one
paid TinyFish session, connects over CDP, navigates to BrowserArena's controlled
bootstrap page, checks its response and title, and terminates the session in
cleanup even when an assertion fails.

## Browser Lifecycle benchmark

The core benchmark measures the minimal end-to-end lifecycle for a remote Chrome session:

1. Create a session via the provider's API
2. Connect Playwright over CDP
3. Navigate to a URL (wait for `domcontentloaded`)
4. Release the session via the provider's API

Two modes:

- Sequential: 100 measured sessions per provider, one at a time
- Concurrent: 100 measured sessions per provider, in batches of 10 parallel sessions

`--concurrency` takes any list of levels (`1,10,25,50`). Check the provider plan's concurrent session cap before turning on c25 or c50, or a plan limit shows up as a reliability drop.

### Browser throughput

`hello-browser` measures how fast you get a browser. The browser throughput benchmark measures what a long-running agent pays once it has one: every session connects, sets a 1920x1080 viewport, and runs loops of ten actions on the Python documentation, each timed on its own.

```
navigate → waitForSelector → screenshot → textContent → click
        → waitForSelector → screenshot → textContent → goBack → waitForSelector
```

Per provider it reports actions per second, task time, per-action median / p95 / p99 for the six action types, within-session drift (last loop over first loop, with `--loops` above 1), and cost per 1,000 actions on the provider's billing. A session is a success only when every action succeeded; the partial completion rate is shown alongside. Start pages come from a fixed pool rotated by date, so every provider walks the same pages on a given day. Live at [browserarena.ai/throughput](https://browserarena.ai/throughput) and `GET /api/browser-throughput`. See [docs/browser-throughput.md](docs/browser-throughput.md).

```bash
npm run bench -- --benchmark=browser-throughput --provider=notte --runs=100
npm run bench -- --benchmark=browser-throughput --provider=notte --runs=25 --loops=5   # fifty actions, for drift
```

### CAPTCHA handling

The CAPTCHA benchmark compares native handling of Turnstile, reCAPTCHA v2,
hCaptcha, reCAPTCHA v3, GeeTest v3, a text CAPTCHA and PerimeterX across Kernel,
Browserbase, Browser Use, Steel, Notte, Hyperbrowser, Anchor Browser, Browserless
and Tilion. Each attempt uses a fresh session with a fixed solve window and no
retries. Each type names its success signal: server acceptance for the first
five, a page-level answer check for the text CAPTCHA, and reaching the protected
page for PerimeterX.

```bash
npm run bench -- --benchmark=captcha --runs=5
```

Review and export a campaign to populate `/captcha` and `GET /api/captcha`.
See [the protocol, running and publication instructions](docs/captcha.md).

## Methodology

### Proxy Performance benchmark

The separate **Proxy Performance** page compares complete 1 MiB downloads through native
residential proxies in the US, France, Brazil, India, and Japan. It defaults to
50 fresh sessions per provider/country, with country verification, browser-side
timing, response validation, and estimated browser-plus-proxy costs.

```bash
npm run bench -- --benchmark=proxy-get --provider=steel,kernel,notte --runs=50
```

Deploy the included controlled target before a live run. See
[setup, pricing, and measurement details](docs/proxy-get.md). The benchmark's
latency excludes create/connect/release; estimated cost includes billable setup
and failed attempts. Unknown prices remain unknown.

### Fairness

- 10 warm-up runs before measurement to reduce cold-start effects. Warm-ups are recorded too, flagged `warmup: true` and excluded from every stat; the first session of a run is flagged `cold_start: true` and surfaced as the cold-start creation time
- Same URL across all providers (`example.com`)
- No provider-specific tuning, default SDK settings only
- Session creation retries transient HTTP 429 errors up to three total attempts, with 30s between attempts. Credit, quota, and billing rejections fail immediately. Legacy errors without an HTTP status must explicitly identify a rate limit to be retried
- `session_creation_ms` times the successful API call; `session_creation_diagnostics` also records the total elapsed time, attempts, backoff, and sanitized error status/code/request ID, including on failed sessions
- Most provider SDKs auto-retry transient errors; success rates reflect post-retry outcomes

### Network

All providers tested from the same EC2 instances. TCP+TLS round-trip times measured with `curl time_appconnect` (median of 10):

| Provider | CDP endpoint | RTT | Runner |
|---|---|---|---|
| Notte | `api.notte.cc` | 12 ms | us-west-1 |
| Hyperbrowser | `connect-us-east-1.hyperbrowser.ai` | 9 ms | us-east-1 |
| Steel | `connect.steel.dev` | 14 ms | us-east-1 |
| Kernel | `api.onkernel.com` | 14 ms | us-east-1 |
| Browser Use | `cdp.browser-use.com` | 8 ms | us-east-2 |
| Anchor Browser | `connect.anchorbrowser.io` | 38 ms | us-east-1 |
| Browserbase | `connect.usw2.browserbase.com` | 62 ms | us-west-1 |

### What the stages actually measure

`create` and `release` timings reflect provider API design (sync vs async session management) more than browser speed. The `connect` + `goto` timings are the best proxy for actual browser performance.

### Percentiles

Every phase is reported at the median, p90, p95 and p99 (`?percentile=p99`). At 100 runs p99 is one of the two slowest runs, so p95 is the steadier tail; p99 is there for the shape of the distribution, not for ranking. Tail totals (p90, p95, p99 of Latency) are percentiles of per-session totals, not sums of per-phase percentiles, so they describe sessions that actually happened.

### Value Score

Each provider gets a single 0-to-1 score combining reliability, latency, and cost. Default weighting is equal (33/33/33). You can shift it on the leaderboard with presets like "Speed first" or "Budget first."

The latency dimension is not the selected percentile alone: 70% is the selected percentile and 30% is the p95 total, both normalized with the same anchors. Two providers with the same median no longer tie when one of them has a long tail, because for anything that runs for hours the tail is what you pay.

Each dimension is normalized to a 0-1 scale using fixed anchors:

| Dimension | 0.0 (unacceptable) | 1.0 (perfect) | Rationale |
|---|---|---|---|
| Reliability | 90% | 100% | Below 90% is unusable in production |
| Latency | 10,000 ms | 0 ms | 10s is a practical timeout threshold |
| Cost | $0.20/hr | $0.00/hr | About 2x the most expensive current provider |

Final score: `w_latency * norm_latency + w_reliability * norm_reliability + w_cost * norm_cost`

Why fixed anchors? Two common alternatives break down:

- Ratio-to-best (`best / yours`) gives each dimension a different effective scale depending on data spread. If latency has a 6.8x range but cost only 2.4x, cost silently dominates even at "equal" weights.
- Min-max on observed data (`(yours - worst) / (best - worst)`) maps the single worst provider in each dimension to 0.00 regardless of the actual gap. 98.3% reliability becomes 0.00 if everyone else is 100%. That's a 1.7% difference, not a zero.

Fixed anchors keep the scales comparable, don't zero anyone out for small gaps, and don't shift when providers are added or removed.

## Reproduce

```bash
git clone https://github.com/nottelabs/browserarena
cd browserarena
npm install
cp .env.example .env   # add your provider API keys
npm run bench -- --provider=notte --runs=100
```

Requires Node.js >= 20.20.2. Run `npm run bench -- --help` for all options. Query results locally with [DuckDB](https://duckdb.org/docs/installation/): `duckdb -c ".read queries/hello-browser/simple.sql"`

Or deploy directly on Railway:

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/UNedGj?referralCode=YUwE3Q&utm_medium=integration&utm_source=template&utm_campaign=generic)

### Automated runs

Daily results are produced by `scripts/run-and-publish.sh`, which runs one benchmark for one region's providers (c1 + c10 by default, except TinyFish at c1; 100 measured sessions per concurrency level), stages only that region's `results/` slice, and pushes to `main`. Four EC2 boxes share the script; the cron lines differ in `--region`, and the browser throughput benchmark is a second invocation offset from the first:

```cron
# us-east-1 box (Steel, Kernel, Hyperbrowser)
0 3 * * * /home/ubuntu/browserarena/scripts/run-and-publish.sh --region us-east
0 21 * * * /home/ubuntu/browserarena/scripts/run-and-publish.sh --region us-east --benchmark browser-throughput --concurrency 1

# us-west-1 box (Notte, Browserless, TinyFish), staggered 1h to avoid push races
0 4 * * * /home/ubuntu/browserarena/scripts/run-and-publish.sh --region us-west
0 6 * * * /home/ubuntu/browserarena/scripts/run-and-publish.sh --region us-west --benchmark browser-throughput --concurrency 1

# us-east-2 box (Browser Use, Anchor Browser), offset from the us-east-1 runs
30 2 * * * /home/ubuntu/browserarena/scripts/run-and-publish.sh --region us-east-2
30 20 * * * /home/ubuntu/browserarena/scripts/run-and-publish.sh --region us-east-2 --benchmark browser-throughput --concurrency 1

# us-west-2 box (Lightpanda), offset from the us-west-1 runs
0 3 * * * /home/ubuntu/browserarena/scripts/run-and-publish.sh --region us-west-2
0 9 * * * /home/ubuntu/browserarena/scripts/run-and-publish.sh --region us-west-2 --benchmark browser-throughput --concurrency 1
```

Notte staging runs on the us-east-1 box, next to staging's servers, with the same script, about eight hours before the production Notte run. Days before 2026-12-12 ran from the us-west box; the summary's history check starts on 2026-12-12 (`STAGING_HISTORY_START` in `web/lib/staging-summary.ts`). Its lifecycle run is c1 only: staging keeps fewer warm browsers than c10 needs, so a c10 run there would measure its pool size. `--region staging` runs only `notte-staging` (`https://us-staging.notte.cc`, key `NOTTE_STAGING_API_KEY` in `.env`) and publishes to the private repo [nottelabs/browserarena-staging-results](https://github.com/nottelabs/browserarena-staging-results), cloned next to this checkout (override with `STAGING_RESULTS_DIR`). It refuses to run if that clone is missing or shares this repo's origin, so staging results never reach the public repo. It takes the same checkout lock, so it never overlaps a production run:

```cron
# us-east-1 box, between its proxy batch (17:00) and its throughput run (21:00)
0 20 * * * /home/ubuntu/browserarena/scripts/run-and-publish.sh --region staging
15 20 * * * /home/ubuntu/browserarena/scripts/run-and-publish.sh --region staging --benchmark browser-throughput --concurrency 1
```

The results appear only on the team-only `/internal` page. Its Vercel environment needs `BROWSERARENA_INTERNAL_LINK_SECRET` (at least 32 characters, shared with the Notte console, which links superadmins to it) and `INTERNAL_RESULTS_GITHUB_TOKEN` (read-only access to the private repo). Without a valid session, `/internal` answers 404.

Every day at 22:30 UTC, `.github/workflows/staging-summary.yml` checks staging and posts to the same Slack channel as the regression alerts only when something is red: a missed staging run, a regression against staging's own lifecycle history (the regression detector below, c1; "not judged yet" until staging has 10 run-days), or a gross gap to that day's production Notte run. Production is compared on each lifecycle step's median, throughput and success rate, and a gap counts only at 2× and 100 ms slower, half the throughput, or 10 points less success: staging keeps fewer warm browsers and runs at a busier hour, so smaller and tail gaps measure capacity, not code. It reads the private repo with the `STAGING_RESULTS_TOKEN` secret (read-only). This repo's Actions logs are public, so `web/scripts/post-staging-summary.ts` never prints the numbers in CI; use `--dry-run` locally.

The CAPTCHA benchmark has its own publisher, `scripts/run-captcha-and-publish.sh`, on the us-west box (210 paid sessions a day, one cron line; see [docs/captcha.md](docs/captcha.md#daily-run)):

```cron
0 8 * * * /home/ubuntu/browserarena/scripts/run-captcha-and-publish.sh
```

The east Browser Throughput run sits at 21:00 UTC, after the last Proxy Performance batch (01:00 to 17:00, see docs/proxy-get.md), so the two never share the box. `--concurrency 1,10,25,50` and `--loops 5` are accepted on either line; see the plan-cap note above before raising concurrency. The script holds a lock on the checkout, so if the first job overruns its slot the second waits instead of racing it.

Each provider runs in a separate process with a hard deadline covering all its sessions and concurrency levels: **30 minutes for Browser Lifecycle**, **60 minutes for Browser Throughput**. Override it with `--provider-timeout SECONDS` for larger runs. The script requires GNU `timeout`; it sends SIGTERM at the deadline and SIGKILL to the process group after another 30 seconds if needed.

A failed or timed-out provider does not stop the remaining providers or their results from being published. Completed samples are retained, and the interrupted provider's `_meta.json` records `run_status`, `process_exit_code`, and `finished_at`. After publication the script exits nonzero if any provider failed. Scheduled throughput runs explicitly use the fixed article pool. All providers share the campaign's UTC run date for output paths and article rotation, even across midnight.

Per-EC2 setup: clone the repo, populate `.env` with that region's provider keys, and add an SSH key as a [deploy key](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys) with write access (one key per box). Cron logs go to `logs/` (gitignored).

Proxy Performance has a separate publisher, `scripts/run-proxy-and-publish.sh`, for a
dedicated checkout on the east runner. Five daily batches accumulate to **50
attempts per provider/country** under one daily suite ID; the frontend reads all
batches together. Run `--check` before enabling it. See the
[proxy scheduling and deployment instructions](docs/proxy-get.md#results-and-website)
for the UTC cron lines, prerequisites, and estimated $20.50/day usage budget.

### Regression alerts

`GET https://www.browserarena.ai/api/health` reports whether a provider has regressed against its own 28-day baseline. It answers **200** when healthy and **503** when degraded or when results have gone stale, so an uptime monitor can alert on it with no custom code — point Better Stack, Checkly or Cronitor at the URL.

```console
$ curl -s https://www.browserarena.ai/api/health | jq -r .summary
Notte session release 26ms -> 1.07s (41.2x) since 2026-09-05
```

Use the `www.` host: the apex 307-redirects, and monitors that don't follow redirects misread the 307.

A metric only counts as regressed when **2 of the last 3 run-days** exceed the baseline by **both** 1.5x and 50ms. That combination is what separates a sustained step change from a one-day spike; a day-over-day check fires on the noise and still misses the real thing. A latency jump of 2x and 300ms on a single run opens a breach the same day, and an open breach is reported again when it gets 1.5x and 100ms worse than its worst day so far. `.github/workflows/regression-alert.yml` posts these events to Slack, deduped so one incident is one message, plus one per escalation.

See [docs/regression-detection.md](docs/regression-detection.md) for the thresholds, the calibration against real history, and why the one-day fast path exists.

## Analytics

The site reports to a PostHog project (US cloud) through a first-party `/ingest` proxy, so the strict CSP and ad blockers do not drop events. Visitors are anonymous: no person profiles, form inputs masked in replays, and PostHog's own bot filter drops automated browsers. Besides pageviews, autocaptured clicks, web vitals and exceptions, the site records named events for the controls people use (`leaderboard_sorted`, `percentile_selected`, `value_score_preset_selected`, `breakdown_toggled`, `history_range_selected`, `history_metric_selected`, `history_provider_selected`, `run_day_selected`, `raw_samples_toggled`; see `web/lib/analytics.ts`). The public JSON endpoints and `llms.txt` record `api_requested` server-side with a coarse caller kind (browser, script, uptime monitor, AI agent, search crawler), without storing IPs. Responses served from the CDN cache never reach the server, so these counts are a lower bound. Links to notte.cc carry `utm_source=browserarena`.

Set `NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN` to enable it; without it the site runs normally and sends nothing.

## License

MIT
