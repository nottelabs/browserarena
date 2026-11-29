import type { ProviderClient, ProviderSession, RecordingResult, SessionOptions } from "../types.js";
import { PROXY_COUNTRIES } from "../benchmarks/proxy-get/schema.js";
import { requireEnv } from "../utils/env.js";
import { Browserbase } from "@browserbasehq/sdk";

export class BrowserbaseProvider implements ProviderClient {
  readonly name = "BROWSERBASE";
  readonly proxyCountries = PROXY_COUNTRIES;
  private _client: Browserbase | null = null;

  computeCost(seconds: number): number {
    const perHour = 0.12;
    const billedSeconds = Math.max(60, Math.ceil(seconds / 60) * 60);
    return Math.round((billedSeconds / 3600) * perHour * 1e8) / 1e8;
  }

  private async client(): Promise<Browserbase> {
    if (!this._client) {
      const apiKey = requireEnv("BROWSERBASE_API_KEY");
      this._client = new Browserbase({ apiKey });
    }
    return this._client;
  }

  async create(opts?: SessionOptions): Promise<ProviderSession> {
    const projectId = requireEnv("BROWSERBASE_PROJECT_ID");
    const session = await (await this.client()).sessions.create({ projectId, region: "us-east-1",
      ...(opts?.proxyCountry ? { proxies: [{ type: "browserbase" as const, geolocation: { country: opts.proxyCountry } }] } : {}),
    }, opts?.proxyCountry ? { maxRetries: 0, timeout: 90_000 } : undefined);
    const id = session?.id;
    const cdpUrl = session?.connectUrl;
    if (!id || !cdpUrl) throw new Error("Invalid Browserbase session response");
    return { id, cdpUrl };
  }

  async release(id: string): Promise<void> {
    const projectId = requireEnv("BROWSERBASE_PROJECT_ID");
    await (await this.client()).sessions.update(id, { status: "REQUEST_RELEASE", projectId });
  }

  async getProxyBytes(id: string): Promise<number | null> {
    return (await (await this.client()).sessions.retrieve(id, { maxRetries: 0, timeout: 30_000 })).proxyBytes ?? null;
  }

  async downloadRecording(sessionId: string): Promise<RecordingResult> {
    const bb = await this.client();
    // Downloads are assembled after release; the removed rrweb endpoint returns 410.
    // https://docs.browserbase.com/platform/browser/observability/recording-downloads
    const deadline = Date.now() + 120_000;
    const signal = AbortSignal.timeout(120_000);
    const options = { maxRetries: 0, timeout: 30_000, signal };
    const wait = async () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Browserbase recording not available within 120 seconds");
      await new Promise(resolve => setTimeout(resolve, Math.min(3000, remaining)));
      if (Date.now() >= deadline) throw new Error("Browserbase recording not available within 120 seconds");
    };

    // REQUEST_RELEASE can return before the session ends. Do not POST while running
    // (409), or re-POST while pending, which would re-enqueue assembly of every tab.
    while ((await bb.sessions.retrieve(sessionId, options)).status === "RUNNING") await wait();
    let { downloads } = await bb.sessions.recording.downloads.create(sessionId, options);
    if (downloads.length === 0) throw new Error("Browserbase session has no recorded pages");
    const pageIds = downloads.map(page => page.pageId);
    if (new Set(pageIds).size !== pageIds.length || pageIds.some(id => !/^\d+$/.test(id))) {
      throw new Error("Invalid Browserbase recording page IDs");
    }
    while (true) {
      if (downloads.length !== pageIds.length || pageIds.some(id => downloads.filter(page => page.pageId === id).length !== 1)) {
        throw new Error("Browserbase recording pages changed during assembly");
      }
      if (downloads.some(page => page.status === "FAILED")) throw new Error("Browserbase recording assembly failed");
      if (downloads.every(page => page.status === "COMPLETED")) break;
      if (downloads.some(page => page.status !== "PENDING" && page.status !== "COMPLETED")) {
        throw new Error("Unexpected Browserbase recording assembly status");
      }
      await wait();
      ({ downloads } = await bb.sessions.recording.downloads.list(sessionId, options));
    }

    const files: { data: Buffer; extension: string }[] = [];
    // Assembly has its own deadline; completed recordings get a fresh, bounded
    // transfer budget shared by all tabs, even if assembly consumed its budget.
    const downloadSignal = AbortSignal.timeout(30_000);
    for (const page of downloads) {
      if (!page.downloadUrl) throw new Error("Browserbase completed recording has no download URL (BYOS requires bucket access)");
      let response: Response;
      let data: Buffer;
      try {
        // CDN URLs are signed: never send the Browserbase API key or log the URL.
        response = await fetch(page.downloadUrl, { signal: downloadSignal });
      } catch {
        throw new Error(`Browserbase recording page ${page.pageId} MP4 download failed (${downloadSignal.aborted ? "transfer deadline exceeded" : "transport error"})`);
      }
      if (!response.ok) throw new Error(`Browserbase recording page ${page.pageId} MP4 download failed: HTTP ${response.status}`);
      try {
        data = Buffer.from(await response.arrayBuffer());
      } catch {
        throw new Error(`Browserbase recording page ${page.pageId} MP4 transfer failed (${downloadSignal.aborted ? "transfer deadline exceeded" : "body read error"})`);
      }
      if (data.length < 12 || data.toString("ascii", 4, 8) !== "ftyp") {
        throw new Error("Browserbase recording download is not a nonempty MP4");
      }
      files.push({ data, extension: downloads.length === 1 ? ".mp4" : `.page-${page.pageId}.mp4` });
    }
    return { ...files[0], format: "mp4", ...(files.length > 1 ? { additionalFiles: files.slice(1) } : {}) };
  }
}
