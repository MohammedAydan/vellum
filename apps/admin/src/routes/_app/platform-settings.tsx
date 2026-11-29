import * as React from "react";
import { createRoute, useNavigate } from "@tanstack/react-router";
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
  LoadingState,
  PageContent,
  useI18n,
  type DataTableColumn,
} from "@vellum/ui";
import { RefreshCw, Sparkles } from "lucide-react";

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

interface SettingRow {
  key: string;
  value: unknown;
  updatedAt: string | null;
}

interface SettingsResponse {
  source: "postgres" | "memory";
  settings: SettingRow[];
  autoIndex: {
    mode: AutoIndexMode;
    budgetPct: number;
    storageBudgetPct: number;
    projects: AutoIndexProject[];
    recentActions: Array<{ id: string }>;
  };
}

function renderValue(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function PlatformSettingsPage() {
  const { t } = useI18n();
  const navigate = useNavigate();

  const settingsQuery = useQuery({
    queryKey: ["admin", "platform-settings"],
    queryFn: () => adminFetch<SettingsResponse>("/v1/admin/platform-settings"),
  });

  const data = settingsQuery.data;

  const [isRefreshing, setIsRefreshing] = React.useState(false);
  const handleRefresh = async (): Promise<void> => {
    setIsRefreshing(true);
    await settingsQuery.refetch();
    setIsRefreshing(false);
  };

  const settingColumns: DataTableColumn<SettingRow>[] = [
    {
      id: "key",
      header: t("admin.settings.thKey"),
      accessor: (row) => <span className="font-mono text-xs font-semibold">{row.key}</span>,
    },
    {
      id: "value",
      header: t("admin.settings.thValue"),
      accessor: (row) => (
        <span className="font-mono text-[11px] text-muted-foreground">{renderValue(row.value)}</span>
      ),
    },
    {
      id: "updated",
      header: t("admin.settings.thUpdated"),
      accessor: (row) => (
        <span className="font-mono text-[10px] text-muted-foreground">
          {row.updatedAt === null ? "—" : new Date(row.updatedAt).toLocaleString()}
        </span>
      ),
    },
  ];

  if (settingsQuery.isLoading) return <LoadingState rows={4} columns={3} />;
  if (settingsQuery.isError) {
    return (
      <ErrorAlert
        title={t("admin.settings.title")}
        message={settingsQuery.error instanceof Error ? settingsQuery.error.message : t("admin.settings.loadError")}
        onRetry={() => void settingsQuery.refetch()}
      />
    );
  }

  const autoIndex = data?.autoIndex;

  return (
    <PageContent>
      <ConfigurablePageHeader
        title={t("admin.settings.title")}
        description={t("admin.settings.description")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="font-mono text-[11px]">
              {data?.source === "postgres"
                ? t("admin.indexHealth.sourcePostgres")
                : t("admin.indexHealth.sourceMemory")}
            </Badge>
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

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base font-semibold">
            <Sparkles className="size-4" aria-hidden="true" />
            {t("admin.settings.engineTitle")}
          </CardTitle>
          <CardDescription className="text-xs">{t("admin.settings.readOnlyDesc")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="rounded-md border border-border/60 px-3 py-2">
              <span className="block text-[11px] uppercase tracking-wider text-muted-foreground">
                {t("admin.settings.thMode")}
              </span>
              <span className="mt-1 block font-mono text-sm font-semibold">{autoIndex?.mode ?? "—"}</span>
            </div>
            <div className="rounded-md border border-border/60 px-3 py-2">
              <span className="block text-[11px] uppercase tracking-wider text-muted-foreground">
                {t("admin.settings.budgetLabel")}
              </span>
              <span className="mt-1 block font-mono text-sm font-semibold">
                {autoIndex === undefined ? "—" : `${autoIndex.budgetPct}%`}
              </span>
            </div>
            <div className="rounded-md border border-border/60 px-3 py-2">
              <span className="block text-[11px] uppercase tracking-wider text-muted-foreground">
                {t("admin.settings.storageLabel")}
              </span>
              <span className="mt-1 block font-mono text-sm font-semibold">
                {autoIndex === undefined ? "—" : `${autoIndex.storageBudgetPct}%`}
              </span>
            </div>
          </div>

          <Button
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            onClick={() => void navigate({ to: "/auto-indexing" })}
          >
            <Sparkles className="size-3.5" />
            {t("admin.settings.openEngine")}
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">{t("admin.settings.rawTitle")}</CardTitle>
          <CardDescription className="text-xs">{t("admin.settings.rawDesc")}</CardDescription>
        </CardHeader>
        <CardContent>
          <DataTable
            rows={data?.settings ?? []}
            columns={settingColumns}
            getRowId={(row) => row.key}
            emptyState={
              <div className="flex flex-col items-center gap-2 py-10 text-center">
                <Sparkles className="size-10 text-muted-foreground/60" aria-hidden="true" />
                <span className="text-sm font-medium">{t("admin.settings.noSettings")}</span>
                <span className="text-xs text-muted-foreground">{t("admin.settings.noSettingsDesc")}</span>
              </div>
            }
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">{t("admin.settings.projectsTitle")}</CardTitle>
          <CardDescription className="text-xs">{t("admin.settings.projectsDesc")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-1.5">
          {(autoIndex?.projects ?? []).length === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">{t("admin.settings.noProjects")}</p>
          ) : (
            (autoIndex?.projects ?? []).map((project) => (
              <div
                key={project.projectId}
                className="flex items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-1.5"
              >
                <span className="font-mono text-[11px]">{project.projectId}</span>
                <Badge variant="outline" className="text-[10px] text-muted-foreground">
                  {project.enabled ? t("admin.settings.projectOn") : t("admin.settings.projectOff")}
                </Badge>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </PageContent>
  );
}
