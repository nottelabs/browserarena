import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { estimateProxyCost, DEFAULT_PROXY_PRICING } from "../benchmarks/proxy-get/pricing.js";
import { SessionCreationError } from "../types.js";
import { ClearcoteProvider } from "./clearcote.js";
import { getMissingEnvVarsForProvider, getRequiredEnvVarsForProvider, resolveProvider } from "./index.js";

const originalFetch = globalThis.fetch;
const originalApiKey = process.env.CLEARCOTE_API_KEY;
const originalBase = process.env.CLEARCOTE_API_URL;
const endpoint = "https://www.clearcotelabs.com/api/v1/browsers";
const connectUrl = "wss://browser.example/v1/connect/s1?token=t";

beforeEach(() => {
  process.env.CLEARCOTE_API_KEY = "clearcote-test-key";
  delete process.env.CLEARCOTE_API_URL;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalApiKey === undefined) delete process.env.CLEARCOTE_API_KEY;
  else process.env.CLEARCOTE_API_KEY = originalApiKey;
  if (originalBase === undefined) delete process.env.CLEARCOTE_API_URL;
  else process.env.CLEARCOTE_API_URL = originalBase;
});

test("registers Clearcote and checks its key before creating a session", async () => {
  const provider = resolveProvider(" Clearcote ");
  assert.ok(provider instanceof ClearcoteProvider);
  assert.equal(provider.releasesOnDisconnect, true);
  assert.deepEqual(getRequiredEnvVarsForProvider("clearcote"), ["CLEARCOTE_API_KEY"]);
  delete process.env.CLEARCOTE_API_KEY;
  assert.deepEqual(getMissingEnvVarsForProvider("clearcote"), ["CLEARCOTE_API_KEY"]);
  globalThis.fetch = async () => { throw new Error("must not contact Clearcote without a key"); };
  await assert.rejects(() => provider.create(), /CLEARCOTE_API_KEY/);
});

test("creates default sessions and targets a proxy country only when asked", async () => {
  const bodies: unknown[] = [];
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), endpoint);
    assert.equal(init?.method, "POST");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer clearcote-test-key");
    assert.ok(init?.signal instanceof AbortSignal);
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ id: "s1", connectUrl }, { status: 201 });
  };
  const provider = new ClearcoteProvider();
  assert.deepEqual(await provider.create(), {
    id: "s1", cdpUrl: connectUrl, configuration: { proxy: "managed residential" },
  });
  assert.deepEqual((await provider.create({ proxyCountry: "FR" })).configuration,
    { proxy: "managed residential", country: "fr" });
  assert.deepEqual(bodies, [{}, { country: "fr" }]);
});

test("keeps the HTTP status without retrying or exposing the key", async () => {
  for (const status of [401, 402, 429, 503]) {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return Response.json({ error: "clearcote-test-key" }, { status });
    };
    await assert.rejects(() => new ClearcoteProvider().create(), (error: unknown) => {
      assert.equal((error as Error & { status: number }).status, status);
      assert.match((error as Error).message, new RegExp(`HTTP ${status}`));
      assert.doesNotMatch((error as Error).message, /clearcote-test-key/);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test("stops a session whose connectUrl is unusable", async () => {
  for (const bad of [undefined, "https://not-ws.example", "ws://plain.example"]) {
    const calls: string[] = [];
    globalThis.fetch = async (input, init) => {
      calls.push(`${init?.method} ${input}`);
      return Response.json({ id: "s/1", connectUrl: bad });
    };
    await assert.rejects(() => new ClearcoteProvider().create(), (error: unknown) => {
      assert.ok(error instanceof SessionCreationError);
      assert.equal(error.sessionId, "s/1");
      assert.equal(error.cleanupError, null);
      return true;
    });
    assert.deepEqual(calls, [`POST ${endpoint}`, `DELETE ${endpoint}/s%2F1`]);
  }
});

test("bills traffic and not browser time", () => {
  assert.equal(new ClearcoteProvider().computeCost(3600), 0);
  const pricing = DEFAULT_PROXY_PRICING.CLEARCOTE!;
  assert.equal(pricing.browserPerHourUsd, 0);
  assert.equal(estimateProxyCost(pricing, 3_600_000, 1_000_000_000).cost_usd, 1.07);
});
