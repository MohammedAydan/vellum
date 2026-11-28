/**
 * `@vellum/billing/src/platform-cost.ts`
 *
 * Prices metered platform usage against a versioned price book. This is the
 * platform's own operating cost, deliberately separate from the customer plan
 * quotas in `billing-calculator.ts`: the plan table is what a customer is
 * charged, this is what running the platform actually costs.
 *
 * The rate card is vendor-neutral on purpose. It holds modeled market unit
 * prices for the resource classes the platform consumes (requests, compute,
 * server hours, egress, database compute/storage/network), so the number does
 * not depend on any one hosting or database vendor, and the main admin can edit
 * every rate from the console.
 *
 * All money is integer micro-USD (1 USD = 1_000_000 micros). Every division is
 * ceiling division on integers, so a cost is never silently rounded down and no
 * floating point ever touches a money value.
 */

export interface PriceBookEntry {
  provider: string;
  sku: string;
  /** Unit the quantity is counted in, e.g. `request`, `gb`, `cpu_hour`. */
  unit: string;
  /** How many raw units one priced block holds, e.g. 1_000_000 for per-million pricing. */
  unitSize: number;
  /** Price of one block, in micro-USD. */
  priceMicros: number;
  /** Units included before the price applies, in raw units. */
  includedUnits: number;
}

export interface CostLine {
  provider: string;
  sku: string;
  unit: string;
  /** Raw units consumed. */
  quantity: number;
  /** Raw units after the included allowance. */
  billableQuantity: number;
  unitSize: number;
  priceMicros: number;
  costMicros: number;
}

export interface PlatformCostResult {
  lines: CostLine[];
  totalMicros: number;
  /** SKUs that had a quantity but no price book entry, so the total is incomplete. */
  unpricedSkus: string[];
}

function safeQuantity(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

/** Ceiling division for non-negative integers. */
function ceilDiv(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.floor((numerator + denominator - 1) / denominator);
}

/**
 * Price each SKU's quantity. `quantities` is keyed by SKU and counted in that
 * SKU's raw unit; the included allowance is subtracted first, then the rest is
 * charged in whole blocks of `unitSize`.
 */
export function priceUsage(
  quantities: Readonly<Record<string, number>>,
  prices: readonly PriceBookEntry[]
): PlatformCostResult {
  const lines: CostLine[] = [];
  const unpricedSkus: string[] = [];
  let totalMicros = 0;

  for (const [sku, rawQuantity] of Object.entries(quantities)) {
    const quantity = safeQuantity(rawQuantity);
    if (quantity === 0) continue;
    const price = prices.find((entry) => entry.sku === sku);
    if (price === undefined) {
      unpricedSkus.push(sku);
      continue;
    }
    const unitSize = Number.isFinite(price.unitSize) && price.unitSize > 0 ? Math.trunc(price.unitSize) : 1;
    const included = Number.isFinite(price.includedUnits) && price.includedUnits > 0 ? Math.trunc(price.includedUnits) : 0;
    const unitPrice = Number.isFinite(price.priceMicros) && price.priceMicros > 0 ? Math.trunc(price.priceMicros) : 0;
    const billableQuantity = Math.max(0, quantity - included);
    const blocks = ceilDiv(billableQuantity, unitSize);
    const costMicros = blocks * unitPrice;
    totalMicros += costMicros;
    lines.push({
      provider: price.provider,
      sku,
      unit: price.unit,
      quantity,
      billableQuantity,
      unitSize,
      priceMicros: unitPrice,
      costMicros,
    });
  }

  lines.sort((a, b) => b.costMicros - a.costMicros);
  return { lines, totalMicros, unpricedSkus };
}

/** Format micro-USD as a plain decimal string with up to six decimals. */
export function usdFromMicros(micros: number): string {
  const value = Number.isFinite(micros) ? Math.max(0, Math.trunc(micros)) : 0;
  const whole = Math.floor(value / 1_000_000);
  const fraction = value % 1_000_000;
  if (fraction === 0) return `${whole}.00`;
  const padded = fraction.toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole}.${padded.length < 2 ? padded.padEnd(2, "0") : padded}`;
}

/**
 * The price book the platform starts with, mirroring the generic seed in control
 * migration 0022. Used for the in-memory control store (tests, offline mode);
 * PostgreSQL remains the source of truth in production.
 */
export const DEFAULT_PLATFORM_PRICE_BOOK: readonly PriceBookEntry[] = [
  { provider: "cloud", sku: "platform_base_fee", unit: "month", unitSize: 1, priceMicros: 2_000_000, includedUnits: 0 },
  { provider: "cloud", sku: "server_instance_hour", unit: "hour", unitSize: 1, priceMicros: 45_000, includedUnits: 0 },
  { provider: "cloud", sku: "http_requests", unit: "request", unitSize: 1_000_000, priceMicros: 900_000, includedUnits: 0 },
  { provider: "cloud", sku: "compute_invocations", unit: "invocation", unitSize: 1_000_000, priceMicros: 200_000, includedUnits: 0 },
  { provider: "cloud", sku: "compute_cpu_hour", unit: "cpu_ms", unitSize: 3_600_000, priceMicros: 50_000, includedUnits: 0 },
  { provider: "cloud", sku: "compute_memory_gb_hour", unit: "gb_hour", unitSize: 1, priceMicros: 6_000, includedUnits: 0 },
  { provider: "cloud", sku: "network_egress", unit: "byte", unitSize: 1_000_000_000, priceMicros: 90_000, includedUnits: 0 },
  { provider: "cloud", sku: "database_compute", unit: "cu_hour", unitSize: 1, priceMicros: 120_000, includedUnits: 0 },
  { provider: "cloud", sku: "database_storage", unit: "byte_month", unitSize: 1_000_000_000, priceMicros: 115_000, includedUnits: 0 },
  { provider: "cloud", sku: "database_network", unit: "byte", unitSize: 1_000_000_000, priceMicros: 90_000, includedUnits: 0 },
];

/** Where a number came from: our own counters, or a derived estimate. */
export type CostBasis = "meter" | "estimate";

export interface PlatformUsageCounters {
  requestsRead: number;
  requestsWrite: number;
  requestsOther: number;
  cpuMs: number;
  bytesIn: number;
  bytesOut: number;
  realtimeFrames: number;
  /** Latest observed stored bytes; omitted when the caller has no storage figure. */
  storageBytes?: number | undefined;
}

/**
 * Turn raw counters into price-book quantities. Each quantity is in its SKU's
 * raw unit, and each carries the basis the console must show beside it.
 */
export function quantitiesFromCounters(counters: PlatformUsageCounters): {
  quantities: Record<string, number>;
  basis: Record<string, CostBasis>;
} {
  const requests = Math.max(0, counters.requestsRead) + Math.max(0, counters.requestsWrite) + Math.max(0, counters.requestsOther);
  const quantities: Record<string, number> = {
    http_requests: requests,
    compute_invocations: requests,
    compute_cpu_hour: Math.max(0, counters.cpuMs),
    network_egress: Math.max(0, counters.bytesOut),
  };
  const basis: Record<string, CostBasis> = {
    http_requests: "meter",
    compute_invocations: "meter",
    compute_cpu_hour: "meter",
    network_egress: "meter",
  };
  if (counters.storageBytes !== undefined && counters.storageBytes > 0) {
    quantities["database_storage"] = Math.trunc(counters.storageBytes);
    basis["database_storage"] = "estimate";
  }
  return { quantities, basis };
}

/**
 * Fixed monthly floor, priced as its own line rather than spread over projects:
 * one platform base fee and one small always-on server for 730 hours.
 */
export const FIXED_MONTHLY_QUANTITIES: Readonly<Record<string, number>> = {
  platform_base_fee: 1,
  server_instance_hour: 730,
};

/**
 * Spread a fixed monthly cost across projects in proportion to what each one
 * spent. Integer largest-remainder division, so the parts always add up to the
 * whole and no micro-USD is lost to rounding.
 */
export function allocateFixedCost(
  totalFixedMicros: number,
  projectCosts: readonly number[]
): number[] {
  const fixed = Number.isFinite(totalFixedMicros) ? Math.max(0, Math.trunc(totalFixedMicros)) : 0;
  const costs = projectCosts.map((cost) => (Number.isFinite(cost) && cost > 0 ? Math.trunc(cost) : 0));
  const total = costs.reduce((sum, cost) => sum + cost, 0);
  if (fixed === 0 || total === 0) return costs.map(() => 0);
  const bigFixed = BigInt(fixed);
  const bigTotal = BigInt(total);
  const shares = costs.map((cost) => Number((bigFixed * BigInt(cost)) / bigTotal));
  const remainders = costs.map((cost, index) => bigFixed * BigInt(cost) - BigInt(shares[index]!) * bigTotal);
  let handed = shares.reduce((sum, share) => sum + share, 0);
  const order = costs
    .map((_, index) => index)
    .sort((a, b) => {
      const left = remainders[a]!;
      const right = remainders[b]!;
      if (left === right) return costs[b]! - costs[a]!;
      return left > right ? -1 : 1;
    });
  for (const index of order) {
    if (handed >= fixed) break;
    shares[index] = shares[index]! + 1;
    handed += 1;
  }
  return shares;
}
