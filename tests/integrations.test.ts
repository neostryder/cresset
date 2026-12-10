import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { integrationSchema, summarize } from "../src/integrations";
import type { Env } from "../src/types";
import { input } from "./fixtures";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

type Row = { id: string; name: string; layer: string; mode: string; source: string | null; owner_chat: string | null; last_event_at: string | null; events_7d: number; bypasses: boolean };

describe("the integrations registry", () => {
  let db: DatabaseSync;
  let hub: InstanceType<typeof Hub>;
  const admin = "test-admin-placeholder";

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-14T12:00:00.000Z"));
    db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    const sql = {
      exec(query: string, ...values: (string | number | null)[]) {
        if (/^\s*(?:CREATE|ALTER)/.test(query)) {
          db.exec(query);
          return { toArray: () => [] };
        }
        const rows = db.prepare(query).all(...values);
        return { toArray: () => rows };
      },
    };
    const ctx = { storage: { sql, setAlarm: vi.fn() }, blockConcurrencyWhile: async (callback: () => Promise<void>) => callback() } as unknown as DurableObjectState;
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ ok: true, result: { message_id: 1 } })));
    hub = new Hub(ctx, { ADMIN_TOKEN: admin, TELEGRAM_BOT_TOKEN: "test-bot-placeholder", TELEGRAM_WEBHOOK_SECRET: "w", TELEGRAM_CHAT_ID: "123" } as Env);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    db.close();
  });

  const request = (path: string, method = "GET", token?: string, body?: unknown): Promise<Response> =>
    hub.fetch(new Request(`https://cresset.test${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  const list = async (): Promise<{ integrations: Row[]; summary: Record<string, number> }> => (await request("/v1/integrations", "GET", admin)).json();
  const sourceToken = async (name: string, scope = "send"): Promise<string> => (await (await request("/v1/sources", "POST", admin, { name, scope })).json<{ token: string }>()).token;

  const rows = [
    { id: "claude-notify", name: "Claude notify.py layer", layer: "shared", mode: "both", source: "claude-notify", owner_chat: "Cresset", machine: "alpha", path: "sample notify endpoint" },
    { id: "watchdog", name: "Watchdog", layer: "product", mode: "direct", owner_chat: "Watchdog" },
  ];

  it("is empty at first and an admin can seed it in bulk", async () => {
    expect(await list()).toEqual({ integrations: [], summary: { total: 0, direct: 0, both: 0, cresset: 0 }, default_mode: "cresset", unregistered: [] });
    const put = await request("/v1/integrations", "PUT", admin, { integrations: rows });
    expect(await put.json()).toEqual({ ok: true, created: 2, updated: 0 });
    const state = await list();
    expect(state.integrations.map((row) => row.id)).toEqual(["claude-notify", "watchdog"]);
    expect(state.summary).toEqual({ total: 2, direct: 1, both: 1, cresset: 0 });
    expect(state.integrations[1]).toMatchObject({ bypasses: true, source: null, last_event_at: null, events_7d: 0 });
    expect(state.integrations[0]).toMatchObject({ bypasses: false });
  });

  it("keeps order on a second seed and counts updates", async () => {
    await request("/v1/integrations", "PUT", admin, { integrations: rows });
    const again = await request("/v1/integrations", "PUT", admin, { integrations: [{ ...rows[1], mode: "both" }, rows[0], { id: "sample", name: "Sample", layer: "product" }] });
    expect(await again.json()).toEqual({ ok: true, created: 1, updated: 2 });
    const state = await list();
    expect(state.integrations.map((row) => row.id)).toEqual(["claude-notify", "watchdog", "sample"]);
    expect(state.integrations[1]?.mode).toBe("both");
  });

  it("reports the last event time and a week's activity from the sender's source", async () => {
    await request("/v1/integrations", "PUT", admin, { integrations: rows });
    const token = await sourceToken("claude-notify");
    await request("/v1/events", "POST", token, input);
    const state = await list();
    expect(state.integrations[0]).toMatchObject({ last_event_at: "2026-11-14T12:00:00.000Z", events_7d: 1 });
  });

  it("lets an admin change the mode and the owner chat, and delete a row", async () => {
    await request("/v1/integrations", "PUT", admin, { integrations: rows });
    const patched = await request("/v1/integrations/watchdog", "POST", admin, { mode: "both", owner_chat: "Watchdog chat" });
    expect(await patched.json()).toMatchObject({ ok: true, mode: "both" });
    expect((await list()).integrations[1]).toMatchObject({ mode: "both", owner_chat: "Watchdog chat", name: "Watchdog" });
    expect((await request("/v1/integrations/nope", "POST", admin, { mode: "both" })).status).toBe(404);
    expect((await request("/v1/integrations/watchdog", "POST", admin, {})).status).toBe(400);
    expect((await request("/v1/integrations/watchdog", "POST", admin, { mode: "everything" })).status).toBe(400);
    expect((await request("/v1/integrations/watchdog", "DELETE", admin)).status).toBe(200);
    expect((await request("/v1/integrations/watchdog", "DELETE", admin)).status).toBe(404);
  });

  it("rejects bad rows and duplicate ids", async () => {
    expect((await request("/v1/integrations", "PUT", admin, { integrations: [{ id: "Bad Id", name: "x", layer: "shared" }] })).status).toBe(400);
    expect((await request("/v1/integrations", "PUT", admin, { integrations: [{ id: "a", name: "x", layer: "unknown" }] })).status).toBe(400);
    expect((await request("/v1/integrations", "PUT", admin, { integrations: [{ id: "a", name: "x", layer: "shared" }, { id: "a", name: "y", layer: "shared" }] })).status).toBe(422);
    expect((await request("/v1/integrations", "PUT", admin, { integrations: [] })).status).toBe(400);
  });

  it("lets an agent read the registry but not write it, and shuts out a plain sender", async () => {
    await request("/v1/integrations", "PUT", admin, { integrations: rows });
    const agent = await sourceToken("claude-agent", "agent");
    const sender = await sourceToken("claude-notify");
    expect((await request("/v1/integrations", "GET", agent)).status).toBe(200);
    expect((await request("/v1/integrations", "PUT", agent, { integrations: rows })).status).toBe(401);
    expect((await request("/v1/integrations/watchdog", "POST", agent, { mode: "both" })).status).toBe(401);
    expect((await request("/v1/integrations", "GET", sender)).status).toBe(401);
    expect((await request("/v1/integrations", "GET")).status).toBe(401);
  });

  it("filters the event list by source and by a since time", async () => {
    const first = await sourceToken("claude-notify");
    const second = await sourceToken("augur-notify-relay");
    await request("/v1/events", "POST", first, input);
    await request("/v1/events", "POST", second, { ...input, component: "other" });
    const only = await (await request("/v1/events?source=claude-notify", "GET", admin)).json<{ events: { source: string }[] }>();
    expect(only.events.map((event) => event.source)).toEqual(["claude-notify"]);
    const future = await (await request("/v1/events?since=2026-11-14T13:00:00Z", "GET", admin)).json<{ events: unknown[] }>();
    expect(future.events).toEqual([]);
    const past = await (await request("/v1/events?since=2026-11-14T11:00:00Z", "GET", admin)).json<{ events: unknown[] }>();
    expect(past.events).toHaveLength(2);
    expect((await request("/v1/events?since=yesterday", "GET", admin)).status).toBe(400);
    expect((await request("/v1/events?source=bad%20name", "GET", admin)).status).toBe(400);
  });

  it("validates a row on its own and summarizes modes", () => {
    expect(integrationSchema.parse({ id: "a", name: "A", layer: "local" })).toMatchObject({ mode: "direct", source: null });
    expect(summarize([{ mode: "both" }, { mode: "cresset" }, { mode: "direct" }, { mode: "direct" }] as never)).toEqual({ total: 4, direct: 2, both: 1, cresset: 1 });
  });
});
