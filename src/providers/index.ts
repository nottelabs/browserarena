import type { ProviderClient } from "../types.js";
import { BrowserbaseProvider } from "./browserbase.js";
import { SteelProvider } from "./steel.js";
import { AnchorBrowserProvider } from "./anchorbrowser.js";
import { HyperbrowserProvider } from "./hyperbrowser.js";
import { KernelProvider, KernelHeadfulProvider } from "./kernel.js";
import { NotteProvider, notteStagingTarget } from "./notte.js";
import { BrowserUseProvider } from "./browser-use.js";
import { TilionProvider } from "./tilion.js";
import { LightpandaProvider } from "./lightpanda.js";
import { BrowserlessProvider } from "./browserless.js";
import { CloudflareProvider } from "./cloudflare.js";
import { AwsAgentCoreProvider } from "./aws-agentcore.js";
import { TinyFishProvider } from "./tinyfish.js";
import { CloudbrowserProvider } from "./cloudbrowser.js";
import { StringProvider } from "./string.js";
import { SpecStreamProvider } from "./specstream.js";

export function getRequiredEnvVarsForProvider(name: string): string[] {
  const key = name.trim().toLowerCase();

  if (key === "browserbase" || key === "bb")
    return ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID"];
  if (key === "steel") return ["STEEL_API_KEY"];
  if (key === "anchorbrowser" || key === "anchor") return ["ANCHORBROWSER_API_KEY"];
  if (key === "hyperbrowser" || key === "hyper") return ["HYPERBROWSER_API_KEY"];
  if (key === "kernel") return ["KERNEL_API_KEY"];
  if (key === "kernel-headed" || key === "kernel-headful") return ["KERNEL_API_KEY"];
  if (key === "notte") return ["NOTTE_API_KEY"];
  // Notte staging (us-staging.notte.cc). Results go to a private repo only.
  if (key === "notte-staging") return ["NOTTE_STAGING_API_KEY"];
  if (key === "browser-use" || key === "browseruse" || key === "bu")
    return ["BROWSER_USE_API_KEY"];
  if (key === "tilion") return ["TILION_API_KEY"];
  if (key === "lightpanda" || key === "lp")
    return ["LIGHTPANDA_API_KEY"];
  if (key === "browserless") return ["BROWSERLESS_API_KEY"];
  if (key === "tinyfish") return ["TINYFISH_API_KEY"];
  if (key === "cloudbrowser") return ["CLOUDBROWSER_API_KEY"];
  if (key === "string") return ["STRING_API_KEY"];
  if (key === "cloudflare" || key === "cf")
    return ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"];
  // Credentials come from the standard AWS chain, which may not use env vars.
  if (key === "aws-agentcore" || key === "agentcore") return ["AWS_REGION"];
  if (key === "specstream") return ["SPECSTREAM_API_KEY"];
  throw new Error(`Unknown provider: ${name}`);
}

export function getMissingEnvVarsForProvider(name: string): string[] {
  return getRequiredEnvVarsForProvider(name).filter((n) => !process.env[n]);
}

export function resolveProvider(name: string): ProviderClient {
  const key = name.trim().toLowerCase();

  if (key === "browserbase" || key === "bb") return new BrowserbaseProvider();
  if (key === "steel") return new SteelProvider();
  if (key === "anchorbrowser" || key === "anchor")
    return new AnchorBrowserProvider();
  if (key === "hyperbrowser" || key === "hyper")
    return new HyperbrowserProvider();
  if (key === "kernel") return new KernelProvider();
  if (key === "kernel-headed" || key === "kernel-headful")
    return new KernelHeadfulProvider();
  if (key === "notte") return new NotteProvider();
  if (key === "notte-staging") return new NotteProvider(notteStagingTarget());
  if (key === "browser-use" || key === "browseruse" || key === "bu")
    return new BrowserUseProvider();
  if (key === "tilion") return new TilionProvider();
  if (key === "lightpanda" || key === "lp") return new LightpandaProvider();
  if (key === "browserless") return new BrowserlessProvider();
  if (key === "tinyfish") return new TinyFishProvider();
  if (key === "cloudbrowser") return new CloudbrowserProvider();
  if (key === "string") return new StringProvider();
  if (key === "cloudflare" || key === "cf") return new CloudflareProvider();
  if (key === "aws-agentcore" || key === "agentcore")
    return new AwsAgentCoreProvider();
  if (key === "specstream") return new SpecStreamProvider();
  throw new Error(`Unknown provider: ${name}`);
}
