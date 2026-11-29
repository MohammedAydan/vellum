/**
 * `@vellum/api - Platform settings routes` (`apps/api/src/routes/platform-settings.ts`)
 *
 * Read-only platform-wide settings for the operator console. Values live in
 * `platform_settings` as JSONB, so a new switch is a key here, not a migration.
 *
 * There is deliberately no write path here: the auto-index engine owns its own
 * admin API (`/v1/admin/auto-indexing`, owner-only writes, audited), and a
 * second writer of the same keys would let two surfaces disagree about who
 * changed what. This route reports what those writers left behind.
 */

import { Hono } from "hono";
import type { Role, SessionService } from "@vellum/authorization";
import type { ControlPlaneRepository } from "@vellum/database-control";
import { requireSession } from "../middleware/session.js";
import { getQueryPool } from "./usage.js";

const OPERATOR_ROLES: readonly Role[] = ["owner", "admin", "support_readonly"];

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

  return routes;
}
