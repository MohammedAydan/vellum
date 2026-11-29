/**
 * Operator team: invitations and member management.
 *
 * Model: the first account to sign up claims the Master Owner (`/admin/setup-owner`, closed
 * forever after). Nobody else can create an operator account. The owner (or an admin, for
 * read-only roles) invites an email with a role. The invitation is a random secret bound to that
 * one email and role in the database. Only its SHA-256 is stored. Accepting needs the secret, takes
 * name and password from the invitee and ignores any email or role the client sends.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import { VellumError } from "@vellum/core";
import { isCommonPassword, COMMON_PASSWORD_MESSAGE, createMailer } from "@vellum/auth";
import type { ControlPlaneRepository } from "@vellum/database-control";
import { getQueryPool } from "./usage.js";

export type InvitableRole = "admin" | "support_readonly";
const INVITABLE: readonly InvitableRole[] = ["admin", "support_readonly"];
const INVITE_TTL_MS = 72 * 60 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface InviteRow {
  id: string;
  email: string;
  role: InvitableRole;
  tokenHash: string;
  invitedBy: string;
  expiresAt: string;
  usedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

interface Session {
  uid: string;
  role: string;
}

export interface AdminTeamDeps {
  controlStore: ControlPlaneRepository;
  requireOperator: (c: Context, next: () => Promise<void>) => Promise<unknown>;
  requireOperatorWrite: (c: Context, next: () => Promise<void>) => Promise<unknown>;
  syncFromDb: () => Promise<void>;
  safeJson: (c: Context, payload: unknown, status?: 200 | 201) => Response;
  actor: (c: Context) => { ipAddress: string; userAgent: string };
  setPassword: (userId: string, password: string) => Promise<void>;
  issueSession: (
    c: Context,
    user: { id: string; platformRole: string },
    orgIds: string[]
  ) => Promise<Record<string, unknown>>;
  hasOperatorWithEmail: (email: string) => boolean;
}

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

function equalHex(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

function rank(role: string): number {
  return role === "owner" ? 3 : role === "admin" ? 2 : role === "support_readonly" ? 1 : 0;
}

export function registerAdminTeamRoutes(routes: Hono, d: AdminTeamDeps): void {
  const mem = new Map<string, InviteRow>();
  const mailer = createMailer();
  const pool = () => getQueryPool(d.controlStore);

  const fromRow = (r: Record<string, unknown>): InviteRow => ({
    id: String(r["id"]),
    email: String(r["email"]),
    role: r["role"] as InvitableRole,
    tokenHash: String(r["token_hash"]),
    invitedBy: String(r["invited_by"]),
    expiresAt: new Date(r["expires_at"] as string).toISOString(),
    usedAt: r["used_at"] ? new Date(r["used_at"] as string).toISOString() : null,
    revokedAt: r["revoked_at"] ? new Date(r["revoked_at"] as string).toISOString() : null,
    createdAt: new Date(r["created_at"] as string).toISOString(),
  });

  async function save(row: InviteRow): Promise<void> {
    const p = pool();
    if (!p) {
      mem.set(row.id, row);
      return;
    }
    await p.query(
      `INSERT INTO admin_invitations (id, email, role, token_hash, invited_by, expires_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [row.id, row.email, row.role, row.tokenHash, row.invitedBy, row.expiresAt, row.createdAt]
    );
  }
  async function get(id: string): Promise<InviteRow | null> {
    const p = pool();
    if (!p) return mem.get(id) ?? null;
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const res = await p.query("SELECT * FROM admin_invitations WHERE id = $1", [id]);
    return res.rows[0] ? fromRow(res.rows[0]) : null;
  }
  async function list(): Promise<InviteRow[]> {
    const p = pool();
    if (!p) return [...mem.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const res = await p.query("SELECT * FROM admin_invitations ORDER BY created_at DESC LIMIT 200");
    return res.rows.map(fromRow);
  }
  /** Atomic single-use claim: true only for the one caller that flips used_at. */
  async function consume(id: string): Promise<boolean> {
    const now = new Date().toISOString();
    const p = pool();
    if (!p) {
      const r = mem.get(id);
      if (!r || r.usedAt || r.revokedAt) return false;
      r.usedAt = now;
      return true;
    }
    const res = await p.query(
      `UPDATE admin_invitations SET used_at = $2
       WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now() RETURNING id`,
      [id, now]
    );
    return res.rows.length === 1;
  }
  async function revokeRow(id: string): Promise<void> {
    const now = new Date().toISOString();
    const p = pool();
    if (!p) {
      const r = mem.get(id);
      if (r && !r.usedAt && !r.revokedAt) r.revokedAt = now;
      return;
    }
    await p.query("UPDATE admin_invitations SET revoked_at = $2 WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL", [id, now]);
  }

  const statusOf = (r: InviteRow): "pending" | "used" | "revoked" | "expired" =>
    r.usedAt ? "used" : r.revokedAt ? "revoked" : Date.parse(r.expiresAt) <= Date.now() ? "expired" : "pending";

  const view = (r: InviteRow) => ({
    id: r.id,
    email: r.email,
    role: r.role,
    status: statusOf(r),
    expiresAt: r.expiresAt,
    createdAt: r.createdAt,
    invitedBy: r.invitedBy,
  });

  /** Resolve a presented token to a still-valid invitation. Every failure looks identical. */
  async function resolve(token: unknown): Promise<InviteRow> {
    const fail = () => new VellumError("PERMISSION_DENIED", "This invitation link is invalid or has expired", { reason: "INVALID_INVITATION" });
    if (typeof token !== "string" || token.length > 200) throw fail();
    const dot = token.indexOf(".");
    if (dot < 1) throw fail();
    const row = await get(token.slice(0, dot));
    const presented = sha256(token.slice(dot + 1));
    // Always hash and compare so an unknown id and a wrong secret take the same path.
    const ok = row ? equalHex(row.tokenHash, presented) : equalHex(presented, sha256("x"));
    if (!row || !ok || statusOf(row) !== "pending") throw fail();
    return row;
  }

  function session(c: Context): Session {
    return c.get("session") as Session;
  }

  function assertMayManage(actorRole: string, role: string): void {
    // Nobody grants a role at or above their own, except the owner granting admin.
    const allowed = actorRole === "owner" ? role === "admin" || role === "support_readonly" : actorRole === "admin" && role === "support_readonly";
    if (!allowed) {
      throw new VellumError("PERMISSION_DENIED", "Your role cannot grant this role", { reason: "ROLE_ESCALATION" });
    }
  }

  async function body(c: Context): Promise<Record<string, unknown>> {
    try {
      const v = (await c.req.json()) as unknown;
      if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      /* fall through */
    }
    throw new VellumError("INVALID_ARGUMENT", "A JSON object body is required");
  }

  function linkFor(c: Context, token: string): string {
    const origin = (c.req.header("origin") ?? "").replace(/\/$/, "");
    const base = /^https?:\/\/[^\s/]+$/.test(origin) ? origin : "";
    return `${base}/admin/accept-invite?token=${encodeURIComponent(token)}`;
  }

  async function issue(c: Context, email: string, role: InvitableRole, by: string) {
    const secret = randomBytes(32).toString("base64url");
    const id = randomUUID();
    const row: InviteRow = {
      id,
      email,
      role,
      tokenHash: sha256(secret),
      invitedBy: by,
      expiresAt: new Date(Date.now() + INVITE_TTL_MS).toISOString(),
      usedAt: null,
      revokedAt: null,
      createdAt: new Date().toISOString(),
    };
    await save(row);
    const token = `${id}.${secret}`;
    const link = linkFor(c, token);
    let emailed = false;
    try {
      emailed = (
        await mailer.sendInvitationEmail({
          to: email,
          link,
          role,
          expiresAt: row.expiresAt,
          settings: d.controlStore.getPlatformAuthSettings(),
        })
      ).delivered;
    } catch {
      emailed = false;
    }
    return { invitation: view(row), token, link, emailed };
  }

  const audit = async (c: Context, action: string, actorUserId: string, targetId: string, metadata: Record<string, unknown>) => {
    const meta = d.actor(c);
    await d.controlStore.recordAuditLog({
      action,
      targetId,
      actorType: "operator",
      actorUserId,
      metadata,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  };

  // ---- authenticated: team + invitations ----------------------------------------------------
  routes.get("/admin/team", d.requireOperator, async (c) => {
    await d.syncFromDb();
    const members = [...d.controlStore.users.values()]
      .filter((u) => rank(u.platformRole) > 0 && u.isPlatformSuperAdmin)
      .map((u) => ({ id: u.id, name: u.name, email: u.email, role: u.platformRole, suspended: u.isSuspended, createdAt: u.createdAt }));
    const s = session(c);
    const invitations = s.role === "support_readonly" ? [] : (await list()).map(view);
    return d.safeJson(c, {
      members,
      invitations,
      emailDelivery: d.controlStore.getPlatformAuthSettings().platformSmtpHost ? "smtp" : "link_only",
    });
  });

  routes.post("/admin/invitations", d.requireOperatorWrite, async (c) => {
    await d.syncFromDb();
    const s = session(c);
    const b = await body(c);
    const email = typeof b["email"] === "string" ? b["email"].trim().toLowerCase() : "";
    const role = b["role"];
    if (!EMAIL_RE.test(email) || email.length > 254) throw new VellumError("INVALID_ARGUMENT", "A valid email is required");
    if (typeof role !== "string" || !INVITABLE.includes(role as InvitableRole)) {
      throw new VellumError("PERMISSION_DENIED", "The owner role cannot be granted by invitation", { reason: "ROLE_ESCALATION" });
    }
    assertMayManage(s.role, role);
    if (d.hasOperatorWithEmail(email)) throw new VellumError("ALREADY_EXISTS", "This email already has an account");
    for (const r of await list()) {
      if (r.email === email && statusOf(r) === "pending") await revokeRow(r.id);
    }
    const out = await issue(c, email, role as InvitableRole, s.uid);
    await audit(c, "platform.invitation.created", s.uid, out.invitation.id, { email, role, emailed: out.emailed });
    return d.safeJson(c, out, 201);
  });

  routes.delete("/admin/invitations/:id", d.requireOperatorWrite, async (c) => {
    const s = session(c);
    const row = await get(c.req.param("id") ?? "");
    if (!row) throw new VellumError("NOT_FOUND", "Invitation not found");
    assertMayManage(s.role, row.role);
    await revokeRow(row.id);
    await audit(c, "platform.invitation.revoked", s.uid, row.id, { email: row.email, role: row.role });
    return d.safeJson(c, { success: true });
  });

  /** Replace a pending invitation with a fresh link (the old one stops working). */
  routes.post("/admin/invitations/:id/resend", d.requireOperatorWrite, async (c) => {
    const s = session(c);
    const row = await get(c.req.param("id") ?? "");
    if (!row) throw new VellumError("NOT_FOUND", "Invitation not found");
    assertMayManage(s.role, row.role);
    if (row.usedAt) throw new VellumError("ALREADY_EXISTS", "This invitation was already accepted");
    await revokeRow(row.id);
    const out = await issue(c, row.email, row.role, s.uid);
    await audit(c, "platform.invitation.reissued", s.uid, out.invitation.id, { email: row.email, role: row.role });
    return d.safeJson(c, out, 201);
  });

  // Role change and deactivation (owner only, never for the owner account).
  routes.patch("/admin/team/:userId", d.requireOperatorWrite, async (c) => {
    await d.syncFromDb();
    const s = session(c);
    if (s.role !== "owner") throw new VellumError("PERMISSION_DENIED", "Only the owner can change team members");
    const target = d.controlStore.users.get(c.req.param("userId") ?? "");
    if (!target || !target.isPlatformSuperAdmin || rank(target.platformRole) === 0) throw new VellumError("NOT_FOUND", "Team member not found");
    if (target.platformRole === "owner") throw new VellumError("PERMISSION_DENIED", "The owner account cannot be changed", { reason: "ROLE_ESCALATION" });
    const b = await body(c);
    const p = pool();
    if (b["role"] !== undefined) {
      if (typeof b["role"] !== "string" || !INVITABLE.includes(b["role"] as InvitableRole)) {
        throw new VellumError("PERMISSION_DENIED", "The owner role cannot be granted", { reason: "ROLE_ESCALATION" });
      }
      target.platformRole = b["role"];
      if (p) await p.query("UPDATE users SET platform_role = $2, updated_at = now() WHERE id = $1", [target.id, b["role"]]);
    }
    if (b["suspended"] !== undefined) {
      if (typeof b["suspended"] !== "boolean") throw new VellumError("INVALID_ARGUMENT", "suspended must be a boolean");
      target.isSuspended = b["suspended"];
      if (p) await p.query("UPDATE users SET is_suspended = $2, updated_at = now() WHERE id = $1", [target.id, b["suspended"]]);
    }
    // A role or status change takes effect now, not at the next token refresh.
    await d.controlStore.revokeControlRefreshSessionsForUser(target.id, "team_change", "super_admin");
    await audit(c, "platform.team.updated", s.uid, target.id, { role: target.platformRole, suspended: target.isSuspended });
    return d.safeJson(c, { success: true });
  });

  // ---- public: the invitee (token is the only credential) ------------------------------------
  routes.post("/admin/invitations/lookup", async (c) => {
    await d.syncFromDb();
    const row = await resolve((await body(c))["token"]);
    return d.safeJson(c, { email: row.email, role: row.role, expiresAt: row.expiresAt });
  });

  routes.post("/admin/invitations/accept", async (c) => {
    await d.syncFromDb();
    const b = await body(c);
    const row = await resolve(b["token"]);
    const name = typeof b["name"] === "string" ? b["name"].trim() : "";
    const password = typeof b["password"] === "string" ? b["password"] : "";
    if (!name || name.length > 120) throw new VellumError("INVALID_ARGUMENT", "A name is required");
    if (password.length < 8) throw new VellumError("INVALID_ARGUMENT", "Password must be at least 8 characters");
    if (isCommonPassword(password)) throw new VellumError("INVALID_ARGUMENT", COMMON_PASSWORD_MESSAGE);
    if (d.hasOperatorWithEmail(row.email)) throw new VellumError("ALREADY_EXISTS", "This email already has an account");
    // Single-use claim before anything is created; a concurrent second accept loses here.
    if (!(await consume(row.id))) {
      throw new VellumError("PERMISSION_DENIED", "This invitation link is invalid or has expired", { reason: "INVALID_INVITATION" });
    }
    // Email and role come from the stored invitation only. Client-sent values are ignored.
    const user = await d.controlStore.createUser({ name, email: row.email, platformRole: row.role, emailVerified: true });
    await d.controlStore.setPlatformSuperAdmin(user.id, true);
    await d.setPassword(user.id, password);
    await audit(c, "platform.invitation.accepted", user.id, row.id, { email: row.email, role: row.role });
    const created = { ...user, platformRole: row.role };
    const sess = await d.issueSession(c, created, []);
    return d.safeJson(
      c,
      { success: true, user: { id: user.id, name: user.name, email: user.email, platformRole: row.role }, ...sess },
      201
    );
  });
}
