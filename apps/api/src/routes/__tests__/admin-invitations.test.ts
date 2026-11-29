/* eslint-disable @typescript-eslint/no-explicit-any -- loose JSON bodies in tests */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createVellumPlatform } from "../../index.js";

// Generated per run so no password literal sits in the repository.
const fresh = (tag: string) => `${tag}-${randomBytes(9).toString("hex")}-Zq9!`;
const OWNER_PW = fresh("o");
const OTHER_PW = fresh("x");
const INVITEE_PW = fresh("i");

type Platform = ReturnType<typeof createVellumPlatform>;

function req(url: string, method: string, body?: unknown, token?: string): Request {
  return new Request(`http://localhost${url}`, {
    method,
    headers: {
      "content-type": "application/json",
      origin: "https://console.example",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function call(p: Platform, url: string, method: string, body?: unknown, token?: string) {
  const res = await p.fetch(req(url, method, body, token));
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  return { status: res.status, json };
}

async function fixture() {
  const p = createVellumPlatform();
  const owner = await call(p, "/v1/admin/setup-owner", "POST", {
    name: "Owner",
    email: "owner@vellum.dev",
    password: OWNER_PW,
  });
  expect(owner.status).toBe(201);
  const ownerToken = owner.json["accessToken"] as string;
  const invite = async (email: string, role: string, token = ownerToken) =>
    call(p, "/v1/admin/invitations", "POST", { email, role }, token);
  const accept = (token: string, extra: Record<string, unknown> = {}) =>
    call(p, "/v1/admin/invitations/accept", "POST", { token, name: "Invitee", password: INVITEE_PW, ...extra });
  return { p, ownerToken, invite, accept };
}

describe("admin invitations", () => {
  it("closes signup after the first owner and never creates operators any other way", async () => {
    const { p } = await fixture();
    const status = await call(p, "/v1/admin/setup-status", "GET");
    expect(status.json["requiresSetup"]).toBe(false);
    const second = await call(p, "/v1/admin/setup-owner", "POST", { name: "X", email: "x@evil.test", password: OTHER_PW });
    expect(second.status).toBe(409);
    const login = await call(p, "/v1/admin/login", "POST", { email: "x@evil.test", password: OTHER_PW });
    expect(login.status).toBe(401);
  });

  it("two simultaneous first sign-ups produce exactly one owner", async () => {
    const p = createVellumPlatform();
    const mk = (e: string) => call(p, "/v1/admin/setup-owner", "POST", { name: "O", email: e, password: OWNER_PW });
    const results = await Promise.all([mk("a@vellum.dev"), mk("b@vellum.dev")]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it("invite, lookup, accept, then login works with the invited role", async () => {
    const { p, invite, accept } = await fixture();
    const inv = await invite("Ann@Example.com", "admin");
    expect(inv.status).toBe(201);
    expect(inv.json["emailed"]).toBe(false);
    expect(inv.json["link"]).toContain("https://console.example/admin/accept-invite?token=");
    expect(JSON.stringify(inv.json["invitation"])).not.toContain(inv.json["token"]);
    const look = await call(p, "/v1/admin/invitations/lookup", "POST", { token: inv.json["token"] });
    expect(look.json).toMatchObject({ email: "ann@example.com", role: "admin" });
    const ok = await accept(inv.json["token"]);
    expect(ok.status).toBe(201);
    expect(ok.json["user"]).toMatchObject({ email: "ann@example.com", platformRole: "admin" });
    const login = await call(p, "/v1/admin/login", "POST", { email: "ann@example.com", password: INVITEE_PW });
    expect(login.status).toBe(200);
    const me = await call(p, "/v1/admin/team", "GET", undefined, login.json["accessToken"]);
    expect(me.status).toBe(200);
  });

  it("rejects a reused link", async () => {
    const { invite, accept } = await fixture();
    const inv = await invite("a@example.com", "support_readonly");
    expect((await accept(inv.json["token"])).status).toBe(201);
    const again = await accept(inv.json["token"]);
    expect(again.status).toBe(403);
  });

  it("rejects tampered tokens (secret, id, truncation, junk)", async () => {
    const { invite, accept } = await fixture();
    const inv = await invite("a@example.com", "admin");
    const [id, secret] = (inv.json["token"] as string).split(".") as [string, string];
    const flipped = secret.slice(0, -1) + (secret.endsWith("A") ? "B" : "A");
    for (const t of [`${id}.${flipped}`, `${id}.`, `${id}`, `${"0".repeat(8)}-0000-0000-0000-000000000000.${secret}`, "", "x.y", `${id}.${secret}x`]) {
      expect((await accept(t)).status).toBe(403);
    }
    expect((await accept(inv.json["token"])).status).toBe(201);
  });

  it("ignores a client-supplied email or role on accept (wrong email, role escalation)", async () => {
    const { p, invite, accept } = await fixture();
    const inv = await invite("real@example.com", "support_readonly");
    const ok = await accept(inv.json["token"], { email: "owner@vellum.dev", role: "owner", platformRole: "owner" });
    expect(ok.status).toBe(201);
    expect(ok.json["user"]).toMatchObject({ email: "real@example.com", platformRole: "support_readonly" });
    const login = await call(p, "/v1/admin/login", "POST", { email: "real@example.com", password: INVITEE_PW });
    expect(login.json["user"].platformRole).toBe("support_readonly");
  });

  it("expired invitations are refused", async () => {
    const { invite, accept } = await fixture();
    const inv = await invite("a@example.com", "admin");
    const real = Date.now;
    Date.now = () => real() + 73 * 3600 * 1000;
    try {
      expect((await accept(inv.json["token"])).status).toBe(403);
    } finally {
      Date.now = real;
    }
  });

  it("revoked and superseded invitations are refused", async () => {
    const { p, ownerToken, invite, accept } = await fixture();
    const a = await invite("a@example.com", "admin");
    const del = await call(p, `/v1/admin/invitations/${a.json["invitation"].id}`, "DELETE", undefined, ownerToken);
    expect(del.status).toBe(200);
    expect((await accept(a.json["token"])).status).toBe(403);
    const b = await invite("b@example.com", "admin");
    const c2 = await invite("b@example.com", "admin");
    expect((await accept(b.json["token"])).status).toBe(403);
    expect((await accept(c2.json["token"])).status).toBe(201);
    const d = await invite("d@example.com", "admin");
    const re = await call(p, `/v1/admin/invitations/${d.json["invitation"].id}/resend`, "POST", {}, ownerToken);
    expect(re.status).toBe(201);
    expect((await accept(d.json["token"])).status).toBe(403);
    expect((await accept(re.json["token"])).status).toBe(201);
  });

  it("enforces role limits: no owner invites, admin cannot mint admins, readonly cannot invite", async () => {
    const { p, invite, accept } = await fixture();
    expect((await invite("o@example.com", "owner")).status).toBe(403);
    expect((await invite("o@example.com", "customer")).status).toBe(403);
    const adm = await accept((await invite("adm@example.com", "admin")).json["token"]);
    const admToken = adm.json["accessToken"] as string;
    expect((await invite("x@example.com", "admin", admToken)).status).toBe(403);
    expect((await invite("x@example.com", "owner", admToken)).status).toBe(403);
    expect((await invite("x@example.com", "support_readonly", admToken)).status).toBe(201);
    const ro = await accept((await invite("ro@example.com", "support_readonly")).json["token"]);
    expect((await invite("y@example.com", "support_readonly", ro.json["accessToken"])).status).toBe(403);
    // an admin cannot revoke an admin invitation made by the owner
    const ownerInv = await invite("z@example.com", "admin");
    const del = await call(p, `/v1/admin/invitations/${ownerInv.json["invitation"].id}`, "DELETE", undefined, admToken);
    expect(del.status).toBe(403);
  });

  it("requires an operator session to create, list or revoke", async () => {
    const { p } = await fixture();
    expect((await call(p, "/v1/admin/invitations", "POST", { email: "a@example.com", role: "admin" })).status).toBe(401);
    expect((await call(p, "/v1/admin/team", "GET")).status).toBe(401);
    expect((await call(p, "/v1/admin/invitations/x", "DELETE")).status).toBe(401);
  });

  it("refuses an email that already has an account and validates the password", async () => {
    const { invite, accept } = await fixture();
    expect((await invite("owner@vellum.dev", "admin")).status).toBe(409);
    const inv = await invite("a@example.com", "admin");
    expect((await accept(inv.json["token"], { password: "short" })).status).toBe(400);
    expect((await accept(inv.json["token"], { name: "" })).status).toBe(400);
    expect((await accept(inv.json["token"])).status).toBe(201);
  });

  it("only the owner changes roles; the owner account is immutable; suspend blocks login", async () => {
    const { p, ownerToken, invite, accept } = await fixture();
    const adm = await accept((await invite("adm@example.com", "admin")).json["token"]);
    const team = await call(p, "/v1/admin/team", "GET", undefined, ownerToken);
    const ownerId = team.json["members"].find((m: any) => m.role === "owner").id;
    const admId = adm.json["user"].id;
    expect((await call(p, `/v1/admin/team/${ownerId}`, "PATCH", { suspended: true }, ownerToken)).status).toBe(403);
    expect((await call(p, `/v1/admin/team/${admId}`, "PATCH", { role: "owner" }, ownerToken)).status).toBe(403);
    expect((await call(p, `/v1/admin/team/${ownerId}`, "PATCH", { role: "admin" }, adm.json["accessToken"])).status).toBe(403);
    expect((await call(p, `/v1/admin/team/${admId}`, "PATCH", { suspended: true }, ownerToken)).status).toBe(200);
    const login = await call(p, "/v1/admin/login", "POST", { email: "adm@example.com", password: INVITEE_PW });
    expect(login.status).toBe(403);
  });

  it("survives hostile input: injection-shaped ids, prototype keys, non-string fields, huge tokens", async () => {
    const { p, ownerToken, invite, accept } = await fixture();
    const inv = await invite("a@example.com", "admin");
    const hostile = [
      "' OR 1=1 --.x",
      `${"a".repeat(5000)}.${"b".repeat(5000)}`,
      "__proto__.constructor",
      "00000000-0000-4000-8000-000000000000.' OR '1'='1",
    ];
    for (const t of hostile) expect((await accept(t)).status).toBe(403);
    for (const t of [null, 42, {}, [], true]) {
      expect((await call(p, "/v1/admin/invitations/lookup", "POST", { token: t })).status).toBe(403);
    }
    expect((await call(p, "/v1/admin/invitations", "POST", { email: ["a@b.co"], role: "admin" }, ownerToken)).status).toBe(400);
    expect((await call(p, "/v1/admin/invitations", "POST", { email: "a@b.co", role: { toString: "admin" } }, ownerToken)).status).toBe(403);
    expect((await call(p, "/v1/admin/invitations/..%2F..%2Fteam", "DELETE", undefined, ownerToken)).status).toBe(404);
    const polluted = await p.fetch(
      new Request("http://localhost/v1/admin/invitations/accept", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: `{"token":${JSON.stringify(inv.json["token"])},"name":"P","password":${JSON.stringify(INVITEE_PW)},"__proto__":{"platformRole":"owner"},"platformRole":"owner","isPlatformSuperAdmin":true}`,
      })
    );
    // A body carrying __proto__ is refused outright, and it must not burn the invitation.
    expect(polluted.status).toBe(400);
    const clean = await accept(inv.json["token"], { platformRole: "owner", isPlatformSuperAdmin: true });
    expect(clean.status).toBe(201);
    expect(clean.json["user"].platformRole).toBe("admin");
  });

  it("rate limits repeated bad tokens", async () => {
    const { p } = await fixture();
    let limited = false;
    for (let i = 0; i < 40 && !limited; i++) {
      const r = await call(p, "/v1/admin/invitations/accept", "POST", { token: `x${i}.y`, name: "n", password: INVITEE_PW });
      limited = r.status === 429;
    }
    expect(limited).toBe(true);
  });
});
