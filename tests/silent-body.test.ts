import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dmPayload } from "../src/route";
import { DEFAULT_PUSH_SETTINGS } from "../src/pushsettings";
import { decide, delivery, matches, parseRoutingConfig, seedConfig, silentDm, specificity } from "../src/routing";
import type { RoutableEvent, RoutingConfig } from "../src/routing";
import type { Env } from "../src/types";
import { input, storedEvent } from "./fixtures";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

const ctx = { now: new Date("2026-11-07T12:00:00.000Z"), mutes: {}, discordReady: true };
const event = (overrides: Partial<RoutableEvent> = {}): RoutableEvent => ({ source: "augur", host: "alpha", component: "usage", class: "quota", project: null, kind: "alert", scope: "owner", tier: 3, category: "usage", has_body: false, ...overrides });
const seed = (): RoutingConfig => parseRoutingConfig(seedConfig(DEFAULT_PUSH_SETTINGS));

function quietConfig(match: Record<string, unknown> = { source: "*" }): RoutingConfig {
  const base = seed();
  return parseRoutingConfig({
    ...base,
    channels: [...base.channels, { id: "dm-owner", name: "Owner DM", kind: "discord_dm", enabled: true, config: { recipient: "owner" } }],
    routes: [...base.routes, { id: "quiet", name: "Quiet", steps: [{ channel: "telegram", silent: true }, { channel: "dm-owner", silent: true }] }],
    rules: [{ id: "quiet-rule", name: "quiet-rule", match, route: "quiet" }, ...base.rules],
  });
}

describe("has_body in a rule match", () => {
  it("matches only events with or without a body, and narrows the rule", () => {
    expect(matches({ has_body: true }, event({ has_body: true }))).toBe(true);
    expect(matches({ has_body: true }, event({ has_body: false }))).toBe(false);
    expect(matches({ has_body: false }, event({ has_body: false }))).toBe(true);
    expect(matches({ has_body: false }, event({ has_body: true }))).toBe(false);
    expect(specificity({ has_body: true })).toBeGreaterThan(specificity({}));
  });

  it("lets a body-carrying event take a different route", () => {
    const config = quietConfig({ source: "*", has_body: true });
    expect(decide(config, event({ has_body: true }), ctx).rule?.id).toBe("quiet-rule");
    expect(decide(config, event({ has_body: false }), ctx).rule?.id).not.toBe("quiet-rule");
  });
});

describe("a silent step", () => {
  it("marks the Telegram and DM steps silent below tier 1", () => {
    const decision = decide(quietConfig(), event({ tier: 2 }), ctx);
    expect(delivery(decision)).toMatchObject({ telegram: true, telegramSilent: true });
    expect(silentDm(decision)).toEqual(["owner"]);
  });

  it("is ignored at tier 1, so a critical still buzzes", () => {
    const decision = decide(quietConfig(), event({ tier: 1 }), ctx);
    expect(delivery(decision).telegramSilent).toBeUndefined();
    expect(silentDm(decision)).toEqual([]);
  });

  it("leaves an ordinary step alone", () => {
    const decision = decide(seed(), event({ tier: 2 }), ctx);
    expect(delivery(decision).telegramSilent).toBeUndefined();
  });

  it("turns off the DM buzz for an error", async () => {
    const stored = await storedEvent({ tier: 2 });
    expect(dmPayload(stored, "owner").buzz).toBe(true);
    expect(dmPayload(stored, "owner", true).buzz).toBe(false);
  });

  it("defaults to false when a saved step has no silent field", () => {
    const config = parseRoutingConfig({ ...seed(), routes: [{ id: "log-only", name: "Log only", steps: [{ channel: "telegram" }] }, ...seed().routes.filter((route) => route.id !== "log-only")] });
    expect(config.routes.find((route) => route.id === "log-only")?.steps[0]).toEqual({ channel: "telegram", if_body: false, silent: false });
  });
});

describe("a silent step through the hub", () => {
  let db: DatabaseSync;
  let hub: InstanceType<typeof Hub>;
  let upstream: ReturnType<typeof vi.fn<typeof fetch>>;
  const admin = "test-admin-placeholder";

  beforeEach(() => {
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
    const hubCtx = { storage: { sql, setAlarm: vi.fn() }, blockConcurrencyWhile: async (callback: () => Promise<void>) => callback() } as unknown as DurableObjectState;
    const env = { ADMIN_TOKEN: admin, TELEGRAM_BOT_TOKEN: "test-bot-placeholder", TELEGRAM_WEBHOOK_SECRET: "test-webhook-placeholder", TELEGRAM_CHAT_ID: "123" } as Env;
    hub = new Hub(hubCtx, env);
    upstream = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ ok: true, result: { message_id: 42 } }));
    vi.stubGlobal("fetch", upstream);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    db.close();
  });

  const request = (path: string, method = "GET", token?: string, body?: unknown): Promise<Response> =>
    hub.fetch(new Request(`https://cresset.test${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));

  async function sendWith(config: RoutingConfig, severity: string): Promise<boolean> {
    const state = await (await request("/v1/routing", "GET", admin)).json<{ version: number }>();
    expect((await request("/v1/routing", "POST", admin, { config, label: "Quiet", base_version: state.version })).status).toBe(200);
    const made = await request("/v1/sources", "POST", admin, { name: "watchdog" });
    const token = (await made.json<{ token: string }>()).token;
    expect((await request("/v1/events", "POST", token, { ...input, severity })).status).toBe(201);
    const call = upstream.mock.calls.find(([url]) => String(url).endsWith("/sendMessage"));
    return JSON.parse(String(call?.[1]?.body)).disable_notification as boolean;
  }

  it("sends a quiet Telegram message for an error", async () => {
    expect(await sendWith(quietConfig(), "error")).toBe(true);
  });

  it("still buzzes for a critical", async () => {
    expect(await sendWith(quietConfig(), "critical")).toBe(false);
  });
});
