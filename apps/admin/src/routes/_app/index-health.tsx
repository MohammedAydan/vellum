import * as React from "react";
import { createRoute } from "@tanstack/react-router";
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
import { CheckCircle2, Database, RefreshCw, Timer, XCircle } from "lucide-react";
import { toast } from "sonner";

export const Route = createRoute({
  getParentRoute: () => appRoute,
  path: "/index-health",
  component: IndexHealthPage,
});

interface Recommendation {
  id: string;
  projectId: string;
  collectionPath: string;
  recommendedFields: Array<{ path: string; dir: string }>;
  reason: string;
  hitCount: number;
  totalDurationMs: number;
  maxDurationMs: number;
  status: string;
  lastSeenAt: string;
}

interface IndexHealth {
  source: "postgres" | "memory";
  generatedAt: string;
  totals: { pending: number; applied: number; dismissed: number };
  projects: Array<{ projectId: string; pending: number; hitCount: number }>;
  recommendations: Recommendation[];
}

function compact(value: number): string {
  return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

function IndexHealthPage() {
  const { t } = useI18n();
  const [statusFilter, setStatusFilter] = React.useState<"all" | "pending" | "applied" | "dismissed">("pending");

  const healthQuery = useQuery({
    queryKey: ["admin", "index-health"],
    queryFn: () => adminFetch<IndexHealth>("/v1/admin/index-health?limit=100"),
  });

  const [isRefreshing, setIsRefreshing] = React.useState(false);
  const handleRefresh = async (): Promise<void> => {
    setIsRefreshing(true);
    await healthQuery.refetch();
    setIsRefreshing(false);
    toast.success(t("admin.indexHealth.refreshToast"));
  };

  const health = healthQuery.data;
  const rows = React.useMemo(() => {
    const all = health?.recommendations ?? [];
    return statusFilter === "all" ? all : all.filter((row) => row.status === statusFilter);
  }, [health?.recommendations, statusFilter]);

  const columns: DataTableColumn<Recommendation>[] = [
    {
      id: "collection",
      header: t("admin.indexHealth.thCollection"),
      accessor: (row) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-mono text-xs font-semibold">{row.collectionPath}</span>
          <span className="font-mono text-[10px] text-muted-foreground">{row.projectId}</span>
        </div>
      ),
    },
    {
      id: "fields",
      header: t("admin.indexHealth.thFields"),
      accessor: (row) => (
        <span className="font-mono text-[11px]">
          {row.recommendedFields.map((field) => `${field.path} ${field.dir}`).join(", ")}
        </span>
      ),
    },
    {
      id: "hits",
      header: t("admin.indexHealth.thHits"),
      mono: true,
      align: "end",
      accessor: (row) => <span title={row.hitCount.toLocaleString()}>{compact(row.hitCount)}</span>,
    },
    {
      id: "latency",
      header: t("admin.indexHealth.thLatency"),
      mono: true,
      align: "end",
      accessor: (row) => (
        <span className="text-muted-foreground">
          {Math.round(row.maxDurationMs)} / {Math.round(row.totalDurationMs)} ms
        </span>
      ),
    },
    {
      id: "status",
      header: t("admin.indexHealth.thStatus"),
      accessor: (row) => (
        <Badge
          variant="outline"
          className={
            row.status === "pending"
              ? "border-amber-500/30 bg-amber-500/5 text-[10px] text-amber-700 dark:text-amber-400"
              : row.status === "applied"
                ? "border-emerald-500/30 bg-emerald-500/5 text-[10px] text-emerald-700 dark:text-emerald-400"
                : "text-[10px] text-muted-foreground"
          }
        >
          {row.status}
        </Badge>
      ),
    },
    {
      id: "lastSeen",
      header: t("admin.indexHealth.thLastSeen"),
      accessor: (row) => (
        <span className="font-mono text-[10px] text-muted-foreground">{new Date(row.lastSeenAt).toLocaleString()}</span>
      ),
    },
  ];

  if (healthQuery.isLoading) return <LoadingState rows={4} columns={5} />;
  if (healthQuery.isError) {
    return (
      <ErrorAlert
        title={t("admin.indexHealth.title")}
        message={healthQuery.error instanceof Error ? healthQuery.error.message : t("admin.indexHealth.loadError")}
        onRetry={() => void healthQuery.refetch()}
      />
    );
  }

  const filters: Array<"pending" | "applied" | "dismissed" | "all"> = ["pending", "applied", "dismissed", "all"];

  return (
    <PageContent>
      <ConfigurablePageHeader
        title={t("admin.indexHealth.title")}
        description={t("admin.indexHealth.description")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="font-mono text-[11px]">
              {health?.source === "postgres" ? t("admin.indexHealth.sourcePostgres") : t("admin.indexHealth.sourceMemory")}
            </Badge>
            <Button variant="outline" size="sm" onClick={() => void handleRefresh()} disabled={isRefreshing} className="h-8 gap-1.5 text-xs">
              <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`} />
              {t("common.refresh")}
            </Button>
          </div>
        }
      />

      <div className="grid gap-4 md:grid-cols-3">
        <KpiMetricCard label={t("admin.indexHealth.kpiPending")} value={health?.totals.pending ?? 0} icon={<Timer className="size-4" />} subtitle={t("admin.indexHealth.kpiPendingSub")} mono />
        <KpiMetricCard label={t("admin.indexHealth.kpiApplied")} value={health?.totals.applied ?? 0} icon={<CheckCircle2 className="size-4" />} subtitle={t("admin.indexHealth.kpiAppliedSub")} mono />
        <KpiMetricCard label={t("admin.indexHealth.kpiDismissed")} value={health?.totals.dismissed ?? 0} icon={<XCircle className="size-4" />} subtitle={t("admin.indexHealth.kpiDismissedSub")} mono />
      </div>

      <Card>
        <CardHeader className="flex flex-row items-start justify-between gap-4 pb-3">
          <div className="space-y-1">
            <CardTitle className="text-base font-semibold">{t("admin.indexHealth.queueTitle")}</CardTitle>
            <CardDescription className="text-xs">{t("admin.indexHealth.queueDesc")}</CardDescription>
          </div>
          <div className="flex items-center gap-1 rounded-md border border-border p-0.5">
            {filters.map((filter) => (
              <Button
                key={filter}
                variant={statusFilter === filter ? "secondary" : "ghost"}
                size="sm"
                className="h-7 px-2 text-[11px]"
                onClick={() => setStatusFilter(filter)}
              >
                {t(`admin.indexHealth.filter.${filter}`)}
              </Button>
            ))}
          </div>
        </CardHeader>
        <CardContent>
          <DataTable
            rows={rows}
            columns={columns}
            getRowId={(row) => row.id}
            emptyState={
              <div className="flex flex-col items-center gap-2 py-10 text-center">
                <Database className="size-10 text-muted-foreground/60" aria-hidden="true" />
                <span className="text-sm font-medium">{t("admin.indexHealth.empty")}</span>
                <span className="text-xs text-muted-foreground">{t("admin.indexHealth.emptyDesc")}</span>
              </div>
            }
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">{t("admin.indexHealth.projectsTitle")}</CardTitle>
          <CardDescription className="text-xs">{t("admin.indexHealth.projectsDesc")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-1.5">
          {(health?.projects ?? []).length === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">{t("admin.indexHealth.noProjects")}</p>
          ) : (
            (health?.projects ?? []).map((project) => (
              <div key={project.projectId} className="flex items-center justify-between rounded-md border border-border/60 px-3 py-1.5">
                <span className="font-mono text-[11px]">{project.projectId}</span>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {t("admin.indexHealth.projectRow")
                    .replace("{pending}", String(project.pending))
                    .replace("{hits}", compact(project.hitCount))}
                </span>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </PageContent>
  );
}
