-- Vendor-neutral price book.
--
-- The platform is not staying on one cloud provider, so the cost model must not
-- be tied to one vendor's rate card or to reading vendor invoices. This
-- migration replaces the initial Vercel/Neon rows with a generic, modeled rate
-- card: representative public list prices for the resource classes the platform
-- consumes (requests, CPU, memory, egress, database compute, storage, network,
-- a small app server and a platform base fee).
--
-- The numbers are modeled market averages, not a quote and not an invoice. The
-- main admin edits them in the console; every new rate is an effective-dated row
-- with an audit entry, and nothing here is read from a provider's billing API.

DELETE FROM platform_price_book WHERE provider IN ('vercel', 'neon');

INSERT INTO platform_price_book (provider, sku, unit, unit_size, price_micros, included_units, effective_from, source_url, note)
VALUES
  ('cloud', 'platform_base_fee', 'month', 1, 2000000, 0, '2026-11-28T00:00:00Z', 'internal:modeled-market-average', 'Fixed monthly platform base (managed hosting seat)'),
  ('cloud', 'server_instance_hour', 'hour', 1, 45000, 0, '2026-11-28T00:00:00Z', 'internal:modeled-market-average', 'Small always-on application server, modeled at $0.045/hour'),
  ('cloud', 'http_requests', 'request', 1000000, 900000, 0, '2026-11-28T00:00:00Z', 'internal:modeled-market-average', 'Edge/CDN requests, modeled at $0.90 per million'),
  ('cloud', 'compute_invocations', 'invocation', 1000000, 200000, 0, '2026-11-28T00:00:00Z', 'internal:modeled-market-average', 'Serverless invocations, modeled at $0.20 per million'),
  ('cloud', 'compute_cpu_hour', 'cpu_ms', 3600000, 50000, 0, '2026-11-28T00:00:00Z', 'internal:modeled-market-average', 'Active CPU, modeled at $0.05 per CPU-hour'),
  ('cloud', 'compute_memory_gb_hour', 'gb_hour', 1, 6000, 0, '2026-11-28T00:00:00Z', 'internal:modeled-market-average', 'Provisioned function memory, modeled at $0.006 per GB-hour'),
  ('cloud', 'network_egress', 'byte', 1000000000, 90000, 0, '2026-11-28T00:00:00Z', 'internal:modeled-market-average', 'Public data transfer, modeled at $0.09 per GB'),
  ('cloud', 'database_compute', 'cu_hour', 1, 120000, 0, '2026-11-28T00:00:00Z', 'internal:modeled-market-average', 'Database compute, modeled at $0.12 per CU-hour'),
  ('cloud', 'database_storage', 'byte_month', 1000000000, 115000, 0, '2026-11-28T00:00:00Z', 'internal:modeled-market-average', 'Database storage, modeled at $0.115 per GB-month'),
  ('cloud', 'database_network', 'byte', 1000000000, 90000, 0, '2026-11-28T00:00:00Z', 'internal:modeled-market-average', 'Database network transfer, modeled at $0.09 per GB')
ON CONFLICT DO NOTHING;
