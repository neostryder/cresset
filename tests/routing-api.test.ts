import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PUSH_SETTINGS } from "../src/pushsettings";
import { seedConfig, withPhase5, withPhase8 } from "../src/routing";
import type { RoutingConfig } from "../src/routing";
import type { Env } from "../src/types";
import { input } from "./fixtures";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

const adapterUrl = "https://adapter.example.com/cresset";
type State = { version: number | null; config: RoutingConfig; discord_targets: string[]; discord_recipient: string; versions: { id: number; label: string }[]; available: Record<string, boolean>; can_undo: boolean; can_redo: boolean };
type Sim = { event: { category: string }; decision: { rule: { id: string } | null; route: { id: string }; muted: boolean; steps: { channel: string; status: string; reason?: string }[]; shadowed: unknown[] } };

describe("routing API on the Hub", () => {
  let db: DatabaseSync;
  let env: Env;
  let ctx: DurableObjectState;
  let hub: InstanceType<typeof Hub>;
  let upstream: ReturnType<typeof vi.fn<typeof fetch>>;
  const admin = "test-admin-placeholder";
  const start = new Date("2026-11-07T12:00:00.000Z");

  function boot(withAdapter = true, settings: Partial<Env> = {}): void {
    env = { ADMIN_TOKEN: admin, TELEGRAM_BOT_TOKEN: "test-bot-placeholder", TELEGRAM_WEBHOOK_SECRET: "w", TELEGRAM_CHAT_ID: "123", ...(withAdapter ? { DISCORD_ADAPTER_URL: adapterUrl, DISCORD_ADAPTER_SECRET: "test-adapter-placeholder" } : {}), ...settings } as Env;
    hub = new Hub(ctx, env);
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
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
    ctx = { storage: { sql, setAlarm: vi.fn() }, blockConcurrencyWhile: async (callback: () => Promise<void>) => callback() } as unknown as DurableObjectState;
    upstream = vi.fn<typeof fetch>().mockImplementation(async (url) => (String(url) === adapterUrl ? new Response("{}") : Response.json({ ok: true, result: String(url).endsWith("/sendMessage") ? { message_id: 42 } : true })));
    vi.stubGlobal("fetch", upstream);
    boot();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    db.close();
  });

  const request = (path: string, method = "GET", token?: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    return hub.fetch(new Request(`https://cresset.test${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  };
  const state = async (path = "/v1/routing", method = "GET", body?: unknown): Promise<State> => (await request(path, method, admin, body)).json<State>();
  const sourceToken = async (name = "bot"): Promise<string> => (await (await request("/v1/sources", "POST", admin, { name })).json<{ token: string }>()).token;
  const post = (token: string, extra: Record<string, unknown>) => request("/v1/events", "POST", token, { ...input, ...extra });
  const telegramCalls = () => upstream.mock.calls.filter(([url]) => String(url).includes("api.telegram.org"));
  const outbox = () => db.prepare("SELECT payload FROM outbox ORDER BY rowid").all() as { payload: string }[];
  const eventCount = () => Number(db.prepare("SELECT count(*) AS n FROM events").get()?.n);
  const save = async (change: (config: RoutingConfig) => RoutingConfig, label = "Test edit"): Promise<Response> => {
    const current = await state();
    return request("/v1/routing", "POST", admin, { config: change(current.config), label, base_version: current.version });
  };

  it("seeds the rules on first run and serves them to the admin only", async () => {
    expect((await request("/v1/routing")).status).toBe(401);
    expect((await request("/v1/routing", "GET", await sourceToken())).status).toBe(401);
    const current = await state();
    expect(current).toMatchObject({ version: 1, can_undo: false, can_redo: false, versions: [{ id: 1, label: "Seed rules" }] });
    expect(current.config).toEqual(JSON.parse(JSON.stringify(withPhase8(withPhase5(seedConfig(DEFAULT_PUSH_SETTINGS))))));
    expect(current.available).toMatchObject({ telegram: true, "discord-admins": true, push: true });
    boot(false);
    expect((await state()).available).toMatchObject({ "discord-admins": false, telegram: true });
    expect(Number(db.prepare("SELECT count(*) AS n FROM routing_versions").get()?.n)).toBe(1);
  });

  it("seeds and validates configured destinations, recipient, toast machine, and time zone", async () => {
    db.exec("DELETE FROM channels; DELETE FROM routes; DELETE FROM rules; DELETE FROM routing_versions");
    boot(true, { DISCORD_TARGETS: " operations, reports, announcements, reports ", DISCORD_RECIPIENT: "on-call", TOAST_MACHINE: "workstation", PUSH_TIME_ZONE: "Europe/Paris" });
    const current = await state();
    expect(current.discord_targets).toEqual(["operations", "reports", "announcements"]);
    expect(current.discord_recipient).toBe("on-call");
    expect(current.config.channels.find((channel) => channel.kind === "toast")).toMatchObject({ name: "Desktop toast: workstation", config: { machine: "workstation" } });
    expect(current.config.channels.find((channel) => channel.kind === "push")?.config.tz).toBe("Europe/Paris");
    expect(await (await post(await sourceToken(), { scope: "admins", severity: "critical", body: "Details" })).json()).toMatchObject({ routes: { discord: ["operations", "reports"] } });
    expect((await save((config) => ({ ...config, channels: [...config.channels, { id: "dm", name: "Private", kind: "discord_dm", enabled: true, audience: "owner", config: {} }] }))).status).toBe(200);
    expect((await state()).config.channels.find((channel) => channel.id === "dm")?.config).toEqual({ recipient: "on-call" });
    expect((await save((config) => ({ ...config, channels: config.channels.map((channel) => channel.kind === "discord" ? { ...channel, config: { target: "admins" } } : channel) }))).status).toBe(422);
    expect((await request("/v1/routing/simulate", "POST", admin, { event: { scope: "admins", tier: 1 }, changes: [{ op: "set_channel_enabled", id: "discord-admins", enabled: false }] })).status).toBe(200);
    await post(await sourceToken("digest-sender"), { kind: "digest", scope: "admins" });
    vi.setSystemTime(new Date(start.getTime() + 8 * 24 * 3600_000));
    await hub.alarm();
    expect(upstream.mock.calls.filter(([url]) => url === adapterUrl).map(([, init]) => JSON.parse(String(init?.body)))).toContainEqual(expect.objectContaining({ kind: "digest", destinations: ["reports"] }));
  });

  it("keeps saved routing when destinations change and stops routing to retired targets", async () => {
    const current = await state();
    boot(true, { DISCORD_TARGETS: "operations" });
    expect((await state()).available["discord-admins"]).toBe(false);
    expect((await state()).config).toEqual(current.config);
    expect(await (await post(await sourceToken(), { scope: "admins", severity: "critical" })).json()).toMatchObject({ routes: { discord: [] } });
    expect(outbox()).toHaveLength(0);
    expect((await request("/v1/routing/restore", "POST", admin, { version: current.version })).status).toBe(200);
  });

  it("carries push settings saved before the rules existed into the push channel", async () => {
    db.exec("DELETE FROM channels; DELETE FROM routes; DELETE FROM rules; DELETE FROM routing_versions; DELETE FROM meta WHERE key IN ('routing_version', 'default_route')");
    db.prepare("INSERT INTO meta (key, value) VALUES ('push_settings', ?)").run(JSON.stringify({ ...DEFAULT_PUSH_SETTINGS, quiet: true, max_tier: 1 }));
    boot();
    const response = await request("/v1/push/settings", "GET", admin);
    expect(await response.json()).toMatchObject({ quiet: true, max_tier: 1 });
  });

  it("changes delivery when a rule changes, and never drops the stored event", async () => {
    const t = await sourceToken();
    expect(await (await post(t, { scope: "admins", severity: "critical" })).json()).toMatchObject({ rule: "admins-critical", route: "admins-critical", delivered: true });
    expect(outbox()).toHaveLength(1);
    const saved = await save((config) => ({ ...config, rules: config.rules.map((rule) => (rule.id === "admins-critical" ? { ...rule, route: "log-only" } : rule)) }), "Quiet admin critical");
    expect(saved.status).toBe(200);
    const before = eventCount();
    const response = await post(t, { scope: "admins", severity: "critical", host: "other" });
    expect(await response.json()).toMatchObject({ rule: "admins-critical", route: "log-only", delivered: false, routes: { telegram: false, discord: [] } });
    expect(eventCount()).toBe(before + 1);
    expect(outbox()).toHaveLength(1);
    expect(telegramCalls()).toHaveLength(1);
  });

  it("matches on the new category field, and derives it for senders that do not send one", async () => {
    const t = await sourceToken();
    await save((config) => ({ ...config, rules: [{ id: "usage-quiet", name: "Usage alerts are only stored", enabled: true, match: { category: "usage" }, route: "log-only", options: { mute: "respect", quiet: "respect" } }, ...config.rules] }));
    expect(await (await post(t, { category: "usage", host: "a" })).json()).toMatchObject({ rule: "usage-quiet", delivered: false });
    expect(await (await post(t, { class: "quota-low", host: "b" })).json()).toMatchObject({ rule: "usage-quiet" });
    expect(await (await post(t, { host: "c" })).json()).toMatchObject({ rule: "owner-telegram", delivered: true });
    expect(db.prepare("SELECT category FROM events ORDER BY created_at, rowid").all()).toEqual([{ category: "usage" }, { category: null }, { category: null }]);
    expect((await post(t, { category: "weather" })).status).toBe(400);
  });

  it("keeps an owner-scope event off every shared channel even when a rule points there", async () => {
    const t = await sourceToken();
    await save((config) => ({
      ...config,
      routes: config.routes.map((route) => (route.id === "telegram" ? { ...route, steps: [...route.steps, { channel: "discord-admins", if_body: false, silent: false }, { channel: "discord-community", if_body: false, silent: false }] } : route)),
    }));
    const response = await post(t, { scope: "owner", severity: "critical", body: "details" });
    expect(await response.json()).toMatchObject({ routes: { telegram: true, discord: [] } });
    expect(outbox()).toHaveLength(0);
    expect(await (await request("/v1/routing/simulate", "POST", admin, { event: { scope: "owner", tier: 1 } })).json<Sim>()).toMatchObject({ decision: { steps: expect.arrayContaining([{ channel: "discord-admins", name: "Discord #admins", kind: "discord", target: "admins", status: "skipped", reason: "owner_scope" }]) } });
  });

  it("never mutes tier 1, mutes the rest, and still stores muted events", async () => {
    const t = await sourceToken();
    await request("/v1/sources/bot/mute", "POST", admin, { hours: 2 });
    expect(await (await post(t, { severity: "error" })).json()).toMatchObject({ delivered: false, routes: { telegram: true } });
    expect(await (await post(t, { severity: "critical", host: "x" })).json()).toMatchObject({ delivered: true });
    expect(eventCount()).toBe(2);
    expect(telegramCalls()).toHaveLength(1);
    await save((config) => ({ ...config, rules: config.rules.map((rule) => ({ ...rule, options: { ...rule.options, mute: "ignore" as const } })) }));
    expect(await (await post(t, { severity: "error", host: "y" })).json()).toMatchObject({ delivered: true });
  });

  it("holds routed items for the weekly digest and never digests an owner-scope event", async () => {
    const t = await sourceToken();
    await save((config) => ({ ...config, rules: [{ id: "chatty", name: "Hold it", enabled: true, match: { source: "bot", tier_min: 4 }, route: "digest", options: { mute: "respect", quiet: "respect" } }, ...config.rules] }));
    await post(t, { scope: "admins", severity: "info", title: "Held admin item" });
    await post(t, { scope: "owner", severity: "info", host: "other", title: "Held owner item" });
    expect(db.prepare("SELECT title, held FROM events ORDER BY rowid").all()).toEqual([{ title: "Held admin item", held: 1 }, { title: "Held owner item", held: 1 }]);
    vi.setSystemTime(new Date(start.getTime() + 8 * 24 * 3600_000));
    await hub.alarm();
    const rows = outbox().map((row) => JSON.parse(row.payload) as { title: string; body: string });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.title).toBe("Weekly digest: 1 item");
    expect(rows[0]?.body).toContain("Held admin item");
    expect(rows[0]?.body).not.toContain("owner");
  });

  it("sends a notice at tier 5 silently, as a readable message", async () => {
    const t = await sourceToken();
    const response = await post(t, { kind: "notice", severity: 5, title: "Backup finished", description: "Short.", body: "All 12 files copied.\nNo errors." });
    expect(await response.json()).toMatchObject({ tier: 5, delivered: true });
    const body = JSON.parse(String(telegramCalls()[0]?.[1]?.body)) as { text: string; disable_notification: boolean };
    expect(body.disable_notification).toBe(true);
    expect(body.text).toBe("<b>Backup finished</b>\n\nAll 12 files copied.\nNo errors.");
    expect(await (await post(t, { severity: 5, host: "plain" })).json()).toMatchObject({ delivered: false });
  });

  describe("saving, undo, and history", () => {
    it("versions every save, offers undo and redo, and drops the undone branch after a new save", async () => {
      const rename = (name: string) => (config: RoutingConfig): RoutingConfig => ({ ...config, channels: config.channels.map((channel) => (channel.id === "telegram" ? { ...channel, name } : channel)) });
      expect((await save(rename("Telegram A"), "A")).status).toBe(200);
      const b = await (await save(rename("Telegram B"), "B")).json<State>();
      expect(b).toMatchObject({ version: 3, can_undo: true, can_redo: false });
      expect(b.versions.map((version) => version.label)).toEqual(["B", "A", "Seed rules"]);
      const undone = await state("/v1/routing/undo", "POST");
      expect(undone).toMatchObject({ version: 2, can_undo: true, can_redo: true });
      expect(undone.config.channels[0]?.name).toBe("Telegram A");
      expect((await state("/v1/routing/undo", "POST")).config.channels[0]?.name).toBe("Telegram: me");
      expect((await request("/v1/routing/undo", "POST", admin)).status).toBe(409);
      expect((await state("/v1/routing/redo", "POST")).config.channels[0]?.name).toBe("Telegram A");
      expect((await state("/v1/routing/restore", "POST", { version: 3 })).config.channels[0]?.name).toBe("Telegram B");
      await state("/v1/routing/restore", "POST", { version: 1 });
      const c = await (await save(rename("Telegram C"), "C")).json<State>();
      expect(c.versions.map((version) => version.label)).toEqual(["C", "Seed rules"]);
      expect(c.can_redo).toBe(false);
      expect((await request("/v1/routing/restore", "POST", admin, { version: 3 })).status).toBe(404);
      expect(Number(db.prepare("SELECT count(*) AS n FROM channels").get()?.n)).toBe(9);
    });

    it("rejects a stale save, an invalid config, and non-admin writers, leaving the rules alone", async () => {
      const current = await state();
      await save((config) => config);
      const stale = await request("/v1/routing", "POST", admin, { config: current.config, base_version: current.version });
      expect(stale.status).toBe(409);
      const invalid = await request("/v1/routing", "POST", admin, { config: { ...current.config, default_route: "nope" } });
      expect(invalid.status).toBe(422);
      expect(await invalid.json()).toMatchObject({ error: "invalid", issues: [{ path: "default_route", message: "unknown_route" }] });
      const t = await sourceToken();
      expect((await request("/v1/routing", "POST", t, { config: current.config })).status).toBe(401);
      for (const path of ["/v1/routing/undo", "/v1/routing/redo", "/v1/routing/restore", "/v1/routing/simulate", "/v1/channels/telegram/test"]) expect((await request(path, "POST", t, {})).status, path).toBe(401);
      expect((await state()).version).toBe(2);
    });

    it("saves the alert settings through the push channel as a version", async () => {
      const saved = await request("/v1/push/settings", "POST", admin, { ...DEFAULT_PUSH_SETTINGS, max_tier: 1, quiet: true });
      expect(await saved.json()).toMatchObject({ max_tier: 1, quiet: true });
      expect(await (await request("/v1/push/settings", "GET", admin)).json()).toMatchObject({ max_tier: 1, quiet: true });
      const current = await state();
      expect(current.config.channels.find((channel) => channel.id === "push")?.config).toMatchObject({ max_tier: 1, quiet: true });
      expect(current.versions[0]?.label).toBe("Alert settings");
      expect((await request("/v1/push/settings", "POST", admin, { ...DEFAULT_PUSH_SETTINGS, max_tier: 4 })).status).toBe(400);
    });
  });

  describe("simulator", () => {
    it("explains a fake event: rule, route, steps, shadowed rules, and the category it derived", async () => {
      const result = await (await request("/v1/routing/simulate", "POST", admin, { event: { scope: "admins", tier: 2, class: "quota-low", has_body: true } })).json<Sim>();
      expect(result.event.category).toBe("usage");
      expect(result.decision).toMatchObject({ rule: { id: "admins-urgent" }, route: { id: "admins-urgent" }, muted: false });
      expect(result.decision.steps.map((step) => [step.channel, step.status])).toEqual([["discord-admins", "send"], ["discord-admins-chatter", "send"], ["push", "send"]]);
      expect(result.decision.shadowed).toEqual([]);
      expect(upstream).not.toHaveBeenCalled();
      expect(outbox()).toHaveLength(0);
    });

    it("replays a stored event, and shows mutes and quiet hours at a chosen time", async () => {
      const t = await sourceToken();
      const id = (await (await post(t, { scope: "admins", severity: "error" })).json<{ id: string }>()).id;
      await request("/v1/sources/bot/mute", "POST", admin, { hours: 1 });
      const muted = await (await request("/v1/routing/simulate", "POST", admin, { event_id: id })).json<Sim>();
      expect(muted.decision).toMatchObject({ rule: { id: "admins-urgent" }, muted: true });
      expect(muted.decision.steps.some((step) => step.status === "send")).toBe(false);
      expect(muted.decision.steps.some((step) => step.reason === "muted")).toBe(true);
      await request("/v1/push/settings", "POST", admin, { ...DEFAULT_PUSH_SETTINGS, quiet: true });
      const quiet = await (await request("/v1/routing/simulate", "POST", admin, { event: { source: "other", scope: "owner", tier: 2 }, at: "2026-11-07T01:00:00.000Z" })).json<Sim>();
      expect(quiet.decision.steps.find((step) => step.channel === "push")?.reason).toBe("quiet_hours");
      const day = await (await request("/v1/routing/simulate", "POST", admin, { event: { source: "other", scope: "owner", tier: 2 }, at: "2026-11-07T20:00:00.000Z" })).json<Sim>();
      expect(day.decision.steps.find((step) => step.channel === "push")?.status).toBe("send");
    });

    it("rejects an unknown event and malformed input", async () => {
      expect((await request("/v1/routing/simulate", "POST", admin, { event_id: "5b0a7f1e-3c52-4c0e-9a41-1d7a2f6b8c90" })).status).toBe(404);
      expect((await request("/v1/routing/simulate", "POST", admin, {})).status).toBe(400);
      expect((await request("/v1/routing/simulate", "POST", admin, { event: { tier: 9 } })).status).toBe(400);
      expect((await request("/v1/routing/simulate", "POST", admin, { event: { colour: "red" } })).status).toBe(400);
    });
  });

  describe("channel tests", () => {
    it("tests Telegram, refuses shared channels, and reports push with no subscribers", async () => {
      expect(await (await request("/v1/channels/telegram/test", "POST", admin)).json()).toEqual({ ok: true, detail: "ok" });
      expect(JSON.parse(String(telegramCalls()[0]?.[1]?.body))).toMatchObject({ chat_id: "123", text: expect.stringContaining("Test message") });
      const shared = await request("/v1/channels/discord-community/test", "POST", admin);
      expect(shared.status).toBe(422);
      expect(await request("/v1/channels/nope/test", "POST", admin).then((r) => r.status)).toBe(404);
      expect(await (await request("/v1/channels/push/test", "POST", admin)).json()).toEqual({ ok: false, detail: "no_subscribers" });
      expect(upstream.mock.calls.filter(([url]) => String(url) === adapterUrl)).toHaveLength(0);
    });

    it("refuses a disabled channel", async () => {
      await save((config) => ({ ...config, channels: config.channels.map((channel) => (channel.id === "telegram" ? { ...channel, enabled: false } : channel)) }));
      expect((await request("/v1/channels/telegram/test", "POST", admin)).status).toBe(409);
      const t = await sourceToken();
      expect(await (await post(t, { severity: "critical" })).json()).toMatchObject({ delivered: false });
      expect(eventCount()).toBe(1);
    });
  });
});
