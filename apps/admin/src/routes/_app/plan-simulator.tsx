import * as React from "react";
import { createRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Route as appRoute } from "../_app.js";
import { adminFetch } from "../../lib/api.js";
import {
  Badge,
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
  Switch,
  useI18n,
  type DataTableColumn,
} from "@vellum/ui";
import { Calculator, Coins, Percent, TrendingUp } from "lucide-react";

export const Route = createRoute({
  getParentRoute: () => appRoute,
  path: "/plan-simulator",
  component: PlanSimulatorPage,
});

interface PriceEntry {
  sku: string;
  unit: string;
  unitSize: number;
  priceMicros: number;
  includedUnits: number;
}

interface PriceBook {
  at: string;
  source: "postgres" | "memory";
  entries: PriceEntry[];
}

interface UsageInput {
  requests: number;
  cpuHours: number;
  egressGb: number;
  storageGb: number;
}

interface SimLine {
  sku: string;
  quantity: number;
  billable: number;
  costMicros: number;
}

/** Price one quantity against one rate row, with integer ceiling division. */
function priceLine(entry: PriceEntry | undefined, quantity: number): { billable: number; costMicros: number } {
  if (entry === undefined) return { billable: 0, costMicros: 0 };
  const raw = Number.isFinite(quantity) ? Math.max(0, Math.trunc(quantity)) : 0;
  const billable = Math.max(0, raw - Math.max(0, entry.includedUnits));
  if (billable === 0) return { billable: 0, costMicros: 0 };
  const blocks = Math.ceil(billable / Math.max(1, entry.unitSize));
  return { billable, costMicros: blocks * Math.max(0, entry.priceMicros) };
}

function usd(micros: number): string {
  const value = Number.isFinite(micros) ? Math.max(0, Math.trunc(micros)) : 0;
  return (value / 1_000_000).toFixed(2);
}

/** Signed money, so a negative margin reads as -$21.60 rather than $0.00. */
function signedUsd(micros: number): string {
  const value = Number.isFinite(micros) ? Math.trunc(micros) : 0;
  return `${value < 0 ? "-" : ""}$${(Math.abs(value) / 1_000_000).toFixed(2)}`;
}

function compact(value: number): string {
  return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

const DEFAULT_USAGE: UsageInput = { requests: 5_000_000, cpuHours: 40, egressGb: 250, storageGb: 50 };

function PlanSimulatorPage() {
  const { t } = useI18n();
  const [planPrice, setPlanPrice] = React.useState(49);
  const [usage, setUsage] = React.useState<UsageInput>(DEFAULT_USAGE);
  const [includeFixed, setIncludeFixed] = React.useState(true);

  const priceBookQuery = useQuery({
    queryKey: ["admin", "cost", "price-book", "simulator"],
    queryFn: () => adminFetch<PriceBook>("/v1/admin/cost/price-book"),
  });

  const bySku = React.useMemo(() => {
    const map = new Map<string, PriceEntry>();
    for (const entry of priceBookQuery.data?.entries ?? []) map.set(entry.sku, entry);
    return map;
  }, [priceBookQuery.data?.entries]);

  const lines: SimLine[] = React.useMemo(() => {
    const requestLine = priceLine(bySku.get("http_requests"), usage.requests);
    const invocationLine = priceLine(bySku.get("compute_invocations"), usage.requests);
    const cpuLine = priceLine(bySku.get("compute_cpu_hour"), usage.cpuHours * 3_600_000);
    const egressLine = priceLine(bySku.get("network_egress"), usage.egressGb * 1_000_000_000);
    const storageLine = priceLine(bySku.get("database_storage"), usage.storageGb * 1_000_000_000);
    const fixedFee = priceLine(bySku.get("platform_base_fee"), 1);
    const fixedServer = priceLine(bySku.get("server_instance_hour"), 730);

    const rows: SimLine[] = [
      { sku: "http_requests", quantity: usage.requests, ...requestLine },
      { sku: "compute_invocations", quantity: usage.requests, ...invocationLine },
      { sku: "compute_cpu_hour", quantity: usage.cpuHours * 3_600_000, ...cpuLine },
      { sku: "network_egress", quantity: usage.egressGb * 1_000_000_000, ...egressLine },
      { sku: "database_storage", quantity: usage.storageGb * 1_000_000_000, ...storageLine },
    ];
    if (includeFixed) {
      rows.push({ sku: "platform_base_fee", quantity: 1, ...fixedFee });
      rows.push({ sku: "server_instance_hour", quantity: 730, ...fixedServer });
    }
    return rows.filter((row) => row.costMicros > 0);
  }, [bySku, usage, includeFixed]);

  const costMicros = lines.reduce((sum, line) => sum + line.costMicros, 0);
  const priceMicros = Math.round(Math.max(0, planPrice) * 1_000_000);
  const marginMicros = priceMicros - costMicros;
  const marginPct = priceMicros === 0 ? 0 : (marginMicros / priceMicros) * 100;

  // Marginal cost of one more request at the modeled rates, used for break-even.
  const perRequestMicros =
    (bySku.get("http_requests")?.priceMicros ?? 0) / Math.max(1, bySku.get("http_requests")?.unitSize ?? 1) +
    (bySku.get("compute_invocations")?.priceMicros ?? 0) / Math.max(1, bySku.get("compute_invocations")?.unitSize ?? 1);
  const fixedOnlyMicros = lines
    .filter((line) => line.sku === "platform_base_fee" || line.sku === "server_instance_hour")
    .reduce((sum, line) => sum + line.costMicros, 0);
  const otherMicros = costMicros - fixedOnlyMicros - lines
    .filter((line) => line.sku === "http_requests" || line.sku === "compute_invocations")
    .reduce((sum, line) => sum + line.costMicros, 0);
  const breakEvenHeadroom = priceMicros - fixedOnlyMicros - otherMicros;
  const breakEvenRequests = perRequestMicros > 0 && breakEvenHeadroom > 0 ? breakEvenHeadroom / perRequestMicros : 0;

  const columns: DataTableColumn<SimLine>[] = [
    {
      id: "sku",
      header: t("admin.cost.thSku"),
      accessor: (line) => <span className="font-mono text-xs font-semibold">{line.sku}</span>,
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
      accessor: (line) => <span title={line.billable.toLocaleString()}>{compact(line.billable)}</span>,
    },
    {
      id: "cost",
      header: t("admin.cost.thCost"),
      mono: true,
      align: "end",
      accessor: (line) => <span className="font-semibold">${usd(line.costMicros)}</span>,
    },
  ];

  if (priceBookQuery.isLoading) return <LoadingState rows={4} columns={4} />;
  if (priceBookQuery.isError) {
    return (
      <ErrorAlert
        title={t("admin.simulator.title")}
        message={priceBookQuery.error instanceof Error ? priceBookQuery.error.message : t("admin.simulator.loadError")}
        onRetry={() => void priceBookQuery.refetch()}
      />
    );
  }

  const fields: Array<{ key: keyof UsageInput; label: string; step: number }> = [
    { key: "requests", label: t("admin.simulator.fieldRequests"), step: 100_000 },
    { key: "cpuHours", label: t("admin.simulator.fieldCpu"), step: 1 },
    { key: "egressGb", label: t("admin.simulator.fieldEgress"), step: 10 },
    { key: "storageGb", label: t("admin.simulator.fieldStorage"), step: 5 },
  ];

  return (
    <PageContent>
      <ConfigurablePageHeader
        title={t("admin.simulator.title")}
        description={t("admin.simulator.description")}
        actions={
          <Badge variant="outline" className="border-amber-500/30 bg-amber-500/5 font-mono text-[11px] text-amber-700 dark:text-amber-400">
            {t("admin.cost.modeledBadge")}
          </Badge>
        }
      />

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-1">
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold">{t("admin.simulator.inputsTitle")}</CardTitle>
            <CardDescription className="text-xs">{t("admin.simulator.inputsDesc")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="sim-price" className="text-xs">{t("admin.simulator.planPrice")}</Label>
              <Input
                id="sim-price"
                type="number"
                min={0}
                step={1}
                value={planPrice}
                onChange={(event) => setPlanPrice(Number(event.target.value))}
                className="h-8 font-mono text-xs"
              />
            </div>
            {fields.map((field) => (
              <div key={field.key} className="space-y-1.5">
                <Label htmlFor={`sim-${field.key}`} className="text-xs">{field.label}</Label>
                <Input
                  id={`sim-${field.key}`}
                  type="number"
                  min={0}
                  step={field.step}
                  value={usage[field.key]}
                  onChange={(event) => setUsage((current) => ({ ...current, [field.key]: Number(event.target.value) }))}
                  className="h-8 font-mono text-xs"
                />
              </div>
            ))}
            <label className="flex items-center gap-2 pt-1 text-xs font-medium">
              <Switch checked={includeFixed} onCheckedChange={setIncludeFixed} aria-label={t("admin.simulator.includeFixed")} />
              <span>{t("admin.simulator.includeFixed")}</span>
            </label>
          </CardContent>
        </Card>

        <div className="space-y-4 lg:col-span-2">
          <div className="grid gap-4 md:grid-cols-3">
            <KpiMetricCard label={t("admin.simulator.kpiCost")} value={`$${usd(costMicros)}`} icon={<Coins className="size-4" />} subtitle={t("admin.simulator.kpiCostSub")} mono />
            <KpiMetricCard
              label={t("admin.simulator.kpiMargin")}
              value={signedUsd(marginMicros)}
              icon={<TrendingUp className="size-4" />}
              subtitle={marginMicros >= 0 ? t("admin.simulator.profitable") : t("admin.simulator.loss")}
              mono
            />
            <KpiMetricCard
              label={t("admin.simulator.kpiMarginPct")}
              value={`${marginPct.toFixed(1)}%`}
              icon={<Percent className="size-4" />}
              subtitle={t("admin.simulator.kpiMarginPctSub").replace("{price}", usd(priceMicros))}
              mono
            />
          </div>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base font-semibold">{t("admin.simulator.breakEvenTitle")}</CardTitle>
              <CardDescription className="text-xs">{t("admin.simulator.breakEvenDesc")}</CardDescription>
            </CardHeader>
            <CardContent>
              {breakEvenRequests > 0 ? (
                <p className="font-mono text-sm font-semibold">
                  {compact(Math.floor(breakEvenRequests))} {t("admin.simulator.requestsUnit")}
                </p>
              ) : (
                <p className="font-mono text-sm font-semibold">{t("admin.simulator.breakEvenNone")}</p>
              )}
              <p className="mt-1 text-[11px] text-muted-foreground">
                {t("admin.simulator.breakEvenNote").replace("{marginal}", `$${(perRequestMicros / 1_000_000).toFixed(6)}`)}
              </p>
            </CardContent>
          </Card>
        </div>
      </div>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">{t("admin.simulator.breakdownTitle")}</CardTitle>
          <CardDescription className="text-xs">{t("admin.simulator.breakdownDesc")}</CardDescription>
        </CardHeader>
        <CardContent>
          <DataTable
            rows={lines}
            columns={columns}
            getRowId={(line) => line.sku}
            emptyState={
              <div className="flex flex-col items-center gap-2 py-10 text-center">
                <Calculator className="size-10 text-muted-foreground/60" aria-hidden="true" />
                <span className="text-sm font-medium">{t("admin.simulator.noLines")}</span>
              </div>
            }
          />
        </CardContent>
      </Card>
    </PageContent>
  );
}
