import * as React from "react";
import { createRoute, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Route as appRoute } from "../_app.js";
import { adminFetch } from "../../lib/api.js";
import { useAdminAuth } from "../../providers/auth-provider.js";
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
  Input,
  KpiMetricCard,
  Label,
  LoadingState,
  PageContent,
  useI18n,
  type DataTableColumn,
} from "@vellum/ui";
import { DatabaseZap, HardDrive, ListChecks, RefreshCw, Save, Sparkles, Timer } from "lucide-react";
import { toast } from "sonner";

export const Route = createRoute({
  getParentRoute: () => appRoute,
  path: "/auto-indexing",
  component: AutoIndexingPage,
});

type AutoIndexMode = "off" | "observe" | "live";

const MODES: AutoIndexMode[] = ["off", "observe", "live"];
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

interface AutoIndexSettings {
  mode: AutoIndexMode;
  budgetPct: number;
  storageBudgetPct: number;
  maxProjectBytes: number;
}

interface DecisionRow {
  action: string;
  mode: string;
  last24h: number;
  last7d: number;
}

interface UncoveredPattern {
  projectId: string;
  collectionPath: string;
  fields: unknown;
  hits: number | string;
  maxMs: number | string;
}

interface AutoIndexResponse {
  settings: AutoIndexSettings;
  kpis: {
    actions: DecisionRow[];
    activeAutoIndexes: { activeAutoIndexes: number; estimatedBytes: number | string; retiring: number } | null;
    pendingRecommendations: { pending: number; hits: number | string } | null;
    topUncoveredPatterns: UncoveredPattern[];
  };
  notes: Record<string, string>;
}

interface EngineAction {
  id: string;
  projectId: string;
  collectionPath: string;
  fields: unknown;
  action: string;
  mode: string;
  reason: string;
  indexId: string | null;
  retireAt: string | null;
  createdAt: string;
}

function num(value: number | string | null | undefined): number {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatBytes(value: number): string {
  if (value <= 0) return "0 B";
  if (value >= GIB) return `${(value / GIB).toFixed(2)} GiB`;
  if (value >= MIB) return `${(value / MIB).toFixed(1)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${Math.round(value)} B`;
}

function describeFields(fields: unknown): string {
  if (!Array.isArray(fields)) return "";
  return fields
    .map((field) => {
      if (typeof field === "string") return field;
      if (field !== null && typeof field === "object") {
        const record = field as Record<string, unknown>;
        const path = typeof record["path"] === "string" ? record["path"] : "";
        const dir = typeof record["dir"] === "string" ? record["dir"] : "";
        return [path, dir].filter(Boolean).join(" ");
      }
      return "";
    })
    .filter(Boolean)
    .join(", ");
}

const MODE_BADGE: Record<string, string> = {
  off: "text-muted-foreground",
  observe: "border-amber-500/30 bg-amber-500/5 text-amber-700 dark:text-amber-400",
  live: "border-emerald-500/30 bg-emerald-500/5 text-emerald-700 dark:text-emerald-400",
};

function AutoIndexingPage() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { session } = useAdminAuth();
  const isMainAdmin = session?.user.platformRole === "owner";

  const engineQuery = useQuery({
    queryKey: ["admin", "auto-indexing"],
    queryFn: () => adminFetch<AutoIndexResponse>("/v1/admin/auto-indexing"),
  });

  const actionsQuery = useQuery({
    queryKey: ["admin", "auto-indexing", "actions"],
    queryFn: () => adminFetch<{ actions: EngineAction[] }>("/v1/admin/auto-indexing/actions?limit=25"),
  });

  const data = engineQuery.data;
  const [mode, setMode] = React.useState<AutoIndexMode | null>(null);
  const [budgetPct, setBudgetPct] = React.useState<number | null>(null);
  const [storageBudgetPct, setStorageBudgetPct] = React.useState<number | null>(null);
  const [maxProjectMib, setMaxProjectMib] = React.useState<number | null>(null);

  // Server values are the source of truth until the operator edits a field.
  const currentMode = mode ?? data?.settings.mode ?? "off";
  const currentBudget = budgetPct ?? data?.settings.budgetPct ?? 0;
  const currentStorage = storageBudgetPct ?? data?.settings.storageBudgetPct ?? 0;
  const serverMaxMib = data === undefined ? 0 : Math.round(data.settings.maxProjectBytes / MIB);
  const currentMaxMib = maxProjectMib ?? serverMaxMib;

  const dirty =
    data !== undefined &&
    (currentMode !== data.settings.mode ||
      currentBudget !== data.settings.budgetPct ||
      currentStorage !== data.settings.storageBudgetPct ||
      currentMaxMib !== serverMaxMib);

  const saveMutation = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = {};
      if (data !== undefined) {
        if (currentMode !== data.settings.mode) body["mode"] = currentMode;
        if (currentBudget !== data.settings.budgetPct) body["budgetPct"] = currentBudget;
        if (currentStorage !== data.settings.storageBudgetPct) body["storageBudgetPct"] = currentStorage;
        if (currentMaxMib !== serverMaxMib) body["maxProjectBytes"] = Math.round(currentMaxMib * MIB);
      }
      return adminFetch<{ updated: Record<string, unknown> }>("/v1/admin/auto-indexing", {
        method: "PUT",
        body: JSON.stringify(body),
      });
    },
    onSuccess: async () => {
      toast.success(t("admin.autoIndex.savedToast"));
      setMode(null);
      setBudgetPct(null);
      setStorageBudgetPct(null);
      setMaxProjectMib(null);
      await queryClient.invalidateQueries({ queryKey: ["admin", "auto-indexing"] });
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t("admin.autoIndex.saveError");
      toast.error(message);
    },
  });

  const [isRefreshing, setIsRefreshing] = React.useState(false);
  const handleRefresh = async (): Promise<void> => {
    setIsRefreshing(true);
    await Promise.all([engineQuery.refetch(), actionsQuery.refetch()]);
    setIsRefreshing(false);
  };

  const kpis = data?.kpis;
  const decisions = kpis?.actions ?? [];
  const last24h = decisions.reduce((total, row) => total + num(row.last24h), 0);
  const last7d = decisions.reduce((total, row) => total + num(row.last7d), 0);
  const live = kpis?.activeAutoIndexes ?? null;
  const pending = kpis?.pendingRecommendations ?? null;

  const decisionColumns: DataTableColumn<DecisionRow>[] = [
    {
      id: "action",
      header: t("admin.autoIndex.thAction"),
      accessor: (row) => <span className="font-mono text-xs font-semibold">{row.action}</span>,
    },
    {
      id: "mode",
      header: t("admin.autoIndex.thMode"),
      accessor: (row) => (
        <Badge variant="outline" className={`font-mono text-[10px] ${MODE_BADGE[row.mode] ?? ""}`}>
          {row.mode}
        </Badge>
      ),
    },
    {
      id: "last24h",
      header: t("admin.autoIndex.th24h"),
      mono: true,
      align: "end",
      accessor: (row) => num(row.last24h).toLocaleString(),
    },
    {
      id: "last7d",
      header: t("admin.autoIndex.th7d"),
      mono: true,
      align: "end",
      accessor: (row) => num(row.last7d).toLocaleString(),
    },
  ];

  const patternColumns: DataTableColumn<UncoveredPattern>[] = [
    {
      id: "collection",
      header: t("admin.autoIndex.thCollection"),
      accessor: (row) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-mono text-xs font-semibold">{row.collectionPath}</span>
          <span className="font-mono text-[10px] text-muted-foreground">{row.projectId}</span>
        </div>
      ),
    },
    {
      id: "fields",
      header: t("admin.autoIndex.thFields"),
      accessor: (row) => <span className="font-mono text-[11px]">{describeFields(row.fields)}</span>,
    },
    {
      id: "hits",
      header: t("admin.autoIndex.thHits"),
      mono: true,
      align: "end",
      accessor: (row) => num(row.hits).toLocaleString(),
    },
    {
      id: "maxMs",
      header: t("admin.autoIndex.thMaxMs"),
      mono: true,
      align: "end",
      accessor: (row) => (
        <span className="text-muted-foreground">{Math.round(num(row.maxMs)).toLocaleString()}</span>
      ),
    },
  ];

  const actionColumns: DataTableColumn<EngineAction>[] = [
    {
      id: "collection",
      header: t("admin.autoIndex.thCollection"),
      accessor: (row) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-mono text-xs font-semibold">{row.collectionPath}</span>
          <span className="font-mono text-[10px] text-muted-foreground">{row.projectId}</span>
        </div>
      ),
    },
    {
      id: "action",
      header: t("admin.autoIndex.thAction"),
      accessor: (row) => (
        <Badge variant="outline" className="font-mono text-[10px]">
          {row.action}
        </Badge>
      ),
    },
    {
      id: "mode",
      header: t("admin.autoIndex.thMode"),
      accessor: (row) => (
        <Badge variant="outline" className={`font-mono text-[10px] ${MODE_BADGE[row.mode] ?? ""}`}>
          {row.mode}
        </Badge>
      ),
    },
    {
      id: "reason",
      header: t("admin.autoIndex.thReason"),
      accessor: (row) => <span className="text-[11px] text-muted-foreground">{row.reason}</span>,
    },
    {
      id: "when",
      header: t("admin.autoIndex.thWhen"),
      accessor: (row) => (
        <span className="font-mono text-[10px] text-muted-foreground">{new Date(row.createdAt).toLocaleString()}</span>
      ),
    },
  ];

  if (engineQuery.isLoading) return <LoadingState rows={4} columns={4} />;
  if (engineQuery.isError) {
    return (
      <ErrorAlert
        title={t("admin.autoIndex.title")}
        message={engineQuery.error instanceof Error ? engineQuery.error.message : t("admin.autoIndex.loadError")}
        onRetry={() => void engineQuery.refetch()}
      />
    );
  }

  const notes = Object.values(data?.notes ?? {});

  return (
    <PageContent>
      <ConfigurablePageHeader
        title={t("admin.autoIndex.title")}
        description={t("admin.autoIndex.description")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className={`font-mono text-[11px] ${MODE_BADGE[currentMode] ?? ""}`}>
              {currentMode}
            </Badge>
            {isMainAdmin ? null : (
              <Badge variant="outline" className="text-[11px] text-muted-foreground">
                {t("admin.autoIndex.readOnlyBadge")}
              </Badge>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleRefresh()}
              disabled={isRefreshing}
              className="h-8 gap-1.5 text-xs"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`} />
              {t("common.refresh")}
            </Button>
          </div>
        }
      />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <KpiMetricCard
          label={t("admin.autoIndex.kpiActions")}
          value={last24h.toLocaleString()}
          icon={<ListChecks className="size-4" />}
          subtitle={t("admin.autoIndex.kpiActionsSub").replace("{week}", last7d.toLocaleString())}
          mono
        />
        <KpiMetricCard
          label={t("admin.autoIndex.kpiActive")}
          value={num(live?.activeAutoIndexes).toLocaleString()}
          icon={<DatabaseZap className="size-4" />}
          subtitle={t("admin.autoIndex.kpiActiveSub").replace("{retiring}", num(live?.retiring).toLocaleString())}
          mono
        />
        <KpiMetricCard
          label={t("admin.autoIndex.kpiStorage")}
          value={formatBytes(num(live?.estimatedBytes))}
          icon={<HardDrive className="size-4" />}
          subtitle={t("admin.autoIndex.kpiStorageSub")}
          mono
        />
        <KpiMetricCard
          label={t("admin.autoIndex.kpiPending")}
          value={num(pending?.pending).toLocaleString()}
          icon={<Timer className="size-4" />}
          subtitle={t("admin.autoIndex.kpiPendingSub").replace("{hits}", num(pending?.hits).toLocaleString())}
          mono
        />
      </div>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base font-semibold">
            <Sparkles className="size-4" aria-hidden="true" />
            {t("admin.autoIndex.switchTitle")}
          </CardTitle>
          <CardDescription className="text-xs">{t("admin.autoIndex.switchDesc")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-2 md:grid-cols-3">
            {MODES.map((option) => (
              <button
                key={option}
                type="button"
                onClick={() => setMode(option)}
                aria-pressed={currentMode === option}
                disabled={!isMainAdmin}
                className={
                  (currentMode === option
                    ? "rounded-md border border-foreground/40 bg-accent px-3 py-2.5 text-left"
                    : "rounded-md border border-border px-3 py-2.5 text-left transition-colors hover:bg-accent/60") +
                  (isMainAdmin ? "" : " cursor-not-allowed opacity-70")
                }
              >
                <span className="block font-mono text-xs font-semibold">{option}</span>
                <span className="mt-1 block text-[11px] text-muted-foreground">
                  {t(`admin.autoIndex.mode.${option}`)}
                </span>
              </button>
            ))}
          </div>

          <div className="grid gap-4 md:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="auto-index-budget" className="text-xs">
                {t("admin.autoIndex.budgetLabel")}
              </Label>
              <Input
                id="auto-index-budget"
                type="number"
                min={0}
                max={100}
                step={5}
                value={currentBudget}
                disabled={!isMainAdmin}
                onChange={(event) => setBudgetPct(Number(event.target.value))}
                className="h-8 font-mono text-xs"
              />
              <p className="text-[11px] text-muted-foreground">{t("admin.autoIndex.budgetHint")}</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="auto-index-storage" className="text-xs">
                {t("admin.autoIndex.storageLabel")}
              </Label>
              <Input
                id="auto-index-storage"
                type="number"
                min={0}
                max={100}
                step={5}
                value={currentStorage}
                disabled={!isMainAdmin}
                onChange={(event) => setStorageBudgetPct(Number(event.target.value))}
                className="h-8 font-mono text-xs"
              />
              <p className="text-[11px] text-muted-foreground">{t("admin.autoIndex.storageHint")}</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="auto-index-max-project" className="text-xs">
                {t("admin.autoIndex.maxProjectLabel")}
              </Label>
              <Input
                id="auto-index-max-project"
                type="number"
                min={0}
                step={1}
                value={currentMaxMib}
                disabled={!isMainAdmin}
                onChange={(event) => setMaxProjectMib(Number(event.target.value))}
                className="h-8 font-mono text-xs"
              />
              <p className="text-[11px] text-muted-foreground">{t("admin.autoIndex.maxProjectHint")}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              className="h-8 gap-1.5 text-xs"
              disabled={!isMainAdmin || !dirty || saveMutation.isPending}
              onClick={() => saveMutation.mutate()}
            >
              <Save className="size-3.5" />
              {saveMutation.isPending ? t("admin.autoIndex.saving") : t("admin.autoIndex.save")}
            </Button>
            <span className="text-[11px] text-muted-foreground">
              {isMainAdmin ? t("admin.autoIndex.writeHint") : t("admin.autoIndex.mainAdminOnly")}
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-[11px] text-muted-foreground"
              onClick={() => void navigate({ to: "/index-health" })}
            >
              {t("admin.autoIndex.openIndexHealth")}
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">{t("admin.autoIndex.decisionsTitle")}</CardTitle>
          <CardDescription className="text-xs">{t("admin.autoIndex.decisionsDesc")}</CardDescription>
        </CardHeader>
        <CardContent>
          <DataTable
            rows={decisions}
            columns={decisionColumns}
            getRowId={(row) => `${row.action}:${row.mode}`}
            emptyState={
              <div className="flex flex-col items-center gap-2 py-8 text-center">
                <ListChecks className="size-9 text-muted-foreground/60" aria-hidden="true" />
                <span className="text-sm font-medium">{t("admin.autoIndex.noDecisions")}</span>
                <span className="text-xs text-muted-foreground">{t("admin.autoIndex.noDecisionsDesc")}</span>
              </div>
            }
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">{t("admin.autoIndex.patternsTitle")}</CardTitle>
          <CardDescription className="text-xs">{t("admin.autoIndex.patternsDesc")}</CardDescription>
        </CardHeader>
        <CardContent>
          <DataTable
            rows={kpis?.topUncoveredPatterns ?? []}
            columns={patternColumns}
            getRowId={(row) => `${row.projectId}:${row.collectionPath}:${describeFields(row.fields)}`}
            emptyState={
              <div className="flex flex-col items-center gap-2 py-8 text-center">
                <Sparkles className="size-9 text-muted-foreground/60" aria-hidden="true" />
                <span className="text-sm font-medium">{t("admin.autoIndex.noPatterns")}</span>
                <span className="text-xs text-muted-foreground">{t("admin.autoIndex.noPatternsDesc")}</span>
              </div>
            }
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">{t("admin.autoIndex.recentTitle")}</CardTitle>
          <CardDescription className="text-xs">{t("admin.autoIndex.recentDesc")}</CardDescription>
        </CardHeader>
        <CardContent>
          <DataTable
            rows={actionsQuery.data?.actions ?? []}
            columns={actionColumns}
            getRowId={(row) => row.id}
            emptyState={
              <div className="flex flex-col items-center gap-2 py-8 text-center">
                <DatabaseZap className="size-9 text-muted-foreground/60" aria-hidden="true" />
                <span className="text-sm font-medium">{t("admin.autoIndex.noActions")}</span>
                <span className="text-xs text-muted-foreground">{t("admin.autoIndex.noActionsDesc")}</span>
              </div>
            }
          />
        </CardContent>
      </Card>

      {notes.length > 0 ? (
        <div className="space-y-1 px-1">
          <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            {t("admin.autoIndex.notesTitle")}
          </p>
          {notes.map((note) => (
            <p key={note} className="text-[11px] text-muted-foreground">
              {note}
            </p>
          ))}
        </div>
      ) : null}
    </PageContent>
  );
}
