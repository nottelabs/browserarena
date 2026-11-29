import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import Browserbase from "@browserbasehq/sdk";
import { BrowserbaseProvider } from "./browserbase.js";

// Generated black H.264 frames, never a recording from a real service session.
const video = readFileSync(new URL("./fixtures/browserbase.mp4", import.meta.url));
const downloadUrl = "https://cdn.example/recording.mp4?token=private-fixture";
const page = (status = "COMPLETED", pageId = "0") => ({ pageId, status, downloadUrl });

function fixture(t: TestContext, replies: { status?: number; body: unknown }[]) {
  const requests: { path: string; method: string; key: string | null }[] = [];
  const client = new Browserbase({ apiKey: "fixture-key", fetch: (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ path: new URL(String(input)).pathname, method: init?.method ?? "GET", key: new Headers(init?.headers as HeadersInit).get("x-bb-api-key") });
    const reply = replies.shift();
    assert.ok(reply, "unexpected API request");
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  }) as unknown as NonNullable<ConstructorParameters<typeof Browserbase>[0]>["fetch"] });
  const provider = new BrowserbaseProvider();
  Object.assign(provider, { _client: client });
  const cdnRequests: { url: string; key: string | null }[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    cdnRequests.push({ url: String(input), key: new Headers(init?.headers).get("x-bb-api-key") });
    return new Response(video);
  });
  return { provider, requests, cdnRequests };
}

test("Browserbase waits for release, POSTs once, polls assembly, and downloads MP4 without credentials", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { provider, requests, cdnRequests } = fixture(t, [
    { body: { status: "RUNNING" } }, { body: { status: "COMPLETED" } },
    { status: 202, body: { downloads: [page("PENDING")] } },
    { body: { downloads: [page()] } },
  ]);
  const recording = provider.downloadRecording("session-1");
  await setImmediate();
  assert.equal(requests.length, 1);
  t.mock.timers.tick(3000);
  await setImmediate();
  assert.equal(requests.length, 3);
  assert.equal(cdnRequests.length, 0);
  t.mock.timers.tick(3000);
  assert.deepEqual(await recording, { data: video, format: "mp4", extension: ".mp4" });
  assert.deepEqual(requests.map(r => [r.method, r.path]), [
    ["GET", "/v1/sessions/session-1"], ["GET", "/v1/sessions/session-1"],
    ["POST", "/v1/sessions/session-1/recording/downloads"], ["GET", "/v1/sessions/session-1/recording/downloads"],
  ]);
  assert.ok(requests.every(r => r.key === "fixture-key"));
  assert.deepEqual(cdnRequests, [{ url: downloadUrl, key: null }]);
});

test("Browserbase preserves every recorded tab with distinct MP4 filenames", async t => {
  const { provider, cdnRequests } = fixture(t, [
    { body: { status: "COMPLETED" } }, { status: 202, body: { downloads: [page(), page("COMPLETED", "1")] } },
  ]);
  assert.deepEqual(await provider.downloadRecording("session-1"), {
    data: video, format: "mp4", extension: ".page-0.mp4", additionalFiles: [{ data: video, extension: ".page-1.mp4" }],
  });
  assert.equal(cdnRequests.length, 2);
});

test("Browserbase rejects empty, failed, unrequested, missing URL and unsafe page responses", async t => {
  for (const [downloads, message] of [
    [[], /no recorded pages/], [[page("FAILED")], /assembly failed/],
    [[page("NOT_REQUESTED")], /Unexpected.*status/],
    [[{ pageId: "0", status: "COMPLETED" }], /no download URL/],
    [[page("COMPLETED", "../outside")], /Invalid.*page IDs/],
    [[page(), page()], /Invalid.*page IDs/],
  ] as const) {
    const { provider, cdnRequests } = fixture(t, [{ body: { status: "COMPLETED" } }, { status: 202, body: { downloads } }]);
    await assert.rejects(provider.downloadRecording("session-1"), message);
    assert.equal(cdnRequests.length, 0);
  }
});

test("Browserbase never accepts a poll that loses recorded pages", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { provider } = fixture(t, [
    { body: { status: "COMPLETED" } }, { status: 202, body: { downloads: [page("PENDING"), page("PENDING", "1")] } },
    { body: { downloads: [page()] } },
  ]);
  const failed = assert.rejects(provider.downloadRecording("session-1"), /pages changed/);
  await setImmediate();
  t.mock.timers.tick(3000);
  await failed;
});

test("Browserbase pending assembly has a bounded deadline and is never re-enqueued", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { provider, requests, cdnRequests } = fixture(t, [
    { body: { status: "COMPLETED" } }, { status: 202, body: { downloads: [page("PENDING")] } },
  ]);
  const failed = assert.rejects(provider.downloadRecording("session-1"), /within 120 seconds/);
  await setImmediate();
  t.mock.timers.tick(120_000);
  await failed;
  assert.equal(requests.filter(r => r.method === "POST").length, 1);
  assert.equal(cdnRequests.length, 0);
});

test("Browserbase API errors propagate without fallback, retry or an empty recording", async t => {
  for (const status of [401, 409, 410, 422, 429, 500]) {
    const { provider, requests, cdnRequests } = fixture(t, [
      { body: { status: "COMPLETED" } }, { status, body: { message: "Recording unavailable" } },
    ]);
    await assert.rejects(provider.downloadRecording("session-1"), (e: unknown) => (e as { status: number }).status === status);
    assert.equal(requests.length, 2);
    assert.equal(cdnRequests.length, 0);
  }
});

test("Browserbase rejects empty/non-MP4 downloads and redacts signed URLs on transport failure", async t => {
  for (const body of [Buffer.alloc(0), Buffer.from("<html>not a recording</html>")]) {
    const { provider } = fixture(t, [{ body: { status: "COMPLETED" } }, { body: { downloads: [page()] } }]);
    t.mock.method(globalThis, "fetch", async () => new Response(body));
    await assert.rejects(provider.downloadRecording("session-1"), /not a complete video MP4/);
  }
  const { provider } = fixture(t, [{ body: { status: "COMPLETED" } }, { body: { downloads: [page()] } }]);
  t.mock.method(globalThis, "fetch", async () => { throw new Error(downloadUrl); });
  await assert.rejects(provider.downloadRecording("session-1"), e => {
    assert.equal((e as Error).message, "Browserbase recording page 0 MP4 download failed (transport error)");
    assert.equal((e as Error).cause, undefined);
    return true;
  });
});

test("Browserbase rejects truncated MP4 boxes, missing video tracks, and absent media", async t => {
  const oldFixture = Buffer.from([0, 0, 0, 24, ...Buffer.from("ftypisom"), 0, 0, 0, 0]);
  const noVideo = Buffer.from(video);
  const handler = noVideo.indexOf(Buffer.from("vide"));
  assert.ok(handler > 0);
  noVideo.write("soun", handler, "ascii");
  const noMedia = Buffer.from(video);
  const media = noMedia.indexOf(Buffer.from("mdat"));
  assert.ok(media > 0);
  noMedia.write("free", media, "ascii");
  for (const body of [oldFixture, video.subarray(0, video.length - 1), noVideo, noMedia]) {
    const { provider } = fixture(t, [{ body: { status: "COMPLETED" } }, { body: { downloads: [page()] } }]);
    t.mock.method(globalThis, "fetch", async () => new Response(body));
    await assert.rejects(provider.downloadRecording("session-1"), /not a complete video MP4/);
  }
});

test("Browserbase gives completed assembly a fresh bounded transfer budget and preserves safe CDN errors", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const signals: AbortSignal[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.ok(ms === 120_000 || ms === 30_000);
    const controller = new AbortController();
    signals.push(controller.signal);
    return controller.signal;
  });
  const { provider } = fixture(t, [
    { body: { status: "COMPLETED" } }, { body: { downloads: [page("PENDING")] } },
    { body: { downloads: [page()] } },
  ]);
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    assert.notEqual(init?.signal, signals[0], "transfer must not reuse the assembly deadline");
    assert.equal(init?.signal, signals.at(-1));
    return new Response(null, { status: 403 });
  });
  const failed = assert.rejects(provider.downloadRecording("session-1"), /page 0 MP4 download failed: HTTP 403/);
  await setImmediate();
  t.mock.timers.tick(118_000);
  await failed;
});
