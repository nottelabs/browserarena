import type { ProviderClient, ProviderSession, RecordingResult, SessionOptions } from "../types.js";
import { PROXY_COUNTRIES } from "../benchmarks/proxy-get/schema.js";
import { requireEnv } from "../utils/env.js";
import Steel from "steel-sdk";

export class SteelProvider implements ProviderClient {
  readonly name = "STEEL";
  readonly proxyCountries = PROXY_COUNTRIES;
  private _client: Steel | null = null;

  constructor(private readonly hlsPoll = { intervalMs: 2_000, deadlineMs: 30_000 }) {}

  computeCost(seconds: number): number {
    const perHour = 0.1;
    const billedSeconds = Math.max(60, Math.ceil(seconds / 60) * 60);
    return Math.round((billedSeconds / 3600) * perHour * 1e8) / 1e8;
  }

  private async client(): Promise<Steel> {
    if (!this._client) {
      const apiKey = requireEnv("STEEL_API_KEY");
      this._client = new Steel({ steelAPIKey: apiKey });
    }
    return this._client;
  }

  async create(opts?: SessionOptions): Promise<ProviderSession> {
    const apiKey = requireEnv("STEEL_API_KEY");
    const session = await (await this.client()).sessions.create(opts?.proxyCountry
      ? { useProxy: { geolocation: { country: opts.proxyCountry } } } : {},
      opts?.proxyCountry ? { maxRetries: 0, timeout: 90_000 } : undefined);
    const id = session?.id;
    const websocketUrl = session?.websocketUrl;
    const cdpUrl = `${websocketUrl}&apiKey=${apiKey}`;
    if (!id || !cdpUrl) throw new Error("Invalid Steel session response");
    return { id, cdpUrl };
  }

  async release(id: string): Promise<void> {
    await (await this.client()).sessions.release(id);
  }

  async getProxyBytes(id: string): Promise<number | null> {
    return (await (await this.client()).sessions.retrieve(id, { maxRetries: 0, timeout: 30_000 })).proxyBytesUsed ?? null;
  }

  async downloadRecording(sessionId: string): Promise<RecordingResult> {
    const apiKey = requireEnv("STEEL_API_KEY");
    const hlsUrl = `https://api.steel.dev/v1/sessions/${encodeURIComponent(sessionId)}/hls`;
    const deadline = Date.now() + this.hlsPoll.deadlineMs;
    for (;;) {
      const remaining = deadline - Date.now();
      const res = await fetch(hlsUrl, {
        headers: { "steel-api-key": apiKey },
        signal: AbortSignal.timeout(Math.max(1_000, Math.min(10_000, remaining))),
      });
      const body = await res.text();
      if (res.ok) {
        if (!body.startsWith("#EXTM3U")) throw new Error("Steel HLS response is not an m3u8 playlist");
        return { data: Buffer.from(body, "utf-8"), format: "m3u8", extension: ".m3u8" };
      }
      // Steel answers 404 "This session has no recording." (retryable: false) for a few
      // seconds after release, until the playlist is ready.
      if (res.status !== 404 || Date.now() + this.hlsPoll.intervalMs > deadline) {
        throw new Error(`Steel HLS fetch failed: HTTP ${res.status} - ${body}`);
      }
      await new Promise((resolve) => setTimeout(resolve, this.hlsPoll.intervalMs));
    }
  }
}
