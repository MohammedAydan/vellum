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
import { Cpu, Gauge, Network, RefreshCw, Zap } from "lucide-react";
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { toast } from "sonner";

export const Route = createRoute({
  getParentRoute: () => appRoute,
  path: "/metering",
  component: MeteringDrilldownPage,
});

interface Counters {
  requestsRead: number;
  requestsWrite: number;
  requestsOther: number;
  cpuMs: number;
  bytesIn: number;
  bytesOut: number;
  realtimeFrames: number;
}

interface UsagePoint {
  bucket: string;
  projectId: string;
  counters: Counters;
}

interface UsageResponse {
  from: string;
  to: string;
  granularity: string;
  source: "postgres" | "memory";
  totals: Counters;
  series: UsagePoint[];
  note: string | null;
}

interface ProjectCost {
  projectId: string;
  costMicros: number;
}

const RANGES = [7, 30, 90] as const;
type RangeDays = (typeof RANGES)[number];

function dayFrom(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

function compact(value: number): string {
  return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

/** Bytes read better in GB once past a gigabyte. */
function egressLabel(gb: number): string {
  return gb >= 1 ? `${gb.toFixed(2)} GB` : `${(gb * 1000).toFixed(2)} MB`;
}

function requestsOf(counters: Counters): number {
  return counters.requestsRead + counters.requestsWrite + counters.requestsOther;
}

interface DailyRow {
  bucket: string;
  requests: number;
  cpuHours: number;
  egressGb: number;
  realtimeFrames: number;
}

function MeteringDrilldownPage() {
  const { t } = useI18n();
  const [rangeDays, setRangeDays] = React.useState<RangeDays>(30);
  const [projectId, setProjectId] = React.useState("");
  const to = dayFrom(0);
  const from = dayFrom(rangeDays);

  const projectsQuery = useQuery({
    queryKey: ["admin", "cost", "projects", "selector"],
    queryFn: () => adminFetch<{ projects: ProjectCost[] }>("/v1/admin/cost/projects?limit=50"),
  });

  const usageQuery = useQuery({
    queryKey: ["admin", "cost", "usage", from, to, projectId],
    queryFn: () =>
      adminFetch<UsageResponse>(
        `/v1/admin/cost/usage?from=${from}&to=${to}${projectId === "" ? "" : `&projectId=${projectId}`}`
      ),
  });

  const usage = usageQuery.data;

  const [isRefreshing, setIsRefreshing] = React.useState(false);
  const handleRefresh = async (): Promise<void> => {
    setIsRefreshing(true);
    await usageQuery.refetch();
    setIsRefreshing(false);
    toast.success(t("admin.metering.refreshToast"));
  };

  // Daily buckets, folded per day: the API may return one row per project.
  const daily: DailyRow[] = React.useMemo(() => {
    const byBucket = new Map<string, DailyRow>();
    for (const point of usage?.series ?? []) {
      const row = byBucket.get(point.bucket) ?? {
        bucket: point.bucket,
        requests: 0,
        cpuHours: 0,
        egressGb: 0,
        realtimeFrames: 0,
      };
      row.requests += requestsOf(point.counters);
      row.cpuHours += point.counters.cpuMs / 3_600_000;
      row.egressGb += point.counters.bytesOut / 1_000_000_000;
      row.realtimeFrames += point.counters.realtimeFrames;
      byBucket.set(point.bucket, row);
    }
    return Array.from(byBucket.values()).sort((a, b) => a.bucket.localeCompare(b.bucket));
  }, [usage?.series]);

  const chartData = daily.map((row) => ({
    bucket: row.bucket.slice(5),
    requests: row.requests,
    egressMb: Number((row.egressGb * 1000).toFixed(2)),
  }));

  const totals = usage?.totals;

  const columns: DataTableColumn<DailyRow>[] = [
    {
      id: "bucket",
      header: t("admin.metering.thDay"),
      accessor: (row) => <span className="font-mono text-xs">{row.bucket}</span>,
    },
    {
      id: "requests",
      header: t("admin.metering.thRequests"),
      mono: true,
      align: "end",
      accessor: (row) => <span title={row.requests.toLocaleString()}>{compact(row.requests)}</span>,
    },
    {
      id: "cpu",
      header: t("admin.metering.thCpu"),
      mono: true,
      align: "end",
      accessor: (row) => row.cpuHours.toFixed(3),
    },
    {
      id: "egress",
      header: t("admin.metering.thEgress"),
      mono: true,
      align: "end",
      accessor: (row) => egressLabel(row.egressGb),
    },
    {
      id: "realtime",
      header: t("admin.metering.thRealtime"),
      mono: true,
      align: "end",
      accessor: (row) => compact(row.realtimeFrames),
    },
  ];

  if (usageQuery.isLoading) return <LoadingState rows={4} columns={5} />;
  if (usageQuery.isError) {
    return (
      <ErrorAlert
        title={t("admin.metering.title")}
        message={usageQuery.error instanceof Error ? usageQuery.error.message : t("admin.metering.loadError")}
        onRetry={() => void usageQuery.refetch()}
      />
    );
  }

  return (
    <PageContent>
      <ConfigurablePageHeader
        title={t("admin.metering.title")}
        description={t("admin.metering.description")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="font-mono text-[11px]">
              {usage?.source === "postgres" ? t("admin.metering.sourceDurable") : t("admin.metering.sourceLive")}
            </Badge>
            <div className="flex items-center gap-1 rounded-md border border-border p-0.5">
              {RANGES.map((days) => (
                <Button
                  key={days}
                  variant={rangeDays === days ? "secondary" : "ghost"}
                  size="sm"
                  className="h-7 px-2 text-[11px]"
                  onClick={() => setRangeDays(days)}
                >
                  {t("admin.cost.rangeDays").replace("{days}", String(days))}
                </Button>
              ))}
            </div>
            <Button variant="outline" size="sm" onClick={() => void handleRefresh()} disabled={isRefreshing} className="h-8 gap-1.5 text-xs">
              <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`} />
              {t("common.refresh")}
            </Button>
          </div>
        }
      />

      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs font-medium text-muted-foreground" htmlFor="metering-project">
          {t("admin.metering.projectLabel")}
        </label>
        <select
          id="metering-project"
          value={projectId}
          onChange={(event) => setProjectId(event.target.value)}
          className="h-8 rounded-md border border-border bg-background px-2 font-mono text-[11px]"
        >
          <option value="">{t("admin.metering.allProjects")}</option>
          {(projectsQuery.data?.projects ?? []).map((project) => (
            <option key={project.projectId} value={project.projectId}>
              {project.projectId === "00000000-0000-0000-0000-000000000000"
                ? t("admin.cost.platformScope")
                : project.projectId}
            </option>
          ))}
        </select>
      </div>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <KpiMetricCard label={t("admin.metering.kpiRequests")} value={compact(totals ? requestsOf(totals) : 0)} icon={<Gauge className="size-4" />} subtitle={t("admin.metering.kpiRequestsSub")} mono />
        <KpiMetricCard label={t("admin.metering.kpiCpu")} value={((totals?.cpuMs ?? 0) / 3_600_000).toFixed(2)} icon={<Cpu className="size-4" />} subtitle={t("admin.metering.kpiCpuSub")} mono />
        <KpiMetricCard label={t("admin.metering.kpiEgress")} value={`${((totals?.bytesOut ?? 0) / 1_000_000_000).toFixed(2)} GB`} icon={<Network className="size-4" />} subtitle={t("admin.metering.kpiEgressSub")} mono />
        <KpiMetricCard label={t("admin.metering.kpiRealtime")} value={compact(totals?.realtimeFrames ?? 0)} icon={<Zap className="size-4" />} subtitle={t("admin.metering.kpiRealtimeSub")} mono />
      </div>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">{t("admin.metering.chartTitle")}</CardTitle>
          <CardDescription className="text-xs">{t("admin.metering.chartDesc")}</CardDescription>
        </CardHeader>
        <CardContent className="h-64">
          {chartData.length === 0 ? (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
              {usage?.note ?? t("admin.metering.noSeries")}
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={chartData} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                <XAxis dataKey="bucket" tick={{ fontSize: 10 }} />
                <YAxis yAxisId="left" tick={{ fontSize: 10 }} width={48} />
                <YAxis yAxisId="right" orientation="right" tick={{ fontSize: 10 }} width={48} />
                <Tooltip contentStyle={{ fontSize: 11 }} />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Line yAxisId="left" type="monotone" dataKey="requests" name={t("admin.metering.thRequests")} stroke="currentColor" className="text-foreground" dot={false} strokeWidth={1.5} />
                <Line yAxisId="right" type="monotone" dataKey="egressMb" name={t("admin.metering.legendEgress")} stroke="#d97706" dot={false} strokeWidth={1.5} />
              </LineChart>
            </ResponsiveContainer>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">{t("admin.metering.tableTitle")}</CardTitle>
          <CardDescription className="text-xs">{t("admin.metering.tableDesc")}</CardDescription>
        </CardHeader>
        <CardContent>
          <DataTable
            rows={daily}
            columns={columns}
            getRowId={(row) => row.bucket}
            emptyState={
              <div className="flex flex-col items-center gap-2 py-10 text-center">
                <Gauge className="size-10 text-muted-foreground/60" aria-hidden="true" />
                <span className="text-sm font-medium">{t("admin.metering.noSeries")}</span>
                <span className="text-xs text-muted-foreground">{t("admin.metering.noSeriesDesc")}</span>
              </div>
            }
          />
        </CardContent>
      </Card>
    </PageContent>
  );
}
