import { describe, it, expect } from "vitest";
import {
  DEFAULT_PLATFORM_PRICE_BOOK,
  priceUsage,
  FIXED_MONTHLY_QUANTITIES,
  allocateFixedCost,
  quantitiesFromCounters,
  usdFromMicros,
  type PriceBookEntry,
} from "../platform-cost.js";

const priceBook: PriceBookEntry[] = [
  { provider: "cloud", sku: "http_requests", unit: "request", unitSize: 1_000_000, priceMicros: 2_000_000, includedUnits: 10_000_000 },
  { provider: "cloud", sku: "network_egress", unit: "byte", unitSize: 1_000_000_000, priceMicros: 150_000, includedUnits: 1_000_000_000 },
  { provider: "cloud", sku: "compute_cpu_hour", unit: "cpu_ms", unitSize: 3_600_000, priceMicros: 128_000, includedUnits: 14_400_000 },
];

describe("priceUsage", () => {
  it("charges nothing while usage stays inside the included allowance", () => {
    const result = priceUsage({ http_requests: 9_500_000 }, priceBook);
    expect(result.totalMicros).toBe(0);
    expect(result.lines[0]).toMatchObject({ sku: "http_requests", billableQuantity: 0, costMicros: 0 });
  });

  it("charges whole per-million blocks with ceiling division", () => {
    // One request past the allowance still bills one $2 block.
    const result = priceUsage({ http_requests: 10_000_001 }, priceBook);
    expect(result.lines[0]!.costMicros).toBe(2_000_000);
    // A full extra block plus one request bills two blocks.
    expect(priceUsage({ http_requests: 11_000_001 }, priceBook).lines[0]!.costMicros).toBe(4_000_000);
  });

  it("prices gigabytes from raw bytes", () => {
    const twoGbOver = 3_000_000_000;
    const result = priceUsage({ network_egress: twoGbOver }, priceBook);
    // 3 GB total, 1 GB included, so 2 GB bill at $0.15.
    expect(result.lines[0]!.billableQuantity).toBe(2_000_000_000);
    expect(result.lines[0]!.costMicros).toBe(300_000);
  });

  it("prices CPU hours from milliseconds", () => {
    // 4 hours included; 5 hours of CPU bills one hour at $0.128.
    const fiveHoursMs = 5 * 3_600_000;
    const result = priceUsage({ compute_cpu_hour: fiveHoursMs }, priceBook);
    expect(result.lines[0]!.costMicros).toBe(128_000);
  });

  it("reports SKUs that have usage but no price instead of hiding them", () => {
    const result = priceUsage({ database_compute: 12 }, priceBook);
    expect(result.unpricedSkus).toEqual(["database_compute"]);
    expect(result.totalMicros).toBe(0);
  });

  it("ignores zero, negative and non-finite quantities", () => {
    const result = priceUsage({ http_requests: 0, network_egress: -10, compute_cpu_hour: Number.NaN }, priceBook);
    expect(result.lines).toEqual([]);
    expect(result.totalMicros).toBe(0);
  });

  it("sums every line into the total and sorts by cost", () => {
    const result = priceUsage({ http_requests: 20_000_000, network_egress: 2_000_000_000 }, priceBook);
    // 10M extra requests = $20, 1 GB extra transfer = $0.15.
    expect(result.totalMicros).toBe(20_000_000 + 150_000);
    expect(result.lines.map((line) => line.sku)).toEqual(["http_requests", "network_egress"]);
  });
});

describe("quantitiesFromCounters", () => {
  it("maps request classes, CPU and egress onto price-book SKUs", () => {
    const { quantities, basis } = quantitiesFromCounters({
      requestsRead: 10,
      requestsWrite: 5,
      requestsOther: 1,
      cpuMs: 900,
      bytesIn: 1_000,
      bytesOut: 4_000,
      realtimeFrames: 3,
    });
    expect(quantities).toMatchObject({
      http_requests: 16,
      compute_invocations: 16,
      compute_cpu_hour: 900,
      network_egress: 4_000,
    });
    expect(basis["http_requests"]).toBe("meter");
    // The fixed floor is a platform line, not a per-project quantity.
    expect(quantities["platform_base_fee"]).toBeUndefined();
    expect(quantities["database_storage"]).toBeUndefined();
  });

  it("labels storage as an estimate when it is supplied", () => {
    const { quantities, basis } = quantitiesFromCounters({
      requestsRead: 0,
      requestsWrite: 0,
      requestsOther: 0,
      cpuMs: 0,
      bytesIn: 0,
      bytesOut: 0,
      realtimeFrames: 0,
      storageBytes: 5_000_000_000,
    });
    expect(quantities["database_storage"]).toBe(5_000_000_000);
    expect(basis["database_storage"]).toBe("estimate");
  });
});

describe("usdFromMicros", () => {
  it("formats micro-USD without floating point", () => {
    expect(usdFromMicros(0)).toBe("0.00");
    expect(usdFromMicros(20_000_000)).toBe("20.00");
    expect(usdFromMicros(20_150_000)).toBe("20.15");
    expect(usdFromMicros(10_600)).toBe("0.0106");
    expect(usdFromMicros(-5)).toBe("0.00");
  });
});

describe("DEFAULT_PLATFORM_PRICE_BOOK", () => {
  it("carries every generic SKU the cost model asks for, under one modeled provider", () => {
    const skus = DEFAULT_PLATFORM_PRICE_BOOK.map((entry) => entry.sku);
    for (const sku of [
      "platform_base_fee",
      "server_instance_hour",
      "http_requests",
      "compute_invocations",
      "compute_cpu_hour",
      "compute_memory_gb_hour",
      "network_egress",
      "database_compute",
      "database_storage",
      "database_network",
    ]) {
      expect(skus).toContain(sku);
    }
    // No vendor names: the rate card must survive moving hosts.
    expect(DEFAULT_PLATFORM_PRICE_BOOK.every((entry) => entry.provider === "cloud")).toBe(true);
    expect(DEFAULT_PLATFORM_PRICE_BOOK.every((entry) => entry.unitSize > 0)).toBe(true);
    expect(DEFAULT_PLATFORM_PRICE_BOOK.every((entry) => entry.priceMicros > 0)).toBe(true);
  });
});

describe("FIXED_MONTHLY_QUANTITIES", () => {
  it("prices one base fee and one always-on server hour budget as a separate line", () => {
    expect(FIXED_MONTHLY_QUANTITIES).toEqual({ platform_base_fee: 1, server_instance_hour: 730 });
    const priced = priceUsage({ ...FIXED_MONTHLY_QUANTITIES }, DEFAULT_PLATFORM_PRICE_BOOK);
    // $2.00 base fee + 730h at $0.045.
    expect(priced.totalMicros).toBe(2_000_000 + 32_850_000);
  });
});

describe("allocateFixedCost", () => {
  it("splits a fixed cost in proportion to spend and never loses a micro", () => {
    const shares = allocateFixedCost(1_000_000, [3_000_000, 1_000_000, 0]);
    expect(shares.reduce((a, b) => a + b, 0)).toBe(1_000_000);
    expect(shares[0]).toBe(750_000);
    expect(shares[1]).toBe(250_000);
    expect(shares[2]).toBe(0);
  });

  it("hands rounding remainders to the biggest spenders, not to nobody", () => {
    const shares = allocateFixedCost(100, [1, 1, 1]);
    expect(shares.reduce((a, b) => a + b, 0)).toBe(100);
    expect(shares).toEqual([34, 33, 33]);
  });

  it("allocates nothing when there is no spend or no fixed cost", () => {
    expect(allocateFixedCost(500, [0, 0])).toEqual([0, 0]);
    expect(allocateFixedCost(0, [10, 20])).toEqual([0, 0]);
  });
});
