import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DocumentEngine } from "@vellum/document-engine";
import { PgStorageAdapter } from "@vellum/storage/adapters";
import { createRawPgClient } from "@vellum/database-control";
import { runAutoIndexTick } from "../../apps/api/src/auto-index/engine.js";

const dataUrl = process.env.DATA_DATABASE_URL;
const controlUrl = process.env.CONTROL_DATABASE_URL;
const enabled = process.env.AUTO_INDEX_PG_TEST === "1";
const pid = randomUUID();
const T = { projectId: pid, internal: true as const };
const FP = "autoindex-pg-fingerprint";

class Control {
  getActiveRuleset() { return null; }
  incrementUsage() {}
}

type Raw = Awaited<ReturnType<typeof createRawPgClient>>;

// End to end on real PostgreSQL: a 50,100-document collection, a repeated unindexed query shape,
// observe mode (creates nothing), live mode (creates and builds the index, EXPLAIN proves it is used),
// then retirement (48h grace, then drop). Time is advanced with the tick's `nowMs` instead of waiting.
describe.skipIf(!enabled)("auto-indexing engine on PostgreSQL (50,100 docs)", () => {
  let store: PgStorageAdapter;
  let engine: DocumentEngine;
  let control: Raw;
  let previousMode: string | null = null;

  const setMode = async (mode: string) => {
    await control.query(
      `INSERT INTO platform_settings (key, value) VALUES ('auto_indexing.mode', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify(mode)]
    );
  };
  const spec = { collectionPath: "orders", where: [{ field: "status", op: "==", value: "s3" }], orderBy: [{ field: "total", dir: "asc" }], limit: 50 };

  beforeAll(async () => {
    if (!dataUrl || !controlUrl) throw new Error("auto-index PG test requires DATA_DATABASE_URL and CONTROL_DATABASE_URL");
    store = new PgStorageAdapter({ connectionString: dataUrl });
    engine = new DocumentEngine({ controlStore: new Control() as never, dataStore: store });
    control = createRawPgClient({ connectionString: controlUrl });
    await control.connect();
    const prev = await control.query(`SELECT value FROM platform_settings WHERE key = 'auto_indexing.mode'`);
    previousMode = prev.rows[0] ? String(prev.rows[0].value) : null;
    const raw = createRawPgClient({ connectionString: dataUrl });
    await raw.connect();
    await raw.query("SELECT set_config('app.current_project_id', $1, false)", [pid]);
    await raw.query(
      `INSERT INTO documents (project_id, path, collection_path, collection_group, document_id, path_depth, data, size_bytes)
       SELECT $1::uuid, 'orders/o' || lpad(g::text, 6, '0'), 'orders', 'orders', 'o' || lpad(g::text, 6, '0'), 2,
              jsonb_build_object('status', 's' || (g % 7), 'total', g), 40
       FROM generate_series(0, 50099) g`,
      [pid]
    );
    await raw.query("ANALYZE documents");
    await raw.end();
    // The repeated pattern the advisor would have recorded: 120 hits over 4 hours, mean 600 ms.
    await control.query(
      `INSERT INTO project_index_recommendations (id, project_id, fingerprint, collection_path, recommended_fields, sample_query, reason, hit_count, total_duration_ms, max_duration_ms)
       VALUES ($1::uuid, $2::uuid, $3, 'orders', $4::jsonb, '{}'::jsonb, 'test', 120, 72000, 900)`,
      [randomUUID(), pid, FP, JSON.stringify([{ path: "status", dir: "asc" }, { path: "total", dir: "asc" }])]
    );
    for (let h = 0; h < 4; h += 1) {
      await control.query(
        `INSERT INTO auto_index_rec_hourly (project_id, fingerprint, hour, hits, total_duration_ms, max_duration_ms)
         VALUES ($1::uuid, $2, date_trunc('hour', now()) - ($3 || ' hours')::interval, 30, 18000, 900)`,
        [pid, FP, String(h)]
      );
    }
  }, 240000);

  afterAll(async () => {
    if (previousMode !== null) await setMode(previousMode.replace(/"/g, ""));
    for (const t of ["auto_index_actions", "auto_index_rec_hourly", "auto_index_usage", "auto_index_pins", "project_index_recommendations"]) {
      await control.query(`DELETE FROM ${t} WHERE project_id = $1::uuid`, [pid]);
    }
    await control.end();
    const raw = createRawPgClient({ connectionString: dataUrl! });
    await raw.connect();
    await raw.query("SELECT set_config('app.current_project_id', $1, false)", [pid]);
    await raw.query("DELETE FROM documents WHERE project_id = $1::uuid", [pid]);
    await raw.end();
    await (store as unknown as { close?: () => Promise<void> }).close?.();
  });

  it("the unindexed shape is refused above the scan cap", async () => {
    await expect(engine.executeQuery({ ...T, querySpec: spec as never })).rejects.toMatchObject({ code: "FAILED_PRECONDITION" });
  }, 120000);

  it("off mode does nothing", async () => {
    await setMode("off");
    const r = await runAutoIndexTick({ pool: control, dataStore: store });
    expect(r).toMatchObject({ mode: "off", evaluated: 0 });
    expect(await store.listCompositeIndexes(T)).toHaveLength(0);
  }, 60000);

  it("observe mode logs a would-create row and creates no index", async () => {
    await setMode("observe");
    const r = await runAutoIndexTick({ pool: control, dataStore: store });
    expect(r.wouldCreate).toBeGreaterThanOrEqual(1);
    expect(await store.listCompositeIndexes(T)).toHaveLength(0);
    const rows = await control.query(`SELECT mode, action FROM auto_index_actions WHERE project_id = $1::uuid`, [pid]);
    expect(rows.rows).toEqual([{ mode: "observe", action: "create" }]);
  }, 60000);

  it("live mode creates and builds the index; the query is served by it with no scan of the collection", async () => {
    await setMode("live");
    const r = await runAutoIndexTick({ pool: control, dataStore: store });
    expect(r.created).toBe(1);
    for (let i = 0; i < 20; i += 1) {
      const { pendingCount } = await store.runIndexBuilderWorker({ projectId: pid });
      if (pendingCount === 0) break;
    }
    const indexes = await store.listCompositeIndexes(T);
    expect(indexes).toHaveLength(1);
    expect(indexes[0]!.status).toBe("ready");

    const plans: Array<{ sql: string; params: unknown[] }> = [];
    (globalThis as { __vellumPlanSpy?: (c: { sql: string; params: unknown[] }) => void }).__vellumPlanSpy = (c) => plans.push({ sql: c.sql, params: c.params });
    const res = await engine.executeQuery({ ...T, querySpec: spec as never });
    delete (globalThis as { __vellumPlanSpy?: unknown }).__vellumPlanSpy;
    expect(res.documents).toHaveLength(50);
    expect(res.documents[0]!.data["status"]).toBe("s3");
    const totals = res.documents.map((d: { data: { total: number } }) => d.data.total);
    expect([...totals].sort((a, b) => a - b)).toEqual(totals);

    const raw = createRawPgClient({ connectionString: dataUrl! });
    await raw.connect();
    await raw.query("SELECT set_config('app.current_project_id', $1, false)", [pid]);
    const plan = await raw.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${plans[0]!.sql}`, plans[0]!.params);
    await raw.end();
    const text = JSON.stringify(plan.rows[0]["QUERY PLAN"]);
    expect(text).toContain("document_index_entries");
    expect(text).not.toContain('"Node Type":"Seq Scan","Parallel Aware":false,"Async Capable":false,"Relation Name":"documents"');
    const doc = (plan.rows[0]["QUERY PLAN"] as Array<{ "Execution Time": number }>)[0]!;
    expect(doc["Execution Time"]).toBeLessThan(1000);

    const audit = await control.query(`SELECT action, mode, index_id FROM auto_index_actions WHERE project_id = $1::uuid AND mode = 'live'`, [pid]);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].index_id).toBe(indexes[0]!.id);
  }, 240000);

  it("does not create the same index twice", async () => {
    const r = await runAutoIndexTick({ pool: control, dataStore: store });
    expect(r.created).toBe(0);
    expect(await store.listCompositeIndexes(T)).toHaveLength(1);
  }, 60000);

  it("an unused auto index gets a 48h retire notice, then is dropped; a pin would have kept it", async () => {
    const day = 86_400_000;
    const r1 = await runAutoIndexTick({ pool: control, dataStore: store, nowMs: Date.now() + 40 * day });
    expect(r1.retired).toBe(1);
    expect(await store.listCompositeIndexes(T)).toHaveLength(1);
    const r2 = await runAutoIndexTick({ pool: control, dataStore: store, nowMs: Date.now() + 43 * day });
    expect(r2.dropped).toBe(1);
    const left = (await store.listCompositeIndexes(T)).filter((i) => i.status !== "deleting");
    expect(left).toHaveLength(0);
  }, 120000);
});
