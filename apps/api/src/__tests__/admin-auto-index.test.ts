import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { createAutoIndexAdminRoutes } from "../routes/admin-auto-index.js";

type Call = { text: string; params?: unknown[] };
function setup(role: string | null) {
  const calls: Call[] = [];
  const audits: unknown[] = [];
  const store = {
    pool: {
      async query(text: string, params?: unknown[]) {
        calls.push({ text, ...(params ? { params } : {}) });
        if (/FROM platform_settings/.test(text)) return { rows: [{ key: "auto_indexing.mode", value: "live" }] };
        return { rows: [] };
      },
    },
    async recordAuditLog(entry: unknown) {
      audits.push(entry);
    },
  };
  const sessions = {
    async verifyAccessChecked(token: string) {
      if (role === null || token !== "t") throw new Error("bad");
      return { role, uid: "33333333-3333-4333-8333-333333333333" };
    },
  };
  const app = new Hono();
  app.onError((err, c) => {
    const code = (err as { code?: string }).code;
    return c.json({ error: { code } }, code === "UNAUTHENTICATED" ? 401 : code === "PERMISSION_DENIED" ? 403 : 500);
  });
  app.route("/v1", createAutoIndexAdminRoutes(store as never, sessions as never));
  const call = (method: string, path: string, body?: unknown, token = "t") =>
    app.request(`/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { call, calls, audits };
}

describe("admin auto-indexing routes", () => {
  it("only the main admin (owner) can change the switch", async () => {
    for (const role of ["admin", "support_readonly"]) {
      const t = setup(role);
      expect((await t.call("PUT", "/admin/auto-indexing", { mode: "live" })).status).toBe(403);
      expect(t.calls.some((c) => /INSERT INTO platform_settings/.test(c.text))).toBe(false);
    }
    expect((await setup(null).call("PUT", "/admin/auto-indexing", { mode: "live" })).status).toBe(401);
  });
  it("owner updates settings and the change is audited", async () => {
    const t = setup("owner");
    const res = await t.call("PUT", "/admin/auto-indexing", { mode: "live", budgetPct: 30 });
    expect(res.status).toBe(200);
    const write = t.calls.find((c) => /INSERT INTO platform_settings/.test(c.text));
    expect(write?.params?.[0]).toEqual(["auto_indexing.mode", "auto_indexing.budget_pct"]);
    expect(write?.params?.[1]).toEqual(['"live"', "30"]);
    expect(t.audits).toHaveLength(1);
  });
  it("rejects invalid values without writing", async () => {
    const t = setup("owner");
    for (const body of [{ mode: "on" }, { budgetPct: 101 }, { storageBudgetPct: -1 }, { maxProjectBytes: "big" }, {}]) {
      expect((await t.call("PUT", "/admin/auto-indexing", body)).status).toBe(400);
    }
    expect(t.calls).toHaveLength(0);
  });
  it("operators (any read role) can read settings and KPIs", async () => {
    for (const role of ["owner", "admin", "support_readonly"]) {
      const res = await setup(role).call("GET", "/admin/auto-indexing");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { settings: { mode: string }; kpis: unknown };
      expect(body.settings.mode).toBe("live");
      expect(body.kpis).toBeDefined();
    }
  });
});
