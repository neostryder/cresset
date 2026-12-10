import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_AUTOMATION, describeReminders, mergeAutomation, nextDailyAt, nextWeeklyAt, readAutomation, reminderNotBefore, reminderPlan } from "../src/automation";
import { DEFAULT_PUSH_SETTINGS } from "../src/pushsettings";
import { decide, parseRoutingConfig, routingConfigSchema, seedConfig, withPhase5 } from "../src/routing";
import type { RoutableEvent, RoutingConfig } from "../src/routing";
import type { Env } from "../src/types";
import { input } from "./fixtures";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

const secrets = {
  BLUEBUBBLES_URL: "https://bb.example.com",
  BLUEBUBBLES_PASSWORD: "test-bb-password-placeholder",
  BLUEBUBBLES_ACCESS_ID: "test-access-id-placeholder",
  BLUEBUBBLES_ACCESS_SECRET: "test-access-secret-placeholder",
  IMESSAGE_OWNER_ADDRESS: "+15555550123",
  FORWARDEMAIL_API_TOKEN: "test-mail-token-placeholder",
  EMAIL_FROM: "alerts@example.com",
  EMAIL_TO: "owner@example.com",
};

const ok = (status = 200) => new Response("{}", { status });
const event = (overrides: Partial<RoutableEvent> = {}): RoutableEvent => ({ source: "watchdog", host: "h", component: "c", class: "k", kind: "alert", scope: "owner", project: null, tier: 2, category: "health", has_body: false, ...overrides });
const ctx = { now: new Date("2026-11-14T19:00:00.000Z"), mutes: {}, discordReady: true };

function ladderConfig(base: RoutingConfig, rungs: { after_min: number; channels: string[] }[], repeat?: { every_min: number; times: number }): RoutingConfig {
  const route = {
    id: "ladder", name: "Ladder", hold: false, fallback: [],
    steps: [{ channel: "telegram" }],
    escalate: rungs.map((rung) => ({ after_min: rung.after_min, steps: rung.channels.map((channel) => ({ channel })) })),
    ...(repeat === undefined ? {} : { repeat }),
  };
  return { ...base, routes: [...base.routes, route] } as RoutingConfig;
}

describe("ladder decisions", () => {
  const base = withPhase5(parseRoutingConfig(seedConfig()));

  it("resolves each rung against the same safety rules as the first step", () => {
    const config = ladderConfig(base, [{ after_min: 5, channels: ["imessage-me"] }, { after_min: 10, channels: ["push", "email-me"] }]);
    const withRule = { ...config, rules: [{ id: "l", name: "L", enabled: true, match: { source: "watchdog", host: "h", component: "c", class: "k" }, route: "ladder", options: { mute: "respect", quiet: "respect" } }, ...config.rules] } as RoutingConfig;
    const decision = decide(withRule, event(), ctx);
    expect(decision.steps.map((step) => step.channel)).toEqual(["telegram"]);
    expect(decision.ladder?.map((rung) => [rung.after_min, rung.steps.map((step) => step.channel)])).toEqual([[5, ["imessage-me"]], [10, ["push", "email-me"]]]);
    const muted = decide(withRule, event({ tier: 3 }), { ...ctx, mutes: { watchdog: "2026-11-20T00:00:00.000Z" } });
    expect(muted.ladder?.every((rung) => rung.steps.every((step) => step.status === "skipped" && step.reason === "muted"))).toBe(true);
    const critical = decide(withRule, event({ tier: 1 }), { ...ctx, mutes: { watchdog: "2026-11-20T00:00:00.000Z" } });
    expect(critical.ladder?.every((rung) => rung.steps.every((step) => step.status === "send"))).toBe(true);
  });

  it("rejects a ladder that names a channel that does not exist or repeats a rung channel", () => {
    const config = ladderConfig(base, [{ after_min: 5, channels: ["nope"] }]);
    expect(routingConfigSchema.safeParse(config).success).toBe(false);
    const twice = ladderConfig(base, [{ after_min: 5, channels: ["imessage-me", "imessage-me"] }]);
    expect(routingConfigSchema.safeParse(twice).success).toBe(false);
    const fine = ladderConfig(base, [{ after_min: 5, channels: ["imessage-me"] }]);
    expect(routingConfigSchema.safeParse(fine).success).toBe(true);
  });
});

describe("reminder plan", () => {
  const ladder = { hold: false, ladder: [{ after_min: 5, steps: [] }, { after_min: 10, steps: [] }] };
  it("prefers a route's ladder, then its repeat, then the global rule, and leaves a held event alone", () => {
    const on = { ...DEFAULT_AUTOMATION.unacked, enabled: true };
    expect(reminderPlan({ ...ladder, repeat: { every_min: 20, times: 2 } }, 3, on)).toEqual({ kind: "ladder", first_min: 5, every_min: 20, times: 2 });
    expect(reminderPlan({ hold: false, repeat: { every_min: 7, times: 3 } }, 3, on)).toEqual({ kind: "repeat", first_min: 7, every_min: 7, times: 3 });
    expect(reminderPlan({ hold: false }, 2, on)).toEqual({ kind: "unacked", first_min: 60, every_min: 60, times: 3 });
    expect(reminderPlan({ hold: false }, 3, on)).toBeUndefined();
    expect(reminderPlan({ hold: false }, 2, DEFAULT_AUTOMATION.unacked)).toBeUndefined();
    expect(reminderPlan({ ...ladder, hold: true }, 1, on)).toBeUndefined();
  });

  it("describes a ladder in plain lines for the simulator", () => {
    const decision = { ladder: [{ after_min: 5, steps: [{ channel: "imessage-me", name: "iMessage", kind: "imessage" as const, status: "send" as const }] }, { after_min: 10, steps: [{ channel: "push", name: "Push", kind: "push" as const, status: "skipped" as const, reason: "quiet_hours" as const }] }] };
    const plan = { kind: "ladder" as const, first_min: 5, every_min: 30, times: 2 };
    expect(describeReminders(plan, decision)).toEqual(["If unacknowledged after 5 min: iMessage", "If unacknowledged after 15 min: no channel can send", "Then every 30 min, up to 2 more times"]);
  });
});

describe("settings", () => {
  it("merges a patch section by section and refuses an invalid value", () => {
    const merged = mergeAutomation(DEFAULT_AUTOMATION, { unacked: { enabled: true, every_min: 30 } });
    expect(merged?.unacked).toEqual({ enabled: true, max_tier: 2, every_min: 30, times: 3 });
    expect(merged?.flap).toEqual(DEFAULT_AUTOMATION.flap);
    expect(mergeAutomation(DEFAULT_AUTOMATION, { unacked: { every_min: 1 } })).toBeUndefined();
  });

  it("falls back to defaults for a missing or broken saved record", () => {
    expect(readAutomation(undefined)).toEqual(DEFAULT_AUTOMATION);
    expect(readAutomation("not json")).toEqual(DEFAULT_AUTOMATION);
    expect(readAutomation(JSON.stringify({ unacked: { enabled: true, every_min: 5000 }, flap: { enabled: false } })).unacked).toEqual(DEFAULT_AUTOMATION.unacked);
    expect(readAutomation(JSON.stringify({ flap: { enabled: false } })).flap).toEqual({ ...DEFAULT_AUTOMATION.flap, enabled: false });
  });

  it("holds a reminder due in quiet hours until they end, except tier 1 and a rule that ignores them", () => {
    const settings = { ...DEFAULT_PUSH_SETTINGS, quiet: true, quiet_from: "22:00", quiet_to: "07:00", tz: "America/Phoenix" };
    const night = new Date("2026-11-15T08:00:00.000Z");
    const morning = new Date("2026-11-15T14:00:00.000Z");
    expect(reminderNotBefore(settings, 2, true, night)).toBe(morning.getTime());
    expect(reminderNotBefore(settings, 1, true, night)).toBe(night.getTime());
    expect(reminderNotBefore(settings, 2, false, night)).toBe(night.getTime());
    expect(reminderNotBefore(settings, 2, true, new Date("2026-11-15T20:00:00.000Z"))).toBe(new Date("2026-11-15T20:00:00.000Z").getTime());
  });

  it("finds the next weekly and daily slots in the owner's time zone", () => {
    const after = new Date("2026-11-14T12:00:00.000Z");
    expect(new Date(nextWeeklyAt("America/Phoenix", 1, "08:00", after)).toISOString()).toBe("2026-11-16T15:00:00.000Z");
    expect(new Date(nextDailyAt("America/Phoenix", "10:00", after)).toISOString()).toBe("2026-11-14T17:00:00.000Z");
    expect(new Date(nextDailyAt("America/Phoenix", "04:00", after)).toISOString()).toBe("2026-11-15T11:00:00.000Z");
  });
});

type FakeSocket = { tags: string[]; sent: string[]; closed: boolean; send(text: string): void; close(): void; serializeAttachment(value: unknown): void; deserializeAttachment(): unknown };

describe("escalation ladders through the Hub", () => {
  let db: DatabaseSync;
  let env: Env;
  let hubCtx: DurableObjectState;
  let hub: InstanceType<typeof Hub>;
  let upstream: ReturnType<typeof vi.fn<typeof fetch>>;
  let sockets: FakeSocket[];
  let writes: number;
  const admin = "test-admin-placeholder";

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-14T19:00:00.000Z"));
    db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    writes = 0;
    const sql = {
      exec(query: string, ...values: (string | number | null)[]) {
        if (/^\s*(?:CREATE|ALTER)/.test(query)) {
          db.exec(query);
          return { toArray: () => [] };
        }
        const statement = db.prepare(query);
        if (/^\s*(?:INSERT|UPDATE|DELETE)/i.test(query)) {
          const result = statement.run(...values);
          writes += Number(result.changes);
          return { toArray: () => [] };
        }
        const rows = statement.all(...values);
        return { toArray: () => rows };
      },
    };
    sockets = [];
    hubCtx = {
      storage: { sql, setAlarm: vi.fn() },
      blockConcurrencyWhile: async (callback: () => Promise<void>) => callback(),
      getWebSockets: (tag?: string) => sockets.filter((socket) => !socket.closed && (tag === undefined || socket.tags.includes(tag))),
      getWebSocketAutoResponseTimestamp: () => new Date(),
    } as unknown as DurableObjectState;
    upstream = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const text = String(url);
      if (text.startsWith("https://bb.example.com/") || text.startsWith("https://api.forwardemail.net/")) return ok(200);
      return Response.json({ ok: true, result: { message_id: 42 } });
    });
    vi.stubGlobal("fetch", upstream);
    env = { ADMIN_TOKEN: admin, TELEGRAM_BOT_TOKEN: "test-bot-placeholder", TELEGRAM_WEBHOOK_SECRET: "w", TELEGRAM_CHAT_ID: "123", ...secrets } as Env;
    hub = new Hub(hubCtx, env);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    db.close();
  });

  const request = (path: string, method = "GET", token?: string, body?: unknown): Promise<Response> =>
    hub.fetch(new Request(`https://cresset.test${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  const calls = (prefix: string) => upstream.mock.calls.filter(([url]) => String(url).startsWith(prefix));
  const minutes = (n: number) => vi.setSystemTime(new Date(Date.now() + n * 60_000));
  const deliveries = (route: string) => db.prepare("SELECT status, detail FROM deliveries WHERE route = ? ORDER BY rowid").all(route) as { status: string; detail: string }[];
  const reminderRow = () => db.prepare("SELECT * FROM reminders").all() as { event_id: string; next_at: string; sent: number; rung: number }[];
  const sourceToken = async (name = "watchdog"): Promise<string> => (await (await request("/v1/sources", "POST", admin, { name })).json<{ token: string }>()).token;
  const fire = async (token: string, overrides: Record<string, unknown> = {}): Promise<{ id: string }> => (await request("/v1/events", "POST", token, { ...input, scope: "owner", severity: "critical", ...overrides })).json<{ id: string }>();

  async function useLadder(rungs: { after_min: number; channels: string[] }[], repeat?: { every_min: number; times: number }): Promise<void> {
    const state = await (await request("/v1/routing", "GET", admin)).json<{ version: number; config: RoutingConfig }>();
    const config = {
      ...ladderConfig(state.config, rungs, repeat),
      rules: [{ id: "ladder-rule", name: "Ladder", enabled: true, match: { source: "watchdog", host: "db-1", component: "postgres", class: "down" }, route: "ladder", options: { mute: "respect", quiet: "respect" } }, ...state.config.rules],
    };
    expect((await request("/v1/routing", "POST", admin, { config, label: "Ladder", base_version: state.version })).status).toBe(200);
  }

  it("walks the rungs on their own timing, then stops, and shows each step on the event", async () => {
    await useLadder([{ after_min: 5, channels: ["imessage-me"] }, { after_min: 10, channels: ["email-me"] }]);
    await fire(await sourceToken());
    expect(reminderRow()).toHaveLength(1);
    await hub.alarm();
    expect(calls("https://bb.example.com/")).toHaveLength(0);
    minutes(4);
    await hub.alarm();
    expect(calls("https://bb.example.com/")).toHaveLength(0);
    minutes(1);
    await hub.alarm();
    await hub.alarm();
    expect(calls("https://bb.example.com/")).toHaveLength(1);
    expect(calls("https://api.forwardemail.net/")).toHaveLength(0);
    expect(reminderRow()[0]).toMatchObject({ sent: 1, rung: 1 });
    minutes(9);
    await hub.alarm();
    expect(calls("https://api.forwardemail.net/")).toHaveLength(0);
    minutes(1);
    await hub.alarm();
    await hub.alarm();
    expect(calls("https://api.forwardemail.net/")).toHaveLength(1);
    expect(reminderRow()).toHaveLength(0);
    expect(deliveries("reminder")).toEqual([{ status: "sent", detail: "rung_1_of_2" }, { status: "sent", detail: "rung_2_of_2" }]);
    minutes(120);
    await hub.alarm();
    expect(calls("https://bb.example.com/")).toHaveLength(1);
  });

  it("stops the ladder when the event is acknowledged on any channel, and records which one", async () => {
    await useLadder([{ after_min: 5, channels: ["imessage-me"] }, { after_min: 10, channels: ["email-me"] }]);
    const { id } = await fire(await sourceToken());
    minutes(5);
    await hub.alarm();
    await hub.alarm();
    expect(calls("https://bb.example.com/")).toHaveLength(1);
    const reply = await request(`/v1/events/${id}/ack`, "POST", admin, { via: "console" });
    expect(reply.status).toBe(200);
    expect(reminderRow()).toHaveLength(0);
    expect(db.prepare("SELECT acked_via FROM events WHERE id = ?").get(id)).toEqual({ acked_via: "console" });
    minutes(30);
    await hub.alarm();
    expect(calls("https://api.forwardemail.net/")).toHaveLength(0);
  });

  it("stops the ladder from an agent token and names it", async () => {
    await useLadder([{ after_min: 5, channels: ["imessage-me"] }]);
    const first = await fire(await sourceToken(), { fingerprint: "one" });
    expect(reminderRow()).toHaveLength(1);
    const agent = (await (await request("/v1/sources", "POST", admin, { name: "claude-main", scope: "agent" })).json<{ token: string }>()).token;
    expect((await request(`/v1/events/${first.id}/ack`, "POST", agent, {})).status).toBe(200);
    expect(db.prepare("SELECT acked_via FROM events WHERE id = ?").get(first.id)).toEqual({ acked_via: "mcp:claude-main" });
    expect(reminderRow()).toHaveLength(0);
  });

  it("repeats the last rung after the ladder, up to the route's repeat count", async () => {
    await useLadder([{ after_min: 5, channels: ["imessage-me"] }], { every_min: 20, times: 2 });
    await fire(await sourceToken());
    minutes(5);
    await hub.alarm();
    await hub.alarm();
    expect(calls("https://bb.example.com/")).toHaveLength(1);
    expect(reminderRow()[0]).toMatchObject({ sent: 1, rung: 1 });
    minutes(20);
    await hub.alarm();
    await hub.alarm();
    minutes(20);
    await hub.alarm();
    await hub.alarm();
    expect(calls("https://bb.example.com/")).toHaveLength(3);
    expect(reminderRow()).toHaveLength(0);
    expect(deliveries("reminder").map((row) => row.detail)).toEqual(["rung_1_of_1", "reminder_1_of_2", "reminder_2_of_2"]);
    minutes(60);
    await hub.alarm();
    expect(calls("https://bb.example.com/")).toHaveLength(3);
  });

  it("keeps a push-only rung that falls in quiet hours waiting for the morning, without using it up", async () => {
    vi.setSystemTime(new Date("2026-11-15T07:00:00.000Z"));
    await useLadder([{ after_min: 5, channels: ["push"] }]);
    await request("/v1/push/settings", "POST", admin, { ...DEFAULT_PUSH_SETTINGS, quiet: true, quiet_from: "22:00", quiet_to: "07:00", tz: "America/Phoenix" });
    const { id } = await fire(await sourceToken(), { severity: "error" });
    minutes(5);
    await hub.alarm();
    const row = reminderRow()[0];
    expect(row).toMatchObject({ event_id: id, sent: 0, rung: 0 });
    expect(row?.next_at).toBe("2026-11-15T14:00:00.000Z");
    expect(deliveries("reminder")).toEqual([]);
  });

  it("breaks quiet hours for tier 1", async () => {
    vi.setSystemTime(new Date("2026-11-15T07:00:00.000Z"));
    await useLadder([{ after_min: 5, channels: ["imessage-me"] }]);
    await request("/v1/push/settings", "POST", admin, { ...DEFAULT_PUSH_SETTINGS, quiet: true, quiet_from: "22:00", quiet_to: "07:00", tz: "America/Phoenix" });
    await fire(await sourceToken(), { severity: "critical" });
    minutes(5);
    await hub.alarm();
    await hub.alarm();
    expect(calls("https://bb.example.com/")).toHaveLength(1);
  });

  it("applies the unacknowledged-reminder rule to alerts only, when it is on, and respects its tier limit", async () => {
    const token = await sourceToken();
    await fire(token, { fingerprint: "a", severity: "error" });
    expect(reminderRow()).toHaveLength(0);
    expect((await request("/v1/automation", "POST", admin, { unacked: { enabled: true, max_tier: 2, every_min: 30, times: 2 } })).status).toBe(200);
    const error = await fire(token, { fingerprint: "b", severity: "error" });
    await fire(token, { fingerprint: "c", severity: "warning" });
    await fire(token, { fingerprint: "d", severity: "error", kind: "notice" });
    const rows = reminderRow();
    expect(rows.map((row) => row.event_id)).toEqual([error.id]);
    expect(Date.parse(rows[0]!.next_at) - Date.now()).toBe(30 * 60_000);
  });

  it("exposes the settings, accepts a patch from the owner only, and rejects bad values", async () => {
    const read = await (await request("/v1/automation", "GET", admin)).json<{ settings: typeof DEFAULT_AUTOMATION }>();
    expect(read.settings).toEqual(DEFAULT_AUTOMATION);
    expect((await request("/v1/automation", "POST", await sourceToken("plain"), { flap: { enabled: false } })).status).toBe(401);
    expect((await request("/v1/automation", "POST", admin, { unacked: { every_min: 1 } })).status).toBe(422);
    expect((await request("/v1/automation", "POST", admin, {})).status).toBe(422);
    expect((await request("/v1/automation", "POST", admin, { flap: { enabled: false } })).status).toBe(200);
    expect((await (await request("/v1/automation", "GET", admin)).json<{ settings: typeof DEFAULT_AUTOMATION }>()).settings.flap.enabled).toBe(false);
  });

  it("stays inside the free plan's request budget when many reminders fall due at once", async () => {
    await useLadder([{ after_min: 5, channels: ["imessage-me", "email-me"] }]);
    const token = await sourceToken();
    for (let index = 0; index < 20; index += 1) await fire(token, { fingerprint: `f${index}`, title: `Alert ${index}` });
    minutes(5);
    let alarms = 0;
    const perAlarm: number[] = [];
    while ((reminderRow().length > 0 || (db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE state = 'pending'").get() as { n: number }).n > 0) && alarms < 60) {
      upstream.mockClear();
      await hub.alarm();
      perAlarm.push(upstream.mock.calls.length);
      alarms += 1;
    }
    expect(reminderRow()).toHaveLength(0);
    expect(Math.max(...perAlarm)).toBeLessThanOrEqual(50);
    expect(deliveries("reminder")).toHaveLength(20);
    expect(calls("https://bb.example.com/").length + perAlarm.length).toBeGreaterThan(0);
  });

  it("writes only a bounded number of rows for one escalation step", async () => {
    await request("/v1/automation", "POST", admin, { owner_digest: { enabled: false } });
    await useLadder([{ after_min: 5, channels: ["imessage-me"] }]);
    await fire(await sourceToken());
    minutes(5);
    const before = writes;
    await hub.alarm();
    // reminder state, its delivery row, the outbox row queued, then sent: its state, its delivery row, and the channel health
    expect(writes - before).toBeLessThanOrEqual(6);
    const quiet = writes;
    await hub.alarm();
    expect(writes - quiet).toBe(0);
  });
});
