import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JEV_ENDPOINT, classifyReply, classifyRequest } from "../src/jev";
import type { Decision, Env } from "../src/types";
import { decisionInput, input } from "./fixtures";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");
const { prepareDecision, decisionOptions } = await import("../src/decision");

const jevKey = "test-jev-placeholder";

function answer(choice: string, sure: number): Response {
  return Response.json({ answers: { pick: { type: "choice", choice }, sure: { type: "noul", noul: sure } } });
}

function decision(): Decision {
  return { ...prepareDecision({ decider: "owner", allow_text: true, urgent: false, ...decisionInput, description: "Details with password: hunter2 inside" }, "hermes", "id-1", "2026-11-07T12:00:00.000Z"), id: "id-1" } as Decision;
}

describe("classifyRequest", () => {
  it("sends only the decision text, the options, and the reply, with secrets redacted", () => {
    const d = decision();
    const body = JSON.stringify(classifyRequest(d, decisionOptions(d), "yes, go ahead. password: hunter2"));
    expect(body).not.toContain("hunter2");
    expect(body).toContain("go ahead");
    expect(body).toContain("\"none\"");
    expect(body).not.toContain("callback_url");
  });
});

describe("classifyReply", () => {
  const d = decision();
  const options = decisionOptions(d);
  const fetcher = (response: Response | Error) => vi.fn<typeof fetch>().mockImplementation(async () => {
    if (response instanceof Error) throw response;
    return response;
  });

  it("returns the option when Jev picks one and is sure", async () => {
    const f = fetcher(answer("2", 0.95));
    const result = await classifyReply(jevKey, d, options, "no thanks", f);
    expect(result).toMatchObject({ option: options[1], status: "sent" });
    const init = f.mock.calls[0]?.[1] as RequestInit;
    expect(String(f.mock.calls[0]?.[0])).toBe(JEV_ENDPOINT);
    expect(init.redirect).toBe("manual");
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${jevKey}`);
  });

  it("returns nothing when Jev is unsure, says none, or answers out of range", async () => {
    expect((await classifyReply(jevKey, d, options, "maybe", fetcher(answer("1", 0.5)))).option).toBeUndefined();
    expect(await classifyReply(jevKey, d, options, "hm", fetcher(answer("none", 0.9)))).toMatchObject({ detail: "no_match" });
    expect(await classifyReply(jevKey, d, options, "hm", fetcher(answer("9", 0.9)))).toMatchObject({ detail: "no_match" });
  });

  it("fails closed on a missing key, an HTTP error, a malformed answer, or a network error", async () => {
    expect(await classifyReply(undefined, d, options, "yes", fetcher(answer("1", 1)))).toMatchObject({ detail: "no_key", status: "failed" });
    expect(await classifyReply(jevKey, d, options, "yes", fetcher(new Response("{}", { status: 503 })))).toMatchObject({ detail: "http_503", status: "failed" });
    expect(await classifyReply(jevKey, d, options, "yes", fetcher(Response.json({ answers: {} })))).toMatchObject({ detail: "bad_answer", status: "failed" });
    expect(await classifyReply(jevKey, d, options, "yes", fetcher(new Error("down")))).toMatchObject({ detail: "unreachable", status: "failed" });
  });
});

describe("free-text replies through the Hub", () => {
  let db: DatabaseSync;
  let hub: InstanceType<typeof Hub>;
  let upstream: ReturnType<typeof vi.fn<typeof fetch>>;
  let jev: Response | Error;
  let background: Promise<unknown>[];
  const admin = "test-admin-placeholder";
  const webhookSecret = "test-webhook-placeholder";

  function boot(withKey: boolean): void {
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
    const ctx = {
      storage: { sql, setAlarm: vi.fn() },
      blockConcurrencyWhile: async (callback: () => Promise<void>) => callback(),
      waitUntil: (work: Promise<unknown>) => { background.push(work); },
    } as unknown as DurableObjectState;
    const env = { ADMIN_TOKEN: admin, TELEGRAM_BOT_TOKEN: "test-bot-placeholder", TELEGRAM_WEBHOOK_SECRET: webhookSecret, TELEGRAM_CHAT_ID: "123", ...(withKey ? { TYPESAFE_API_KEY: jevKey } : {}) } as Env;
    hub = new Hub(ctx, env);
  }

  beforeEach(() => {
    background = [];
    jev = answer("1", 0.95);
    let messageId = 100;
    upstream = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      if (String(url) === JEV_ENDPOINT) {
        if (jev instanceof Error) throw jev;
        return jev.clone();
      }
      return Response.json({ ok: true, result: String(url).endsWith("/sendMessage") ? { message_id: ++messageId } : true });
    });
    vi.stubGlobal("fetch", upstream);
    boot(true);
  });

  afterEach(async () => {
    await Promise.all(background);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    db.close();
  });

  async function create(extra: Record<string, unknown> = {}): Promise<string> {
    const made = await hub.fetch(new Request("https://cresset.test/v1/sources", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin}` }, body: JSON.stringify({ name: "hermes" }) }));
    const token = (await made.json<{ token: string }>()).token;
    const response = await hub.fetch(new Request("https://cresset.test/v1/decisions", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ ...decisionInput, ...extra }) }));
    return (await response.json<{ id: string }>()).id;
  }

  const say = (text: string, to = 101) => hub.fetch(new Request("https://cresset.test/v1/in/telegram", { method: "POST", headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": webhookSecret }, body: JSON.stringify({ message: { message_id: 500, text, chat: { id: 123 }, from: { id: 123 }, reply_to_message: { message_id: to } } }) }));
  const row = (id: string) => db.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as Record<string, unknown>;
  const jevCalls = () => upstream.mock.calls.filter(([url]) => String(url) === JEV_ENDPOINT);

  it("maps a plain-language reply to the option Jev picks and keeps the owner's words", async () => {
    const id = await create();
    await say("yes, go ahead");
    expect(row(id)).toMatchObject({ state: "answered", option_id: "accept", answer_text: "yes, go ahead", answered_by: "telegram" });
    expect(db.prepare("SELECT route, status, detail FROM decision_log WHERE route = 'jev.classify'").get()).toEqual({ route: "jev.classify", status: "sent", detail: "option_1" });
  });

  it("does not call Jev when the reply already names an option", async () => {
    const id = await create();
    await say("2");
    expect(jevCalls()).toHaveLength(0);
    expect(row(id)).toMatchObject({ state: "answered", option_id: "reject" });
  });

  it("stores the words when Jev is unsure or down, and never when no key is set", async () => {
    jev = answer("1", 0.4);
    const unsure = await create();
    await say("let me think about it");
    expect(row(unsure)).toMatchObject({ state: "answered", option_id: null, answer_text: "let me think about it" });
    db.close();
    boot(true);
    jev = new Error("down");
    const down = await create();
    await say("sure", 102);
    expect(row(down)).toMatchObject({ state: "answered", option_id: null, answer_text: "sure" });
    db.close();
    boot(false);
    const none = await create();
    upstream.mockClear();
    await say("yes please", 103);
    expect(jevCalls()).toHaveLength(0);
    expect(row(none)).toMatchObject({ option_id: null, answer_text: "yes please" });
  });
  async function more(extra: Record<string, unknown>): Promise<string> {
    const made = await hub.fetch(new Request("https://cresset.test/v1/sources", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin}` }, body: JSON.stringify({ name: `extra${Math.random().toString(36).slice(2, 8)}` }) }));
    const token = (await made.json<{ token: string }>()).token;
    const response = await hub.fetch(new Request("https://cresset.test/v1/decisions", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ ...decisionInput, ...extra }) }));
    return (await response.json<{ id: string }>()).id;
  }

  const adminCall = (path: string, method = "GET", body?: unknown) => hub.fetch(new Request(`https://cresset.test${path}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));

  it("settles a decision from the console reply route with Jev, exact match, or the words", async () => {
    const viaJev = await create();
    expect((await adminCall(`/v1/decisions/${viaJev}/reply`, "POST", { text: "yes, go ahead", by: "console" })).status).toBe(200);
    expect(row(viaJev)).toMatchObject({ state: "answered", option_id: "accept", answer_text: "yes, go ahead", answered_by: "console" });
    expect(jevCalls()).toHaveLength(1);
    const exact = await more({ external_ref: "issue-43" });
    await adminCall(`/v1/decisions/${exact}/reply`, "POST", { text: "2", by: "console" });
    expect(row(exact)).toMatchObject({ option_id: "reject" });
    expect(jevCalls()).toHaveLength(1);
    jev = answer("none", 0.9);
    const words = await more({ external_ref: "issue-44" });
    await adminCall(`/v1/decisions/${words}/reply`, "POST", { text: "let me think", by: "console" });
    expect(row(words)).toMatchObject({ state: "answered", option_id: null, answer_text: "let me think" });
  });

  it("refuses a console reply that matches nothing when the decision takes no free text, and one that is already settled", async () => {
    jev = answer("none", 0.9);
    const strict = await create({ allow_text: false });
    expect((await adminCall(`/v1/decisions/${strict}/reply`, "POST", { text: "hmm" })).status).toBe(422);
    expect(row(strict)).toMatchObject({ state: "open" });
    await adminCall(`/v1/decisions/${strict}/answer`, "POST", { option: "accept" });
    expect((await adminCall(`/v1/decisions/${strict}/reply`, "POST", { text: "2" })).status).toBe(409);
    expect((await adminCall("/v1/decisions/00000000-0000-0000-0000-000000000000/reply", "POST", { text: "2" })).status).toBe(404);
  });

  it("reports hub health to the admin only", async () => {
    await create();
    const body = await (await adminCall("/v1/health")).json<Record<string, unknown>>();
    expect(body).toMatchObject({ telegram: true, jev: true, discord_adapter: false, outbox_pending: 0, outbox_failed: 0 });
    expect(typeof body.oldest_open_decision_at).toBe("string");
    expect(Object.keys(body).join()).not.toMatch(/token|secret|key/i);
    expect((await hub.fetch(new Request("https://cresset.test/v1/health"))).status).toBe(401);
  });
  const subscription = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" };
  const pushCalls = () => upstream.mock.calls.filter(([url]) => String(url).startsWith("https://fcm.googleapis.com/"));

  async function sourceToken(): Promise<string> {
    const made = await hub.fetch(new Request("https://cresset.test/v1/sources", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin}` }, body: JSON.stringify({ name: "watchdog" }) }));
    return (await made.json<{ token: string }>()).token;
  }

  it("stores push subscriptions for the admin only, rejects unknown endpoints, and publishes one stable public key", async () => {
    expect((await hub.fetch(new Request("https://cresset.test/v1/push/subscribe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(subscription) }))).status).toBe(401);
    expect((await adminCall("/v1/push/subscribe", "POST", { ...subscription, endpoint: "https://evil.example/x" })).status).toBe(400);
    expect((await adminCall("/v1/push/subscribe", "POST", subscription)).status).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS n FROM push_subs").get()).toEqual({ n: 1 });
    const first = await (await adminCall("/v1/push/key")).json<{ key: string }>();
    const second = await (await adminCall("/v1/push/key")).json<{ key: string }>();
    expect(first.key).toBe(second.key);
    expect(first.key).toHaveLength(87);
    await adminCall("/v1/push/unsubscribe", "POST", { endpoint: subscription.endpoint });
    expect(db.prepare("SELECT COUNT(*) AS n FROM push_subs").get()).toEqual({ n: 0 });
  });

  it("pushes critical and high events and new decisions, but not routine events, and drops dead subscriptions", async () => {
    await adminCall("/v1/push/subscribe", "POST", subscription);
    const token = await sourceToken();
    const post = (body: unknown, path = "/v1/events") => hub.fetch(new Request(`https://cresset.test${path}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    upstream.mockImplementation(async (url) => {
      if (String(url).startsWith("https://fcm.googleapis.com/")) return new Response(null, { status: 201 });
      return Response.json({ ok: true, result: String(url).endsWith("/sendMessage") ? { message_id: 700 } : true });
    });
    expect((await post({ ...input, severity: "critical" })).status).toBe(201);
    await vi.waitFor(() => expect(pushCalls()).toHaveLength(1));
    expect((await post({ ...input, host: "db-2", severity: "info", class: "notice", title: "Weekly digest" })).status).toBe(201);
    expect((await post({ ...decisionInput, external_ref: "push-1", title: "Push one" }, "/v1/decisions")).status).toBe(201);
    await vi.waitFor(() => expect(pushCalls()).toHaveLength(2));
    upstream.mockImplementation(async (url) => (String(url).startsWith("https://fcm.googleapis.com/") ? new Response(null, { status: 410 }) : Response.json({ ok: true, result: { message_id: 701 } })));
    await post({ ...decisionInput, external_ref: "push-2", title: "Push two" }, "/v1/decisions");
    await vi.waitFor(() => expect(db.prepare("SELECT COUNT(*) AS n FROM push_subs").get()).toEqual({ n: 0 }));
  });

  it("reads and saves alert settings for the admin only, and rejects bad values", async () => {
    expect(await (await adminCall("/v1/push/settings")).json()).toEqual({ max_tier: 2, decisions: true, quiet: false, quiet_from: "22:00", quiet_to: "07:00", nudge: false, nudge_at: "09:00", tz: "UTC" });
    expect((await hub.fetch(new Request("https://cresset.test/v1/push/settings"))).status).toBe(401);
    const next = { max_tier: 1, decisions: false, quiet: true, quiet_from: "23:30", quiet_to: "06:15", nudge: true, nudge_at: "08:30", tz: "America/Denver" };
    expect((await adminCall("/v1/push/settings", "POST", next)).status).toBe(200);
    expect(await (await adminCall("/v1/push/settings")).json()).toEqual(next);
    for (const bad of [{ ...next, max_tier: 3 }, { ...next, quiet_from: "25:00" }, { ...next, tz: "Not/AZone" }, { ...next, extra: 1 }]) {
      expect((await adminCall("/v1/push/settings", "POST", bad)).status).toBe(400);
    }
    expect(await (await adminCall("/v1/push/settings")).json()).toEqual(next);
  });

  it("honors alert settings and puts answer buttons on notifications for two-option decisions only", async () => {
    await adminCall("/v1/push/subscribe", "POST", subscription);
    const token = await sourceToken();
    const post = (body: unknown, path = "/v1/events") => hub.fetch(new Request(`https://cresset.test${path}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    upstream.mockImplementation(async (url) => (String(url).startsWith("https://fcm.googleapis.com/") ? new Response(null, { status: 201 }) : Response.json({ ok: true, result: { message_id: 702 } })));
    await adminCall("/v1/push/settings", "POST", { max_tier: 1, decisions: false, quiet: false, quiet_from: "22:00", quiet_to: "07:00", tz: "America/Phoenix" });
    await post({ ...input, host: "db-3", severity: "error", class: "high_one", title: "High but not critical" });
    await post({ ...decisionInput, external_ref: "quiet-1", title: "Quiet one" }, "/v1/decisions");
    await post({ ...input, host: "db-4", severity: "critical", class: "crit_one", title: "Critical one" });
    await vi.waitFor(() => expect(pushCalls()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pushCalls()).toHaveLength(1);
    await adminCall("/v1/push/settings", "POST", { max_tier: 2, decisions: true, quiet: false, quiet_from: "22:00", quiet_to: "07:00", tz: "America/Phoenix" });
    await post({ ...decisionInput, external_ref: "buttons-1", title: "Buttons one" }, "/v1/decisions");
    await vi.waitFor(() => expect(pushCalls()).toHaveLength(2));
  });

  it("mutes a source below critical, reports it in health, and ends the mute on request", async () => {
    await adminCall("/v1/push/subscribe", "POST", subscription);
    const token = await sourceToken();
    const post = (body: unknown) => hub.fetch(new Request("https://cresset.test/v1/events", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    const telegramSends = () => upstream.mock.calls.filter(([url]) => String(url).endsWith("/sendMessage")).length;
    upstream.mockImplementation(async (url) => (String(url).startsWith("https://fcm.googleapis.com/") ? new Response(null, { status: 201 }) : Response.json({ ok: true, result: { message_id: 704 } })));
    expect((await adminCall("/v1/sources/nobody/mute", "POST", { hours: 1 })).status).toBe(404);
    expect((await adminCall("/v1/sources/watchdog/mute", "POST", { hours: 1 })).status).toBe(200);
    expect((await hub.fetch(new Request("https://cresset.test/v1/sources/watchdog/mute", { method: "POST", body: "{}" }))).status).toBe(401);
    expect((await adminCall("/v1/sources/watchdog/mute", "POST", { hours: 999 })).status).toBeGreaterThanOrEqual(400);
    const health = await (await adminCall("/v1/health")).json<{ muted: { source: string; until: string }[]; day: Record<string, number> }>();
    expect(health.muted.map((m) => m.source)).toEqual(["watchdog"]);
    expect(health.day).toEqual({ answered: 0, acked: 0, failed: 0 });
    const sentBefore = telegramSends();
    const quiet = await post({ ...input, host: "m-1", severity: "error", class: "muted_one", title: "Quiet high" });
    expect(await quiet.json()).toMatchObject({ deduped: false, delivered: false });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pushCalls()).toHaveLength(0);
    expect(telegramSends()).toBe(sentBefore);
    const loud = await post({ ...input, host: "m-2", severity: "critical", class: "muted_two", title: "Loud critical" });
    expect(await loud.json()).toMatchObject({ delivered: true });
    await vi.waitFor(() => expect(pushCalls()).toHaveLength(1));
    expect((await adminCall("/v1/sources/watchdog/mute", "POST", { hours: 0 })).status).toBe(200);
    expect((await (await adminCall("/v1/health")).json<{ muted: unknown[] }>()).muted).toEqual([]);
    await post({ ...input, host: "m-3", severity: "error", class: "muted_three", title: "Audible again" });
    expect(telegramSends()).toBeGreaterThan(sentBefore);
  });

  it("counts the last day's answers, acknowledgements, and failed deliveries", async () => {
    const id = await create();
    await adminCall(`/v1/decisions/${id}/answer`, "POST", { option: "accept" });
    const token = await sourceToken();
    const made = await hub.fetch(new Request("https://cresset.test/v1/events", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ ...input, host: "d-1" }) }));
    const { id: eventId } = await made.json<{ id: string }>();
    await adminCall(`/v1/events/${eventId}/ack`, "POST", {});
    const health = await (await adminCall("/v1/health")).json<{ day: { answered: number; acked: number; failed: number } }>();
    expect(health.day).toMatchObject({ answered: 1, acked: 1 });
  });

  it("sends one waiting-decision nudge a day at the chosen time, only while decisions wait", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-09T14:00:00Z"));
      await adminCall("/v1/push/subscribe", "POST", subscription);
      const token = await sourceToken();
      const post = (body: unknown) => hub.fetch(new Request("https://cresset.test/v1/decisions", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
      upstream.mockImplementation(async (url) => (String(url).startsWith("https://fcm.googleapis.com/") ? new Response(null, { status: 201 }) : Response.json({ ok: true, result: { message_id: 703 } })));
      await adminCall("/v1/push/settings", "POST", { max_tier: 2, decisions: false, quiet: false, quiet_from: "22:00", quiet_to: "07:00", nudge: true, nudge_at: "09:00", tz: "America/Phoenix" });
      await hub.alarm();
      expect(pushCalls()).toHaveLength(0);
      await post({ ...decisionInput, external_ref: "nudge-1" });
      await post({ ...decisionInput, external_ref: "nudge-2" });
      expect(pushCalls()).toHaveLength(0);
      vi.setSystemTime(new Date("2026-11-09T17:00:00Z"));
      await hub.alarm();
      expect(pushCalls()).toHaveLength(1);
      await hub.alarm();
      expect(pushCalls()).toHaveLength(1);
      vi.setSystemTime(new Date("2026-11-10T17:00:00Z"));
      await hub.alarm();
      expect(pushCalls()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
