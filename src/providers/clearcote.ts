import type { ProviderClient, ProviderSession, SessionOptions } from "../types.js";
import { PROXY_COUNTRIES } from "../benchmarks/proxy-get/schema.js";
import { SessionCreationError } from "../types.js";
import { requireEnv } from "../utils/env.js";
import { sanitizeErrorMessage } from "../utils/sanitize.js";
import { msSince, nowNs } from "../utils/time.js";

const DEFAULT_BASE = "https://www.clearcotelabs.com";

export class ClearcoteProvider implements ProviderClient {
  readonly name = "CLEARCOTE";
  readonly proxyCountries = PROXY_COUNTRIES;
  // Disconnecting ends the session. DELETE only asks the browser's server to stop it, which
  // can take about 15 seconds, so timing DELETE would report a release that has not happened.
  readonly releasesOnDisconnect = true;
  private base = (process.env.CLEARCOTE_API_URL || DEFAULT_BASE).replace(/\/+$/, "");

  // Clearcote bills traffic (EUR 1 per GB, residential proxy included) and does not charge for
  // browser time (clearcotelabs.com/docs/cloud/pricing), so a duration has no cost. The traffic
  // price is in src/benchmarks/proxy-get/pricing.ts.
  computeCost(_seconds: number): number {
    return 0;
  }

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    const apiKey = requireEnv("CLEARCOTE_API_KEY");
    const res = await fetch(`${this.base}/api/v1/browsers${path}`, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok) {
      const text = sanitizeErrorMessage((await res.text()).replaceAll(apiKey, "[redacted]"));
      throw Object.assign(new Error(`Clearcote ${method} failed: HTTP ${res.status} - ${text}`), {
        status: res.status,
      });
    }
    return res;
  }

  async create(opts?: SessionOptions): Promise<ProviderSession> {
    // Every session exits through a residential IP; there is no proxy-free mode, so the
    // lifecycle and throughput benchmarks include that hop.
    const country = opts?.proxyCountry?.toLowerCase();
    const res = await this.request("POST", "", country ? { country } : {});
    const session = (await res.json()) as { id?: unknown; connectUrl?: unknown };
    if (typeof session.id !== "string" || !session.id) {
      throw new Error("Invalid Clearcote response: missing id");
    }
    const { id } = session;
    const cdpUrl = typeof session.connectUrl === "string" ? session.connectUrl : "";
    if (!URL.canParse(cdpUrl) || new URL(cdpUrl).protocol !== "wss:") {
      const reason = "Invalid Clearcote response: missing or invalid connectUrl";
      const started = nowNs();
      try {
        await this.release(id);
      } catch (error) {
        throw new SessionCreationError(reason, id,
          error instanceof Error ? error.message : String(error), null);
      }
      throw new SessionCreationError(reason, id, null, msSince(started));
    }
    return { id, cdpUrl, configuration: { proxy: "managed residential", ...(country ? { country } : {}) } };
  }

  /** For sessions nobody connected to; connected ones end when the runner disconnects. */
  async release(id: string): Promise<void> {
    await this.request("DELETE", `/${encodeURIComponent(id)}`);
  }
}
