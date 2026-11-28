# 17 — Platform cost accounting (P0)

> **Status:** P0 of the admin cost console. Meters what the platform spends and
> prices it against a versioned, vendor-neutral price book. Nothing here changes
> what customers are charged: the plan table in [16](./16-metering-and-billing.md)
> stays the customer-facing contract.

## What this adds

| Piece | Where | What it does |
| :-- | :-- | :-- |
| `PlatformUsageMeter` | `packages/observability/src/platform-usage-meter.ts` | O(1) in-memory counters per minute bucket and project. Synchronous, allocation-bounded, never throws. |
| Request middleware | `apps/api/src/middleware/platform-usage.ts` | Counts every request by class (read/write/other), the handler's CPU time, and bytes in/out. Wraps the whole app, not just the document plane. |
| Persistence | `apps/api/src/platform-usage-flush.ts` | One batched `UNNEST` upsert per flush into `platform_usage_minute`; a daily rollup into `platform_usage_daily` plus 90-day retention on the maintenance tick. |
| Cost model | `packages/billing/src/platform-cost.ts` | Integer micro-USD pricing with ceiling division, included allowances and an explicit `unpricedSkus` list. |
| Routes | `apps/api/src/routes/platform-cost.ts` | `GET /v1/admin/cost/{usage,summary,projects,price-book}` and `POST /v1/admin/cost/price-book`. |
| Tables | `packages/database-control/migrations/0021_platform_cost_accounting.sql` | `platform_usage_minute`, `platform_usage_daily`, `platform_price_book`. |
| Generic rate card | `packages/database-control/migrations/0022_platform_price_book_generic.sql` | Replaces the first seed with ten vendor-neutral SKUs under `provider = 'cloud'`, each a modeled market average the main admin can edit. |

## Invariants

- **Counters only.** No document payload, no request body, no header values. The
  only identifier stored is the project UUID; the zero UUID is the platform-wide
  scope (console, admin, auth and anything the platform does for itself).
- **No hot-path I/O.** Recording is a map mutation. Writes happen on the 60 s
  flush, outside any request.
- **Money is integer micro-USD.** Every division is ceiling division; floating
  point never touches a money value.
- **A cost always carries its basis.** Each line is `meter` (our own counters) or
  `estimate` (derived), and the summary carries an `accuracy` block whose level
  is `modeled`: the numbers are computed from real usage against a modeled rate
  card, and the block says so instead of implying a vendor invoice.
- **A missing price is visible.** Usage with no price-book entry comes back in
  `unpricedSkus` instead of being silently dropped from the total.

## Price book

Rates are rows, not constants: `(provider, sku, unit, unit_size, price_micros,
included_units, effective_from, source_url)`. Reads take the newest row per
`(provider, sku)` at or before the requested day, so a rate change never rewrites
history. Writes append a new effective-dated row and emit a
`platform.price_book.upsert` audit entry. `unit_size` turns per-million pricing
into integer math: a request costs `price_micros / unit_size`.

The card is vendor-neutral on purpose. The platform is not staying on one host or
one database vendor, so no rate may depend on a specific provider's page or
billing API. Ten SKUs ship under a single `provider = 'cloud'`, each a modeled
market average for the resource class it prices, with
`source_url = 'internal:modeled-market-average'` and a note stating the rate:

| SKU | Unit | Modeled rate |
| :-- | :-- | :-- |
| `platform_base_fee` | month | $2.00 fixed platform base |
| `server_instance_hour` | hour | $0.045 (small always-on server) |
| `http_requests` | request | $0.90 per million |
| `compute_invocations` | invocation | $0.20 per million |
| `compute_cpu_hour` | cpu_ms | $0.05 per CPU-hour |
| `compute_memory_gb_hour` | gb_hour | $0.006 per GB-hour |
| `network_egress` | byte | $0.09 per GB |
| `database_compute` | cu_hour | $0.12 per CU-hour |
| `database_storage` | byte_month | $0.115 per GB-month |
| `database_network` | byte | $0.09 per GB |

The main admin edits any of these in the console. Because the card is editable
and effective-dated, moving hosts changes the rate rows, not the code, and past
days keep the rates that applied to them.

## How usage becomes a cost

`quantitiesFromCounters` maps the meter onto SKUs: every request class counts
toward `http_requests` and `compute_invocations`, handler CPU time toward
`compute_cpu_hour`, response bytes toward `network_egress`, and the latest stored
bytes toward `database_storage` (basis `estimate`).

Two lines are the fixed monthly floor and are priced separately from any project,
so they never distort the per-project ranking: one `platform_base_fee` and 730
`server_instance_hour`. `FIXED_MONTHLY_QUANTITIES` holds them; the summary adds
them, the per-project views do not. The console toggle to allocate that fixed
line across projects by usage share is a presentation choice over the same
numbers.

## What is modeled, and what is not measured

- **Database compute (CU-hours)** is not derivable from our own counters, so no
  `database_compute` quantity is produced yet; the rate exists for when a
  measurement lands.
- **Database network transfer** is not the same as our response bytes, so it is
  not priced yet.
- **Stored bytes** come from `project_usage_daily` and are labelled `estimate`.
- **CPU time and byte counts** are ours, measured in-process, basis `meter`.

The summary reports `accuracy.level = "modeled"` with its reasons: real usage,
modeled rates, no vendor invoice. There is no reconciliation job and no vendor
billing integration; accuracy improves by tightening the rate card and the
counter coverage, not by reading someone's invoice.
