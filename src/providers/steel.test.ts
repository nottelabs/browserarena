import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { SteelProvider } from "./steel.js";

const originalFetch = globalThis.fetch;
const originalApiKey = process.env.STEEL_API_KEY;
const playlist = "#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-ENDLIST\n";
const noRecording = JSON.stringify({ error: "Not Found", message: "This session has no recording.", retryable: false });

beforeEach(() => {
  process.env.STEEL_API_KEY = "steel-test-key";
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalApiKey === undefined) delete process.env.STEEL_API_KEY;
  else process.env.STEEL_API_KEY = originalApiKey;
});

function stubFetch(responses: Array<() => Response>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), init });
    const next = responses[Math.min(calls.length, responses.length) - 1];
    return next();
  }) as typeof fetch;
  return calls;
}

test("waits for the HLS playlist while Steel still answers 404 after release", async () => {
  const calls = stubFetch([
    () => new Response(noRecording, { status: 404 }),
    () => new Response(noRecording, { status: 404 }),
    () => new Response(playlist),
  ]);

  const recording = await new SteelProvider({ intervalMs: 1, deadlineMs: 1_000 }).downloadRecording("session-1");

  assert.equal(recording.data.toString(), playlist);
  assert.equal(recording.format, "m3u8");
  assert.equal(recording.extension, ".m3u8");
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.url, "https://api.steel.dev/v1/sessions/session-1/hls");
    assert.deepEqual(call.init?.headers, { "steel-api-key": "steel-test-key" });
  }
});

test("gives up with the last 404 once the 30s deadline passes", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  // A plain object, so each attempt settles in microtasks and one setImmediate drains it.
  const calls = stubFetch([() => ({ ok: false, status: 404, text: async () => noRecording }) as unknown as Response]);

  let settled = false;
  const failed = assert.rejects(new SteelProvider().downloadRecording("session-1"), (error: Error) => {
    assert.match(error.message, /HTTP 404 - .*no recording/);
    assert.doesNotMatch(error.message, /steel-test-key/);
    return true;
  }).finally(() => { settled = true; });
  while (!settled) {
    await setImmediate();
    if (!settled) t.mock.timers.tick(2_000);
  }
  await failed;
  // One request at 0s, then one every 2s up to the 30s deadline.
  assert.equal(calls.length, 16);
});

test("does not retry other errors", async () => {
  for (const status of [401, 500]) {
    const calls = stubFetch([() => new Response("nope", { status })]);
    await assert.rejects(
      new SteelProvider({ intervalMs: 1, deadlineMs: 1_000 }).downloadRecording("session-1"),
      new RegExp(`HTTP ${status}`),
    );
    assert.equal(calls.length, 1);
  }
});

test("rejects a 200 that is not an m3u8 playlist", async () => {
  stubFetch([() => new Response("<html></html>")]);

  await assert.rejects(
    new SteelProvider({ intervalMs: 1, deadlineMs: 1_000 }).downloadRecording("session-1"),
    /not an m3u8 playlist/,
  );
});
