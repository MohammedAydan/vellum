import { describe, it, expect } from "vitest";
import { createVellumPlatform } from "../../platform.js";

// Platform settings against the in-memory control store: the offline mode where
// the shipped defaults are the truth and every write is refused rather than
// silently dropped.
const platform = createVellumPlatform({});
const stamp = Date.now();

async function token(role: "owner" | "support_readonly"): Promise<string> {
  const user = await platform.controlStore.createUser({
    email: `${role}-${stamp}@example.invalid`,
    name: "Settings operator",
    platformRole: role,
  });
  await platform.controlStore.setPlatformSuperAdmin(user.id, true);
  return platform.superAdminSessionService.signAccess({ sub: user.id, uid: user.id, role, orgIds: [] });
}

describe("platform settings routes", () => {
  it("rejects an anonymous caller on every method", async () => {
    expect((await platform.app.request("/v1/admin/platform-settings")).status).toBe(401);
    expect(
      (await platform.app.request("/v1/admin/platform-settings/auto-indexing", { method: "PUT" })).status
    ).toBe(401);
  });

  it("serves the shipped auto-index defaults when there is no control pool", async () => {
    const res = await platform.app.request("/v1/admin/platform-settings", {
      headers: { authorization: `Bearer ${await token("owner")}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe("memory");
    expect(body.autoIndex.mode).toBe("observe");
    expect(body.autoIndex.budgetPct).toBe(40);
    expect(body.autoIndex.storageBudgetPct).toBe(20);
    expect(body.autoIndex.projects).toEqual([]);
    expect(body.autoIndex.recentActions).toEqual([]);
  });

  it("refuses an unknown mode and out-of-range budgets", async () => {
    const auth = { authorization: `Bearer ${await token("owner")}`, "content-type": "application/json" };
    const badMode = await platform.app.request("/v1/admin/platform-settings/auto-indexing", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ mode: "turbo" }),
    });
    expect(badMode.status).toBe(400);
    expect((await badMode.json()).error.code).toBe("INVALID_ARGUMENT");

    const badBudget = await platform.app.request("/v1/admin/platform-settings/auto-indexing", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ budgetPct: 140 }),
    });
    expect(badBudget.status).toBe(400);
  });

  it("refuses a write without the PostgreSQL control store, and for read-only operators", async () => {
    const readonly = await platform.app.request("/v1/admin/platform-settings/auto-indexing", {
      method: "PUT",
      headers: { authorization: `Bearer ${await token("support_readonly")}`, "content-type": "application/json" },
      body: JSON.stringify({ mode: "live" }),
    });
    expect(readonly.status).toBe(403);

    const owner = await platform.app.request("/v1/admin/platform-settings/auto-indexing", {
      method: "PUT",
      headers: { authorization: `Bearer ${await token("owner")}`, "content-type": "application/json" },
      body: JSON.stringify({ mode: "live" }),
    });
    expect(owner.status).toBe(501);
    expect((await owner.json()).error.code).toBe("FAILED_PRECONDITION");
  });

  it("validates the project opt-out payload before touching the store", async () => {
    const auth = { authorization: `Bearer ${await token("owner")}`, "content-type": "application/json" };
    const badId = await platform.app.request("/v1/admin/platform-settings/auto-indexing/projects/not-a-uuid", {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({ enabled: false }),
    });
    expect(badId.status).toBe(400);
  });
});
