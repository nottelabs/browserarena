import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Real timeout, flock, Git, and publication; only SDK calls and installation
// are replaced. Never create paid sessions or contact a remote Git server.
function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "provider-publish-"));
  const repo = path.join(base, "repo");
  const bin = path.join(base, "bin");
  const remote = path.join(base, "remote.git");
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  fs.mkdirSync(bin);
  fs.copyFileSync("scripts/run-and-publish.sh", path.join(repo, "scripts/run-and-publish.sh"));
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  git("init", "--bare", remote);
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.test");
  git("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(repo, ".gitignore"), "logs/\n.env\ndist/\n.run-and-publish.lock\n");
  fs.writeFileSync(path.join(repo, "package.json"), '{"type":"module"}\n');
  git("add", ".");
  git("commit", "-m", "Initial");
  git("remote", "add", "origin", remote);
  git("push", "origin", "main");
  fs.writeFileSync(path.join(repo, ".env"), "NOTTE_API_KEY=test-only\nSTEEL_API_KEY=test-only\nNOTTE_STAGING_API_KEY=test-only\n");
  fs.writeFileSync(path.join(repo, "unrelated-private.txt"), "must not publish\n");

  fs.mkdirSync(path.join(repo, "dist"));
  const provider = path.join(repo, "dist/cli.js");
  fs.writeFileSync(provider, `
import fs from "node:fs";
import { spawn } from "node:child_process";
const args = Object.fromEntries(process.argv.slice(2).filter(x => x.startsWith("--")).map(x => x.slice(2).split("=")));
const p = args.provider;
// Absolute: staging runs this CLI from the separate results checkout.
fs.appendFileSync(new URL("../logs/calls.jsonl", import.meta.url), JSON.stringify(args) + "\\n");
if (p === process.env.EARLY_PROVIDER) {
  if (process.env.EARLY_EXIT_CODE) process.exit(Number(process.env.EARLY_EXIT_CODE));
  await new Promise(() => { setInterval(() => {}, 1000); });
}
const dir = "results/" + args.benchmark + "/" + p + "/" + args["run-date"];
fs.mkdirSync(dir + "/c1", { recursive: true });
fs.writeFileSync(dir + "/_meta.json", JSON.stringify({ started_at: new Date().toISOString(), finished_at: "" }));
fs.appendFileSync(dir + "/c1/results.jsonl", JSON.stringify({ provider: p, success: true }) + "\\n");
if (p === process.env.STUCK_PROVIDER) {
  if (process.env.CORRUPT_META === "1") fs.writeFileSync(dir + "/_meta.json", "{");
  if (process.env.IGNORE_TERM === "1") {
    process.on("SIGTERM", () => {});
    const child = spawn(process.execPath, ["--input-type=module", "-e",
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });
    fs.writeFileSync(new URL("../logs/child.pid", import.meta.url), String(child.pid));
  }
  setInterval(() => {}, 1000);
} else if (p === process.env.FAILED_PROVIDER) {
  process.exit(42);
} else {
  const meta = JSON.parse(fs.readFileSync(dir + "/_meta.json", "utf8"));
  meta.finished_at = new Date().toISOString();
  fs.writeFileSync(dir + "/_meta.json", JSON.stringify(meta));
}
`);
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  fs.writeFileSync(path.join(bin, "npm"), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> logs/npm.log\n", { mode: 0o755 });

  const run = (args: string[] = [], extra: Record<string, string> = {}, region = "us-west") => spawnSync(
    "bash", ["scripts/run-and-publish.sh", "--region", region, ...args], {
      cwd: repo, encoding: "utf8", timeout: 45_000,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...extra },
    }
  );
  const calls = () => fs.readFileSync(path.join(repo, "logs/calls.jsonl"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
  const meta = (p: string) => JSON.parse(git("show",
    `origin/main:results/${calls()[0].benchmark}/${p}/${calls()[0]["run-date"]}/_meta.json`));
  const checkPublication = () => {
    assert.equal(git("rev-parse", "HEAD"), git("rev-parse", "origin/main"));
    const paths = git("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").trim().split("\n");
    assert.ok(paths.length > 0);
    assert.ok(paths.every(p => p.startsWith(`results/${calls()[0].benchmark}/`)));
    assert.throws(() => git("show", "origin/main:unrelated-private.txt"));
    // No descendant may keep the shared checkout locked after a timeout.
    execFileSync("flock", ["-n", path.join(repo, ".run-and-publish.lock"), "true"]);
  };
  // Separate private results repo for --region staging, with its own remote.
  // The guard checks the repo name, so the bare remote carries the real one.
  const stagingRemote = path.join(base, "nottelabs", "browserarena-staging-results.git");
  const stagingRepo = path.join(base, "browserarena-staging-results");
  const makeStagingRepo = () => {
    execFileSync("git", ["init", "--bare", stagingRemote]);
    execFileSync("git", ["init", "-b", "main", stagingRepo]);
    const sgit = (...args: string[]) => execFileSync("git", args, { cwd: stagingRepo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    sgit("config", "user.name", "Test");
    sgit("config", "user.email", "test@example.test");
    sgit("config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(stagingRepo, "README.md"), "private\n");
    sgit("add", ".");
    sgit("commit", "-m", "Initial");
    sgit("remote", "add", "origin", stagingRemote);
    sgit("push", "origin", "main");
    return sgit;
  };
  return { repo, git, run, calls, stagingRepo, makeStagingRepo, meta, checkPublication, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test("hung provider is terminated; later providers publish and cron reports failure", () => {
  const f = fixture();
  try {
    const result = f.run(["--provider-timeout", "1"], { STUCK_PROVIDER: "notte" });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /provider=notte outcome=timed_out/);
    assert.deepEqual(f.calls().map(c => c.provider), ["notte", "browserless", "tinyfish"]);
    assert.equal(f.calls().find(c => c.provider === "notte").concurrency, "1,10");
    assert.equal(new Set(f.calls().map(c => c["run-date"])).size, 1);
    assert.equal(f.meta("notte").run_status, "timed_out");
    assert.equal(f.meta("notte").process_exit_code, 124);
    assert.ok(f.meta("notte").finished_at);
    assert.ok(f.meta("browserless").finished_at);
    assert.equal(fs.readFileSync(path.join(f.repo, "logs/npm.log"), "utf8"), "ci\nrun build\n");
    f.checkPublication();
  } finally { f.cleanup(); }
});

test("SIGKILL stops a provider and its child when both ignore SIGTERM", { timeout: 45_000 }, () => {
  const f = fixture();
  try {
    const result = f.run(["--provider-timeout=1"], { STUCK_PROVIDER: "notte", IGNORE_TERM: "1" });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(f.meta("notte").run_status, "killed");
    assert.equal(f.meta("notte").process_exit_code, 137);
    assert.deepEqual(f.calls().map(c => c.provider), ["notte", "browserless", "tinyfish"]);
    const pid = Number(fs.readFileSync(path.join(f.repo, "logs/child.pid"), "utf8"));
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      assert.match(stat.slice(stat.lastIndexOf(")") + 2), /^[ZX]/, "provider child must be dead");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    f.checkPublication();
  } finally { f.cleanup(); }
});

test("ordinary provider errors do not stop the campaign or publication", () => {
  const f = fixture();
  try {
    const result = f.run([], { FAILED_PROVIDER: "browserless" });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /provider_timeout=1800s/);
    assert.match(result.stdout, /provider=browserless outcome=failed exit=42/);
    assert.equal(f.meta("browserless").run_status, "failed");
    assert.equal(f.meta("browserless").process_exit_code, 42);
    assert.ok(f.meta("tinyfish").finished_at);
    f.checkPublication();
  } finally { f.cleanup(); }
});

test("a timeout during a metadata write does not stop later providers", () => {
  const f = fixture();
  try {
    const result = f.run(["--provider-timeout", "1"], { STUCK_PROVIDER: "notte", CORRUPT_META: "1" });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(f.meta("notte").run_status, "timed_out");
    assert.ok(f.meta("browserless").finished_at);
    f.checkPublication();
  } finally { f.cleanup(); }
});

test("failures before provider startup publish metadata without inventing samples", () => {
  for (const earlyExit of ["", "42"]) {
    const f = fixture();
    try {
      const result = f.run(["--provider-timeout", "1"], { EARLY_PROVIDER: "notte", EARLY_EXIT_CODE: earlyExit });
      assert.equal(result.status, 1, result.stdout + result.stderr);
      const meta = f.meta("notte");
      assert.equal(meta.run_status, earlyExit ? "failed" : "timed_out");
      assert.equal(meta.process_exit_code, earlyExit ? 42 : 124);
      assert.ok(Number.isFinite(Date.parse(meta.started_at)));
      assert.ok(Date.parse(meta.finished_at) >= Date.parse(meta.started_at));
      const date = f.calls()[0]["run-date"];
      assert.throws(() => f.git("show", `origin/main:results/hello-browser/notte/${date}/c1/results.jsonl`));
      assert.ok(f.meta("browserless").finished_at);
      f.checkPublication();
    } finally { f.cleanup(); }
  }
});

test("successful throughput campaign uses the longer default and exits zero", () => {
  const f = fixture();
  try {
    const result = f.run(["--benchmark", "browser-throughput", "--concurrency", "1", "--loops", "5"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /provider_timeout=3600s/);
    assert.ok(f.calls().every(c => c.benchmark === "browser-throughput" && c.concurrency === "1" && c.loops === "5" && c.articles === "fixed"));
    f.checkPublication();
  } finally { f.cleanup(); }
});

test("same-day rerun commits tracked results before rebasing", () => {
  const f = fixture();
  try {
    for (let i = 0; i < 2; i++) {
      const result = f.run();
      assert.equal(result.status, 0, result.stdout + result.stderr);
      f.checkPublication();
    }
    const c = f.calls()[0];
    const samples = f.git("show", `origin/main:results/hello-browser/notte/${c["run-date"]}/c1/results.jsonl`);
    assert.equal(samples.trim().split("\n").length, 2);
  } finally { f.cleanup(); }
});

test("TinyFish scheduling loads its private configuration and records its own concurrency", () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.repo, ".env.tinyfish"), "TINYFISH_API_KEY=private-tinyfish-fixture\n");
    const result = f.run(["--concurrency", "1,10"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(f.calls().find(c => c.provider === "tinyfish").concurrency, "1");
    assert.ok(f.calls().filter(c => c.provider !== "tinyfish").every(c => c.concurrency === "1,10"));
    assert.doesNotMatch(result.stdout + result.stderr, /private-tinyfish-fixture/);
    assert.throws(() => f.git("show", "origin/main:.env.tinyfish"));
    f.checkPublication();
  } finally { f.cleanup(); }
});

test("TinyFish concurrency is configurable and invalid values fail before sessions", () => {
  const f = fixture();
  try {
    const configured = f.run([], { TINYFISH_CONCURRENCY: "1,5" });
    assert.equal(configured.status, 0, configured.stdout + configured.stderr);
    assert.equal(f.calls().find(c => c.provider === "tinyfish").concurrency, "1,5");
    const before = f.calls().length;
    for (const value of ["0", "-1", "1.5", "1,", "invalid"]) {
      const invalid = f.run([], { TINYFISH_CONCURRENCY: value });
      assert.equal(invalid.status, 2, invalid.stdout + invalid.stderr);
      assert.match(invalid.stdout + invalid.stderr, /TINYFISH_CONCURRENCY must be/);
      assert.equal(f.calls().length, before);
    }
  } finally { f.cleanup(); }
});

test("invalid deadlines are rejected before installation or benchmarks", () => {
  const f = fixture();
  try {
    for (const value of ["0", "-1", "1.5", "abc"]) {
      const result = f.run(["--provider-timeout", value]);
      assert.equal(result.status, 2, result.stdout + result.stderr);
      assert.match(result.stderr, /--provider-timeout must be a positive integer/);
    }
    assert.equal(fs.existsSync(path.join(f.repo, "logs")), false);
  } finally { f.cleanup(); }
});

test("staging region publishes Notte staging only to the private results repo", () => {
  const f = fixture();
  try {
    const sgit = f.makeStagingRepo();
    const publicHead = f.git("rev-parse", "origin/main");
    const result = f.run([], {}, "staging");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(f.calls().map(c => [c.provider, c.concurrency]), [["notte-staging", "1"]]);
    assert.equal(f.git("rev-parse", "origin/main"), publicHead);
    assert.equal(fs.existsSync(path.join(f.repo, "results")), false);
    const date = f.calls()[0]["run-date"];
    assert.equal(sgit("rev-parse", "HEAD"), sgit("rev-parse", "origin/main"));
    const paths = sgit("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").trim().split("\n");
    assert.deepEqual(paths.sort(), [
      `results/hello-browser/notte-staging/${date}/_meta.json`,
      `results/hello-browser/notte-staging/${date}/c1/results.jsonl`,
    ]);
    assert.equal(sgit("log", "-1", "--format=%s").trim(), `results: staging ${date}`);
    execFileSync("flock", ["-n", path.join(f.repo, ".run-and-publish.lock"), "true"]);
  } finally { f.cleanup(); }
});

test("us-east-2 publishes Browser Use and Anchor Browser to the website's results", () => {
  const f = fixture();
  try {
    for (const benchmark of ["hello-browser", "browser-throughput"]) {
      const result = f.run(["--benchmark", benchmark], { BROWSER_USE_API_KEY: "test-only", ANCHORBROWSER_API_KEY: "test-only" }, "us-east-2");
      assert.equal(result.status, 0, result.stdout + result.stderr);
    }
    assert.deepEqual(f.calls().map(c => c.provider), ["browser-use", "anchorbrowser", "browser-use", "anchorbrowser"]);
    assert.equal(f.git("rev-parse", "HEAD"), f.git("rev-parse", "origin/main"));
    assert.equal(fs.existsSync(path.join(f.repo, "regions")), false);
    const date = f.calls()[0]["run-date"];
    const published = f.git("ls-tree", "-r", "--name-only", "origin/main").trim().split("\n")
      .filter(p => p.startsWith("regions/") || p.startsWith("results/"));
    assert.deepEqual(published.sort(), [
      `results/browser-throughput/anchorbrowser/${date}/_meta.json`,
      `results/browser-throughput/anchorbrowser/${date}/c1/results.jsonl`,
      `results/browser-throughput/browser-use/${date}/_meta.json`,
      `results/browser-throughput/browser-use/${date}/c1/results.jsonl`,
      `results/hello-browser/anchorbrowser/${date}/_meta.json`,
      `results/hello-browser/anchorbrowser/${date}/c1/results.jsonl`,
      `results/hello-browser/browser-use/${date}/_meta.json`,
      `results/hello-browser/browser-use/${date}/c1/results.jsonl`,
    ]);
    assert.deepEqual(f.git("log", "-2", "--format=%s").trim().split("\n"), [
      `results: browser-throughput us-east-2 ${date}`,
      `results: us-east-2 ${date}`,
    ]);
  } finally { f.cleanup(); }
});

test("us-west-2 publishes Lightpanda to the website's results", () => {
  const f = fixture();
  try {
    for (const benchmark of ["hello-browser", "browser-throughput"]) {
      const result = f.run(["--benchmark", benchmark], { LIGHTPANDA_API_KEY: "test-only" }, "us-west-2");
      assert.equal(result.status, 0, result.stdout + result.stderr);
    }
    assert.deepEqual(f.calls().map(c => c.provider), ["lightpanda", "lightpanda"]);
    assert.equal(f.git("rev-parse", "HEAD"), f.git("rev-parse", "origin/main"));
    assert.equal(fs.existsSync(path.join(f.repo, "regions")), false);
    const date = f.calls()[0]["run-date"];
    const published = f.git("ls-tree", "-r", "--name-only", "origin/main").trim().split("\n")
      .filter(p => p.startsWith("regions/") || p.startsWith("results/"));
    assert.deepEqual(published.sort(), [
      `results/browser-throughput/lightpanda/${date}/_meta.json`,
      `results/browser-throughput/lightpanda/${date}/c1/results.jsonl`,
      `results/hello-browser/lightpanda/${date}/_meta.json`,
      `results/hello-browser/lightpanda/${date}/c1/results.jsonl`,
    ]);
    assert.deepEqual(f.git("log", "-2", "--format=%s").trim().split("\n"), [
      `results: browser-throughput us-west-2 ${date}`,
      `results: us-west-2 ${date}`,
    ]);
  } finally { f.cleanup(); }
});

test("us-west no longer benchmarks Lightpanda, which runs from us-west-2", () => {
  const f = fixture();
  try {
    const result = f.run(["--dry-run"], { LIGHTPANDA_API_KEY: "test-only" }, "us-west");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const providers = f.calls().map(c => c.provider);
    assert.ok(providers.length > 0);
    assert.equal(providers.includes("lightpanda"), false);
  } finally { f.cleanup(); }
});

test("us-east no longer benchmarks Browser Use or Anchor Browser, which run from us-east-2", () => {
  const f = fixture();
  try {
    const result = f.run(["--dry-run"], { BROWSER_USE_API_KEY: "test-only", ANCHORBROWSER_API_KEY: "test-only" }, "us-east");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const providers = f.calls().map(c => c.provider);
    assert.ok(providers.length > 0);
    assert.equal(providers.includes("browser-use"), false);
    assert.equal(providers.includes("anchorbrowser"), false);
  } finally { f.cleanup(); }
});

test("staging region refuses a missing checkout or any public fetch or push URL before any session", () => {
  const f = fixture();
  try {
    const missing = f.run([], {}, "staging");
    assert.equal(missing.status, 2, missing.stdout + missing.stderr);
    assert.match(missing.stderr, /staging results checkout not found/);
    const self = f.run([], { STAGING_RESULTS_DIR: f.repo }, "staging");
    assert.equal(self.status, 2, self.stdout + self.stderr);
    assert.match(self.stderr, /must be a separate clone/);
    const sgit = f.makeStagingRepo();
    const privateUrl = sgit("remote", "get-url", "origin").trim();
    const publicForms = [
      f.git("remote", "get-url", "origin").trim(),
      "git@github.com:nottelabs/browserarena.git",
      "https://github.com/nottelabs/browserarena",
      "ssh://git@github.com/NotteLabs/BrowserArena.git/",
    ];
    for (const url of publicForms) {
      sgit("remote", "set-url", "origin", url);
      const result = f.run([], {}, "staging");
      assert.equal(result.status, 2, url + result.stdout + result.stderr);
      assert.match(result.stderr, /must be a separate clone of nottelabs\/browserarena-staging-results/);
    }
    // Fetching from the private repo is not enough: pushes must go there too.
    sgit("remote", "set-url", "origin", privateUrl);
    sgit("remote", "set-url", "--push", "origin", "git@github.com:nottelabs/browserarena.git");
    const publicPush = f.run([], {}, "staging");
    assert.equal(publicPush.status, 2, publicPush.stdout + publicPush.stderr);
    assert.match(publicPush.stderr, /fetch and push URLs must all point there/);
    assert.equal(fs.existsSync(path.join(f.repo, "logs")), false);
  } finally { f.cleanup(); }
});
