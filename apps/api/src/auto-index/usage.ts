/**
 * Auto-indexing usage tracking: which composite index served a query, and how
 * long it took. Buffered in memory, flushed in one UNNEST upsert at most every
 * 10s. Never throws into the request path; a failed flush drops the batch
 * (usage is statistical, a lost batch only delays a retirement decision).
 */

import type { AutoIndexQueryPool } from "./engine.js";

const FLUSH_MS = 10_000;
const MAX_KEYS = 2_000;

export interface IndexUsageIndex {
  id: string;
  collectionPath: string;
  status: string;
  fields: Array<{ path: string; dir?: string }>;
}

/** Finds the ready composite index that serves a covered query's equality + sort prefix (direction-insensitive). */
export function findServingIndex(
  queryCollectionPath: string,
  prefixFields: string[],
  indexes: IndexUsageIndex[],
  pathCovers: (indexPath: string, queryPath: string) => boolean
): IndexUsageIndex | null {
  if (prefixFields.length === 0) return null;
  for (const idx of indexes) {
    if (idx.status !== "ready") continue;
    if (!pathCovers(idx.collectionPath, queryCollectionPath)) continue;
    if (idx.fields.length < prefixFields.length) continue;
    const head = idx.fields.slice(0, prefixFields.length).map((f) => f.path);
    // Equality fields may appear in any order inside the equality block.
    if (head.length === prefixFields.length && [...head].sort().join("\u0000") === [...prefixFields].sort().join("\u0000")) {
      return idx;
    }
  }
  return null;
}

export interface AutoIndexUsageBuffer {
  touch(projectId: string, indexId: string, durationMs: number): void;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export function createAutoIndexUsageBuffer(
  pool: AutoIndexQueryPool,
  warn: (message: string, context?: Record<string, unknown>) => void = () => undefined
): AutoIndexUsageBuffer {
  const buf = new Map<string, { projectId: string; indexId: string; hits: number; totalMs: number }>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  async function flush(): Promise<void> {
    if (buf.size === 0) return;
    const rows = Array.from(buf.values());
    buf.clear();
    try {
      await pool.query(
        `INSERT INTO auto_index_usage (project_id, index_id, hour, hits, total_duration_ms)
         SELECT t.project_id::uuid, t.index_id::uuid, date_trunc('hour', now()), t.hits, t.total_ms
           FROM unnest($1::uuid[], $2::uuid[], $3::int[], $4::bigint[]) AS t(project_id, index_id, hits, total_ms)
         ON CONFLICT (project_id, index_id, hour) DO UPDATE SET
           hits = auto_index_usage.hits + EXCLUDED.hits,
           total_duration_ms = auto_index_usage.total_duration_ms + EXCLUDED.total_duration_ms`,
        [
          rows.map((r) => r.projectId),
          rows.map((r) => r.indexId),
          rows.map((r) => Math.min(r.hits, 2_000_000_000)),
          rows.map((r) => Math.round(r.totalMs)),
        ]
      );
    } catch (err) {
      warn("Auto-index usage flush failed; batch dropped", { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  function schedule(): void {
    if (timer !== null || closed || buf.size === 0) return;
    const handle = setTimeout(() => {
      timer = null;
      void flush().finally(schedule);
    }, FLUSH_MS);
    if (typeof handle.unref === "function") handle.unref();
    timer = handle;
  }

  return {
    touch(projectId, indexId, durationMs) {
      if (closed) return;
      try {
        const key = `${projectId}:${indexId}`;
        const entry = buf.get(key);
        const d = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
        if (entry) {
          entry.hits += 1;
          entry.totalMs += d;
        } else if (buf.size < MAX_KEYS) {
          buf.set(key, { projectId, indexId, hits: 1, totalMs: d });
        }
        schedule();
      } catch {
        // never throw into the request path
      }
    },
    flush,
    async close() {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      await flush();
    },
  };
}
