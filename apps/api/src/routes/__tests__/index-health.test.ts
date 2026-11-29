import { describe, it, expect } from "vitest";
import { createVellumPlatform } from "../../platform.js";

// Index health runs against the in-memory control store here: the documented
// offline mode, where there is no advisor table to read, so the route must say
// so rather than invent suggestions.
const platform = createVellumPlatform({});

async function ownerToken(): Promise<string> {
  const user = await platform.controlStore.createUser({
    email: `index-health-${Date.now()}@example.invalid`,
    name: "Index owner",
    platformRole: "owner",
  });
  await platform.controlStore.setPlatformSuperAdmin(user.id, true);
  return platform.superAdminSessionService.signAccess({ sub: user.id, uid: user.id, role: "owner", orgIds: [] });
}

describe("index health route", () => {
  it("rejects an anonymous caller", async () => {
    expect((await platform.app.request("/v1/admin/index-health")).status).toBe(401);
  });

  it("answers with an empty queue and a memory source when there is no control pool", async () => {
    const token = await ownerToken();
    const res = await platform.app.request("/v1/admin/index-health", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe("memory");
    expect(body.recommendations).toEqual([]);
    expect(body.totals).toEqual({ pending: 0, applied: 0, dismissed: 0 });
    expect(body.projects).toEqual([]);
    expect(typeof body.generatedAt).toBe("string");
  });
});
