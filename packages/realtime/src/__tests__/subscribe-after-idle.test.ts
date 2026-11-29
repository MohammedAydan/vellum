import { describe, it, expect } from "vitest";
import { OutboxPoller } from "../outbox-poller.js";
import type { PgNotifyBus } from "../pg-notify-pubsub.js";

const P = "11111111-1111-1111-1111-111111111111";
const bus: PgNotifyBus = { async publish() {}, async subscribe() { return () => {}; }, async close() {} };

/**
 * A project that sat idle on an instance is restarted "from the current position" when a client
 * connects. That restart must not move the watermark past a write made right after the client
 * subscribed, or the first events after subscribing are lost.
 */
describe("outbox poller: first events after a client connects to an idle project", () => {
  it("delivers a row written between the session start hook and the next poll", async () => {
    let head = 10;
    const rows: Array<{ seqId: string; projectId: string }> = [];
    const store = {
      queryOutboxSafeWatermark: async () => String(head),
      queryOutboxSince: async (_c: unknown, after: string, upper?: string) =>
        rows.filter((r) => BigInt(r.seqId) > BigInt(after) && (upper === undefined || BigInt(r.seqId) <= BigInt(upper))),
    };
    const delivered: string[] = [];
    const connections = new Map<string, { authenticated: boolean; closed: boolean; projectId: string }>();
    const poller = new OutboxPoller({
      bus,
      dataStore: store as never,
      sink: {
        connections,
        notifyCommittedEvents: async (_p: string, evs: Array<{ seqId: string }>) => { for (const e of evs) delivered.push(e.seqId); },
      } as never,
      pollIntervalMs: 60,
    });
    await poller.start();

    // 1. A client was connected once, then left: the tenant becomes idle on this instance.
    connections.set("s1", { authenticated: true, closed: false, projectId: P });
    poller.initializeTenantNow(P);
    await new Promise((r) => setTimeout(r, 150));
    connections.clear();
    await new Promise((r) => setTimeout(r, 250));

    // 2. A new client connects: the hook fixes the watermark at the current head.
    head = 20;
    connections.set("s2", { authenticated: true, closed: false, projectId: P });
    poller.initializeTenantNow(P);
    await new Promise((r) => setTimeout(r, 10));

    // 3. A write lands right after the subscription snapshot, before the next poll tick.
    head = 21;
    rows.push({ seqId: "21", projectId: P });

    await new Promise((r) => setTimeout(r, 400));
    expect(delivered).toContain("21");
    await poller.stop();
  });
});
