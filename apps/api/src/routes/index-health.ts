/**
 * `@vellum/api - Index health routes` (`apps/api/src/routes/index-health.ts`)
 *
 * Read-only view of the index advisor queue for the master admin console: which
 * projects have pending composite-index suggestions, how often each one was hit
 * and how slow the queries were. Everything comes from
 * `project_index_recommendations` in the control plane; the sample query is the
 * bounded, already-redacted shape the advisor stores, never a document payload.
 */

import { Hono } from "hono";
import type { Role, SessionService } from "@vellum/authorization";
import type { ControlPlaneRepository } from "@vellum/database-control";
import { requireSession } from "../middleware/session.js";
import { getQueryPool } from "./usage.js";

const OPERATOR_ROLES: readonly Role[] = ["owner", "admin", "support_readonly"];

export interface IndexHealthRow {
  id: string;
  projectId: string;
  collectionPath: string;
  recommendedFields: Array<{ path: string; dir: string }>;
  reason: string;
  hitCount: number;
  totalDurationMs: number;
  maxDurationMs: number;
  status: string;
  lastSeenAt: string;
}

export interface IndexHealthResponse {
  source: "postgres" | "memory";
  generatedAt: string;
  totals: { pending: number; applied: number; dismissed: number };
  projects: Array<{ projectId: string; pending: number; hitCount: number }>;
  recommendations: IndexHealthRow[];
}

function toNumber(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/** Fold the stored field specs into a stable, displayable shape. */
function fieldsOf(value: unknown): Array<{ path: string; dir: string }> {
  if (!Array.isArray(value)) return [];
  const fields: Array<{ path: string; dir: string }> = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const path = typeof record["path"] === "string" ? record["path"] : null;
    if (path === null) continue;
    const dir = record["dir"] === "desc" ? "desc" : "asc";
    fields.push({ path, dir });
  }
  return fields;
}

/**
 * Index health routes. Mount with `app.route("/v1", ...)`.
 *
 * With no PostgreSQL pool (tests, offline mode) the route answers honestly with
 * an empty queue and `source: "memory"` instead of inventing suggestions.
 */
export function createIndexHealthRoutes(
  controlStore: ControlPlaneRepository,
  sessionService: SessionService
) {
  const routes = new Hono();
  const requireOperator = requireSession(sessionService, OPERATOR_ROLES);

  routes.get("/admin/index-health", requireOperator, async (c) => {
    const generatedAt = new Date().toISOString();
    const pool = getQueryPool(controlStore);
    if (pool === null) {
      const empty: IndexHealthResponse = {
        source: "memory",
        generatedAt,
        totals: { pending: 0, applied: 0, dismissed: 0 },
        projects: [],
        recommendations: [],
      };
      return c.json(empty);
    }

    const url = new URL(c.req.url);
    const limitRaw = Number(url.searchParams.get("limit"));
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.trunc(limitRaw), 200) : 50;

    const { rows } = await pool.query(
      `SELECT id::text AS "id",
              project_id::text AS "projectId",
              collection_path AS "collectionPath",
              recommended_fields AS "recommendedFields",
              reason,
              hit_count::bigint AS "hitCount",
              total_duration_ms::bigint AS "totalDurationMs",
              max_duration_ms::bigint AS "maxDurationMs",
              status,
              last_seen_at::text AS "lastSeenAt"
         FROM project_index_recommendations
        ORDER BY (status = 'pending') DESC, hit_count DESC, last_seen_at DESC
        LIMIT $1`,
      [limit]
    );

    const recommendations: IndexHealthRow[] = rows.map((row) => ({
      id: String(row["id"] ?? ""),
      projectId: String(row["projectId"] ?? ""),
      collectionPath: String(row["collectionPath"] ?? ""),
      recommendedFields: fieldsOf(row["recommendedFields"]),
      reason: String(row["reason"] ?? ""),
      hitCount: toNumber(row["hitCount"]),
      totalDurationMs: toNumber(row["totalDurationMs"]),
      maxDurationMs: toNumber(row["maxDurationMs"]),
      status: String(row["status"] ?? "pending"),
      lastSeenAt: String(row["lastSeenAt"] ?? generatedAt),
    }));

    const counts = await pool.query(
      `SELECT status, count(*)::bigint AS "count"
         FROM project_index_recommendations
        GROUP BY status`
    );
    const totals = { pending: 0, applied: 0, dismissed: 0 };
    for (const row of counts.rows) {
      const status = String(row["status"] ?? "");
      const count = toNumber(row["count"]);
      if (status === "pending") totals.pending = count;
      else if (status === "applied") totals.applied = count;
      else if (status === "dismissed") totals.dismissed = count;
    }

    const perProject = new Map<string, { projectId: string; pending: number; hitCount: number }>();
    for (const row of recommendations) {
      if (row.status !== "pending") continue;
      const entry = perProject.get(row.projectId) ?? { projectId: row.projectId, pending: 0, hitCount: 0 };
      entry.pending += 1;
      entry.hitCount += row.hitCount;
      perProject.set(row.projectId, entry);
    }

    const response: IndexHealthResponse = {
      source: "postgres",
      generatedAt,
      totals,
      projects: Array.from(perProject.values()).sort((a, b) => b.hitCount - a.hitCount),
      recommendations,
    };
    return c.json(response);
  });

  return routes;
}
