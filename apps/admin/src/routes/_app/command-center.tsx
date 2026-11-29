import * as React from "react";
import { createRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Route as appRoute } from "../_app.js";
import { adminFetch } from "../../lib/api.js";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ConfigurablePageHeader,
  DataTable,
  ErrorAlert,
  KpiMetricCard,
  LoadingState,
  PageContent,
  useI18n,
  type DataTableColumn,
} from "@vellum/ui";
import { Activity, Building2, Coins, Database, KeyRound, RefreshCw, Users } from "lucide-react";
import { toast } from "sonner";

export const Route = createRoute({
  getParentRoute: () => appRoute,
  path: "/command-center",
  component: CommandCenterPage,
});

interface Overview {
  status: string;
  version: string;
  tenantsCount: number;
  projectsCount: number;
  keysCount: number;
  usersCount: number;
  planes: { controlDb: string; dataDb: string };
}

interface CostSummary {
  from: string;
  to: string;
  totalUsd: string;
  totalMicros: number;
  counters: {
    requestsRead: number;
    requestsWrite: number;
    requestsOther: number;
    cpuMs: number;
    bytesOut: number;
  };
  accuracy: { level: "modeled"; reasons: string[] };
}

interface ProjectCost {
  projectId: string;
  costMicros: number;
  costUsd: string;
}

interface AuditEntry {
  id: string;
  action: string;
  timestamp: string;
}

function dayFrom(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

function compact(value: number): string {
  return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

function CommandCenterPage() {
  const { t } = useI18n();
  const to = dayFrom(0);
  const from = dayFrom(30);

  const overviewQuery = useQuery({
    queryKey: ["admin", "overview"],
    queryFn: () => adminFetch<Overview>("/v1/admin/overview"),
  });
  const summaryQuery = useQuery({
    queryKey: ["admin", "cost", "summary", from, to],
    queryFn: () => adminFetch<CostSummary>(`/v1/admin/cost/summary?from=${from}&to=${to}`),
  });
  const projectsQuery = useQuery({
    queryKey: ["admin", "cost", "projects", from, to, "top5"],
    queryFn: () => adminFetch<{ projects: ProjectCost[] }>(`/v1/admin/cost/projects?from=${from}&to=${to}&limit=5`),
  });
  const auditQuery = useQuery({
    queryKey: ["admin", "audit-logs", "recent"],
    queryFn: () => adminFetch<AuditEntry[]>("/v1/admin/audit-logs?limit=8"),
  });

  const [isRefreshing, setIsRefreshing] = React.useState(false);
  const handleRefresh = async (): Promise<void> => {
    setIsRefreshing(true);
    await Promise.all([overviewQuery.refetch(), summaryQuery.refetch(), projectsQuery.refetch(), auditQuery.refetch()]);
    setIsRefreshing(false);
    toast.success(t("admin.commandCenter.refreshToast"));
  };

  const overview = overviewQuery.data;
  const summary = summaryQuery.data;
  const requests = summary
    ? summary.counters.requestsRead + summary.counters.requestsWrite + summary.counters.requestsOther
    : 0;

  const projectColumns: DataTableColumn<ProjectCost>[] = [
    {
      id: "project",
      header: t("admin.cost.thProject"),
      accessor: (project) => (
        <span className="font-mono text-[11px]">
          {project.projectId === "00000000-0000-0000-0000-000000000000"
            ? t("admin.cost.platformScope")
            : project.projectId}
        </span>
      ),
    },
    {
      id: "cost",
      header: t("admin.cost.thCost"),
      mono: true,
      align: "end",
      accessor: (project) => <span className="font-semibold">${project.costUsd}</span>,
    },
  ];

  const planes = [
    { id: "control", label: t("admin.commandCenter.controlPlane"), state: overview?.planes.controlDb ?? "unknown" },
    { id: "data", label: t("admin.commandCenter.dataPlane"), state: overview?.planes.dataDb ?? "unknown" },
  ];

  if (overviewQuery.isLoading) return <LoadingState rows={4} columns={4} />;
  if (overviewQuery.isError) {
    return (
      <ErrorAlert
        title={t("admin.commandCenter.title")}
        message={overviewQuery.error instanceof Error ? overviewQuery.error.message : t("admin.commandCenter.loadError")}
        onRetry={() => void overviewQuery.refetch()}
      />
    );
  }

  return (
    <PageContent>
      <ConfigurablePageHeader
        title={t("admin.commandCenter.title")}
        description={t("admin.commandCenter.description")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="font-mono text-[11px]">
              {t("admin.commandCenter.version").replace("{version}", overview?.version ?? "—")}
            </Badge>
            <Badge
              variant="outline"
              className={
                overview?.status === "healthy"
                  ? "border-emerald-500/30 bg-emerald-500/5 text-[11px] text-emerald-700 dark:text-emerald-400"
                  : "border-amber-500/30 bg-amber-500/5 text-[11px] text-amber-700 dark:text-amber-400"
              }
            >
              {overview?.status ?? "unknown"}
            </Badge>
            <Button variant="outline" size="sm" onClick={() => void handleRefresh()} disabled={isRefreshing} className="h-8 gap-1.5 text-xs">
              <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`} />
              {t("common.refresh")}
            </Button>
          </div>
        }
      />

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-5">
        <KpiMetricCard label={t("admin.commandCenter.kpiTenants")} value={overview?.tenantsCount ?? 0} icon={<Building2 className="size-4" />} subtitle={t("admin.commandCenter.kpiTenantsSub")} mono />
        <KpiMetricCard label={t("admin.commandCenter.kpiProjects")} value={overview?.projectsCount ?? 0} icon={<Database className="size-4" />} subtitle={t("admin.commandCenter.kpiProjectsSub")} mono />
        <KpiMetricCard label={t("admin.commandCenter.kpiUsers")} value={overview?.usersCount ?? 0} icon={<Users className="size-4" />} subtitle={t("admin.commandCenter.kpiUsersSub")} mono />
        <KpiMetricCard label={t("admin.commandCenter.kpiKeys")} value={overview?.keysCount ?? 0} icon={<KeyRound className="size-4" />} subtitle={t("admin.commandCenter.kpiKeysSub")} mono />
        <KpiMetricCard
          label={t("admin.commandCenter.kpiCost")}
          value={`$${summary?.totalUsd ?? "0.00"}`}
          icon={<Coins className="size-4" />}
          subtitle={t("admin.commandCenter.kpiCostSub").replace("{requests}", compact(requests))}
          mono
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold">{t("admin.commandCenter.topProjectsTitle")}</CardTitle>
            <CardDescription className="text-xs">{t("admin.commandCenter.topProjectsDesc")}</CardDescription>
          </CardHeader>
          <CardContent>
            <DataTable
              rows={projectsQuery.data?.projects ?? []}
              columns={projectColumns}
              getRowId={(project) => project.projectId}
              emptyState={
                <div className="flex flex-col items-center gap-2 py-8 text-center">
                  <Coins className="size-9 text-muted-foreground/60" aria-hidden="true" />
                  <span className="text-sm font-medium">{t("admin.cost.noProjects")}</span>
                </div>
              }
            />
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold">{t("admin.commandCenter.planesTitle")}</CardTitle>
            <CardDescription className="text-xs">{t("admin.commandCenter.planesDesc")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {planes.map((plane) => (
              <div key={plane.id} className="flex items-center justify-between rounded-md border border-border px-3 py-2">
                <span className="text-xs font-medium">{plane.label}</span>
                <Badge
                  variant="outline"
                  className={
                    plane.state === "connected"
                      ? "border-emerald-500/30 bg-emerald-500/5 text-[10px] text-emerald-700 dark:text-emerald-400"
                      : "text-[10px] text-muted-foreground"
                  }
                >
                  {plane.state}
                </Badge>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold">{t("admin.commandCenter.activityTitle")}</CardTitle>
            <CardDescription className="text-xs">{t("admin.commandCenter.activityDesc")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-1.5">
            {(auditQuery.data ?? []).length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">{t("admin.commandCenter.noActivity")}</p>
            ) : (
              (auditQuery.data ?? []).map((entry) => (
                <div key={entry.id} className="flex items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-1.5">
                  <span className="truncate font-mono text-[11px]">{entry.action}</span>
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                    {new Date(entry.timestamp).toLocaleString()}
                  </span>
                </div>
              ))
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold">{t("admin.commandCenter.jumpTitle")}</CardTitle>
            <CardDescription className="text-xs">{t("admin.commandCenter.jumpDesc")}</CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-2 gap-2">
            {[
              { to: "/cost", label: t("admin.cost.navLabel") },
              { to: "/metering", label: t("admin.metering.navLabel") },
              { to: "/tenants", label: t("admin.nav.tenantDirectory") },
              { to: "/audit", label: t("admin.nav.auditExplorer") },
              { to: "/metrics", label: t("admin.nav.operationalMetrics") },
              { to: "/security", label: t("admin.security.navLabel") },
            ].map((item) => (
              <Link
                key={item.to}
                to={item.to as "/cost"}
                className="flex items-center justify-between rounded-md border border-border px-3 py-2 text-xs font-medium transition-colors hover:bg-accent"
              >
                <span>{item.label}</span>
                <Activity className="size-3.5 text-muted-foreground" aria-hidden="true" />
              </Link>
            ))}
          </CardContent>
        </Card>
      </div>

      <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
        {(summary?.accuracy.reasons ?? [])[0] ?? t("admin.cost.accuracyDesc")}
      </p>
    </PageContent>
  );
}
