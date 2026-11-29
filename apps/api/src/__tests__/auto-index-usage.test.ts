import { describe, it, expect } from "vitest";
import { createAutoIndexUsageBuffer, findServingIndex } from "../auto-index/usage.js";

const covers = (i: string, q: string) => i === q;
const idx = (status: string, path: string, fields: string[]) => ({ id: "i1", collectionPath: path, status, fields: fields.map((p) => ({ path: p })) });

describe("findServingIndex", () => {
  it("matches the equality+sort prefix regardless of equality order", () => {
    expect(findServingIndex("c", ["b", "a"], [idx("ready", "c", ["a", "b", "z"])], covers)?.id).toBe("i1");
  });
  it("ignores non-ready, other collections and too-short indexes", () => {
    expect(findServingIndex("c", ["a"], [idx("building", "c", ["a"])], covers)).toBeNull();
    expect(findServingIndex("c", ["a"], [idx("ready", "d", ["a"])], covers)).toBeNull();
    expect(findServingIndex("c", ["a", "b"], [idx("ready", "c", ["a"])], covers)).toBeNull();
    expect(findServingIndex("c", [], [idx("ready", "c", ["a"])], covers)).toBeNull();
  });
});

describe("usage buffer", () => {
  it("aggregates touches into one upsert on flush and never throws", async () => {
    const calls: unknown[][] = [];
    const buf = createAutoIndexUsageBuffer({ query: async (_t, p) => { calls.push(p ?? []); return { rows: [] }; } });
    buf.touch("p", "i", 10);
    buf.touch("p", "i", 30);
    await buf.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[2]).toEqual([2]);
    expect(calls[0]?.[3]).toEqual([40]);
    const bad = createAutoIndexUsageBuffer({ query: async () => { throw new Error("db down"); } });
    bad.touch("p", "i", 1);
    await expect(bad.close()).resolves.toBeUndefined();
  });
});
