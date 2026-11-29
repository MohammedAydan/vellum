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

  it("has no write path of its own: the auto-index engine owns its keys", async () => {
    const auth = { authorization: `Bearer ${await token("owner")}`, "content-type": "application/json" };
    const put = await platform.app.request("/v1/admin/platform-settings/auto-indexing", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ mode: "live" }),
    });
    expect(put.status).toBe(404);
    const patch = await platform.app.request(
      "/v1/admin/platform-settings/auto-indexing/projects/8f3c2a51-7b40-4d2e-9f61-2a0c5d7e8b11",
      { method: "PATCH", headers: auth, body: JSON.stringify({ enabled: false }) }
    );
    expect(patch.status).toBe(404);
  });
});
