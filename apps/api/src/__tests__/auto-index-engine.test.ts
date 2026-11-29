import { describe, it, expect } from "vitest";
import { isCoveredByExisting, loadAutoIndexSettings, parseFields, runAutoIndexTick } from "../auto-index/engine.js";

type Q = { text: string; params?: unknown[] };
function fakePool(handlers: Array<[RegExp, (p?: unknown[]) => unknown[]]>) {
  const calls: Q[] = [];
  return {
    calls,
    async query(text: string, params?: unknown[]) {
      calls.push({ text, ...(params ? { params } : {}) });
      for (const [re, fn] of handlers) if (re.test(text)) return { rows: fn(params) };
      return { rows: [] };
    },
  };
}
const PID = "11111111-1111-4111-8111-111111111111";
const cand = {
  projectId: PID, fingerprint: "fp1", collectionPath: "orders",
  recommendedFields: [{ path: "status", dir: "asc" }, { path: "total", dir: "asc" }],
  status: "pending", hits24h: 90, distinctHours: 5, worstHourlyMeanMs: 450, maxMs: 900,
};
const store = (indexes: unknown[] = []): never => ({
  listCompositeIndexes: async () => indexes as never,
  withTransaction: async (_c: unknown, cb: (tx: unknown) => Promise<unknown>) =>
    cb({ countLiveDocumentsUpTo: async () => 20_000 }) as never,
}) as never;
const settings = (mode: unknown) => [/FROM platform_settings/, () => (mode === undefined ? [] : [{ key: "auto_indexing.mode", value: mode }])] as [RegExp, () => unknown[]];

describe("auto-index settings", () => {
  it("defaults to observe when missing or invalid, never live", async () => {
    expect((await loadAutoIndexSettings(fakePool([settings(undefined)]))).mode).toBe("observe");
    expect((await loadAutoIndexSettings(fakePool([settings("LIVE!!")]))).mode).toBe("observe");
    expect((await loadAutoIndexSettings(fakePool([settings("live")]))).mode).toBe("live");
  });
});

describe("runAutoIndexTick", () => {
  it("does nothing when off", async () => {
    const pool = fakePool([settings("off")]);
    const r = await runAutoIndexTick({ pool, dataStore: store() });
    expect(r).toMatchObject({ mode: "off", evaluated: 0 });
    expect(pool.calls).toHaveLength(1);
  });
  it("observe: logs a would-create row, creates nothing", async () => {
    const pool = fakePool([settings("observe"), [/FROM auto_index_rec_hourly/, () => [cand]], [/INSERT INTO auto_index_actions/, () => [{ id: "a" }]]]);
    const r = await runAutoIndexTick({ pool, dataStore: store(), nowMs: 1e12 });
    expect(r).toMatchObject({ mode: "observe", wouldCreate: 1, logged: 1 });
    const insert = pool.calls.find((c) => /INSERT INTO auto_index_actions/.test(c.text));
    expect(insert?.params?.[4]).toBe("observe");
  });
  it("skips already covered and dismissed patterns", async () => {
    const covering = [{ collectionPath: "orders", status: "ready", fields: [{ path: "status", dir: "asc" }, { path: "total", dir: "asc" }, { path: "x", dir: "asc" }] }];
    const pool = fakePool([settings("observe"), [/FROM auto_index_rec_hourly/, () => [cand, { ...cand, fingerprint: "fp2", status: "dismissed" }]]]);
    const r = await runAutoIndexTick({ pool, dataStore: store(covering) });
    expect(r.wouldCreate).toBe(0);
    expect(r.skipped).toMatchObject({ already_covered: 1, dismissed_by_owner: 1 });
  });
  it("respects the per-project opt-out", async () => {
    const pool = fakePool([settings("observe"), [/FROM auto_index_rec_hourly/, () => [cand]], [/auto_index_project_settings/, () => [{ enabled: false }]]]);
    const r = await runAutoIndexTick({ pool, dataStore: store() });
    expect(r.skipped).toEqual({ project_opted_out: 1 });
  });
});

describe("helpers", () => {
  it("parseFields tolerates junk", () => {
    expect(parseFields('[{"path":"a","dir":"desc"},{"x":1},null]')).toEqual([{ path: "a", dir: "desc" }]);
    expect(parseFields("nope")).toEqual([]);
  });
  it("isCoveredByExisting matches exact prefix and full reverse, ignores failed/other collections", () => {
    const idx = (status: string, collectionPath: string, dirs: Array<"asc" | "desc">) =>
      ({ status, collectionPath, fields: dirs.map((dir, i) => ({ path: `f${i}`, dir })) }) as never;
    const want = [{ path: "f0", dir: "asc" as const }, { path: "f1", dir: "desc" as const }];
    expect(isCoveredByExisting("c", want, [idx("ready", "c", ["asc", "desc"])])).toBe(true);
    expect(isCoveredByExisting("c", want, [idx("ready", "c", ["desc", "asc"])])).toBe(true);
    expect(isCoveredByExisting("c", want, [idx("ready", "c", ["asc", "asc"])])).toBe(false);
    expect(isCoveredByExisting("c", want, [idx("failed", "c", ["asc", "desc"])])).toBe(false);
    expect(isCoveredByExisting("c", want, [idx("ready", "other", ["asc", "desc"])])).toBe(false);
  });
});
