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
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  useI18n,
  type DataTableColumn,
} from "@vellum/ui";
import { Coins, Cpu, Database, Gauge, Network, RefreshCw } from "lucide-react";
import { toast } from "sonner";

export const Route = createRoute({
  getParentRoute: () => appRoute,
  path: "/cost",
  component: CostMarginPage,
});

type Basis = "meter" | "estimate";

interface CostLine {
  provider: string;
  sku: string;
  unit: string;
  quantity: number;
  billableQuantity: number;
  unitSize: number;
  priceMicros: number;
  costMicros: number;
  basis: Basis;
}

interface CostSummary {
  from: string;
  to: string;
  generatedAt: string;
  source: "postgres" | "memory";
  counters: {
    requestsRead: number;
    requestsWrite: number;
    requestsOther: number;
    cpuMs: number;
    bytesIn: number;
    bytesOut: number;
    realtimeFrames: number;
  };
  lines: CostLine[];
  totalMicros: number;
  totalUsd: string;
  unpricedSkus: string[];
  accuracy: { level: "modeled"; reasons: string[] };
}

interface ProjectCost {
  projectId: string;
  meteredMicros: number;
  allocatedFixedMicros: number;
  costMicros: number;
  costUsd: string;
}

interface ProjectCosts {
  from: string;
  to: string;
  source: "postgres" | "memory";
  fixedMicros: number;
  fixedUsd: string;
  allocateFixed: boolean;
  projects: ProjectCost[];
}

interface PriceEntry {
  provider: string;
  sku: string;
  unit: string;
  unitSize: number;
  priceMicros: number;
  includedUnits: number;
  sourceUrl?: string | null;
}

interface PriceBook {
  at: string;
  source: "postgres" | "memory";
  entries: PriceEntry[];
}

const RANGES = [7, 30, 90] as const;
type RangeDays = (typeof RANGES)[number];

/** Micro-USD to a two-decimal dollar string, for line-level amounts. */
function usd(micros: number): string {
  const value = Number.isFinite(micros) ? Math.max(0, Math.trunc(micros)) : 0;
  return (value / 1_000_000).toFixed(2);
}

/** Rates need more precision than whole cents: $0.045 must not read as $0.04. */
function usdRate(micros: number): string {
  const value = Number.isFinite(micros) ? Math.max(0, Math.trunc(micros)) : 0;
  const text = (value / 1_000_000).toFixed(4).replace(/0+$/, "").replace(/\.$/, ".00");
  return text.includes(".") && text.split(".")[1]!.length === 1 ? `${text}0` : text;
}

/** Raw unit counts read better compacted; the exact value stays in the title. */
function compact(value: number): string {
  return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

function dayFrom(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

function CostMarginPage() {
  const { t } = useI18n();
  const [rangeDays, setRangeDays] = React.useState<RangeDays>(30);
  const [allocateFixed, setAllocateFixed] = React.useState(false);
  const to = dayFrom(0);
  const from = dayFrom(rangeDays);

  const summaryQuery = useQuery({
    queryKey: ["admin", "cost", "summary", from, to],
    queryFn: () => adminFetch<CostSummary>(`/v1/admin/cost/summary?from=${from}&to=${to}`),
  });

  const projectsQuery = useQuery({
    queryKey: ["admin", "cost", "projects", from, to, allocateFixed],
    queryFn: () =>
      adminFetch<ProjectCosts>(
        `/v1/admin/cost/projects?from=${from}&to=${to}&limit=50${allocateFixed ? "&allocateFixed=1" : ""}`
      ),
  });

  const priceBookQuery = useQuery({
    queryKey: ["admin", "cost", "price-book", to],
    queryFn: () => adminFetch<PriceBook>(`/v1/admin/cost/price-book?at=${to}`),
  });

  const summary = summaryQuery.data;
  const projects = projectsQuery.data;
  const priceBook = priceBookQuery.data;

  const [isRefreshing, setIsRefreshing] = React.useState(false);
  const handleRefresh = async (): Promise<void> => {
    setIsRefreshing(true);
    await Promise.all([summaryQuery.refetch(), projectsQuery.refetch(), priceBookQuery.refetch()]);
    setIsRefreshing(false);
    toast.success(t("admin.cost.refreshToast"));
  };

  const requests = summary
    ? summary.counters.requestsRead + summary.counters.requestsWrite + summary.counters.requestsOther
    : 0;
  const cpuHours = summary ? summary.counters.cpuMs / 3_600_000 : 0;
  const egressGb = summary ? summary.counters.bytesOut / 1_000_000_000 : 0;

  const lineColumns: DataTableColumn<CostLine>[] = [
    {
      id: "sku",
      header: t("admin.cost.thSku"),
      accessor: (line) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-mono text-xs font-semibold">{line.sku}</span>
          <span className="font-mono text-[10px] text-muted-foreground">{line.provider}</span>
        </div>
      ),
    },
    {
      id: "quantity",
      header: t("admin.cost.thQuantity"),
      mono: true,
      align: "end",
      accessor: (line) => <span title={line.quantity.toLocaleString()}>{compact(line.quantity)}</span>,
    },
    {
      id: "billable",
      header: t("admin.cost.thBillable"),
      mono: true,
      align: "end",
      accessor: (line) => <span title={line.billableQuantity.toLocaleString()}>{compact(line.billableQuantity)}</span>,
    },
    {
      id: "rate",
      header: t("admin.cost.thRate"),
      mono: true,
      align: "end",
      accessor: (line) => (
        <span className="text-muted-foreground">
          ${usdRate(line.priceMicros)} / {compact(line.unitSize)} {line.unit}
        </span>
      ),
    },
    {
      id: "cost",
      header: t("admin.cost.thCost"),
      mono: true,
      align: "end",
      accessor: (line) => <span className="font-semibold">${usd(line.costMicros)}</span>,
    },
    {
      id: "basis",
      header: t("admin.cost.thBasis"),
      accessor: (line) => (
        <Badge
          variant="outline"
          className={
            line.basis === "meter"
              ? "border-emerald-500/30 bg-emerald-500/5 text-[10px] text-emerald-700 dark:text-emerald-400"
              : "border-amber-500/30 bg-amber-500/5 text-[10px] text-amber-700 dark:text-amber-400"
          }
        >
          {line.basis === "meter" ? t("admin.cost.basisMeter") : t("admin.cost.basisEstimate")}
        </Badge>
      ),
    },
  ];

  const projectColumns: DataTableColumn<ProjectCost>[] = [
    {
      id: "project",
      header: t("admin.cost.thProject"),
      accessor: (project) => (
        <span className="font-mono text-xs">{project.projectId === "00000000-0000-0000-0000-000000000000" ? t("admin.cost.platformScope") : project.projectId}</span>
      ),
    },
    {
      id: "metered",
      header: t("admin.cost.thMetered"),
      mono: true,
      align: "end",
      accessor: (project) => `$${usd(project.meteredMicros)}`,
    },
    {
      id: "fixed",
      header: t("admin.cost.thFixedShare"),
      mono: true,
      align: "end",
      accessor: (project) =>
        allocateFixed ? <span className="text-muted-foreground">${usd(project.allocatedFixedMicros)}</span> : <span className="text-muted-foreground">—</span>,
    },
    {
      id: "total",
      header: t("admin.cost.thTotal"),
      mono: true,
      align: "end",
      accessor: (project) => <span className="font-semibold">{project.costUsd.startsWith("$") ? project.costUsd : `$${project.costUsd}`}</span>,
    },
  ];

  const rateColumns: DataTableColumn<PriceEntry>[] = [
    {
      id: "sku",
      header: t("admin.cost.thSku"),
      accessor: (entry) => <span className="font-mono text-xs font-semibold">{entry.sku}</span>,
    },
    {
      id: "unit",
      header: t("admin.cost.thUnit"),
      accessor: (entry) => (
        <span className="font-mono text-[11px] text-muted-foreground">
          {compact(entry.unitSize)} {entry.unit}
        </span>
      ),
    },
    {
      id: "price",
      header: t("admin.cost.thRate"),
      mono: true,
      align: "end",
      accessor: (entry) => `$${usdRate(entry.priceMicros)}`,
    },
    {
      id: "included",
      header: t("admin.cost.thIncluded"),
      mono: true,
      align: "end",
      accessor: (entry) => (entry.includedUnits > 0 ? compact(entry.includedUnits) : "—"),
    },
    {
      id: "source",
      header: t("admin.cost.thSource"),
      accessor: (entry) => (
        <span className="font-mono text-[10px] text-muted-foreground">{entry.sourceUrl ?? "—"}</span>
      ),
    },
  ];

  if (summaryQuery.isLoading) return <LoadingState rows={4} columns={4} />;
  if (summaryQuery.isError) {
    return (
      <ErrorAlert
        title={t("admin.cost.title")}
        message={summaryQuery.error instanceof Error ? summaryQuery.error.message : t("admin.cost.loadError")}
        onRetry={() => void summaryQuery.refetch()}
      />
    );
  }

  return (
    <PageContent>
      <ConfigurablePageHeader
        title={t("admin.cost.title")}
        description={t("admin.cost.description")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant="outline"
              className="border-amber-500/30 bg-amber-500/5 font-mono text-[11px] text-amber-700 dark:text-amber-400"
            >
              {t("admin.cost.modeledBadge")}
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

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-5">
        <KpiMetricCard
          label={t("admin.cost.kpiTotal")}
          value={`$${summary?.totalUsd ?? "0.00"}`}
          icon={<Coins className="size-4" />}
          subtitle={t("admin.cost.kpiTotalSub").replace("{from}", summary?.from ?? from).replace("{to}", summary?.to ?? to)}
          mono
        />
        <KpiMetricCard
          label={t("admin.cost.kpiRequests")}
          value={compact(requests)}
          icon={<Gauge className="size-4" />}
          subtitle={t("admin.cost.kpiRequestsSub")}
          mono
        />
        <KpiMetricCard
          label={t("admin.cost.kpiCpu")}
          value={cpuHours.toFixed(2)}
          icon={<Cpu className="size-4" />}
          subtitle={t("admin.cost.kpiCpuSub")}
          mono
        />
        <KpiMetricCard
          label={t("admin.cost.kpiEgress")}
          value={`${egressGb.toFixed(2)} GB`}
          icon={<Network className="size-4" />}
          subtitle={t("admin.cost.kpiEgressSub")}
          mono
        />
        <KpiMetricCard
          label={t("admin.cost.kpiFixed")}
          value={`$${projects?.fixedUsd ?? "0.00"}`}
          icon={<Database className="size-4" />}
          subtitle={t("admin.cost.kpiFixedSub")}
          mono
        />
      </div>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">{t("admin.cost.accuracyTitle")}</CardTitle>
          <CardDescription className="text-xs">{t("admin.cost.accuracyDesc")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-1.5">
          {(summary?.accuracy.reasons ?? []).map((reason) => (
            <p key={reason} className="flex gap-2 text-xs text-muted-foreground">
              <span aria-hidden="true">•</span>
              <span>{reason}</span>
            </p>
          ))}
          {(summary?.unpricedSkus.length ?? 0) > 0 ? (
            <p className="text-xs font-medium text-amber-700 dark:text-amber-400">
              {t("admin.cost.unpriced").replace("{skus}", (summary?.unpricedSkus ?? []).join(", "))}
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Tabs defaultValue="lines" className="w-full space-y-4">
        <TabsList className="grid w-full max-w-md grid-cols-3">
          <TabsTrigger value="lines">{t("admin.cost.tabLines")}</TabsTrigger>
          <TabsTrigger value="projects">{t("admin.cost.tabProjects")}</TabsTrigger>
          <TabsTrigger value="rates">{t("admin.cost.tabRateCard")}</TabsTrigger>
        </TabsList>

        <TabsContent value="lines" className="space-y-4">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base font-semibold">{t("admin.cost.linesTitle")}</CardTitle>
              <CardDescription className="text-xs">{t("admin.cost.linesDesc")}</CardDescription>
            </CardHeader>
            <CardContent>
              <DataTable
                rows={summary?.lines ?? []}
                columns={lineColumns}
                getRowId={(line) => line.sku}
                emptyState={
                  <div className="flex flex-col items-center gap-2 py-10 text-center">
                    <Coins className="size-10 text-muted-foreground/60" aria-hidden="true" />
                    <span className="text-sm font-medium">{t("admin.cost.noLines")}</span>
                    <span className="text-xs text-muted-foreground">{t("admin.cost.noLinesDesc")}</span>
                  </div>
                }
              />
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="projects" className="space-y-4">
          <Card>
            <CardHeader className="flex flex-row items-start justify-between gap-4 pb-3">
              <div className="space-y-1">
                <CardTitle className="text-base font-semibold">{t("admin.cost.projectsTitle")}</CardTitle>
                <CardDescription className="text-xs">{t("admin.cost.projectsDesc")}</CardDescription>
              </div>
              <label className="flex items-center gap-2 text-xs font-medium">
                <Switch checked={allocateFixed} onCheckedChange={setAllocateFixed} aria-label={t("admin.cost.allocateLabel")} />
                <span>{t("admin.cost.allocateLabel")}</span>
              </label>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
                {t("admin.cost.allocateHint").replace("{fixed}", `$${projects?.fixedUsd ?? "0.00"}`)}
              </p>
              <DataTable
                rows={projects?.projects ?? []}
                columns={projectColumns}
                getRowId={(project) => project.projectId}
                emptyState={
                  <div className="flex flex-col items-center gap-2 py-10 text-center">
                    <Database className="size-10 text-muted-foreground/60" aria-hidden="true" />
                    <span className="text-sm font-medium">{t("admin.cost.noProjects")}</span>
                    <span className="text-xs text-muted-foreground">{t("admin.cost.noProjectsDesc")}</span>
                  </div>
                }
              />
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="rates" className="space-y-4">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base font-semibold">{t("admin.cost.ratesTitle")}</CardTitle>
              <CardDescription className="text-xs">{t("admin.cost.ratesDesc")}</CardDescription>
            </CardHeader>
            <CardContent>
              <DataTable
                rows={priceBook?.entries ?? []}
                columns={rateColumns}
                getRowId={(entry) => `${entry.provider}:${entry.sku}`}
                emptyState={
                  <div className="flex flex-col items-center gap-2 py-10 text-center">
                    <Coins className="size-10 text-muted-foreground/60" aria-hidden="true" />
                    <span className="text-sm font-medium">{t("admin.cost.noRates")}</span>
                  </div>
                }
              />
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </PageContent>
  );
}
