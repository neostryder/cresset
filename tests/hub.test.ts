import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/types";
import { input } from "./fixtures";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");
const { default: worker, authorizedHeaders, oversizedLength, boundedBody } = await import("../src/worker");

describe("Hub routes with in-memory SQLite", () => {
  let db: DatabaseSync;
  let hub: InstanceType<typeof Hub>;
  let upstream: ReturnType<typeof vi.fn<typeof fetch>>;
  let ctx: DurableObjectState;
  let env: Env;
  const admin = "test-admin-placeholder";
  const webhookSecret = "test-webhook-placeholder";
  const bluebubblesSecret = "test-bluebubbles-placeholder";

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    const sql = {
      exec(query: string, ...values: (string | number | null)[]) {
        if (/^\s*(?:CREATE|ALTER)/.test(query)) {
          db.exec(query);
          return { toArray: () => [] };
        }
        const statement = db.prepare(query);
        const rows = statement.all(...values);
        return { toArray: () => rows };
      },
    };
    ctx = {
      storage: { sql },
      blockConcurrencyWhile: async (callback: () => Promise<void>) => callback(),
    } as unknown as DurableObjectState;
    env = { ADMIN_TOKEN: admin, TELEGRAM_BOT_TOKEN: "test-bot-placeholder", TELEGRAM_WEBHOOK_SECRET: webhookSecret, TELEGRAM_CHAT_ID: "123", BLUEBUBBLES_WEBHOOK_SECRET: bluebubblesSecret } as Env;
    hub = new Hub(ctx, env);
    upstream = vi.fn<typeof fetch>().mockImplementation(async (url) => Response.json({ ok: true, result: String(url).endsWith("/sendMessage") ? { message_id: 42 } : true }));
    vi.stubGlobal("fetch", upstream);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    db.close();
  });

  function request(path: string, method = "GET", token?: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    return hub.fetch(new Request(`https://cresset.test${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  }

  async function source(name = "monitor", budget = 500): Promise<{ id: string; token: string }> {
    const response = await request("/v1/sources", "POST", admin, { name, budget_per_day: budget });
    expect(response.status).toBe(201);
    return response.json();
  }

  async function telegram(body: unknown, secret = webhookSecret): Promise<Response> {
    return hub.fetch(new Request("https://cresset.test/v1/in/telegram", { method: "POST", headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": secret }, body: JSON.stringify(body) }));
  }

  function tableWrites(): number {
    return Number(db.prepare("SELECT total_changes() AS total").get()?.total);
  }

  it("serves health and forwards API requests to the singleton", async () => {
    const idFromName = vi.fn().mockReturnValue({});
    const get = vi.fn().mockReturnValue({ fetch: (value: Request) => hub.fetch(value) });
    const workerEnv = { HUB: { idFromName, get } } as unknown as Env;
    const health = await worker.fetch(new Request("https://cresset.test/health"), workerEnv);
    expect(await health.json()).toEqual({ ok: true });
    expect(get).not.toHaveBeenCalled();
    const response = await worker.fetch(new Request("https://cresset.test/v1/events"), workerEnv);
    expect(response.status).toBe(401);
    expect(get).not.toHaveBeenCalled();
    expect((await worker.fetch(new Request("https://cresset.test/v1/events", { headers: { Authorization: `Bearer ${admin}` } }), workerEnv)).status).toBe(200);
    expect(idFromName).toHaveBeenCalledWith("hub");
    expect(get).toHaveBeenCalledTimes(1);
    const missing = await worker.fetch(new Request("https://cresset.test/unknown"), workerEnv);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not_found" });
  });

  it("stores only a source token hash and protects source creation", async () => {
    expect((await request("/v1/sources", "POST", undefined, { name: "monitor" })).status).toBe(401);
    const created = await source();
    const row = db.prepare("SELECT * FROM sources").get();
    expect(row?.token_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(row?.token_hash === created.token).toBe(false);
    expect((await request("/v1/sources", "POST", admin, { name: "monitor" })).status).toBe(409);
    expect((await request("/v1/sources", "POST", created.token, { name: "other" })).status).toBe(401);
  });

  it("disables source tokens without deleting their source or events", async () => {
    const created = await source();
    const event = await (await request("/v1/events", "POST", created.token, input)).json<{ id: string }>();
    expect((await request("/v1/sources/monitor", "DELETE", created.token)).status).toBe(401);
    const missing = await request("/v1/sources/unknown", "DELETE", admin);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not_found" });
    expect(db.prepare("SELECT disabled_at FROM sources").get()?.disabled_at).toBeNull();
    const disabled = await request("/v1/sources/monitor", "DELETE", admin);
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toEqual({ ok: true });
    expect(db.prepare("SELECT id, disabled_at FROM sources").get()).toMatchObject({ id: created.id, disabled_at: expect.any(String) });
    for (const method of ["GET", "POST"]) {
      const rejected = await request("/v1/events", method, created.token, method === "POST" ? input : undefined);
      expect(rejected.status).toBe(401);
      expect(await rejected.json()).toEqual({ error: "unauthorized" });
    }
    expect(await (await request(`/v1/events/${event.id}`, "GET", admin)).json()).toMatchObject({ id: event.id, source: "monitor" });
    expect(db.prepare("SELECT accepted FROM source_daily_usage").get()?.accepted).toBe(1);
  });

  it("migrates existing sources and events with defaults and preserves their rows", async () => {
    const created = await source();
    const event = await (await request("/v1/events", "POST", created.token, input)).json<{ id: string }>();
    db.exec("ALTER TABLE sources DROP COLUMN disabled_at; ALTER TABLE events DROP COLUMN redacted");
    hub = new Hub(ctx, env);
    expect(db.prepare("SELECT id, disabled_at FROM sources").get()).toMatchObject({ id: created.id, disabled_at: null });
    expect(db.prepare("SELECT id, redacted FROM events").get()).toMatchObject({ id: event.id, redacted: 0 });
    hub = new Hub(ctx, env);
    expect((await request("/v1/events", "GET", created.token)).status).toBe(200);
  });

  it.each([300, 301])("bounds principal cryptographic work for a header of length %i", async (length) => {
    env.ADMIN_TOKEN = "a".repeat(length - 7);
    const hmac = vi.spyOn(crypto.subtle, "importKey");
    const hash = vi.spyOn(crypto.subtle, "digest");
    const response = await request("/v1/events", "GET", env.ADMIN_TOKEN);
    if (length === 300) {
      expect(response.status).toBe(200);
      expect(hmac).toHaveBeenCalledTimes(1);
    } else {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
      expect(hmac).not.toHaveBeenCalled();
    }
    expect(hash).not.toHaveBeenCalled();
  });

  it("masks all outgoing text fields, stores the integer flag, and returns boolean flags", async () => {
    const created = await source();
    const fields = { host: "password=hunter2", component: "ghp_example", owner: "token: abc123def456", title: "Bearer example", description: '"api_key":"example"', next_step: "AKIAIOSFODNN7EXAMPLE", evidence_tail: "-----BEGIN PRIVATE KEY-----" };
    const response = await request("/v1/events", "POST", created.token, { ...input, ...fields });
    expect(response.status).toBe(201);
    const event = await response.json<{ id: string }>();
    expect(event).toMatchObject({ redacted: true, delivered: true });
    const row = db.prepare("SELECT * FROM events").get();
    expect(row?.redacted).toBe(1);
    const outgoing = await (await request(`/v1/events/${event.id}`, "GET", created.token)).json<Record<string, unknown>>();
    expect(outgoing.redacted).toBe(true);
    for (const field of Object.keys(fields)) {
      expect(row?.[field]).toBe("[redacted]");
      expect(outgoing[field]).toBe("[redacted]");
    }
    const telegramText = JSON.parse(String(upstream.mock.calls[0]?.[1]?.body)).text as string;
    expect(telegramText).toContain("[redacted]");
    for (const value of Object.values(fields)) expect(telegramText).not.toContain(value);
    expect(await (await request("/v1/events", "GET", admin)).json()).toMatchObject({ events: [{ id: event.id, redacted: true }] });
    expect(await (await request("/v1/events", "POST", created.token, { ...input, ...fields })).json()).toMatchObject({ id: event.id, redacted: true, deduped: true });
  });

  it("preserves redaction flags across duplicates and leaves ordinary paths intact", async () => {
    const created = await source();
    const ordinary = { ...input, description: "/var/app/gateway/platforms/bluebubbles.py" };
    const event = await (await request("/v1/events", "POST", created.token, ordinary)).json<{ id: string }>();
    expect(event).toMatchObject({ redacted: false });
    expect(await (await request(`/v1/events/${event.id}`, "GET", admin)).json()).toMatchObject({ description: ordinary.description, redacted: false });
    expect(db.prepare("SELECT redacted FROM events").get()?.redacted).toBe(0);
    expect(await (await request("/v1/events", "POST", created.token, { ...input, description: "password=hunter2" })).json()).toMatchObject({ redacted: true, deduped: true });
    expect(await (await request("/v1/events", "POST", created.token, ordinary)).json()).toMatchObject({ redacted: true, deduped: true });
    expect(db.prepare("SELECT redacted FROM events").get()?.redacted).toBe(1);
    expect(await (await request(`/v1/events/${event.id}`, "GET", admin)).json()).toMatchObject({ redacted: true });
  });

  it("sends once, edits duplicate counts, acks, and opens a fresh event", async () => {
    const created = await source();
    const firstResponse = await request("/v1/events", "POST", created.token, input);
    const first = await firstResponse.json<{ id: string }>();
    expect(firstResponse.status).toBe(201);
    expect(first).toMatchObject({ tier: 2, deduped: false, delivered: true });
    const duplicate = await request("/v1/events", "POST", created.token, { ...input, count: 3 });
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ id: first.id, deduped: true, delivered: true });
    expect(upstream.mock.calls.filter(([url]) => String(url).endsWith("/sendMessage"))).toHaveLength(1);
    expect(await (await request(`/v1/events/${first.id}`, "GET", created.token)).json()).toMatchObject({ count: 4, telegram_message_id: 42, state: "open" });
    const acked = await (await request(`/v1/events/${first.id}/ack`, "POST", admin)).json<{ acked_at: string }>();
    expect(acked).toMatchObject({ state: "acked", delivered: true });
    expect(await (await request(`/v1/events/${first.id}/ack`, "POST", admin)).json()).toMatchObject({ acked_at: acked.acked_at });
    const secondResponse = await request("/v1/events", "POST", created.token, input);
    expect(secondResponse.status).toBe(201);
    expect((await secondResponse.json<{ id: string }>()).id).not.toBe(first.id);
    expect(db.prepare("SELECT count(*) AS count FROM events").get()?.count).toBe(2);
    expect(db.prepare("SELECT count(*) AS count FROM deliveries").get()?.count).toBe(5);
  });

  it("serializes concurrent duplicates into one event and one send", async () => {
    const created = await source();
    const responses = await Promise.all(Array.from({ length: 8 }, () => request("/v1/events", "POST", created.token, input)));
    expect(responses.map((response) => response.status)).toEqual([201, 200, 200, 200, 200, 200, 200, 200]);
    expect(db.prepare("SELECT count FROM events").get()?.count).toBe(8);
    expect(upstream.mock.calls.filter(([url]) => String(url).endsWith("/sendMessage"))).toHaveLength(1);
  });

  it("counts daily budget rejections without changing the event", async () => {
    const created = await source("monitor", 1);
    expect((await request("/v1/events", "POST", created.token, input)).status).toBe(201);
    for (let index = 0; index < 2; index++) {
      const before = tableWrites();
      const rejected = await request("/v1/events", "POST", created.token, input);
      expect(rejected.status).toBe(429);
      expect(await rejected.json()).toEqual({ error: "budget" });
      expect(tableWrites() - before).toBe(1);
    }
    expect(db.prepare("SELECT accepted, rejected FROM source_daily_usage").get()).toMatchObject({ accepted: 1, rejected: 2 });
    expect(db.prepare("SELECT count FROM events").get()?.count).toBe(1);
  });

  it("counts accepted ingest requests including duplicates against the daily budget", async () => {
    const created = await source("monitor", 2);
    expect((await request("/v1/events", "POST", created.token, input)).status).toBe(201);
    const duplicate = await request("/v1/events", "POST", created.token, input);
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ deduped: true });
    expect((await request("/v1/events", "POST", created.token, input)).status).toBe(429);
    expect(db.prepare("SELECT accepted, rejected FROM source_daily_usage").get()).toMatchObject({ accepted: 2, rejected: 1 });
    expect(db.prepare("SELECT count FROM events").get()?.count).toBe(2);
  });

  it("uses four table writes for send, three for duplicate edit, and two for ack", async () => {
    const created = await source();
    let before = tableWrites();
    const event = await (await request("/v1/events", "POST", created.token, input)).json<{ id: string }>();
    expect(tableWrites() - before).toBe(4);
    before = tableWrites();
    await request("/v1/events", "POST", created.token, input);
    expect(tableWrites() - before).toBe(3);
    before = tableWrites();
    await request(`/v1/events/${event.id}/ack`, "POST", admin);
    expect(tableWrites() - before).toBe(2);
  });

  it("rejects source spoofing before budget writes", async () => {
    const created = await source();
    expect((await request("/v1/events", "POST", created.token, { ...input, source: "spoof" })).status).toBe(400);
    expect(db.prepare("SELECT count(*) AS count FROM source_daily_usage").get()?.count).toBe(0);
  });

  it("retries a failed first send on a duplicate without leaking upstream text", async () => {
    const created = await source();
    upstream.mockRejectedValueOnce(new Error("upstream-placeholder"));
    const response = await request("/v1/events", "POST", created.token, input);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ delivered: false });
    expect(db.prepare("SELECT state, telegram_message_id FROM events").get()).toMatchObject({ state: "open", telegram_message_id: null });
    expect(db.prepare("SELECT status, detail FROM deliveries").get()).toMatchObject({ status: "failed", detail: "network" });
    const duplicate = await request("/v1/events", "POST", created.token, input);
    expect(await duplicate.json()).toMatchObject({ deduped: true, delivered: true });
    expect(upstream.mock.calls.map(([url]) => String(url).split("/").at(-1))).toEqual(["sendMessage", "sendMessage"]);
    expect(db.prepare("SELECT telegram_message_id, count FROM events").get()).toMatchObject({ telegram_message_id: 42, count: 2 });
    expect(db.prepare("SELECT route, status FROM deliveries ORDER BY rowid").all()).toMatchObject([{ route: "telegram.send", status: "failed" }, { route: "telegram.send", status: "sent" }]);
  });

  it("stores tier 5 without a delivery and sends tier 4 silently", async () => {
    const baseline = tableWrites();
    const created = await source();
    const stored = await request("/v1/events", "POST", created.token, { ...input, severity: 5 });
    expect(await stored.json()).toMatchObject({ tier: 5, delivered: false });
    expect(tableWrites() - baseline).toBe(3);
    expect(upstream).not.toHaveBeenCalled();
    expect(db.prepare("SELECT count(*) AS count FROM deliveries").get()?.count).toBe(0);
    expect(await (await request("/v1/events", "POST", created.token, { ...input, severity: 5 })).json()).toMatchObject({ deduped: true, delivered: false });
    expect(upstream).not.toHaveBeenCalled();
    const sent = await request("/v1/events", "POST", created.token, { ...input, severity: 4, class: "degraded" });
    expect(await sent.json()).toMatchObject({ tier: 4, delivered: true });
    expect(JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))).toMatchObject({ disable_notification: true });
  });

  it("isolates sources and filters tiers, state, and limits for admins", async () => {
    const first = await source("first");
    const second = await source("second");
    const event = await (await request("/v1/events", "POST", first.token, input)).json<{ id: string }>();
    await request("/v1/events", "POST", second.token, { ...input, severity: 4 });
    expect((await request(`/v1/events/${event.id}`, "GET", second.token)).status).toBe(404);
    expect((await request(`/v1/events/${event.id}/ack`, "POST", first.token)).status).toBe(401);
    const own = await (await request("/v1/events", "GET", first.token)).json<{ events: unknown[] }>();
    expect(own.events).toHaveLength(1);
    const all = await (await request("/v1/events", "GET", admin)).json<{ events: unknown[] }>();
    expect(all.events).toHaveLength(2);
    for (const query of ["tier=2", "tier=1&tier=2", "max_tier=3", "limit=1&state=open"]) {
      expect((await (await request(`/v1/events?${query}`, "GET", admin)).json<{ events: unknown[] }>()).events).toHaveLength(1);
    }
    expect((await (await request("/v1/events?state=acked", "GET", admin)).json<{ events: unknown[] }>()).events).toHaveLength(0);
    for (const query of ["tier=6", "tier=oops", "max_tier=6", "tier=1&max_tier=3", "limit=201", "limit=1.5", "state=closed"]) {
      expect((await request(`/v1/events?${query}`, "GET", admin)).status).toBe(400);
    }
    expect((await request("/v1/events")).status).toBe(401);
    expect((await request("/v1/events", "POST", admin, input)).status).toBe(401);
  });

  it("verifies webhook secrets and both Telegram identities before acknowledging", async () => {
    const created = await source();
    const event = await (await request("/v1/events", "POST", created.token, input)).json<{ id: string }>();
    upstream.mockClear();
    const callback = { id: "callback-placeholder", from: { id: 123 }, message: { chat: { id: 123 } }, data: `ack:${event.id}` };
    expect((await telegram({ callback_query: callback }, "wrong-placeholder")).status).toBe(401);
    for (const update of [
      { callback_query: { ...callback, from: { id: 456 } } },
      { callback_query: { ...callback, message: { chat: { id: 456 } } } },
      { callback_query: { ...callback, data: "other" } },
      { message: { text: `ack:${event.id}`, chat: { id: 123 } } },
      { message_reaction: {} },
      { callback_query: { ...callback, message: undefined } },
      { callback_query: { ...callback, data: `ack:${crypto.randomUUID()}` } },
    ]) {
      expect((await telegram(update)).status).toBe(200);
    }
    expect(upstream).not.toHaveBeenCalled();
    const malformed = await hub.fetch(new Request("https://cresset.test/v1/in/telegram", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": webhookSecret }, body: "{" }));
    expect(malformed.status).toBe(200);
    expect(db.prepare("SELECT state FROM events").get()?.state).toBe("open");
    expect((await telegram({ callback_query: callback })).status).toBe(200);
    expect(db.prepare("SELECT state, acked_at FROM events").get()).toMatchObject({ state: "acked", acked_at: expect.any(String) });
    expect(upstream.mock.calls.map(([url]) => String(url).split("/").at(-1))).toEqual(["answerCallbackQuery", "editMessageText"]);
  });

  function bluebubbles(body: unknown, secret = bluebubblesSecret): Promise<Response> {
    return hub.fetch(new Request(`https://cresset.test/v1/in/bluebubbles/${secret}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  }
  const received = { type: "new-message", data: { guid: "msg-1", text: "Dinner at 7?", isFromMe: false, handle: { address: "+15555550100" }, chats: [{ chatIdentifier: "+15555550100" }] } };

  it("accepts BlueBubbles messages only with the path secret and an enabled source", async () => {
    expect((await bluebubbles(received, "wrong-placeholder")).status).toBe(401);
    expect((await bluebubbles(received)).status).toBe(401);
    await source("bluebubbles");
    upstream.mockClear();
    const response = await bluebubbles(received);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ tier: 4, delivered: true, redacted: false });
    expect(db.prepare("SELECT source, host, class, title, description, tier FROM events").get()).toMatchObject({ source: "bluebubbles", host: "imessage", class: "message", title: "Message from +15555550100", description: "Dinner at 7?", tier: 4 });
    expect(upstream.mock.calls.map(([url]) => String(url).split("/").at(-1))).toEqual(["sendMessage"]);
    await request("/v1/sources/bluebubbles", "DELETE", admin);
    expect((await bluebubbles({ ...received, data: { ...received.data, guid: "msg-2" } })).status).toBe(401);
    delete env.BLUEBUBBLES_WEBHOOK_SECRET;
    expect((await bluebubbles(received)).status).toBe(401);
  });

  it("ignores other BlueBubbles events and replayed deliveries without sending", async () => {
    await source("bluebubbles");
    upstream.mockClear();
    for (const body of [{ type: "updated-message", data: received.data }, { ...received, data: { ...received.data, isFromMe: true } }, "text", null]) {
      expect(await (await bluebubbles(body)).json()).toEqual({ ok: true, ignored: true });
    }
    expect((await hub.fetch(new Request(`https://cresset.test/v1/in/bluebubbles/${bluebubblesSecret}`, { method: "POST", body: "{" }))).status).toBe(200);
    expect(upstream).not.toHaveBeenCalled();
    expect((await bluebubbles(received)).status).toBe(201);
    upstream.mockClear();
    expect(await (await bluebubbles(received)).json()).toEqual({ ok: true, duplicate: true });
    expect(upstream).not.toHaveBeenCalled();
    expect(db.prepare("SELECT COUNT(*) AS total, MAX(count) AS count FROM events").get()).toMatchObject({ total: 1, count: 1 });
  });

  it("applies the daily budget to BlueBubbles deliveries", async () => {
    await source("bluebubbles", 1);
    expect((await bluebubbles(received)).status).toBe(201);
    expect((await bluebubbles({ ...received, data: { ...received.data, guid: "msg-2" } })).status).toBe(429);
    expect(db.prepare("SELECT COUNT(*) AS total FROM events").get()?.total).toBe(1);
  });

  it("registers only an HTTPS webhook on the request host and returns only its result code", async () => {
    expect((await request("/v1/admin/telegram/webhook", "POST", admin, { url: "http://example.com" })).status).toBe(400);
    for (const url of ["https://example.com/v1/in/telegram", "https://cresset.test.example.com/v1/in/telegram", "https://cresset.test:8443/v1/in/telegram"]) {
      const rejected = await request("/v1/admin/telegram/webhook", "POST", admin, { url });
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toEqual({ error: "invalid" });
    }
    expect(upstream).not.toHaveBeenCalled();
    const response = await request("/v1/admin/telegram/webhook", "POST", admin, { url: "https://cresset.test/v1/in/telegram" });
    expect(await response.json()).toEqual({ code: 200 });
    expect(JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))).toMatchObject({ allowed_updates: ["callback_query", "message", "message_reaction"] });
  });

  it.each([undefined, "456", "456, 123", ""])("checks group callback users against the allowlist %s", async (users) => {
    env.TELEGRAM_CHAT_ID = "-100123456";
    if (users !== undefined) env.TELEGRAM_USER_IDS = users;
    const created = await source();
    const event = await (await request("/v1/events", "POST", created.token, input)).json<{ id: string }>();
    upstream.mockClear();
    const callback = { id: "group-callback", from: { id: 123 }, message: { chat: { id: -100123456 } }, data: `ack:${event.id}` };
    expect((await telegram({ callback_query: { ...callback, message: { chat: { id: -100999999 } } } })).status).toBe(200);
    expect(upstream).not.toHaveBeenCalled();
    expect((await telegram({ callback_query: callback })).status).toBe(200);
    if (users === "456, 123") {
      expect(db.prepare("SELECT state FROM events").get()?.state).toBe("acked");
      expect(upstream.mock.calls.map(([url]) => String(url).split("/").at(-1))).toEqual(["answerCallbackQuery", "editMessageText"]);
    } else {
      expect(db.prepare("SELECT state FROM events").get()?.state).toBe("open");
      expect(upstream).not.toHaveBeenCalled();
    }
  });
});

describe("Worker prefilters", () => {
  it.each([
    [null, false], ["", false], ["Basic token", false], ["Bearer ", false],
    ["Bearer token value", false], ["bearer token", false],
    [`Bearer ${"a".repeat(257)}`, false], ["Bearer token", true], [`Bearer ${"a".repeat(256)}`, true],
  ] as const)("checks bearer header syntax for %s", (header, expected) => {
    expect(authorizedHeaders("POST", "/v1/events", header, null)).toBe(expected);
    expect(authorizedHeaders("GET", "/v1/in/telegram", header, "secret")).toBe(expected);
  });

  it.each([
    [null, false], ["", false], ["a".repeat(257), false], ["secret", true], ["a".repeat(256), true],
  ] as const)("checks webhook secret header bounds for %s", (secret, expected) => {
    expect(authorizedHeaders("POST", "/v1/in/telegram", "Bearer valid", secret)).toBe(expected);
  });

  it.each([
    [null, false], ["0", false], ["65536", false], ["65537", true], ["999999999", true],
  ] as const)("checks declared body size for %s", (length, expected) => {
    expect(oversizedLength(length)).toBe(expected);
  });

  it.each([0, 65536, 65537, 100000])("bounds body bytes for a chunk of length %i", async (size) => {
    const cancel = vi.fn();
    const body = new ReadableStream({
      type: "bytes",
      start(controller) {
        if (size > 0) controller.enqueue(new Uint8Array(size));
        if (size <= 65536) controller.close();
      },
      cancel,
    });
    const bytes = await boundedBody(body);
    if (size <= 65536) {
      expect(bytes).toHaveLength(size);
      expect(cancel).not.toHaveBeenCalled();
    } else {
      expect(bytes).toBeUndefined();
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  });

  it("accepts absent bodies and counts multibyte chunks in bytes", async () => {
    expect(await boundedBody(null)).toHaveLength(0);
    const chunk = new TextEncoder().encode("\u00e9".repeat(16384));
    const body = new ReadableStream({ type: "bytes", start(controller) { controller.enqueue(chunk.slice()); controller.enqueue(chunk.slice()); controller.enqueue(new Uint8Array(1)); controller.close(); } });
    expect(await boundedBody(body)).toBeUndefined();
  });

  it("reads at most 65537 bytes before cancelling an oversized body", async () => {
    const sizes: number[] = [];
    const cancel = vi.fn();
    const body = new ReadableStream({
      type: "bytes",
      pull(controller) {
        const request = controller.byobRequest!;
        const size = Math.min(request.view!.byteLength, 32768);
        sizes.push(size);
        request.respond(size);
      },
      cancel,
    });
    expect(await boundedBody(body)).toBeUndefined();
    expect(sizes).toEqual([32768, 32768, 1]);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed headers on every API route without accessing the object", async () => {
    const idFromName = vi.fn();
    const get = vi.fn();
    const env = { HUB: { idFromName, get } } as unknown as Env;
    for (const [method, path] of [["POST", "/v1/sources"], ["DELETE", "/v1/sources/monitor"], ["POST", "/v1/events"], ["GET", "/v1/events"], ["GET", "/v1/events/id"], ["POST", "/v1/events/id/ack"], ["POST", "/v1/admin/telegram/webhook"], ["GET", "/v1/unknown"], ["POST", "/v1/in/telegram"]] as const) {
      const response = await worker.fetch(new Request(`https://cresset.test${path}`, { method }), env);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
    expect(idFromName).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    ["POST", "/v1/in/bluebubbles/abc_DEF-123", true], ["POST", `/v1/in/bluebubbles/${"a".repeat(256)}`, true],
    ["POST", `/v1/in/bluebubbles/${"a".repeat(257)}`, false], ["POST", "/v1/in/bluebubbles/", false],
    ["POST", "/v1/in/bluebubbles/a/b", false], ["POST", "/v1/in/bluebubbles/a%20b", false], ["GET", "/v1/in/bluebubbles/abc", false],
  ] as const)("lets only well-formed BlueBubbles secret paths skip the header check: %s %s", (method, path, expected) => {
    expect(authorizedHeaders(method, path, null, null)).toBe(expected);
  });

  it("lets only a well-formed signature header skip the Bearer check on the Discord inbound path", () => {
    const good = `sha256=${"a".repeat(64)}`;
    expect(authorizedHeaders("POST", "/v1/in/discord", null, null, good)).toBe(true);
    expect(authorizedHeaders("POST", "/v1/in/discord", null, null, null)).toBe(false);
    expect(authorizedHeaders("POST", "/v1/in/discord", null, null, "sha256=short")).toBe(false);
    expect(authorizedHeaders("GET", "/v1/in/discord", null, null, good)).toBe(false);
    expect(authorizedHeaders("POST", "/v1/events", null, null, good)).toBe(false);
  });

  it.each([null, "1", "65537"])("rejects oversized bodies with Content-Length %s without accessing the object", async (length) => {
    const idFromName = vi.fn();
    const get = vi.fn();
    const env = { HUB: { idFromName, get } } as unknown as Env;
    const headers: Record<string, string> = { Authorization: "Bearer valid" };
    if (length !== null) headers["Content-Length"] = length;
    const response = await worker.fetch(new Request("https://cresset.test/v1/events", { method: "POST", headers, body: "a".repeat(65537) }), env);
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "too_large" });
    expect(idFromName).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it("forwards bounded request bodies unchanged and permits webhook secret authentication", async () => {
    const forwarded = vi.fn(async (request: Request) => Response.json({ body: await request.text() }));
    const env = { HUB: { idFromName: vi.fn().mockReturnValue({}), get: vi.fn().mockReturnValue({ fetch: forwarded }) } } as unknown as Env;
    for (const [path, headers] of [["/v1/events", { Authorization: "Bearer valid" }], ["/v1/in/telegram", { "X-Telegram-Bot-Api-Secret-Token": "secret" }]] as const) {
      const body = "a".repeat(65536);
      const response = await worker.fetch(new Request(`https://cresset.test${path}`, { method: "POST", headers, body }), env);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ body });
    }
    expect(forwarded).toHaveBeenCalledTimes(2);
  });

  it("forwards a desktop agent WebSocket upgrade to the Hub and requires a bearer token", async () => {
    const forwarded = vi.fn(async (request: Request) => Response.json({ upgrade: request.headers.get("Upgrade") }));
    const env = { HUB: { idFromName: vi.fn().mockReturnValue({}), get: vi.fn().mockReturnValue({ fetch: forwarded }) } } as unknown as Env;
    expect((await worker.fetch(new Request("https://cresset.test/v1/agent/ws", { headers: { Upgrade: "websocket" } }), env)).status).toBe(401);
    const response = await worker.fetch(new Request("https://cresset.test/v1/agent/ws", { headers: { Authorization: "Bearer valid", Upgrade: "websocket" } }), env);
    expect(await response.json()).toEqual({ upgrade: "websocket" });
    expect(forwarded).toHaveBeenCalledTimes(1);
  });
});
