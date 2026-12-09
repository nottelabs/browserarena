import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { KernelHeadfulProvider, KernelProvider } from "./kernel.js";
import { runRecordedSession } from "../benchmarks/hello-browser/record.js";

const unsupported = /Headless Kernel does not support recording; use --provider=kernel-headful with --record/;

test("headless Kernel rejects all recording entry points without credentials or network calls", async t => {
  const previous = process.env.KERNEL_API_KEY;
  delete process.env.KERNEL_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.KERNEL_API_KEY;
    else process.env.KERNEL_API_KEY = previous;
  });
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network"); });
  const provider = new KernelProvider();
  await assert.rejects(provider.create({ recording: true }), unsupported);
  await assert.rejects(provider.create({ recording: true, proxyCountry: "US" }), unsupported);
  await assert.rejects(provider.startRecording("unused"), unsupported);
  await assert.rejects(provider.stopRecording("unused", "unused"), unsupported);
  await assert.rejects(provider.downloadRecording("unused", "unused"), unsupported);
  assert.equal(network.mock.callCount(), 0);
});

test("the recording runner rejects headless Kernel before provider calls or output creation", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kernel-record-runner-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const provider = new KernelProvider();
  const calls = ["create", "release", "startRecording", "stopRecording", "downloadRecording"] as const;
  const spies = calls.map(method => t.mock.method(provider, method, async () => {
    throw new Error(`Unexpected ${method}`);
  }));
  const outDir = path.join(root, "recordings");
  await assert.rejects(runRecordedSession(provider, { url: "https://example.com", outDir }), unsupported);
  for (const spy of spies) assert.equal(spy.mock.callCount(), 0);
  assert.equal(fs.existsSync(outDir), false);
});

test("Kernel keeps ordinary headless sessions and explicit headful recording SDK requests", async t => {
  const requests: { method: string; path: string; body: unknown }[] = [];
  const video = Buffer.from("fixture-video");
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    requests.push({ method: req.method!, path: req.url!, body: body ? JSON.parse(body) : null });
    if (req.method === "GET" && req.url === "/browsers/session-1/replays/replay-1") {
      res.setHeader("content-type", "video/mp4");
      res.end(video);
    } else {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ session_id: "session-1", cdp_ws_url: "ws://local", replay_id: "replay-1" }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const previous = { KERNEL_API_KEY: process.env.KERNEL_API_KEY, KERNEL_BASE_URL: process.env.KERNEL_BASE_URL };
  process.env.KERNEL_API_KEY = "test-only";
  process.env.KERNEL_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const headless = new KernelProvider();
  const session = await headless.create();
  assert.deepEqual(session, { id: "session-1", cdpUrl: "ws://local" });
  assert.deepEqual(requests.at(-1), { method: "POST", path: "/browsers", body: { headless: true } });
  await headless.release(session.id);
  assert.deepEqual(requests.at(-1), { method: "DELETE", path: "/browsers/session-1", body: null });
  const headful = new KernelHeadfulProvider();
  await headful.create({ recording: true });
  assert.deepEqual(requests.at(-1), { method: "POST", path: "/browsers", body: { headless: false } });
  const replay = await headful.startRecording(session.id);
  assert.equal(replay, "replay-1");
  assert.deepEqual(requests.at(-1), { method: "POST", path: "/browsers/session-1/replays", body: {} });
  await headful.stopRecording(session.id, replay);
  assert.equal(requests.at(-1)!.path, "/browsers/session-1/replays/replay-1/stop");
  await headful.release(session.id);
  assert.deepEqual(await headful.downloadRecording(session.id, replay), { data: video, format: "mp4", extension: ".mp4" });
  assert.equal(requests.at(-1)!.path, "/browsers/session-1/replays/replay-1");
});

async function cliFixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kernel-record-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const preload = path.join(root, "preload.mjs");
  fs.writeFileSync(preload, `
import fs from "node:fs";
import { KernelProvider, KernelHeadfulProvider } from ${JSON.stringify(new URL("./kernel.ts", import.meta.url).href)};
import { NotteProvider } from ${JSON.stringify(new URL("./notte.ts", import.meta.url).href)};
const record = call => fs.appendFileSync("calls.jsonl", JSON.stringify(call) + "\\n");
globalThis.fetch = async () => { record({ method: "fetch" }); throw new Error("Unexpected network"); };
for (const Provider of [KernelProvider, KernelHeadfulProvider, NotteProvider]) {
  for (const method of ["create", "release", "startRecording", "stopRecording", "downloadRecording"]) {
    Provider.prototype[method] = async function(...args) {
      record({ provider: this.name, method, args });
      throw new Error("Fixture reached " + method);
    };
  }
}
`);
  let invocation = 0;
  return async (providers: string | undefined, benchmark = "hello-browser", configured = true) => {
    const cwd = path.join(root, String(++invocation));
    fs.mkdirSync(cwd);
    const args = ["--import", import.meta.resolve("tsx"), "--import", preload,
      fileURLToPath(new URL("../cli.ts", import.meta.url)), "--record", `--benchmark=${benchmark}`, "--runs=1"];
    if (providers !== undefined) args.push(`--provider=${providers}`);
    const result = await new Promise<{ status: number; stderr: string }>(resolve => {
      execFile(process.execPath, args, {
        cwd, timeout: 15_000,
        env: { PATH: process.env.PATH, ...(configured ? { KERNEL_API_KEY: "test-only", NOTTE_API_KEY: "test-only" } : {}) },
      }, (error, _stdout, stderr) => resolve({ status: error ? Number(error.code) || 1 : 0, stderr }));
    });
    const callPath = path.join(cwd, "calls.jsonl");
    const calls = fs.existsSync(callPath) ? fs.readFileSync(callPath, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    return { ...result, calls, files: fs.readdirSync(cwd) };
  };
}

test("recording CLI rejects headless Kernel anywhere in the selection before any provider or network calls", async t => {
  const invoke = await cliFixture(t);
  for (const providers of ["kernel", "notte,kernel", "kernel-headful,kernel", "kernel,notte", "notte, KeRnEl ", undefined]) {
    for (const benchmark of ["hello-browser", "v0", "browser-throughput"]) {
      const result = await invoke(providers, benchmark);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, unsupported);
      assert.deepEqual(result.calls, []);
      assert.deepEqual(result.files, []);
    }
  }
  const noCredentials = await invoke("notte,kernel", "hello-browser", false);
  assert.equal(noCredentials.status, 1);
  assert.match(noCredentials.stderr, unsupported);
  assert.deepEqual(noCredentials.calls, []);
  assert.doesNotMatch(noCredentials.stderr, /skipped/);
});

test("recording CLI preserves headful aliases and other supported providers", async t => {
  const invoke = await cliFixture(t);
  for (const [name, provider] of [["kernel-headful", "KERNEL_HEADFUL"], ["kernel-headed", "KERNEL_HEADFUL"], ["notte", "NOTTE"]]) {
    const result = await invoke(name);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Fixture reached create/);
    assert.doesNotMatch(result.stderr, unsupported);
    assert.deepEqual(result.calls, [{ provider, method: "create", args: [{ recording: true }] }]);
  }
});
