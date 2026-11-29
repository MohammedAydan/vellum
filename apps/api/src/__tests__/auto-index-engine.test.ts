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

describe("live mode", () => {
  const liveStore = (created: unknown[]) =>
    ({
      listCompositeIndexes: async () => [],
      withTransaction: async (_c: unknown, cb: (tx: unknown) => Promise<unknown>) => cb({ countLiveDocumentsUpTo: async () => 20_000 }),
      createCompositeIndex: async (_c: unknown, path: string, fields: unknown) => {
        created.push({ path, fields });
        return { id: "22222222-2222-4222-8222-222222222222" };
      },
      runIndexBuilderWorker: async () => ({ builtCount: 1, pendingCount: 0 }),
    }) as never;

  it("creates one index, records the live audit row with the estimate, marks the recommendation applied", async () => {
    const created: unknown[] = [];
    const pool = fakePool([settings("live"), [/FROM auto_index_rec_hourly/, () => [cand, { ...cand, fingerprint: "fp2" }]]]);
    const r = await runAutoIndexTick({ pool, dataStore: liveStore(created) });
    expect(r.created).toBe(1);
    expect(created).toHaveLength(1);
    expect(r.skipped["one_build_per_tick"]).toBe(1);
    const row = pool.calls.find((c) => /INSERT INTO auto_index_actions/.test(c.text) && /'live'/.test(c.text));
    expect(row?.params?.[5]).toContain("estimatedBytes");
    expect(pool.calls.some((c) => /SET status = 'applied'/.test(c.text))).toBe(true);
  });
  it("never auto-builds wildcard-template collections (size unknown)", async () => {
    const created: unknown[] = [];
    const pool = fakePool([settings("live"), [/FROM auto_index_rec_hourly/, () => [{ ...cand, collectionPath: "chats/{*}/messages" }]]]);
    const r = await runAutoIndexTick({ pool, dataStore: liveStore(created) });
    expect(created).toHaveLength(0);
    expect(r.skipped).toEqual({ size_unknown_template: 1 });
  });
  it("observe mode never calls createCompositeIndex", async () => {
    const created: unknown[] = [];
    const pool = fakePool([settings("observe"), [/FROM auto_index_rec_hourly/, () => [cand]]]);
    await runAutoIndexTick({ pool, dataStore: liveStore(created) });
    expect(created).toHaveLength(0);
  });
  it("retire: unused auto index gets a 48h retire row first, and is dropped only after the grace", async () => {
    const old = Date.now() - 40 * 86_400_000;
    const row = { projectId: PID, indexId: "22222222-2222-4222-8222-222222222222", fingerprint: "fp1", collectionPath: "orders", fields: [], createdMs: old, beforeMeanMs: 400, retireMs: null, pinned: false, lastUsedMs: null, hits: 0, totalMs: 0 };
    const deleted: unknown[] = [];
    const store2 = { ...(liveStore([]) as object), deleteCompositeIndex: async (_c: unknown, id: string) => { deleted.push(id); return true; } } as never;
    const p1 = fakePool([settings("live"), [/FROM auto_index_actions a/, () => [row]]]);
    const r1 = await runAutoIndexTick({ pool: p1, dataStore: store2 });
    expect(r1).toMatchObject({ retired: 1, dropped: 0 });
    expect(deleted).toHaveLength(0);
    const p2 = fakePool([settings("live"), [/FROM auto_index_actions a/, () => [{ ...row, retireMs: Date.now() - 1000 }]]]);
    const r2 = await runAutoIndexTick({ pool: p2, dataStore: store2 });
    expect(r2.dropped).toBe(1);
    expect(deleted).toHaveLength(1);
  });
  it("retire: pinned index is never retired", async () => {
    const row = { projectId: PID, indexId: "22222222-2222-4222-8222-222222222222", fingerprint: "fp1", collectionPath: "orders", fields: [], createdMs: 0, beforeMeanMs: 400, retireMs: null, pinned: true, lastUsedMs: null, hits: 0, totalMs: 0 };
    const pool = fakePool([settings("live"), [/FROM auto_index_actions a/, () => [row]]]);
    const r = await runAutoIndexTick({ pool, dataStore: liveStore([]) });
    expect(r).toMatchObject({ retired: 0, dropped: 0 });
  });
});
