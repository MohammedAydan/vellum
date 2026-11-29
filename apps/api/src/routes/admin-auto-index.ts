/**
 * `@vellum/api - Auto-indexing admin routes` (`apps/api/src/routes/admin-auto-index.ts`)
 *
 * The platform-wide switch and KPIs for the auto-indexing engine.
 *  - Reads: operator roles (owner, admin, support_readonly).
 *  - Writes: the main admin only (role `owner`). `admin` and below cannot flip the switch.
 * Settings live in `platform_settings`; every change is written to the audit log.
 */

import { Hono } from "hono";
import type { Role, SessionService } from "@vellum/authorization";
import type { ControlPlaneRepository } from "@vellum/database-control";
import { requireSession } from "../middleware/session.js";
import { getQueryPool } from "./usage.js";
import {
  SETTING_BUDGET_PCT,
  SETTING_MAX_PROJECT_BYTES,
  SETTING_MODE,
  SETTING_STORAGE_PCT,
  loadAutoIndexSettings,
} from "../auto-index/engine.js";

const READ_ROLES: readonly Role[] = ["owner", "admin", "support_readonly"];
const MAIN_ADMIN_ONLY: readonly Role[] = ["owner"];

function bad(message: string) {
  return { error: { code: "INVALID_ARGUMENT", message } };
}

function pctOrNull(value: unknown): number | null | "invalid" {
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) return "invalid";
  return Math.trunc(value);
}

export function createAutoIndexAdminRoutes(controlStore: ControlPlaneRepository, sessionService: SessionService) {
  const routes = new Hono();
  const requireRead = requireSession(sessionService, READ_ROLES);
  const requireMainAdmin = requireSession(sessionService, MAIN_ADMIN_ONLY);

  routes.get("/admin/auto-indexing", requireRead, async (c) => {
    const pool = getQueryPool(controlStore);
    if (pool === null) {
      return c.json({ error: { code: "FAILED_PRECONDITION", message: "Auto-indexing needs the PostgreSQL control store" } }, 501);
    }
    const settings = await loadAutoIndexSettings(pool);
    const counts = await pool.query(
      `SELECT action, mode,
              count(*) FILTER (WHERE created_at >= now() - interval '24 hours')::int AS "last24h",
              count(*) FILTER (WHERE created_at >= now() - interval '7 days')::int AS "last7d"
         FROM auto_index_actions GROUP BY action, mode ORDER BY action, mode`
    );
    const live = await pool.query(
      `SELECT count(*)::int AS "activeAutoIndexes",
              COALESCE(SUM((a.evidence->>'estimatedBytes')::bigint), 0)::bigint AS "estimatedBytes",
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM auto_index_actions r
                                              WHERE r.project_id = a.project_id AND r.index_id = a.index_id
                                                AND r.action = 'retire'))::int AS "retiring"
         FROM auto_index_actions a
        WHERE a.action = 'create' AND a.mode = 'live' AND a.index_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM auto_index_actions d
                           WHERE d.project_id = a.project_id AND d.index_id = a.index_id AND d.action = 'drop')`
    );
    const pending = await pool.query(
      `SELECT count(*)::int AS "pending", COALESCE(SUM(hit_count), 0)::bigint AS "hits"
         FROM project_index_recommendations WHERE status = 'pending'`
    );
    const top = await pool.query(
      `SELECT project_id AS "projectId", collection_path AS "collectionPath", recommended_fields AS "fields",
              hit_count AS "hits", max_duration_ms AS "maxMs"
         FROM project_index_recommendations WHERE status = 'pending'
        ORDER BY hit_count DESC LIMIT 10`
    );
    return c.json({
      settings: {
        mode: settings.mode,
        budgetPct: settings.thresholds.budgetPct,
        storageBudgetPct: settings.thresholds.storageBudgetPct,
        maxProjectBytes: settings.maxProjectBytes,
      },
      kpis: {
        actions: counts.rows,
        activeAutoIndexes: live.rows[0] ?? null,
        pendingRecommendations: pending.rows[0] ?? null,
        topUncoveredPatterns: top.rows,
      },
      notes: {
        pValue: "Latency is the worst hourly mean, not a true p95.",
        storage: "Estimated bytes are 120 B per entry per field; they are not measured sizes.",
      },
    });
  });

  routes.get("/admin/auto-indexing/actions", requireRead, async (c) => {
    const pool = getQueryPool(controlStore);
    if (pool === null) return c.json({ actions: [] });
    const limit = Math.min(200, Math.max(1, Number(c.req.query("limit") ?? 50) || 50));
    const { rows } = await pool.query(
      `SELECT id, project_id AS "projectId", collection_path AS "collectionPath", fields, action, mode, reason,
              evidence, index_id AS "indexId", retire_at AS "retireAt", created_at AS "createdAt"
         FROM auto_index_actions ORDER BY created_at DESC LIMIT $1`,
      [limit]
    );
    return c.json({ actions: rows });
  });

  routes.put("/admin/auto-indexing", requireMainAdmin, async (c) => {
    const pool = getQueryPool(controlStore);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (body === null || typeof body !== "object" || Array.isArray(body)) return c.json(bad("A JSON body is required"), 400);
    const entries: Array<[string, unknown]> = [];
    if (body["mode"] !== undefined) {
      if (body["mode"] !== "off" && body["mode"] !== "observe" && body["mode"] !== "live") {
        return c.json(bad("mode must be off, observe or live"), 400);
      }
      entries.push([SETTING_MODE, body["mode"]]);
    }
    const budget = pctOrNull(body["budgetPct"]);
    const storage = pctOrNull(body["storageBudgetPct"]);
    if (budget === "invalid" || storage === "invalid") return c.json(bad("Percentages must be numbers from 0 to 100"), 400);
    if (budget !== null) entries.push([SETTING_BUDGET_PCT, budget]);
    if (storage !== null) entries.push([SETTING_STORAGE_PCT, storage]);
    if (body["maxProjectBytes"] !== undefined) {
      const v = body["maxProjectBytes"];
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1024 ** 4) {
        return c.json(bad("maxProjectBytes must be a number from 0 to 1 TiB"), 400);
      }
      entries.push([SETTING_MAX_PROJECT_BYTES, Math.trunc(v)]);
    }
    if (entries.length === 0) return c.json(bad("Nothing to update"), 400);
    if (pool === null) {
      return c.json({ error: { code: "FAILED_PRECONDITION", message: "Auto-indexing needs the PostgreSQL control store" } }, 501);
    }
    const session = c.get("session");
    await pool.query(
      `INSERT INTO platform_settings (key, value, updated_by, updated_at)
       SELECT t.key, t.value::jsonb, $3::uuid, now() FROM unnest($1::text[], $2::text[]) AS t(key, value)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [entries.map(([k]) => k), entries.map(([, v]) => JSON.stringify(v)), session?.uid ?? null]
    );
    await controlStore.recordAuditLog({
      action: "platform.auto_indexing.update",
      targetId: "auto_indexing",
      actorType: "operator",
      actorUserId: session?.uid ?? null,
      metadata: Object.fromEntries(entries),
    });
    return c.json({ updated: Object.fromEntries(entries) });
  });

  return routes;
}
