/**
 * Auto-indexing engine (0.0.11), observe/dry-run part.
 *
 * `runAutoIndexTick` reads the platform switch, aggregates the last 24h of
 * recorded uncovered-query patterns, applies the pure policy from
 * `@vellum/core`, and writes what it WOULD do (observe) to the audit log.
 * It never creates or drops an index here; live actions arrive in a later part.
 * All state lives in Postgres (control plane). No process-local state.
 */

import {
  DEFAULT_AUTO_INDEX_THRESHOLDS,
  SYSTEM_LIMITS,
  decideAutoIndex,
  decideAutoRetire,
  normalizeIndexFieldSpec,
  type AutoIndexCandidate,
  type AutoIndexMode,
  type AutoIndexProjectState,
  type AutoIndexThresholds,
} from "@vellum/core";
import type { CompositeIndexRecord, StorageAdapter } from "@vellum/storage";

export interface AutoIndexQueryPool {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

export interface AutoIndexSettings {
  mode: AutoIndexMode;
  thresholds: AutoIndexThresholds;
  /** Hard cap on estimated auto-index bytes per project. */
  maxProjectBytes: number;
}

export const SETTING_MAX_PROJECT_BYTES = "auto_indexing.max_project_bytes";
/** Rough bytes per index entry (sort key + document id + row overhead), used for the pre-build estimate. */
export const ESTIMATED_BYTES_PER_ENTRY = 120;
/** Live creation refuses collections at or above this size: auto builds stay small and quick. */
export const AUTO_BUILD_MAX_DOCS = 1_000_000;

export const SETTING_MODE = "auto_indexing.mode";
export const SETTING_BUDGET_PCT = "auto_indexing.budget_pct";
export const SETTING_STORAGE_PCT = "auto_indexing.storage_budget_pct";

function num(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/** Reads the platform switch. Unknown or missing values fall back to observe (never live). */
export async function loadAutoIndexSettings(pool: AutoIndexQueryPool): Promise<AutoIndexSettings> {
  const { rows } = await pool.query(
    `SELECT key, value FROM platform_settings WHERE key = ANY($1::text[])`,
    [[SETTING_MODE, SETTING_BUDGET_PCT, SETTING_STORAGE_PCT, SETTING_MAX_PROJECT_BYTES]]
  );
  const map = new Map<string, unknown>();
  for (const row of rows as Array<{ key: string; value: unknown }>) map.set(row.key, row.value);
  const rawMode = map.get(SETTING_MODE);
  const mode: AutoIndexMode = rawMode === "off" || rawMode === "live" || rawMode === "observe" ? rawMode : "observe";
  return {
    mode,
    maxProjectBytes: num(map.get(SETTING_MAX_PROJECT_BYTES), 2 * 1024 ** 3, 0, 1024 ** 4),
    thresholds: {
      ...DEFAULT_AUTO_INDEX_THRESHOLDS,
      budgetPct: num(map.get(SETTING_BUDGET_PCT), DEFAULT_AUTO_INDEX_THRESHOLDS.budgetPct, 0, 100),
      storageBudgetPct: num(map.get(SETTING_STORAGE_PCT), DEFAULT_AUTO_INDEX_THRESHOLDS.storageBudgetPct, 0, 100),
    },
  };
}

interface CandidateRow {
  projectId: string;
  fingerprint: string;
  collectionPath: string;
  recommendedFields: unknown;
  status: string;
  hits24h: number;
  distinctHours: number;
  worstHourlyMeanMs: number;
  maxMs: number;
}

/** Top candidates by hits in the last 24h. Bounded; p95 is approximated by the worst hourly mean. */
export async function loadCandidates(pool: AutoIndexQueryPool, limit: number): Promise<CandidateRow[]> {
  const { rows } = await pool.query(
    `SELECT r.project_id AS "projectId", r.fingerprint, r.collection_path AS "collectionPath",
            r.recommended_fields AS "recommendedFields", r.status,
            SUM(h.hits)::bigint AS "hits24h",
            COUNT(*)::int AS "distinctHours",
            COALESCE(MAX(h.total_duration_ms::double precision / NULLIF(h.hits, 0)), 0) AS "worstHourlyMeanMs",
            COALESCE(MAX(h.max_duration_ms), 0)::bigint AS "maxMs"
       FROM auto_index_rec_hourly h
       JOIN project_index_recommendations r
         ON r.project_id = h.project_id AND r.fingerprint = h.fingerprint
      WHERE h.hour >= date_trunc('hour', now()) - interval '23 hours'
      GROUP BY r.project_id, r.fingerprint, r.collection_path, r.recommended_fields, r.status
      ORDER BY SUM(h.hits) DESC
      LIMIT $1`,
    [limit]
  );
  return (rows as Array<Record<string, unknown>>).map((row) => ({
    projectId: String(row["projectId"]),
    fingerprint: String(row["fingerprint"]),
    collectionPath: String(row["collectionPath"]),
    recommendedFields: row["recommendedFields"],
    status: String(row["status"]),
    hits24h: Number(row["hits24h"] ?? 0),
    distinctHours: Number(row["distinctHours"] ?? 0),
    worstHourlyMeanMs: Number(row["worstHourlyMeanMs"] ?? 0),
    maxMs: Number(row["maxMs"] ?? 0),
  }));
}

export function parseFields(value: unknown): Array<{ path: string; dir: "asc" | "desc" }> {
  const parsed = typeof value === "string" ? safeParse(value) : value;
  if (!Array.isArray(parsed)) return [];
  const out: Array<{ path: string; dir: "asc" | "desc" }> = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const f = item as Record<string, unknown>;
    if (typeof f["path"] !== "string" || f["path"].length === 0) continue;
    out.push({ path: f["path"], dir: f["dir"] === "desc" ? "desc" : "asc" });
  }
  return out;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** True when a ready or building index on the same collection starts with the wanted fields. */
export function isCoveredByExisting(
  collectionPath: string,
  wanted: Array<{ path: string; dir: "asc" | "desc" }>,
  existing: CompositeIndexRecord[]
): boolean {
  const same = (a: { path: string; dir: string }, b: { path: string; dir: string }): boolean =>
    a.path === b.path && a.dir === b.dir;
  const flip = (d: string): string => (d === "asc" ? "desc" : "asc");
  return existing.some((idx) => {
    if (idx.collectionPath !== collectionPath) return false;
    if (idx.status !== "ready" && idx.status !== "building") return false;
    const fields = idx.fields.map((f) => ({ path: String(f.path), dir: String(f.dir ?? "asc") }));
    if (fields.length < wanted.length) return false;
    const exact = wanted.every((w, i) => same(fields[i] as { path: string; dir: string }, w));
    const reversed = wanted.every((w, i) =>
      same(fields[i] as { path: string; dir: string }, { path: w.path, dir: flip(w.dir) })
    );
    return exact || reversed;
  });
}

export interface AutoIndexTickDeps {
  pool: AutoIndexQueryPool;
  dataStore: Pick<StorageAdapter, "listCompositeIndexes" | "withTransaction"> &
    Partial<Pick<StorageAdapter, "createCompositeIndex" | "deleteCompositeIndex" | "runIndexBuilderWorker">>;
  nowMs?: number;
  maxCandidates?: number;
  /** Plan cap for a project. Defaults to the Free cap (the stricter one). */
  planCapFor?: (projectId: string) => Promise<number>;
  loadGuardBusy?: () => boolean;
}

export interface AutoIndexTickResult {
  mode: AutoIndexMode;
  evaluated: number;
  wouldCreate: number;
  skipped: Record<string, number>;
  logged: number;
  created: number;
  retired: number;
  dropped: number;
}

async function countDocs(
  dataStore: AutoIndexTickDeps["dataStore"],
  projectId: string,
  collectionPath: string,
  cap: number
): Promise<number> {
  // Wildcard templates (chats/{*}/messages) have no single collection to count.
  if (collectionPath.includes("{")) return 0;
  try {
    return await dataStore.withTransaction({ projectId }, async (tx) =>
      tx.countLiveDocumentsUpTo ? tx.countLiveDocumentsUpTo(collectionPath, cap) : 0
    );
  } catch {
    return 0;
  }
}

export async function runAutoIndexTick(deps: AutoIndexTickDeps): Promise<AutoIndexTickResult> {
  const nowMs = deps.nowMs ?? Date.now();
  const settings = await loadAutoIndexSettings(deps.pool);
  const result: AutoIndexTickResult = { mode: settings.mode, evaluated: 0, wouldCreate: 0, skipped: {}, logged: 0, created: 0, retired: 0, dropped: 0 };
  if (settings.mode === "off") return result;

  const candidates = await loadCandidates(deps.pool, deps.maxCandidates ?? 50);
  const indexCache = new Map<string, CompositeIndexRecord[]>();
  const optOut = new Map<string, boolean>();

  for (const row of candidates) {
    result.evaluated += 1;
    const fields = parseFields(row.recommendedFields);
    let existing = indexCache.get(row.projectId);
    if (!existing) {
      existing = await deps.dataStore.listCompositeIndexes({ projectId: row.projectId });
      indexCache.set(row.projectId, existing);
    }
    if (!optOut.has(row.projectId)) {
      const { rows } = await deps.pool.query(
        `SELECT enabled FROM auto_index_project_settings WHERE project_id = $1::uuid`,
        [row.projectId]
      );
      const first = (rows as Array<{ enabled: boolean }>)[0];
      optOut.set(row.projectId, first ? first.enabled === false : false);
    }
    const last = await deps.pool.query(
      `SELECT (EXTRACT(EPOCH FROM max(created_at)) * 1000)::bigint AS ms
         FROM auto_index_actions
        WHERE project_id = $1::uuid AND fingerprint = $2 AND mode = 'live'`,
      [row.projectId, row.fingerprint]
    );
    const lastMs = (last.rows as Array<{ ms: string | null }>)[0]?.ms;
    const isTemplate = row.collectionPath.includes("{");
    // Live mode needs the real size for the storage estimate; observe only needs "big enough".
    const docCap = settings.mode === "live" ? AUTO_BUILD_MAX_DOCS : DEFAULT_AUTO_INDEX_THRESHOLDS.minDocs;
    const docCount = await countDocs(deps.dataStore, row.projectId, row.collectionPath, docCap);
    const autoBytes = await deps.pool.query(
      `SELECT COALESCE(SUM((evidence->>'estimatedBytes')::bigint), 0)::bigint AS b
         FROM auto_index_actions a
        WHERE a.project_id = $1::uuid AND a.action = 'create' AND a.mode = 'live' AND a.index_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM auto_index_actions d
                           WHERE d.project_id = a.project_id AND d.index_id = a.index_id AND d.action = 'drop')`,
      [row.projectId]
    );
    const planCap = deps.planCapFor ? await deps.planCapFor(row.projectId) : SYSTEM_LIMITS.MAX_COMPOSITE_INDEXES_FREE;
    const autoCount = await deps.pool.query(
      `SELECT count(*)::int AS n FROM auto_index_actions
        WHERE project_id = $1::uuid AND action = 'create' AND mode = 'live'`,
      [row.projectId]
    );
    const buildsToday = await deps.pool.query(
      `SELECT count(*)::int AS n FROM auto_index_actions
        WHERE project_id = $1::uuid AND action = 'create' AND mode = 'live'
          AND created_at >= now() - interval '24 hours'`,
      [row.projectId]
    );

    const candidate: AutoIndexCandidate = {
      fingerprint: row.fingerprint,
      collectionPath: row.collectionPath,
      fields,
      hits24h: row.hits24h,
      distinctHours24h: row.distinctHours,
      p95Ms: row.worstHourlyMeanMs,
      docCount,
      blockedByScanCap: false,
      dismissed: row.status === "dismissed",
      alreadyCovered: row.status === "applied" || isCoveredByExisting(row.collectionPath, fields, existing),
      lastActionAtMs: lastMs ? Number(lastMs) : undefined,
    };
    const state: AutoIndexProjectState = {
      projectOptedOut: optOut.get(row.projectId) === true,
      planCap,
      existingIndexCount: existing.filter((i) => i.status !== "deleting").length,
      autoIndexCount: Number((autoCount.rows as Array<{ n: number }>)[0]?.n ?? 0),
      buildsToday: Number((buildsToday.rows as Array<{ n: number }>)[0]?.n ?? 0),
      buildInProgress: existing.some((i) => i.status === "building"),
      // Size estimates arrive with the storage guard part; until then they are zero
      // and the guard is inert (observe mode never builds anything).
      estimatedNewEntries: docCount * fields.length,
      estimatedAutoIndexBytes: Number((autoBytes.rows as Array<{ b: string }>)[0]?.b ?? 0),
      estimatedNewIndexBytes: docCount * fields.length * ESTIMATED_BYTES_PER_ENTRY,
      // The percentage-of-data guard needs a per-project data size the adapter does not expose yet;
      // the absolute per-project cap below is the active storage guard.
      projectDataBytes: Number.MAX_SAFE_INTEGER,
      hardStorageCapBytes: settings.maxProjectBytes,
      loadGuardBusy: deps.loadGuardBusy?.() === true,
    };

    let decision = decideAutoIndex(settings.mode, candidate, state, nowMs, settings.thresholds);
    if (decision.action === "create" && settings.mode === "live") {
      if (isTemplate) decision = { action: "skip", mode: "live", reason: "size_unknown_template", evidence: decision.evidence };
      else if (docCount >= AUTO_BUILD_MAX_DOCS) decision = { action: "skip", mode: "live", reason: "collection_too_large_for_auto", evidence: decision.evidence };
      else if (result.created >= 1) decision = { action: "skip", mode: "live", reason: "one_build_per_tick", evidence: decision.evidence };
      else if (!deps.dataStore.createCompositeIndex) decision = { action: "skip", mode: "live", reason: "adapter_cannot_create", evidence: decision.evidence };
    }
    if (decision.action === "skip") {
      result.skipped[decision.reason] = (result.skipped[decision.reason] ?? 0) + 1;
      continue;
    }
    result.wouldCreate += 1;
    if (decision.mode === "live" && deps.dataStore.createCompositeIndex) {
      const evidence = {
        ...decision.evidence,
        estimatedBytes: docCount * fields.length * ESTIMATED_BYTES_PER_ENTRY,
        beforeMeanMs: Math.round(row.worstHourlyMeanMs),
      };
      try {
        const created = await deps.dataStore.createCompositeIndex(
          { projectId: row.projectId },
          row.collectionPath,
          fields.map((f) => normalizeIndexFieldSpec(f))
        );
        await deps.pool.query(
          `INSERT INTO auto_index_actions (project_id, fingerprint, collection_path, fields, action, mode, reason, evidence, index_id)
           VALUES ($1::uuid, $2, $3, $4::jsonb, 'create', 'live', $5, $6::jsonb, $7::uuid)`,
          [row.projectId, row.fingerprint, row.collectionPath, JSON.stringify(fields), decision.reason, JSON.stringify(evidence), created.id]
        );
        await deps.pool.query(
          `UPDATE project_index_recommendations SET status = 'applied', last_seen_at = now()
            WHERE project_id = $1::uuid AND fingerprint = $2`,
          [row.projectId, row.fingerprint]
        );
        result.created += 1;
        result.logged += 1;
        // Time-boxed, resumable build slice off the request path; the next tick continues it.
        await deps.dataStore.runIndexBuilderWorker?.({ projectId: row.projectId, indexId: created.id, deadlineMs: 8_000 });
      } catch (err) {
        result.skipped["create_failed"] = (result.skipped["create_failed"] ?? 0) + 1;
        await deps.pool.query(
          `INSERT INTO auto_index_actions (project_id, fingerprint, collection_path, fields, action, mode, reason, evidence)
           VALUES ($1::uuid, $2, $3, $4::jsonb, 'skip', 'live', 'create_failed', $5::jsonb)`,
          [row.projectId, row.fingerprint, row.collectionPath, JSON.stringify(fields), JSON.stringify({ error: err instanceof Error ? err.message.slice(0, 300) : "unknown" })]
        );
      }
      continue;
    }
    // One observe row per fingerprint per 24h, so the log stays readable.
    const inserted = await deps.pool.query(
      `INSERT INTO auto_index_actions (project_id, fingerprint, collection_path, fields, action, mode, reason, evidence)
       SELECT $1::uuid, $2, $3, $4::jsonb, 'create', $5, $6, $7::jsonb
        WHERE NOT EXISTS (
          SELECT 1 FROM auto_index_actions
           WHERE project_id = $1::uuid AND fingerprint = $2 AND action = 'create'
             AND created_at >= now() - interval '24 hours')
       RETURNING id`,
      [
        row.projectId,
        row.fingerprint,
        row.collectionPath,
        JSON.stringify(fields),
        decision.mode,
        decision.reason,
        JSON.stringify(decision.evidence),
      ]
    );
    result.logged += inserted.rows.length;
  }
  if (settings.mode === "live") await runRetirePhase(deps, settings, nowMs, result);
  await pruneStats(deps.pool);
  return result;
}

/** Retires auto-created indexes that are unused or ineffective: 48h grace (`retire` row), then drop. Pinned and user-made indexes are never touched. */
export async function runRetirePhase(
  deps: AutoIndexTickDeps,
  settings: AutoIndexSettings,
  nowMs: number,
  result: AutoIndexTickResult
): Promise<void> {
  const { rows } = await deps.pool.query(
    `SELECT a.project_id AS "projectId", a.index_id AS "indexId", a.fingerprint,
            a.collection_path AS "collectionPath", a.fields,
            (EXTRACT(EPOCH FROM a.created_at) * 1000)::bigint AS "createdMs",
            (a.evidence->>'beforeMeanMs')::double precision AS "beforeMeanMs",
            (SELECT (EXTRACT(EPOCH FROM r.retire_at) * 1000)::bigint FROM auto_index_actions r
              WHERE r.project_id = a.project_id AND r.index_id = a.index_id AND r.action = 'retire'
              ORDER BY r.created_at DESC LIMIT 1) AS "retireMs",
            EXISTS (SELECT 1 FROM auto_index_pins p WHERE p.project_id = a.project_id AND p.index_id = a.index_id) AS pinned,
            (SELECT (EXTRACT(EPOCH FROM max(u.hour)) * 1000)::bigint FROM auto_index_usage u
              WHERE u.project_id = a.project_id AND u.index_id = a.index_id) AS "lastUsedMs",
            (SELECT COALESCE(SUM(u.hits), 0)::bigint FROM auto_index_usage u
              WHERE u.project_id = a.project_id AND u.index_id = a.index_id AND u.hour >= a.created_at) AS hits,
            (SELECT COALESCE(SUM(u.total_duration_ms), 0)::bigint FROM auto_index_usage u
              WHERE u.project_id = a.project_id AND u.index_id = a.index_id AND u.hour >= a.created_at) AS "totalMs"
       FROM auto_index_actions a
      WHERE a.action = 'create' AND a.mode = 'live' AND a.index_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM auto_index_actions d
                         WHERE d.project_id = a.project_id AND d.index_id = a.index_id AND d.action = 'drop')
      ORDER BY a.created_at ASC
      LIMIT 100`
  );
  for (const raw of rows as Array<Record<string, unknown>>) {
    const projectId = String(raw["projectId"]);
    const indexId = String(raw["indexId"]);
    const hits = Number(raw["hits"] ?? 0);
    const before = Number(raw["beforeMeanMs"] ?? 0);
    // Effectiveness needs enough samples; below 20 hits it is unknown and only the unused rule applies.
    const afterMean = hits >= 20 ? Number(raw["totalMs"] ?? 0) / hits : null;
    const improvementPct = afterMean !== null && before > 0 ? ((before - afterMean) / before) * 100 : null;
    const verdict = decideAutoRetire(
      {
        autoCreated: true,
        pinned: raw["pinned"] === true,
        lastUsedAtMs: raw["lastUsedMs"] === null || raw["lastUsedMs"] === undefined ? null : Number(raw["lastUsedMs"]),
        createdAtMs: Number(raw["createdMs"]),
        improvementPct,
        indexUsedInAfterPlan: hits >= 20 ? true : null,
      },
      nowMs,
      settings.thresholds
    );
    const retireMs = raw["retireMs"] === null || raw["retireMs"] === undefined ? null : Number(raw["retireMs"]);
    const base = [projectId, String(raw["fingerprint"]), String(raw["collectionPath"]), JSON.stringify(raw["fields"] ?? []), indexId];
    const evidence = JSON.stringify({ hits, beforeMeanMs: before, afterMeanMs: afterMean, improvementPct });
    if (verdict.retire && retireMs === null) {
      await deps.pool.query(
        `INSERT INTO auto_index_actions (project_id, fingerprint, collection_path, fields, index_id, action, mode, reason, evidence, retire_at)
         VALUES ($1::uuid, $2, $3, $4::jsonb, $5::uuid, 'retire', 'live', $6, $7::jsonb, now() + interval '48 hours')`,
        [...base, verdict.reason, evidence]
      );
      result.retired += 1;
    } else if (verdict.retire && retireMs !== null && retireMs <= nowMs && deps.dataStore.deleteCompositeIndex) {
      await deps.dataStore.deleteCompositeIndex({ projectId }, indexId);
      await deps.pool.query(
        `INSERT INTO auto_index_actions (project_id, fingerprint, collection_path, fields, index_id, action, mode, reason, evidence)
         VALUES ($1::uuid, $2, $3, $4::jsonb, $5::uuid, 'drop', 'live', $6, $7::jsonb)`,
        [...base, verdict.reason, evidence]
      );
      result.dropped += 1;
    } else if (!verdict.retire && retireMs !== null) {
      // Usage resumed or the owner pinned it during the grace window: cancel the retirement.
      await deps.pool.query(
        `DELETE FROM auto_index_actions WHERE project_id = $1::uuid AND index_id = $2::uuid AND action = 'retire'`,
        [projectId, indexId]
      );
      await deps.pool.query(
        `INSERT INTO auto_index_actions (project_id, fingerprint, collection_path, fields, index_id, action, mode, reason, evidence)
         VALUES ($1::uuid, $2, $3, $4::jsonb, $5::uuid, 'skip', 'live', 'retire_cancelled', $6::jsonb)`,
        [...base, evidence]
      );
    }
  }
}

/** Keeps the engine's own statistics bounded: 14 days of hourly buckets, 45 days of usage. */
async function pruneStats(pool: AutoIndexQueryPool): Promise<void> {
  try {
    await pool.query(`DELETE FROM auto_index_rec_hourly WHERE hour < now() - interval '14 days'`);
    await pool.query(`DELETE FROM auto_index_usage WHERE hour < now() - interval '45 days'`);
  } catch {
    // statistics pruning must never fail the tick
  }
}
