type BillingGranularity = "per_minute" | "per_30_seconds" | "per_second";

interface UnitPricing {
  ratePerHour: number;
  billing: BillingGranularity;
  minimumSeconds: number;
  perSessionCreationFee: number;
}

const NOTTE_UNIT: UnitPricing = { ratePerHour: 0.01, billing: "per_minute", minimumSeconds: 60, perSessionCreationFee: 0 };

const PRICING: Record<string, { unit: UnitPricing }> = {
  // Basic overage, excluding the monthly subscription and included hours.
  CLOUDBROWSER: {
    unit: { ratePerHour: 0.06, billing: "per_second", minimumSeconds: 0, perSessionCreationFee: 0 },
  },
  NOTTE: { unit: NOTTE_UNIT },
  // Team-only staging rows (/internal) are priced like production Notte.
  NOTTE_STAGING: { unit: NOTTE_UNIT },
  STEEL: {
    unit: { ratePerHour: 0.1, billing: "per_minute", minimumSeconds: 60, perSessionCreationFee: 0 },
  },
  BROWSERBASE: {
    unit: { ratePerHour: 0.12, billing: "per_minute", minimumSeconds: 60, perSessionCreationFee: 0 },
  },
  ANCHORBROWSER: {
    unit: { ratePerHour: 0.05, billing: "per_minute", minimumSeconds: 60, perSessionCreationFee: 0.01 },
  },
  HYPERBROWSER: {
    unit: { ratePerHour: 0.1, billing: "per_second", minimumSeconds: 0, perSessionCreationFee: 0 },
  },
  KERNEL: {
    unit: { ratePerHour: 0.06, billing: "per_second", minimumSeconds: 0, perSessionCreationFee: 0 },
  },
  // $0.06/hour, billed by the minute with a 1-minute minimum (browser-use.com/pricing).
  BROWSER_USE: {
    unit: { ratePerHour: 0.06, billing: "per_minute", minimumSeconds: 60, perSessionCreationFee: 0 },
  },
  // $0.002/minute, billed by the minute (tinyfish.ai/browser).
  TINYFISH: {
    unit: { ratePerHour: 0.12, billing: "per_minute", minimumSeconds: 60, perSessionCreationFee: 0 },
  },
  // $0.03/hour (tilion.com blog); browser time is debited once a minute
  // (docs.tilion.dev/account/billing).
  TILION: {
    unit: { ratePerHour: 0.03, billing: "per_minute", minimumSeconds: 60, perSessionCreationFee: 0 },
  },
  // Builder plan: $19/month for 300 hours, metered by the second (lightpanda.io/pricing).
  LIGHTPANDA: {
    unit: { ratePerHour: 19 / 300, billing: "per_second", minimumSeconds: 0, perSessionCreationFee: 0 },
  },
  // Prototyping plan billed monthly: $35 for 20,000 units of 30 seconds each.
  BROWSERLESS: {
    unit: { ratePerHour: 0.21, billing: "per_30_seconds", minimumSeconds: 30, perSessionCreationFee: 0 },
  },
  CLOUDFLARE: {
    unit: { ratePerHour: 0.09, billing: "per_second", minimumSeconds: 0, perSessionCreationFee: 0 },
  },
  // $0.12/hour of session time, metered continuously with no minimum (usestring.ai/pricing).
  STRING: {
    unit: { ratePerHour: 0.12, billing: "per_second", minimumSeconds: 0, perSessionCreationFee: 0 },
  },
  // Billed on CPU and memory actually used; this is the 1 vCPU / 4 GB ceiling.
  AWS_AGENTCORE: {
    unit: { ratePerHour: 0.1273, billing: "per_second", minimumSeconds: 1, perSessionCreationFee: 0 },
  },
  // $0.10/hour billed by the second (specstream.ai/agents.md).
  SPECSTREAM: {
    unit: { ratePerHour: 0.1, billing: "per_second", minimumSeconds: 0, perSessionCreationFee: 0 },
  },
};

function computeUnitCost(pricing: UnitPricing, durationSeconds: number): number {
  let billedSeconds: number;
  if (pricing.billing === "per_minute") {
    billedSeconds = Math.max(
      pricing.minimumSeconds,
      Math.ceil(durationSeconds / 60) * 60
    );
  } else if (pricing.billing === "per_30_seconds") {
    billedSeconds = Math.max(
      pricing.minimumSeconds,
      Math.ceil(durationSeconds / 30) * 30
    );
  } else {
    billedSeconds = Math.max(pricing.minimumSeconds, durationSeconds);
  }
  const usageCost = (billedSeconds / 3600) * pricing.ratePerHour;
  return Math.round((pricing.perSessionCreationFee + usageCost) * 1e8) / 1e8;
}

export function getMedianCostUsd(
  provider: string,
  durationsMs: number[]
): number | null {
  const pricing = PRICING[provider];
  if (!pricing || durationsMs.length === 0) return null;
  const costs = durationsMs.map((ms) =>
    computeUnitCost(pricing.unit, ms / 1000)
  );
  const sorted = [...costs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The full unit pricing for a provider, for cost models other than per session. */
export function getUnitPricing(provider: string): UnitPricing | null {
  return PRICING[provider]?.unit ?? null;
}

export function getPricePerHour(provider: string): number | null {
  const pricing = PRICING[provider];
  if (!pricing) return null;
  return pricing.unit.ratePerHour;
}

export function getPerSessionFee(provider: string): number | null {
  const pricing = PRICING[provider];
  if (!pricing) return null;
  return pricing.unit.perSessionCreationFee || null;
}
