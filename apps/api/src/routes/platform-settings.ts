/**
 * `@vellum/api - Platform settings routes` (`apps/api/src/routes/platform-settings.ts`)
 *
 * The main admin's control surface for platform-wide switches, starting with the
 * auto-index engine. Values live in `platform_settings` as JSONB, so a new
 * switch is a key plus a validator here, not a migration. Every write is
 * audited and carries the operator who made it.
 *
 * The auto-index mode vocabulary is the engine's own: `off`, `observe` (dry run,
 * the shipped default) and `live`. Nothing in this route interprets the mode;
 * the engine reads the same key.
 */

import { Hono } from "hono";
import type { Role, SessionService } from "@vellum/authorization";
import type { ControlPlaneRepository } from "@vellum/database-control";
import { requireSession } from "../middleware/session.js";
import { getQueryPool } from "./usage.js";

const OPERATOR_ROLES: readonly Role[] = ["owner", "admin", "support_readonly"];
const OPERATOR_WRITE_ROLES: readonly Role[] = ["owner", "admin"];

export const AUTO_INDEX_MODES = ["off", "observe", "live"] as const;
export type AutoIndexMode = (typeof AUTO_INDEX_MODES)[number];

export interface PlatformSettingView {
  key: string;
  value: unknown;
  updatedAt: string | null;
}

export interface AutoIndexProjectView {
  projectId: string;
  enabled: boolean;
  updatedAt: string | null;
}

export interface AutoIndexActionView {
  id: string;
  projectId: string;
  collectionPath: string;
  action: string;
  mode: string;
  reason: string;
  createdAt: string;
}

export interface PlatformSettingsResponse {
  source: "postgres" | "memory";
  settings: PlatformSettingView[];
  autoIndex: {
    mode: AutoIndexMode;
    budgetPct: number;
    storageBudgetPct: number;
    projects: AutoIndexProjectView[];
    recentActions: AutoIndexActionView[];
  };
}

/** Shipped defaults, matching migration 0020's seed. */
export const PLATFORM_SETTING_DEFAULTS = {
  "auto_indexing.mode": "observe" as AutoIndexMode,
  "auto_indexing.budget_pct": 40,
  "auto_indexing.storage_budget_pct": 20,
} as const;

function toNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function asMode(value: unknown): AutoIndexMode {
  return typeof value === "string" && (AUTO_INDEX_MODES as readonly string[]).includes(value)
    ? (value as AutoIndexMode)
    : PLATFORM_SETTING_DEFAULTS["auto_indexing.mode"];
}

function asPct(value: unknown, fallback: number): number {
  const parsed = toNumber(value, fallback);
  return Math.min(100, Math.max(0, Math.round(parsed)));
}

/** Empty response for the offline (no control pool) case: defaults, nothing invented. */
function defaultsResponse(): PlatformSettingsResponse {
  return {
    source: "memory",
    settings: [
      { key: "auto_indexing.mode", value: PLATFORM_SETTING_DEFAULTS["auto_indexing.mode"], updatedAt: null },
      { key: "auto_indexing.budget_pct", value: PLATFORM_SETTING_DEFAULTS["auto_indexing.budget_pct"], updatedAt: null },
      { key: "auto_indexing.storage_budget_pct", value: PLATFORM_SETTING_DEFAULTS["auto_indexing.storage_budget_pct"], updatedAt: null },
    ],
    autoIndex: {
      mode: PLATFORM_SETTING_DEFAULTS["auto_indexing.mode"],
      budgetPct: PLATFORM_SETTING_DEFAULTS["auto_indexing.budget_pct"],
      storageBudgetPct: PLATFORM_SETTING_DEFAULTS["auto_indexing.storage_budget_pct"],
      projects: [],
      recentActions: [],
    },
  };
}

/**
 * Platform settings routes. Mount with `app.route("/v1", ...)`.
 */
export function createPlatformSettingsRoutes(
  controlStore: ControlPlaneRepository,
  sessionService: SessionService
) {
  const routes = new Hono();
  const requireOperator = requireSession(sessionService, OPERATOR_ROLES);
  const requireOperatorWrite = requireSession(sessionService, OPERATOR_WRITE_ROLES);

  routes.get("/admin/platform-settings", requireOperator, async (c) => {
    const pool = getQueryPool(controlStore);
    if (pool === null) return c.json(defaultsResponse());

    const settingsResult = await pool.query(
      `SELECT key, value, updated_at::text AS "updatedAt"
         FROM platform_settings
        ORDER BY key`
    );
    const settings: PlatformSettingView[] = settingsResult.rows.map((row) => ({
      key: String(row["key"] ?? ""),
      value: row["value"] ?? null,
      updatedAt: (row["updatedAt"] as string | null) ?? null,
    }));

    const projectsResult = await pool.query(
      `SELECT project_id::text AS "projectId", enabled, updated_at::text AS "updatedAt"
         FROM auto_index_project_settings
        ORDER BY project_id
        LIMIT 200`
    );
    const actionsResult = await pool.query(
      `SELECT id::text AS "id",
              project_id::text AS "projectId",
              collection_path AS "collectionPath",
              action,
              mode,
              reason,
              created_at::text AS "createdAt"
         FROM auto_index_actions
        ORDER BY created_at DESC
        LIMIT 10`
    );

    const byKey = new Map(settings.map((setting) => [setting.key, setting.value]));
    const response: PlatformSettingsResponse = {
      source: "postgres",
      settings,
      autoIndex: {
        mode: asMode(byKey.get("auto_indexing.mode")),
        budgetPct: asPct(byKey.get("auto_indexing.budget_pct"), PLATFORM_SETTING_DEFAULTS["auto_indexing.budget_pct"]),
        storageBudgetPct: asPct(
          byKey.get("auto_indexing.storage_budget_pct"),
          PLATFORM_SETTING_DEFAULTS["auto_indexing.storage_budget_pct"]
        ),
        projects: projectsResult.rows.map((row) => ({
          projectId: String(row["projectId"] ?? ""),
          enabled: row["enabled"] === true,
          updatedAt: (row["updatedAt"] as string | null) ?? null,
        })),
        recentActions: actionsResult.rows.map((row) => ({
          id: String(row["id"] ?? ""),
          projectId: String(row["projectId"] ?? ""),
          collectionPath: String(row["collectionPath"] ?? ""),
          action: String(row["action"] ?? ""),
          mode: String(row["mode"] ?? ""),
          reason: String(row["reason"] ?? ""),
          createdAt: String(row["createdAt"] ?? ""),
        })),
      },
    };
    return c.json(response);
  });

  routes.put("/admin/platform-settings/auto-indexing", requireOperatorWrite, async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (body === null) {
      return c.json({ error: { code: "INVALID_ARGUMENT", message: "A JSON body is required" } }, 400);
    }
    const modeRaw = body["mode"];
    if (modeRaw !== undefined && (typeof modeRaw !== "string" || !(AUTO_INDEX_MODES as readonly string[]).includes(modeRaw))) {
      return c.json(
        { error: { code: "INVALID_ARGUMENT", message: "mode must be one of off, observe, live" } },
        400
      );
    }
    const pctFields = ["budgetPct", "storageBudgetPct"] as const;
    for (const field of pctFields) {
      const value = body[field];
      if (value === undefined) continue;
      const parsed = toNumber(value, Number.NaN);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
        return c.json(
          { error: { code: "INVALID_ARGUMENT", message: `${field} must be a number between 0 and 100` } },
          400
        );
      }
    }
    if (body["mode"] === undefined && body["budgetPct"] === undefined && body["storageBudgetPct"] === undefined) {
      return c.json({ error: { code: "INVALID_ARGUMENT", message: "Nothing to update" } }, 400);
    }

    const pool = getQueryPool(controlStore);
    if (pool === null) {
      return c.json(
        { error: { code: "FAILED_PRECONDITION", message: "Platform settings require the PostgreSQL control store" } },
        501
      );
    }

    const session = c.get("session");
    const updates: Array<[string, unknown]> = [];
    if (body["mode"] !== undefined) updates.push(["auto_indexing.mode", modeRaw as string]);
    if (body["budgetPct"] !== undefined) updates.push(["auto_indexing.budget_pct", asPct(body["budgetPct"], 40)]);
    if (body["storageBudgetPct"] !== undefined) {
      updates.push(["auto_indexing.storage_budget_pct", asPct(body["storageBudgetPct"], 20)]);
    }

    for (const [key, value] of updates) {
      await pool.query(
        `INSERT INTO platform_settings (key, value, updated_by, updated_at)
         VALUES ($1, $2::jsonb, $3::uuid, now())
         ON CONFLICT (key) DO UPDATE
           SET value = EXCLUDED.value,
               updated_by = EXCLUDED.updated_by,
               updated_at = now()`,
        [key, JSON.stringify(value), session?.uid ?? null]
      );
    }
    await controlStore.recordAuditLog({
      action: "platform.settings.auto_indexing.update",
      targetId: "auto_indexing",
      actorType: "operator",
      actorUserId: session?.uid ?? null,
      metadata: Object.fromEntries(updates),
    });

    return c.json({
      updated: Object.fromEntries(updates),
      mode: body["mode"] ?? null,
    });
  });

  routes.patch("/admin/platform-settings/auto-indexing/projects/:projectId", requireOperatorWrite, async (c) => {
    const projectId = c.req.param("projectId");
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (body === null || typeof body["enabled"] !== "boolean") {
      return c.json({ error: { code: "INVALID_ARGUMENT", message: "enabled must be a boolean" } }, 400);
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(projectId)) {
      return c.json({ error: { code: "INVALID_ARGUMENT", message: "projectId must be a UUID" } }, 400);
    }
    const pool = getQueryPool(controlStore);
    if (pool === null) {
      return c.json(
        { error: { code: "FAILED_PRECONDITION", message: "Project opt-out requires the PostgreSQL control store" } },
        501
      );
    }
    const session = c.get("session");
    await pool.query(
      `INSERT INTO auto_index_project_settings (project_id, enabled, updated_at)
       VALUES ($1::uuid, $2, now())
       ON CONFLICT (project_id) DO UPDATE
         SET enabled = EXCLUDED.enabled,
             updated_at = now()`,
      [projectId, body["enabled"]]
    );
    await controlStore.recordAuditLog({
      action: "platform.settings.auto_indexing.project",
      targetId: projectId,
      actorType: "operator",
      actorUserId: session?.uid ?? null,
      metadata: { projectId, enabled: body["enabled"] },
    });
    return c.json({ projectId, enabled: body["enabled"] });
  });

  return routes;
}
