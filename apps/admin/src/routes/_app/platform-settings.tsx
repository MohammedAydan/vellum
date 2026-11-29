import * as React from "react";
import { createRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
  Input,
  Label,
  LoadingState,
  PageContent,
  Switch,
  useI18n,
  type DataTableColumn,
} from "@vellum/ui";
import { RefreshCw, Save, Sparkles } from "lucide-react";
import { toast } from "sonner";

export const Route = createRoute({
  getParentRoute: () => appRoute,
  path: "/platform-settings",
  component: PlatformSettingsPage,
});

type AutoIndexMode = "off" | "observe" | "live";

interface AutoIndexProject {
  projectId: string;
  enabled: boolean;
  updatedAt: string | null;
}

interface AutoIndexAction {
  id: string;
  projectId: string;
  collectionPath: string;
  action: string;
  mode: string;
  reason: string;
  createdAt: string;
}

interface SettingsResponse {
  source: "postgres" | "memory";
  settings: Array<{ key: string; value: unknown; updatedAt: string | null }>;
  autoIndex: {
    mode: AutoIndexMode;
    budgetPct: number;
    storageBudgetPct: number;
    projects: AutoIndexProject[];
    recentActions: AutoIndexAction[];
  };
}

const MODES: AutoIndexMode[] = ["off", "observe", "live"];

function PlatformSettingsPage() {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  const settingsQuery = useQuery({
    queryKey: ["admin", "platform-settings"],
    queryFn: () => adminFetch<SettingsResponse>("/v1/admin/platform-settings"),
  });

  const data = settingsQuery.data;
  const [mode, setMode] = React.useState<AutoIndexMode | null>(null);
  const [budgetPct, setBudgetPct] = React.useState<number | null>(null);
  const [storageBudgetPct, setStorageBudgetPct] = React.useState<number | null>(null);

  // Server values are the source of truth until the operator edits a field.
  const currentMode = mode ?? data?.autoIndex.mode ?? "observe";
  const currentBudget = budgetPct ?? data?.autoIndex.budgetPct ?? 40;
  const currentStorage = storageBudgetPct ?? data?.autoIndex.storageBudgetPct ?? 20;
  const dirty =
    data !== undefined &&
    (currentMode !== data.autoIndex.mode ||
      currentBudget !== data.autoIndex.budgetPct ||
      currentStorage !== data.autoIndex.storageBudgetPct);

  const saveMutation = useMutation({
    mutationFn: () =>
      adminFetch<{ updated: Record<string, unknown> }>("/v1/admin/platform-settings/auto-indexing", {
        method: "PUT",
        body: JSON.stringify({ mode: currentMode, budgetPct: currentBudget, storageBudgetPct: currentStorage }),
      }),
    onSuccess: async () => {
      toast.success(t("admin.settings.savedToast"));
      setMode(null);
      setBudgetPct(null);
      setStorageBudgetPct(null);
      await queryClient.invalidateQueries({ queryKey: ["admin", "platform-settings"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : t("admin.settings.saveError"));
    },
  });

  const projectMutation = useMutation({
    mutationFn: (input: { projectId: string; enabled: boolean }) =>
      adminFetch<{ projectId: string; enabled: boolean }>(
        `/v1/admin/platform-settings/auto-indexing/projects/${input.projectId}`,
        { method: "PATCH", body: JSON.stringify({ enabled: input.enabled }) }
      ),
    onSuccess: async () => {
      toast.success(t("admin.settings.projectSavedToast"));
      await queryClient.invalidateQueries({ queryKey: ["admin", "platform-settings"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : t("admin.settings.saveError"));
    },
  });

  const [isRefreshing, setIsRefreshing] = React.useState(false);
  const handleRefresh = async (): Promise<void> => {
    setIsRefreshing(true);
    await settingsQuery.refetch();
    setIsRefreshing(false);
  };

  const actionColumns: DataTableColumn<AutoIndexAction>[] = [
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
      id: "action",
      header: t("admin.settings.thAction"),
      accessor: (row) => (
        <Badge variant="outline" className="font-mono text-[10px]">
          {row.action}
        </Badge>
      ),
    },
    {
      id: "mode",
      header: t("admin.settings.thMode"),
      accessor: (row) => <span className="font-mono text-[11px] text-muted-foreground">{row.mode}</span>,
    },
    {
      id: "reason",
      header: t("admin.settings.thReason"),
      accessor: (row) => <span className="text-[11px] text-muted-foreground">{row.reason}</span>,
    },
    {
      id: "created",
      header: t("admin.settings.thWhen"),
      accessor: (row) => (
        <span className="font-mono text-[10px] text-muted-foreground">{new Date(row.createdAt).toLocaleString()}</span>
      ),
    },
  ];

  if (settingsQuery.isLoading) return <LoadingState rows={4} columns={4} />;
  if (settingsQuery.isError) {
    return (
      <ErrorAlert
        title={t("admin.settings.title")}
        message={settingsQuery.error instanceof Error ? settingsQuery.error.message : t("admin.settings.loadError")}
        onRetry={() => void settingsQuery.refetch()}
      />
    );
  }

  const writable = data?.source === "postgres";

  return (
    <PageContent>
      <ConfigurablePageHeader
        title={t("admin.settings.title")}
        description={t("admin.settings.description")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="font-mono text-[11px]">
              {writable ? t("admin.indexHealth.sourcePostgres") : t("admin.indexHealth.sourceMemory")}
            </Badge>
            <Button variant="outline" size="sm" onClick={() => void handleRefresh()} disabled={isRefreshing} className="h-8 gap-1.5 text-xs">
              <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`} />
              {t("common.refresh")}
            </Button>
          </div>
        }
      />

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base font-semibold">
            <Sparkles className="size-4" aria-hidden="true" />
            {t("admin.settings.engineTitle")}
          </CardTitle>
          <CardDescription className="text-xs">{t("admin.settings.engineDesc")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-2 md:grid-cols-3">
            {MODES.map((option) => (
              <button
                key={option}
                type="button"
                onClick={() => setMode(option)}
                aria-pressed={currentMode === option}
                className={
                  currentMode === option
                    ? "rounded-md border border-foreground/40 bg-accent px-3 py-2.5 text-left"
                    : "rounded-md border border-border px-3 py-2.5 text-left transition-colors hover:bg-accent/60"
                }
              >
                <span className="block font-mono text-xs font-semibold">{option}</span>
                <span className="mt-1 block text-[11px] text-muted-foreground">
                  {t(`admin.settings.mode.${option}`)}
                </span>
              </button>
            ))}
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="auto-index-budget" className="text-xs">{t("admin.settings.budgetLabel")}</Label>
              <Input
                id="auto-index-budget"
                type="number"
                min={0}
                max={100}
                step={5}
                value={currentBudget}
                onChange={(event) => setBudgetPct(Number(event.target.value))}
                className="h-8 font-mono text-xs"
              />
              <p className="text-[11px] text-muted-foreground">{t("admin.settings.budgetHint")}</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="auto-index-storage" className="text-xs">{t("admin.settings.storageLabel")}</Label>
              <Input
                id="auto-index-storage"
                type="number"
                min={0}
                max={100}
                step={5}
                value={currentStorage}
                onChange={(event) => setStorageBudgetPct(Number(event.target.value))}
                className="h-8 font-mono text-xs"
              />
              <p className="text-[11px] text-muted-foreground">{t("admin.settings.storageHint")}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              className="h-8 gap-1.5 text-xs"
              disabled={!writable || !dirty || saveMutation.isPending}
              onClick={() => saveMutation.mutate()}
            >
              <Save className="size-3.5" />
              {saveMutation.isPending ? t("admin.settings.saving") : t("admin.settings.save")}
            </Button>
            <span className="text-[11px] text-muted-foreground">
              {writable ? t("admin.settings.writeHint") : t("admin.settings.readOnlyHint")}
            </span>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">{t("admin.settings.projectsTitle")}</CardTitle>
          <CardDescription className="text-xs">{t("admin.settings.projectsDesc")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-1.5">
          {(data?.autoIndex.projects ?? []).length === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">{t("admin.settings.noProjects")}</p>
          ) : (
            (data?.autoIndex.projects ?? []).map((project) => (
              <div key={project.projectId} className="flex items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-1.5">
                <span className="font-mono text-[11px]">{project.projectId}</span>
                <label className="flex items-center gap-2 text-[11px]">
                  <span className="text-muted-foreground">
                    {project.enabled ? t("admin.settings.projectOn") : t("admin.settings.projectOff")}
                  </span>
                  <Switch
                    checked={project.enabled}
                    disabled={!writable || projectMutation.isPending}
                    onCheckedChange={(enabled) =>
                      projectMutation.mutate({ projectId: project.projectId, enabled })
                    }
                    aria-label={t("admin.settings.projectToggle")}
                  />
                </label>
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">{t("admin.settings.actionsTitle")}</CardTitle>
          <CardDescription className="text-xs">{t("admin.settings.actionsDesc")}</CardDescription>
        </CardHeader>
        <CardContent>
          <DataTable
            rows={data?.autoIndex.recentActions ?? []}
            columns={actionColumns}
            getRowId={(row) => row.id}
            emptyState={
              <div className="flex flex-col items-center gap-2 py-10 text-center">
                <Sparkles className="size-10 text-muted-foreground/60" aria-hidden="true" />
                <span className="text-sm font-medium">{t("admin.settings.noActions")}</span>
                <span className="text-xs text-muted-foreground">{t("admin.settings.noActionsDesc")}</span>
              </div>
            }
          />
        </CardContent>
      </Card>
    </PageContent>
  );
}
