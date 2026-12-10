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
const { default: worker } = await import("../src/worker");

const t0 = "2026-11-07T12:00:00.000Z";

describe("Hub lifecycle, packet, and investigation routes", () => {
  let db: DatabaseSync;
  let hub: InstanceType<typeof Hub>;
  let upstream: ReturnType<typeof vi.fn<typeof fetch>>;
  let ctx: DurableObjectState;
  let env: Env;
  const admin = "test-admin-placeholder";
  const webhookSecret = "test-webhook-placeholder";

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(t0));
    db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    const sql = {
      exec(query: string, ...values: (string | number | null)[]) {
        if (/^\s*(?:CREATE|ALTER|DROP)/.test(query)) {
          db.exec(query);
          return { toArray: () => [] };
        }
        const rows = db.prepare(query).all(...values);
        return { toArray: () => rows };
      },
    };
    ctx = { storage: { sql }, blockConcurrencyWhile: async (callback: () => Promise<void>) => callback() } as unknown as DurableObjectState;
    env = { ADMIN_TOKEN: admin, TELEGRAM_BOT_TOKEN: "test-bot-placeholder", TELEGRAM_WEBHOOK_SECRET: webhookSecret, TELEGRAM_CHAT_ID: "123" } as Env;
    hub = new Hub(ctx, env);
    upstream = vi.fn<typeof fetch>().mockImplementation(async (url) => Response.json({ ok: true, result: String(url).endsWith("/sendMessage") ? { message_id: 42 } : true }));
    vi.stubGlobal("fetch", upstream);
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

  async function source(name = "monitor"): Promise<string> {
    const response = await request("/v1/sources", "POST", admin, { name });
    return (await response.json<{ token: string }>()).token;
  }

  async function post(token: string, extra: Record<string, unknown> = {}): Promise<{ status: number; body: { id: string; deduped: boolean } }> {
    const response = await request("/v1/events", "POST", token, { ...input, ...extra });
    return { status: response.status, body: await response.json() };
  }

  function telegram(data: string): Promise<Response> {
    return hub.fetch(new Request("https://cresset.test/v1/in/telegram", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": webhookSecret },
      body: JSON.stringify({ callback_query: { id: "callback-placeholder", from: { id: 123 }, message: { chat: { id: 123 } }, data } }),
    }));
  }

  const calls = (method: string) => upstream.mock.calls.filter(([url]) => String(url).endsWith(`/${method}`));
  const bodyOf = (call: Parameters<typeof fetch> | undefined) => JSON.parse(String(call?.[1]?.body)) as Record<string, unknown>;
  const eventRow = (id: string) => db.prepare("SELECT * FROM events WHERE id = ?").get(id) as Record<string, unknown>;

  describe("packet", () => {
    it("returns JSON and text packets with history and delivery records", async () => {
      const token = await source();
      const first = await post(token, { origin: "pr-drift-watch.py", reproduce: "gh pr list", runbook: "stale-branch-unblock.md", related: [{ label: "PR", url: "https://example.com/pr/1" }], evidence_tail: "branch behind main" });
      await request(`/v1/events/${first.body.id}/state`, "POST", admin, { state: "resolved", resolution: "Merged" });
      vi.setSystemTime(new Date("2026-11-07T13:00:00.000Z"));
      const second = await post(token, { origin: "pr-drift-watch.py" });
      expect(second.status).toBe(201);
      const json = await (await request(`/v1/events/${second.body.id}/packet`, "GET", admin)).json<Record<string, unknown>>();
      expect(json).toMatchObject({ id: second.body.id, tier_name: "error", origin: "pr-drift-watch.py", state: "open", handle: { cli: `cresset show ${second.body.id}` } });
      expect(json.history).toMatchObject([{ id: first.body.id, state: "resolved", resolution: "Merged" }]);
      expect(json.deliveries).toMatchObject([{ route: "telegram.send", status: "sent" }]);
      expect(json).not.toHaveProperty("telegram_message_id");
      const full = await (await request(`/v1/events/${first.body.id}/packet`, "GET", token)).json<Record<string, unknown>>();
      expect(full).toMatchObject({ evidence: "branch behind main", reproduce: "gh pr list", runbook: "stale-branch-unblock.md", related: [{ label: "PR", url: "https://example.com/pr/1" }] });
      const text = await request(`/v1/events/${first.body.id}/packet?format=text`, "GET", admin);
      expect(text.headers.get("content-type")).toContain("text/plain");
      expect(await text.text()).toContain(`CRESSET EVENT ${first.body.id}`);
    });

    it("limits packets to the owning source and requires a token", async () => {
      const token = await source();
      const other = await source("other");
      const event = await post(token);
      expect((await request(`/v1/events/${event.body.id}/packet`, "GET", other)).status).toBe(404);
      expect((await request(`/v1/events/${event.body.id}/packet`)).status).toBe(401);
      expect((await request(`/v1/events/${crypto.randomUUID()}/packet`, "GET", admin)).status).toBe(404);
    });

    it("stores masked links and flags the event", async () => {
      const token = await source();
      const event = await post(token, { related: [{ label: "Run", url: "https://example.com/?api_key=abc123def456" }] });
      expect(db.prepare("SELECT related, redacted FROM events").get()).toMatchObject({ related: expect.not.stringContaining("abc123def456"), redacted: 1 });
      expect((await request(`/v1/events/${event.body.id}`, "GET", admin).then((response) => response.json<{ related: unknown[] }>())).related).toHaveLength(1);
    });
  });

  describe("state", () => {
    it("snoozed events absorb repeats without a push, then a new event follows expiry", async () => {
      const token = await source();
      const first = await post(token);
      const snooze = await request(`/v1/events/${first.body.id}/state`, "POST", admin, { state: "snoozed", snooze_until: "2026-11-07T14:00:00Z" });
      expect(await snooze.json()).toMatchObject({ state: "snoozed", snoozed_until: "2026-11-07T14:00:00.000Z", delivered: true });
      upstream.mockClear();
      expect((await post(token)).body).toMatchObject({ id: first.body.id, deduped: true });
      expect(calls("sendMessage")).toHaveLength(0);
      expect(bodyOf(calls("editMessageText")[0]).text).toContain("State: snoozed until 2026-11-07T14:00:00.000Z");
      vi.setSystemTime(new Date("2026-11-07T14:30:00.000Z"));
      const after = await post(token);
      expect(after.status).toBe(201);
      expect(after.body.id).not.toBe(first.body.id);
      expect(calls("sendMessage")).toHaveLength(1);
      expect(eventRow(first.body.id)).toMatchObject({ state: "acked", snoozed_until: null });
    });

    it("rejects impossible moves, bad snoozes, and non-admin callers", async () => {
      const token = await source();
      const event = await post(token);
      const past = await request(`/v1/events/${event.body.id}/state`, "POST", admin, { state: "snoozed", snooze_until: "2026-11-07T11:00:00Z" });
      expect(past.status).toBe(400);
      expect(await past.json()).toEqual({ error: "invalid_snooze" });
      await request(`/v1/events/${event.body.id}/state`, "POST", admin, { state: "resolved" });
      const bad = await request(`/v1/events/${event.body.id}/state`, "POST", admin, { state: "acked" });
      expect(bad.status).toBe(409);
      expect(await bad.json()).toEqual({ error: "invalid_transition" });
      expect((await request(`/v1/events/${event.body.id}/state`, "POST", token, { state: "open" })).status).toBe(401);
      expect((await request(`/v1/events/${event.body.id}/state`, "POST", admin, { state: "investigating" })).status).toBe(400);
      expect((await request(`/v1/events/${crypto.randomUUID()}/state`, "POST", admin, { state: "open" })).status).toBe(404);
    });

    it("masks the resolution, lets a resolved event reopen, and starts a new event on a repeat", async () => {
      const token = await source();
      const event = await post(token);
      await request(`/v1/events/${event.body.id}/state`, "POST", admin, { state: "resolved", resolution: "Restarted with token=abc123def456", by: "human" });
      expect(eventRow(event.body.id)).toMatchObject({ state: "resolved", resolution: "Restarted with [redacted]", resolved_by: "human" });
      expect(bodyOf(calls("editMessageText").at(-1)).text).toContain("RESOLVED: ");
      const repeat = await post(token);
      expect(repeat.status).toBe(201);
      await request(`/v1/events/${event.body.id}/state`, "POST", admin, { state: "open" });
      expect(eventRow(event.body.id)).toMatchObject({ state: "open", resolution: null });
    });

    it("filters the event list by any state", async () => {
      const token = await source();
      const event = await post(token);
      await request(`/v1/events/${event.body.id}/state`, "POST", admin, { state: "snoozed" });
      expect(await (await request("/v1/events?state=snoozed", "GET", admin)).json()).toMatchObject({ events: [{ id: event.body.id, related: [] }] });
      expect((await request("/v1/events?state=nonsense", "GET", admin)).status).toBe(400);
    });
  });

  describe("re-alerting", () => {
    it("sends a fresh push when a repeat arrives after the quiet window", async () => {
      const token = await source();
      await post(token);
      vi.setSystemTime(new Date("2026-11-07T13:00:00.000Z"));
      await post(token);
      expect(calls("sendMessage")).toHaveLength(1);
      vi.setSystemTime(new Date("2026-11-07T18:30:00.000Z"));
      expect((await post(token)).body.deduped).toBe(true);
      expect(calls("sendMessage")).toHaveLength(2);
      expect(eventRow((db.prepare("SELECT id FROM events").get() as { id: string }).id)).toMatchObject({ count: 3, last_alert_at: "2026-11-07T18:30:00.000Z" });
      vi.setSystemTime(new Date("2026-11-07T19:00:00.000Z"));
      await post(token);
      expect(calls("sendMessage")).toHaveLength(2);
    });

    it("does not re-alert info events", async () => {
      const token = await source();
      await post(token, { severity: "info" });
      vi.setSystemTime(new Date("2026-11-08T12:00:00.000Z"));
      await post(token, { severity: "info" });
      expect(calls("sendMessage")).toHaveLength(1);
    });
  });

  describe("investigations", () => {
    it("starts from the Telegram button once and shows the request on the message", async () => {
      const token = await source();
      const event = await post(token);
      upstream.mockClear();
      expect((await telegram(`inv:${event.body.id}`)).status).toBe(200);
      expect(db.prepare("SELECT state, requested_by FROM investigations").all()).toMatchObject([{ state: "requested", requested_by: "telegram" }]);
      expect(bodyOf(calls("editMessageText")[0]).text).toContain("Investigation: requested, waiting for a runner");
      await telegram(`inv:${event.body.id}`);
      expect(db.prepare("SELECT count(*) AS n FROM investigations").get()?.n).toBe(1);
    });

    it("snoozes and acknowledges from Telegram without breaking on repeated taps", async () => {
      const token = await source();
      const event = await post(token);
      await telegram(`snz:${event.body.id}`);
      expect(eventRow(event.body.id)).toMatchObject({ state: "snoozed", snoozed_until: "2026-11-07T16:00:00.000Z" });
      await telegram(`ack:${event.body.id}`);
      expect(eventRow(event.body.id)).toMatchObject({ state: "acked", snoozed_until: null });
      await telegram(`snz:${event.body.id}`);
      expect(eventRow(event.body.id).state).toBe("snoozed");
    });

    it("runs request, claim, and a fix through to a resolved event with notifications", async () => {
      const token = await source();
      const event = await post(token, { origin: "pr-drift-watch.py" });
      const requested = await request(`/v1/events/${event.body.id}/investigate`, "POST", admin);
      expect(requested.status).toBe(201);
      const { investigation } = await requested.json<{ investigation: { id: string } }>();
      expect((await request(`/v1/events/${event.body.id}/investigate`, "POST", admin)).status).toBe(200);
      const listed = await (await request("/v1/investigations?state=requested", "GET", admin)).json<{ investigations: { id: string }[] }>();
      expect(listed.investigations.map((item) => item.id)).toEqual([investigation.id]);
      upstream.mockClear();
      const claimed = await request(`/v1/investigations/${investigation.id}/claim`, "POST", admin, { agent: "claude", model: "sonnet" });
      expect(claimed.status).toBe(200);
      expect(eventRow(event.body.id).state).toBe("investigating");
      expect(bodyOf(calls("editMessageText")[0]).text).toContain("State: investigating (claude)");
      expect(bodyOf(calls("sendMessage")[0])).toMatchObject({ text: expect.stringContaining("Investigation started by claude"), reply_parameters: { message_id: 42 }, disable_notification: false });
      expect((await request(`/v1/investigations/${investigation.id}/claim`, "POST", admin, { agent: "codex" })).status).toBe(409);
      await telegram(`ack:${event.body.id}`);
      expect(eventRow(event.body.id).state).toBe("investigating");
      expect((await post(token)).body).toMatchObject({ id: event.body.id, deduped: true });
      expect((await request(`/v1/investigations/${investigation.id}/report`, "POST", admin, { state: "fixed" })).status).toBe(400);
      expect((await request(`/v1/investigations/${investigation.id}/report`, "POST", admin, { state: "working", summary: "Reproduced" })).status).toBe(200);
      upstream.mockClear();
      const fixed = await request(`/v1/investigations/${investigation.id}/report`, "POST", admin, { state: "fixed", summary: "Merged the PR with token=abc123def456" });
      expect(await fixed.json()).toMatchObject({ state: "resolved", investigation: { state: "fixed", summary: "Merged the PR with [redacted]" } });
      expect(eventRow(event.body.id)).toMatchObject({ state: "resolved", resolution: "Merged the PR with [redacted]", resolved_by: "claude" });
      expect(bodyOf(calls("sendMessage")[0]).text).toContain("Fixed (claude): Database unavailable\nMerged the PR with [redacted]");
      expect((await request(`/v1/events/${event.body.id}/investigate`, "POST", admin)).status).toBe(409);
      const packet = await (await request(`/v1/events/${event.body.id}/packet`, "GET", admin)).json<{ investigations: { state: string }[] }>();
      expect(packet.investigations).toMatchObject([{ state: "fixed" }]);
    });

    it.each(["needs_human", "failed"] as const)("returns the event to open when an agent reports %s", async (state) => {
      const token = await source();
      const event = await post(token);
      const { investigation } = await (await request(`/v1/events/${event.body.id}/investigate`, "POST", admin)).json<{ investigation: { id: string } }>();
      await request(`/v1/investigations/${investigation.id}/claim`, "POST", admin, { agent: "codex" });
      upstream.mockClear();
      await request(`/v1/investigations/${investigation.id}/report`, "POST", admin, { state, summary: "Needs a login I do not have" });
      expect(eventRow(event.body.id).state).toBe("open");
      expect(bodyOf(calls("sendMessage")[0]).text).toContain(state === "failed" ? "Investigation failed (codex)" : "Needs you (codex)");
      expect(bodyOf(calls("editMessageText")[0]).reply_markup).toMatchObject({ inline_keyboard: [[{ text: "Ack" }, { text: "Snooze 4h" }, { text: "Investigate" }]] });
    });

    it("cancels active investigations when a person resolves the event", async () => {
      const token = await source();
      const event = await post(token);
      const { investigation } = await (await request(`/v1/events/${event.body.id}/investigate`, "POST", admin)).json<{ investigation: { id: string } }>();
      await request(`/v1/investigations/${investigation.id}/claim`, "POST", admin, { agent: "claude" });
      await request(`/v1/events/${event.body.id}/state`, "POST", admin, { state: "resolved", resolution: "Fixed by hand" });
      expect(db.prepare("SELECT state FROM investigations").get()?.state).toBe("cancelled");
      expect((await request(`/v1/investigations/${investigation.id}/report`, "POST", admin, { state: "working" })).status).toBe(409);
    });

    it("restricts investigation routes to the admin and validates input", async () => {
      const token = await source();
      const event = await post(token);
      for (const [method, path] of [["POST", `/v1/events/${event.body.id}/investigate`], ["GET", "/v1/investigations"], ["POST", `/v1/investigations/${crypto.randomUUID()}/claim`], ["POST", `/v1/investigations/${crypto.randomUUID()}/report`]] as const) {
        expect((await request(path, method, token, method === "POST" ? {} : undefined)).status).toBe(401);
      }
      expect((await request("/v1/investigations?state=bogus", "GET", admin)).status).toBe(400);
      expect((await request("/v1/investigations?limit=0", "GET", admin)).status).toBe(400);
      expect((await request(`/v1/investigations/${crypto.randomUUID()}/claim`, "POST", admin, { agent: "claude" })).status).toBe(404);
      expect((await request(`/v1/investigations/${crypto.randomUUID()}/report`, "POST", admin, { state: "working" })).status).toBe(404);
      expect((await request(`/v1/events/${crypto.randomUUID()}/investigate`, "POST", admin)).status).toBe(404);
      expect((await request(`/v1/investigations/${crypto.randomUUID()}/claim`, "POST", admin, { agent: "" })).status).toBe(400);
    });
  });

  it("migrates databases that predate the lifecycle columns", async () => {
    const token = await source();
    const event = await post(token);
    db.exec("DROP TABLE investigations; DROP INDEX events_active_fingerprint; DROP INDEX events_fingerprint_history");
    for (const column of ["origin", "reproduce", "runbook", "related", "snoozed_until", "resolved_at", "resolution", "resolved_by", "last_alert_at"]) db.exec(`ALTER TABLE events DROP COLUMN ${column}`);
    hub = new Hub(ctx, env);
    expect(eventRow(event.body.id)).toMatchObject({ related: null, snoozed_until: null, last_alert_at: t0 });
    expect(db.prepare("SELECT count(*) AS n FROM investigations").get()?.n).toBe(0);
    hub = new Hub(ctx, env);
    expect((await request(`/v1/events/${event.body.id}/packet`, "GET", admin)).status).toBe(200);
  });

  it("forwards the new routes through the worker", async () => {
    const forwarded = vi.fn(async (request: Request) => Response.json({ path: new URL(request.url).pathname }));
    const workerEnv = { HUB: { idFromName: vi.fn().mockReturnValue({}), get: vi.fn().mockReturnValue({ fetch: forwarded }) } } as unknown as Env;
    for (const [method, path] of [["GET", "/v1/events/id/packet"], ["POST", "/v1/events/id/state"], ["POST", "/v1/events/id/investigate"], ["GET", "/v1/investigations"], ["POST", "/v1/investigations/id/claim"], ["POST", "/v1/investigations/id/report"]] as const) {
      expect((await worker.fetch(new Request(`https://cresset.test${path}`, { method }), workerEnv)).status).toBe(401);
      const response = await worker.fetch(new Request(`https://cresset.test${path}`, { method, headers: { Authorization: "Bearer valid" }, ...(method === "POST" ? { body: "{}" } : {}) }), workerEnv);
      expect(await response.json()).toEqual({ path });
    }
  });
});
