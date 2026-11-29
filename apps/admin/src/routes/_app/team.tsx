import * as React from "react";
import { createRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Route as appRoute } from "../_app.js";
import { adminFetch } from "../../lib/api.js";
import { useAdminAuth } from "../../providers/auth-provider.js";
import {
  ConfigurablePageHeader,
  PageContent,
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  Button,
  Input,
  Label,
  Badge,
  Alert,
  AlertDescription,
  ErrorAlert,
  LoadingState,
  useI18n,
} from "@vellum/ui";
import { Copy, UserPlus } from "lucide-react";
import { toast } from "sonner";

export const Route = createRoute({
  getParentRoute: () => appRoute,
  path: "/team",
  component: TeamPage,
});

interface Member {
  id: string;
  name: string;
  email: string;
  role: "owner" | "admin" | "support_readonly";
  suspended: boolean;
}
interface Invitation {
  id: string;
  email: string;
  role: "admin" | "support_readonly";
  status: "pending" | "used" | "revoked" | "expired";
  expiresAt: string;
}
interface TeamResponse {
  members: Member[];
  invitations: Invitation[];
  emailDelivery: "smtp" | "link_only";
}
interface InviteResult {
  invitation: Invitation;
  token: string;
  link: string;
  emailed: boolean;
}

function roleLabel(t: (k: string) => string, role: string): string {
  return t(`admin.team.role.${role}`);
}

function TeamPage() {
  const { t } = useI18n();
  const { session } = useAdminAuth();
  const myRole = session?.user.platformRole;
  const canInvite = myRole === "owner" || myRole === "admin";
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({
    queryKey: ["admin-team"],
    queryFn: () => adminFetch<TeamResponse>("/v1/admin/team"),
  });

  const [email, setEmail] = React.useState("");
  const [role, setRole] = React.useState<"admin" | "support_readonly">("support_readonly");
  const [busy, setBusy] = React.useState(false);
  const [issued, setIssued] = React.useState<InviteResult | null>(null);

  const refresh = () => qc.invalidateQueries({ queryKey: ["admin-team"] });
  const linkOf = (r: InviteResult) => (r.link.startsWith("http") ? r.link : `${window.location.origin}${r.link}`);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t("admin.team.copied"));
    } catch {
      toast.error(t("admin.team.copyFailed"));
    }
  };

  const invite = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await adminFetch<InviteResult>("/v1/admin/invitations", {
        method: "POST",
        body: JSON.stringify({ email: email.trim(), role }),
      });
      setIssued(res);
      setEmail("");
      void refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("admin.team.inviteFailed"));
    } finally {
      setBusy(false);
    }
  };

  const act = async (path: string, init: RequestInit, show?: boolean) => {
    try {
      const res = await adminFetch<InviteResult | { success: boolean }>(path, init);
      if (show) setIssued(res as InviteResult);
      void refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("admin.team.actionFailed"));
    }
  };

  if (isLoading) return <LoadingState />;
  if (error || !data) return <ErrorAlert message={error instanceof Error ? error.message : t("admin.team.loadFailed")} />;

  const pending = data.invitations.filter((i) => i.status === "pending");
  const roleOptions: Array<"admin" | "support_readonly"> = myRole === "owner" ? ["support_readonly", "admin"] : ["support_readonly"];

  return (
    <PageContent>
      <ConfigurablePageHeader title={t("admin.team.title")} description={t("admin.team.description")} />

      {canInvite && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <UserPlus className="size-4" />
              {t("admin.team.inviteTitle")}
            </CardTitle>
            <CardDescription>{t("admin.team.inviteDesc")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Alert>
              <AlertDescription className="text-xs">{t("admin.team.closedNotice")}</AlertDescription>
            </Alert>
            {data.emailDelivery === "link_only" && (
              <Alert>
                <AlertDescription className="text-xs">{t("admin.team.linkOnlyNotice")}</AlertDescription>
              </Alert>
            )}
            <form onSubmit={invite} className="flex flex-wrap items-end gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="inviteEmail" className="text-xs">{t("admin.team.email")}</Label>
                <Input
                  id="inviteEmail"
                  dir="ltr"
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@example.com"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="inviteRole" className="text-xs">{t("admin.team.roleLabel")}</Label>
                <select
                  id="inviteRole"
                  className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                  value={role}
                  onChange={(e) => setRole(e.target.value as "admin" | "support_readonly")}
                >
                  {roleOptions.map((r) => (
                    <option key={r} value={r}>{roleLabel(t, r)}</option>
                  ))}
                </select>
              </div>
              <Button type="submit" disabled={busy}>{busy ? t("admin.team.sending") : t("admin.team.createInvite")}</Button>
            </form>

            {issued && (
              <Alert className="border-emerald-500/30 bg-emerald-500/5">
                <AlertDescription className="space-y-2 text-xs">
                  <p>
                    {issued.emailed
                      ? t("admin.team.emailed", { email: issued.invitation.email })
                      : t("admin.team.notEmailed", { email: issued.invitation.email })}
                  </p>
                  <div className="flex items-center gap-2">
                    <Input readOnly dir="ltr" aria-label={t("admin.team.linkLabel")} value={linkOf(issued)} className="font-mono text-[11px]" />
                    <Button type="button" variant="outline" size="sm" onClick={() => void copy(linkOf(issued))}>
                      <Copy className="size-3.5 me-1" />
                      {t("admin.team.copy")}
                    </Button>
                  </div>
                  <p className="text-muted-foreground">{t("admin.team.linkOnce")}</p>
                </AlertDescription>
              </Alert>
            )}
          </CardContent>
        </Card>
      )}

      {canInvite && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t("admin.team.pending")}</CardTitle>
          </CardHeader>
          <CardContent>
            {pending.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("admin.team.noPending")}</p>
            ) : (
              <ul className="divide-y">
                {pending.map((i) => (
                  <li key={i.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                    <span className="flex items-center gap-2">
                      <span dir="ltr">{i.email}</span>
                      <Badge variant="outline">{roleLabel(t, i.role)}</Badge>
                      <span className="text-xs text-muted-foreground">{new Date(i.expiresAt).toLocaleString()}</span>
                    </span>
                    <span className="flex gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void act(`/v1/admin/invitations/${i.id}/resend`, { method: "POST", body: "{}" }, true)}
                      >
                        {t("admin.team.newLink")}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void act(`/v1/admin/invitations/${i.id}`, { method: "DELETE" })}
                      >
                        {t("admin.team.revoke")}
                      </Button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t("admin.team.members")}</CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="divide-y">
            {data.members.map((m) => (
              <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span className="flex items-center gap-2">
                  <span>{m.name}</span>
                  <span dir="ltr" className="text-muted-foreground">{m.email}</span>
                  <Badge variant="outline">{roleLabel(t, m.role)}</Badge>
                  {m.suspended && <Badge variant="destructive">{t("admin.team.suspended")}</Badge>}
                </span>
                {myRole === "owner" && m.role !== "owner" && (
                  <span className="flex gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void act(`/v1/admin/team/${m.id}`, {
                          method: "PATCH",
                          body: JSON.stringify({ role: m.role === "admin" ? "support_readonly" : "admin" }),
                        })
                      }
                    >
                      {m.role === "admin" ? t("admin.team.makeReadonly") : t("admin.team.makeAdmin")}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void act(`/v1/admin/team/${m.id}`, { method: "PATCH", body: JSON.stringify({ suspended: !m.suspended }) })
                      }
                    >
                      {m.suspended ? t("admin.team.reactivate") : t("admin.team.suspend")}
                    </Button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
    </PageContent>
  );
}
