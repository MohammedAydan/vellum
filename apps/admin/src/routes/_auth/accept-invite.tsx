import * as React from "react";
import { createRoute, useNavigate } from "@tanstack/react-router";
import { Route as authRoute } from "../_auth.js";
import { useAdminAuth } from "../../providers/auth-provider.js";
import { adminFetch } from "../../lib/api.js";
import {
  Card,
  CardHeader,
  CardDescription,
  CardContent,
  CardFooter,
  Button,
  Input,
  Label,
  Badge,
  Alert,
  AlertDescription,
  useI18n,
} from "@vellum/ui";
import { toast } from "sonner";

export const Route = createRoute({
  getParentRoute: () => authRoute,
  path: "/accept-invite",
  validateSearch: (search: Record<string, unknown>): { token: string } => ({
    token: typeof search["token"] === "string" ? search["token"] : "",
  }),
  component: AcceptInvitePage,
});

interface Lookup {
  email: string;
  role: string;
}
interface AcceptResponse {
  user: { id: string; name: string; email: string; platformRole: "owner" | "admin" | "support_readonly" };
  token?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt: string;
}

function AcceptInvitePage() {
  const { token } = Route.useSearch();
  const navigate = useNavigate();
  const { login } = useAdminAuth();
  const { t } = useI18n();
  const [info, setInfo] = React.useState<Lookup | null>(null);
  const [state, setState] = React.useState<"loading" | "ok" | "invalid">("loading");
  const [name, setName] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    let live = true;
    if (!token) {
      setState("invalid");
      return;
    }
    adminFetch<Lookup>("/v1/admin/invitations/lookup", { method: "POST", body: JSON.stringify({ token }) })
      .then((r) => {
        if (live) {
          setInfo(r);
          setState("ok");
        }
      })
      .catch(() => live && setState("invalid"));
    return () => {
      live = false;
    };
  }, [token]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await adminFetch<AcceptResponse>("/v1/admin/invitations/accept", {
        method: "POST",
        body: JSON.stringify({ token, name: name.trim(), password }),
      });
      login({
        user: res.user,
        token: res.accessToken ?? res.token ?? "",
        refreshToken: res.refreshToken ?? res.accessToken ?? "",
        expiresAt: res.expiresAt,
      });
      toast.success(t("admin.invite.welcome"));
      await navigate({ to: "/" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("admin.invite.failed"));
    } finally {
      setBusy(false);
    }
  };

  if (state === "loading") {
    return (
      <Card className="auth-card p-8 text-center">
        <p className="text-xs text-muted-foreground font-mono">{t("admin.login.verifying")}</p>
      </Card>
    );
  }
  if (state === "invalid" || !info) {
    return (
      <Card className="auth-card">
        <CardHeader className="auth-form-heading">
          <h1 className="auth-form-title">{t("admin.invite.invalidTitle")}</h1>
          <CardDescription>{t("admin.invite.invalidDesc")}</CardDescription>
        </CardHeader>
      </Card>
    );
  }
  return (
    <Card className="auth-card">
      <CardHeader className="auth-form-heading">
        <h1 className="auth-form-title">{t("admin.invite.title")}</h1>
        <CardDescription>{t("admin.invite.desc")}</CardDescription>
        <Badge variant="outline" className="auth-context-badge">{t(`admin.team.role.${info.role}`)}</Badge>
      </CardHeader>
      <form onSubmit={submit}>
        <CardContent className="space-y-4">
          <Alert>
            <AlertDescription className="text-xs">
              {t("admin.invite.forEmail")} <strong dir="ltr">{info.email}</strong>
            </AlertDescription>
          </Alert>
          <div className="space-y-1.5">
            <Label htmlFor="inviteName" className="text-xs font-medium">{t("admin.invite.name")}</Label>
            <Input id="inviteName" autoComplete="name" required value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="invitePassword" className="text-xs font-medium">{t("admin.invite.password")}</Label>
            <Input
              id="invitePassword"
              type="password"
              autoComplete="new-password"
              required
              minLength={8}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
        </CardContent>
        <CardFooter className="auth-form-footer">
          <Button type="submit" className="auth-submit" disabled={busy}>
            {busy ? t("admin.invite.joining") : t("admin.invite.join")}
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}
