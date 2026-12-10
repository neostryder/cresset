import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signCallback } from "../src/decision";
import { DEFAULT_PUSH_SETTINGS } from "../src/pushsettings";
import { channelAvailable, decide, delivery, deliveryDm, parseRoutingConfig, seedConfig } from "../src/routing";
import type { RoutableEvent, RoutingConfig } from "../src/routing";
import type { Env } from "../src/types";
import { input } from "./fixtures";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

const ctx = { now: new Date("2026-11-07T12:00:00.000Z"), mutes: {}, discordReady: true };
const event = (overrides: Partial<RoutableEvent> = {}): RoutableEvent => ({ source: "claude-notify", host: "alpha", component: "notify", class: "notice", project: null, kind: "notice", scope: "owner", category: "job", tier: 2, has_body: false, ...overrides });

function withDm(): RoutingConfig {
  const seed = seedConfig(DEFAULT_PUSH_SETTINGS);
  return parseRoutingConfig({
    ...seed,
    channels: [...seed.channels, { id: "discord-dm-owner", name: "Discord DM: me", kind: "discord_dm", config: { recipient: "owner" } }],
    routes: [...seed.routes, { id: "dm", name: "Owner DM", steps: [{ channel: "discord-dm-owner" }] }],
    rules: [{ id: "claude-notify-dm", name: "Claude notices to my DM", match: { source: "claude-notify" }, route: "dm" }, ...seed.rules],
  });
}

describe("the discord_dm channel kind", () => {
  it("is an owner-audience channel whatever the saved audience says, and fills the default recipient", () => {
    const seed = seedConfig(DEFAULT_PUSH_SETTINGS);
    const config = parseRoutingConfig({ ...seed, channels: [...seed.channels, { id: "dm", name: "DM", kind: "discord_dm", audience: "shared", config: {} }] });
    const channel = config.channels.find((candidate) => candidate.id === "dm");
    expect(channel).toMatchObject({ kind: "discord_dm", audience: "owner", config: { recipient: "owner" } });
  });

  it("rejects an invalid recipient or extra settings", () => {
    const seed = seedConfig(DEFAULT_PUSH_SETTINGS);
    for (const config of [{ recipient: "Not A Label" }, { recipient: "owner", extra: 1 }, { recipient: 5 }]) {
      expect(() => parseRoutingConfig({ ...seed, channels: [...seed.channels, { id: "dm", name: "DM", kind: "discord_dm", config }] })).toThrow();
    }
  });

  it("delivers an owner-scope event to the DM, which the shared-channel guard never blocks", () => {
    const decision = decide(withDm(), event({ scope: "owner" }), ctx);
    expect(decision.route.id).toBe("dm");
    expect(decision.steps).toEqual([expect.objectContaining({ channel: "discord-dm-owner", kind: "discord_dm", recipient: "owner", status: "send" })]);
    expect(deliveryDm(decision)).toEqual(["owner"]);
    expect(delivery(decision)).toEqual({ telegram: false, discord: [], push: false });
  });

  it("skips the DM when the adapter is not configured, like any adapter channel", () => {
    const config = withDm();
    const channel = config.channels.find((candidate) => candidate.id === "discord-dm-owner")!;
    expect(channelAvailable(channel, { discordReady: false })).toBe(false);
    const decision = decide(config, event(), { ...ctx, discordReady: false });
    expect(decision.steps[0]).toMatchObject({ status: "skipped", reason: "unavailable" });
    expect(deliveryDm(decision)).toEqual([]);
  });

  it("is muted with its source like Telegram, except for tier 1", () => {
    const muted = { ...ctx, mutes: { "claude-notify": "2026-11-08T12:00:00.000Z" } };
    expect(deliveryDm(decide(withDm(), event({ tier: 3 }), muted))).toEqual([]);
    expect(deliveryDm(decide(withDm(), event({ tier: 1 }), muted))).toEqual(["owner"]);
  });

  it("leaves the seed routing unchanged", () => {
    expect(seedConfig(DEFAULT_PUSH_SETTINGS).channels.some((channel) => channel.kind === "discord_dm")).toBe(false);
  });
});

describe("the owner DM through the Hub", () => {
  let db: DatabaseSync;
  let env: Env;
  let hubCtx: DurableObjectState;
  let hub: InstanceType<typeof Hub>;
  let upstream: ReturnType<typeof vi.fn<typeof fetch>>;
  const admin = "test-admin-placeholder";
  const secret = "test-adapter-placeholder";
  const adapterUrl = "https://adapter.example.com/cresset";

  function boot(withAdapter = true): void {
    env = { ADMIN_TOKEN: admin, TELEGRAM_BOT_TOKEN: "test-bot-placeholder", TELEGRAM_WEBHOOK_SECRET: "w", TELEGRAM_CHAT_ID: "123", ...(withAdapter ? { DISCORD_ADAPTER_URL: adapterUrl, DISCORD_ADAPTER_SECRET: secret } : {}) } as Env;
    hub = new Hub(hubCtx, env);
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-07T12:00:00.000Z"));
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
    hubCtx = { storage: { sql, setAlarm: vi.fn() }, blockConcurrencyWhile: async (callback: () => Promise<void>) => callback() } as unknown as DurableObjectState;
    upstream = vi.fn<typeof fetch>().mockImplementation(async (url) => (String(url) === adapterUrl ? new Response("{}", { status: 200 }) : Response.json({ ok: true, result: { message_id: 42 } })));
    vi.stubGlobal("fetch", upstream);
    boot();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    db.close();
  });

  const request = (path: string, method = "GET", token?: string, body?: unknown): Promise<Response> =>
    hub.fetch(new Request(`https://cresset.test${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  const adapterCalls = () => upstream.mock.calls.filter(([url]) => String(url) === adapterUrl);
  const outbox = () => db.prepare("SELECT * FROM outbox ORDER BY created_at, rowid").all() as { state: string; payload: string }[];

  async function saveDm(): Promise<void> {
    const state = await (await request("/v1/routing", "GET", admin)).json<{ version: number }>();
    const saved = await request("/v1/routing", "POST", admin, { config: withDm(), label: "Add owner DM", base_version: state.version });
    expect(saved.status).toBe(200);
  }

  async function sourceToken(): Promise<string> {
    return (await (await request("/v1/sources", "POST", admin, { name: "claude-notify" })).json<{ token: string }>()).token;
  }

  it("saves the channel, reports it ready, and queues a signed DM for a matching event", async () => {
    await saveDm();
    const state = await (await request("/v1/routing", "GET", admin)).json<{ config: RoutingConfig; available: Record<string, boolean> }>();
    expect(state.available["discord-dm-owner"]).toBe(true);
    const token = await sourceToken();
    const response = await request("/v1/events", "POST", token, { ...input, scope: "owner", severity: "error" });
    expect(await response.json()).toMatchObject({ delivered: false, route: "dm" });
    expect(JSON.parse(outbox()[0]?.payload ?? "{}")).toMatchObject({ action: "dm", recipient: "owner", source: "claude-notify", level: "error", buzz: true, title: "Database unavailable" });
    await hub.alarm();
    const init = adapterCalls()[0]?.[1] as RequestInit & { headers: Record<string, string> };
    expect(init.headers["x-cresset-signature"]).toBe(await signCallback(secret, init.headers["x-cresset-timestamp"] ?? "", String(init.body)));
    expect(db.prepare("SELECT route, status FROM deliveries WHERE route = 'discord.dm'").get()).toEqual({ route: "discord.dm", status: "sent" });
    expect(outbox()[0]?.state).toBe("sent");
  });

  it("marks lower tiers as quiet", async () => {
    await saveDm();
    const token = await sourceToken();
    await request("/v1/events", "POST", token, { ...input, severity: "informational" });
    expect(JSON.parse(outbox()[0]?.payload ?? "{}")).toMatchObject({ action: "dm", level: "info", buzz: false });
  });

  it("sends a test DM from the Channels page and reports the adapter's answer", async () => {
    await saveDm();
    const ok = await request("/v1/channels/discord-dm-owner/test", "POST", admin, {});
    expect(await ok.json()).toEqual({ ok: true, detail: "sent" });
    expect(JSON.parse(String(adapterCalls()[0]?.[1]?.body))).toMatchObject({ action: "dm", recipient: "owner", source: "cresset", title: "Cresset test" });
    upstream.mockImplementation(async () => new Response("{}", { status: 400 }));
    expect(await (await request("/v1/channels/discord-dm-owner/test", "POST", admin, {})).json()).toEqual({ ok: false, detail: "http_400" });
  });

  it("reports the channel as not set up when no adapter is configured", async () => {
    boot(false);
    await saveDm();
    const state = await (await request("/v1/routing", "GET", admin)).json<{ available: Record<string, boolean> }>();
    expect(state.available["discord-dm-owner"]).toBe(false);
    expect(await (await request("/v1/channels/discord-dm-owner/test", "POST", admin, {})).json()).toEqual({ ok: false, detail: "no_adapter" });
  });
});
