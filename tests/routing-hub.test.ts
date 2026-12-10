import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signCallback } from "../src/decision";
import type { Env } from "../src/types";
import { input } from "./fixtures";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

const adapterUrl = "https://adapter.example.com/cresset";
const adapterSecret = "test-adapter-placeholder";

describe("notification routing through the Hub", () => {
  let db: DatabaseSync;
  let env: Env;
  let ctx: DurableObjectState;
  let hub: InstanceType<typeof Hub>;
  let upstream: ReturnType<typeof vi.fn<typeof fetch>>;
  let setAlarm: ReturnType<typeof vi.fn>;
  let adapterStatus = 200;
  const admin = "test-admin-placeholder";
  const start = new Date("2026-11-07T12:00:00.000Z");

  function boot(withAdapter: boolean): void {
    env = { ADMIN_TOKEN: admin, TELEGRAM_BOT_TOKEN: "test-bot-placeholder", TELEGRAM_WEBHOOK_SECRET: "w", TELEGRAM_CHAT_ID: "123", ...(withAdapter ? { DISCORD_ADAPTER_URL: adapterUrl, DISCORD_ADAPTER_SECRET: adapterSecret } : {}) } as Env;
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
    setAlarm = vi.fn();
    ctx = { storage: { sql, setAlarm }, blockConcurrencyWhile: async (callback: () => Promise<void>) => callback() } as unknown as DurableObjectState;
    adapterStatus = 200;
    upstream = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      if (String(url) === adapterUrl) return new Response("{}", { status: adapterStatus });
      return Response.json({ ok: true, result: String(url).endsWith("/sendMessage") ? { message_id: 42 } : true });
    });
    vi.stubGlobal("fetch", upstream);
    boot(true);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    db.close();
  });

  function request(path: string, method = "GET", token?: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    return hub.fetch(new Request(`https://cresset.test${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  }

  async function token(name = "bot"): Promise<string> {
    return (await (await request("/v1/sources", "POST", admin, { name })).json<{ token: string }>()).token;
  }

  const post = (t: string, extra: Record<string, unknown>) => request("/v1/events", "POST", t, { ...input, ...extra });
  const telegramCalls = () => upstream.mock.calls.filter(([url]) => String(url).includes("api.telegram.org"));
  const adapterCalls = () => upstream.mock.calls.filter(([url]) => String(url) === adapterUrl);
  const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
  const outbox = () => db.prepare("SELECT * FROM outbox ORDER BY created_at, rowid").all() as { state: string; attempts: number; payload: string; next_at: string | null }[];

  it("keeps an event without hints on Telegram exactly as before", async () => {
    const t = await token();
    const response = await post(t, {});
    expect(await response.json()).toMatchObject({ delivered: true, routes: { telegram: true, discord: [], digest: false } });
    expect(telegramCalls()).toHaveLength(1);
    expect(outbox()).toHaveLength(0);
  });

  it("queues urgent admin items for Discord instead of Telegram and stores the hints", async () => {
    const t = await token();
    const response = await post(t, { severity: "actionable", scope: "admins", kind: "triage", project: "sample-project", repo: "example/sample-project", body: "Full report text", thread_key: "issue-42", link: "https://example.com/42" });
    expect(await response.json()).toMatchObject({ delivered: false, routes: { telegram: false, discord: ["admins", "admins-chatter"] } });
    expect(telegramCalls()).toHaveLength(0);
    expect(JSON.parse(outbox()[0]?.payload ?? "{}")).toMatchObject({ kind: "triage", tier: 3, severity: "warning", destinations: ["admins", "admins-chatter"], thread_key: "issue-42", body: "Full report text" });
    const { id } = (await (await request("/v1/events?limit=1", "GET", admin)).json<{ events: { id: string }[] }>()).events[0] ?? { id: "" };
    expect(await (await request(`/v1/events/${id}`, "GET", admin)).json()).toMatchObject({ scope: "admins", kind: "triage", project: "sample-project", repo: "example/sample-project", body: "Full report text", link: "https://example.com/42" });
    expect(setAlarm).toHaveBeenCalled();
  });

  it("posts a signed request to the adapter on the alarm and records the delivery", async () => {
    const t = await token();
    await post(t, { severity: "informational", scope: "admins", body: "Details" });
    await hub.alarm();
    const call = adapterCalls()[0];
    const init = call?.[1] as RequestInit & { headers: Record<string, string> };
    expect(init.redirect).toBe("manual");
    expect(init.headers["x-cresset-signature"]).toBe(await signCallback(adapterSecret, init.headers["x-cresset-timestamp"] ?? "", String(init.body)));
    expect(JSON.parse(String(init.body))).toMatchObject({ action: "post", destinations: ["admins-chatter"], title: "Database unavailable" });
    expect(outbox()[0]).toMatchObject({ state: "sent", attempts: 1, next_at: null });
    expect(db.prepare("SELECT route, status FROM deliveries WHERE route = 'discord.post'").get()).toEqual({ route: "discord.post", status: "sent" });
  });

  it("also notifies Telegram for a critical admin item", async () => {
    const t = await token();
    const response = await post(t, { severity: "critical", scope: "admins" });
    expect(await response.json()).toMatchObject({ delivered: true, routes: { telegram: true, discord: ["admins"] } });
    expect(telegramCalls()).toHaveLength(1);
  });

  it("retries a down adapter with backoff, then tells the owner and keeps the event", async () => {
    const t = await token();
    await post(t, { severity: "actionable", scope: "admins" });
    adapterStatus = 503;
    const waits = [60 * 1000, 5 * 60 * 1000, 30 * 60 * 1000, 2 * 60 * 60 * 1000, 6 * 60 * 60 * 1000];
    for (const wait of waits) {
      await hub.alarm();
      expect(outbox()[0]?.state).toBe("pending");
      advance(wait);
    }
    upstream.mockClear();
    await hub.alarm();
    expect(outbox()[0]).toMatchObject({ state: "failed", attempts: 6, next_at: null });
    expect(JSON.stringify(telegramCalls().map(([, init]) => init?.body))).toContain("Gave up posting to Discord after 6 tries");
    expect(db.prepare("SELECT count(*) AS count FROM deliveries WHERE route = 'discord.post' AND status = 'failed'").get()?.count).toBe(6);
  });

  it("falls back to Telegram for urgent admin items when no adapter is configured", async () => {
    boot(false);
    const t = await token();
    expect(await (await post(t, { severity: "actionable", scope: "admins" })).json()).toMatchObject({ delivered: true, routes: { telegram: true, discord: [] } });
    expect(await (await post(t, { severity: "informational", scope: "admins", host: "other" })).json()).toMatchObject({ delivered: false, routes: { telegram: false, discord: [] } });
    expect(outbox()).toHaveLength(0);
  });

  it("does not resend Telegram or the Discord post when an admin event merges", async () => {
    const t = await token();
    await post(t, { severity: "actionable", scope: "admins" });
    const again = await post(t, { severity: "actionable", scope: "admins" });
    expect(await again.json()).toMatchObject({ deduped: true, delivered: false });
    expect(outbox()).toHaveLength(1);
    expect(telegramCalls()).toHaveLength(0);
  });

  it("holds digest items and posts one weekly digest to the chatter forum", async () => {
    const t = await token();
    await post(t, { kind: "digest", scope: "admins", severity: "informational", title: "Bot PR merged", project: "widget" });
    await post(t, { kind: "digest", scope: "admins", severity: "informational", title: "Release credit sent", host: "other" });
    await hub.alarm();
    expect(outbox()).toHaveLength(0);
    advance(7 * 24 * 60 * 60 * 1000);
    await hub.alarm();
    const rows = outbox();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.payload ?? "{}")).toMatchObject({ kind: "digest", title: "Weekly digest: 2 items", destinations: ["admins-chatter"] });
    expect(rows[0]?.state).toBe("sent");
    expect(adapterCalls()).toHaveLength(1);
    advance(7 * 24 * 60 * 60 * 1000);
    await hub.alarm();
    expect(outbox()).toHaveLength(1);
  });

  it("keeps the digest waiting while no adapter is configured", async () => {
    boot(false);
    const t = await token();
    await post(t, { kind: "digest", scope: "admins", severity: "informational" });
    advance(8 * 24 * 60 * 60 * 1000);
    await hub.alarm();
    expect(db.prepare("SELECT digested_at FROM events").get()?.digested_at).toBeNull();
    boot(true);
    await hub.alarm();
    expect(outbox()).toHaveLength(1);
  });
});
