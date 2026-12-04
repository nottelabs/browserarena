import type { ProviderClient, ProviderSession, RecordingResult, SessionOptions } from "../types.js";
import { PROXY_COUNTRIES } from "../benchmarks/proxy-get/schema.js";
import { requireEnv } from "../utils/env.js";
import { Browserbase } from "@browserbasehq/sdk";

/** Basic ISO BMFF integrity checks, including Browserbase's fragmented MP4s. */
function assertVideoMp4(data: Buffer): void {
  const invalid = (): never => { throw new Error("Browserbase recording download is not a complete video MP4"); };
  type Box = { type: string; start: number; end: number };
  const boxes = (start: number, end: number): Box[] => {
    const result: Box[] = [];
    while (start < end) {
      if (end - start < 8) invalid();
      let size = data.readUInt32BE(start);
      let header = 8;
      if (size === 1) {
        if (end - start < 16) invalid();
        size = Number(data.readBigUInt64BE(start + 8));
        header = 16;
      } else if (size === 0) size = end - start;
      if (!Number.isSafeInteger(size) || size < header || size > end - start) invalid();
      result.push({ type: data.toString("ascii", start + 4, start + 8), start: start + header, end: start + size });
      start += size;
    }
    return result;
  };
  const children = (parent: Box, type: string) => boxes(parent.start, parent.end).filter(box => box.type === type);
  const top = boxes(0, data.length);
  if (top[0]?.type !== "ftyp" || top[0].end - top[0].start < 8 || !top.some(box => box.type === "mdat" && box.end > box.start)) invalid();
  let video = false;
  for (const moov of top.filter(box => box.type === "moov")) {
    for (const trak of children(moov, "trak")) {
      for (const mdia of children(trak, "mdia")) {
        const handlers = children(mdia, "hdlr");
        if (!handlers.some(box => box.end - box.start >= 24 && data.toString("ascii", box.start + 8, box.start + 12) === "vide")) continue;
        for (const minf of children(mdia, "minf")) {
          for (const stbl of children(minf, "stbl")) {
            const descriptions = children(stbl, "stsd");
            video ||= descriptions.some(box => box.end - box.start >= 8
              && data.readUInt32BE(box.start + 4) > 0
              && boxes(box.start + 8, box.end).length === data.readUInt32BE(box.start + 4));
          }
        }
      }
    }
  }
  if (!video) invalid();
}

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
      assertVideoMp4(data);
      files.push({ data, extension: downloads.length === 1 ? ".mp4" : `.page-${page.pageId}.mp4` });
    }
    return { ...files[0], format: "mp4", ...(files.length > 1 ? { additionalFiles: files.slice(1) } : {}) };
  }
}
