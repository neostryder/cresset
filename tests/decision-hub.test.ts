import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signCallback } from "../src/decision";
import type { Env } from "../src/types";
import { decisionInput } from "./fixtures";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

type Row = Record<string, unknown>;

describe("decision requests through the Hub", () => {
  let db: DatabaseSync;
  let hub: InstanceType<typeof Hub>;
  let upstream: ReturnType<typeof vi.fn<typeof fetch>>;
  let setAlarm: ReturnType<typeof vi.fn>;
  let callbackStatus = 200;
  const admin = "test-admin-placeholder";
  const webhookSecret = "test-webhook-placeholder";
  const start = new Date("2026-11-07T12:00:00.000Z");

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
    const ctx = { storage: { sql, setAlarm }, blockConcurrencyWhile: async (callback: () => Promise<void>) => callback() } as unknown as DurableObjectState;
    const env = { ADMIN_TOKEN: admin, TELEGRAM_BOT_TOKEN: "test-bot-placeholder", TELEGRAM_WEBHOOK_SECRET: webhookSecret, TELEGRAM_CHAT_ID: "123" } as Env;
    hub = new Hub(ctx, env);
    callbackStatus = 200;
    let messageId = 100;
    upstream = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      if (String(url).startsWith("https://bot.example.com/")) return new Response("{}", { status: callbackStatus });
      return Response.json({ ok: true, result: String(url).endsWith("/sendMessage") ? { message_id: ++messageId } : true });
    });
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

  async function source(name = "hermes"): Promise<string> {
    const response = await request("/v1/sources", "POST", admin, { name });
    return (await response.json<{ token: string }>()).token;
  }

  async function create(token: string, extra: Record<string, unknown> = {}): Promise<{ id: string }> {
    const response = await request("/v1/decisions", "POST", token, { ...decisionInput, ...extra });
    expect(response.status).toBe(201);
    return response.json();
  }

  function telegram(body: unknown): Promise<Response> {
    return hub.fetch(new Request("https://cresset.test/v1/in/telegram", { method: "POST", headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": webhookSecret }, body: JSON.stringify(body) }));
  }

  const tap = (data: string, from = 123) => telegram({ callback_query: { id: "cb", from: { id: from }, message: { chat: { id: 123 } }, data } });
  const reply = (text: string, to: { message_id: number; text?: string }, from = 123) => telegram({ message: { message_id: 500, text, chat: { id: 123 }, from: { id: from }, reply_to_message: to } });
  const row = (id: string): Row => db.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as Row;
  const calls = (method: string) => upstream.mock.calls.filter(([url]) => String(url).endsWith(`/${method}`)).map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
  const asked = (title: string) => calls("sendMessage").filter((message) => String(message.text).includes(`<b>${title}</b>`));
  const summaries = () => calls("sendMessage").filter((message) => String(message.text).startsWith("Weekly summary of open decisions:"));
  const reminders = () => calls("sendMessage").filter((message) => /Reminder \d+|decision overdue/i.test(String(message.text)));
  const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));

  it("lets only sources create decision requests and sends one loud message with a button per option", async () => {
    const token = await source();
    expect((await request("/v1/decisions", "POST", admin, decisionInput)).status).toBe(401);
    expect((await request("/v1/decisions", "POST", token, { ...decisionInput, options: [] })).status).toBe(400);
    const created = await create(token);
    const sent = calls("sendMessage");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ disable_notification: false });
    const keyboard = (sent[0]?.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard;
    expect(keyboard.map((line) => line[0]?.text)).toEqual(["Accept the report", "Reject the report", "Ask for more detail", "Dismiss"]);
    expect(keyboard[0]?.[0]?.callback_data).toBe(`dec:${created.id}:0`);
    expect(String(sent[0]?.text)).toContain(`ID: <code>${created.id}</code>`);
    expect(String(sent[0]?.text)).toContain("React with a thumbs up to pick the first option, or a thumbs down to pick the second.");
    expect(row(created.id).telegram_message_id).toBe(101);
    expect(setAlarm).toHaveBeenCalled();
  });

  it("returns the same decision for a repeated external_ref without another message", async () => {
    const token = await source();
    const first = await create(token);
    const again = await request("/v1/decisions", "POST", token, decisionInput);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ id: first.id, deduped: true, state: "open" });
    expect(calls("sendMessage")).toHaveLength(1);
  });

  it("answers from a Telegram button, edits the message, and ignores a second tap", async () => {
    const token = await source();
    const { id } = await create(token);
    expect((await tap(`dec:${id}:1`, 999)).status).toBe(200);
    expect(row(id).state).toBe("open");
    await tap(`dec:${id}:1`);
    expect(row(id)).toMatchObject({ state: "answered", option_id: "reject", answered_by: "telegram" });
    const edit = calls("editMessageText").at(-1);
    expect(String(edit?.text)).toContain("ANSWERED via telegram: Reject the report");
    expect(edit?.reply_markup).toEqual({ inline_keyboard: [] });
    await tap(`dec:${id}:0`);
    expect(row(id).option_id).toBe("reject");
    await tap(`dec:${id}:9`);
    expect(row(id).option_id).toBe("reject");
  });

  it("dismisses from the Dismiss button", async () => {
    const { id } = await create(await source());
    await tap(`dsm:${id}`);
    expect(row(id)).toMatchObject({ state: "dismissed", option_id: null });
  });

  it("maps a reply to an option when it names one and records anything else as the owner's words", async () => {
    const token = await source();
    const first = await create(token);
    await reply("2", { message_id: 101, text: `DECISION NEEDED\nID: ${first.id}` });
    expect(row(first.id)).toMatchObject({ state: "answered", option_id: "reject", answer_text: null });
    const second = await create(token, { external_ref: "issue-43" });
    await reply("Accept it, but label it a duplicate first.", { message_id: 102 });
    expect(row(second.id)).toMatchObject({ state: "answered", option_id: null, answer_text: "Accept it, but label it a duplicate first." });
  });

  const react = (message_id: number, added: string[], removed: string[] = [], user = 123, chat = 123) =>
    telegram({ message_reaction: { chat: { id: chat }, message_id, user: { id: user }, old_reaction: removed.map((emoji) => ({ type: "emoji", emoji })), new_reaction: added.map((emoji) => ({ type: "emoji", emoji })) } });

  it("answers the first option on a thumbs up and the second on a thumbs down", async () => {
    const token = await source();
    const up = await create(token);
    await react(101, ["\u{1F44D}"]);
    expect(row(up.id)).toMatchObject({ state: "answered", option_id: "accept", answered_by: "telegram" });
    const down = await create(token, { external_ref: "issue-43" });
    await react(102, ["\u{1F44E}"]);
    expect(row(down.id)).toMatchObject({ state: "answered", option_id: "reject", answered_by: "telegram" });
    expect(calls("editMessageText").length).toBeGreaterThan(0);
  });

  it("ignores other emoji, removed reactions, both thumbs at once, strangers, other chats, and settled decisions", async () => {
    const token = await source();
    const { id } = await create(token);
    await react(101, ["\u{1F525}"]);
    await react(101, [], ["\u{1F44D}"]);
    await react(101, ["\u{1F44D}", "\u{1F44E}"]);
    await react(101, ["\u{1F44D}"], [], 999);
    await react(101, ["\u{1F44D}"], [], 123, 456);
    await react(777, ["\u{1F44D}"]);
    await telegram({ message_reaction: { chat: { id: 123 }, message_id: 101, actor_chat: { id: 123 }, old_reaction: [], new_reaction: [{ type: "emoji", emoji: "\u{1F44D}" }] } });
    expect(row(id).state).toBe("open");
    await react(101, ["\u{1F44D}"], ["\u{1F44D}"]);
    expect(row(id).state).toBe("open");
    await react(101, ["\u{1F44D}"]);
    expect(row(id)).toMatchObject({ state: "answered", option_id: "accept" });
    await react(101, ["\u{1F44E}"]);
    expect(row(id)).toMatchObject({ state: "answered", option_id: "accept" });
  });

  it("ignores replies from other users, other chats, and to unrelated messages, and keeps option-only requests strict", async () => {
    const token = await source();
    const { id } = await create(token);
    await reply("1", { message_id: 101 }, 999);
    await telegram({ message: { message_id: 500, text: "1", chat: { id: 456 }, from: { id: 123 }, reply_to_message: { message_id: 101 } } });
    await reply("1", { message_id: 777 });
    expect(row(id).state).toBe("open");
    const strict = await create(token, { external_ref: "strict", title: "A strict question", allow_text: false });
    upstream.mockClear();
    await reply("not sure yet", { message_id: 102 });
    expect(row(strict.id).state).toBe("open");
    expect(calls("sendMessage")).toHaveLength(1);
    await reply("3", { message_id: 102 });
    expect(row(strict.id)).toMatchObject({ state: "answered", option_id: "ask" });
  });

  it("answers through the admin API, refuses a second answer, and scopes reads to the owning source", async () => {
    const token = await source();
    const other = await source("other");
    const { id } = await create(token);
    expect((await request(`/v1/decisions/${id}/answer`, "POST", token, { option: "accept" })).status).toBe(401);
    expect((await request(`/v1/decisions/${id}/answer`, "POST", admin, { option: "nope" })).status).toBe(400);
    expect((await request(`/v1/decisions/${id}/answer`, "POST", admin, {})).status).toBe(400);
    const answered = await request(`/v1/decisions/${id}/answer`, "POST", admin, { option: "accept", text: "looks right" });
    expect(await answered.json()).toMatchObject({ state: "answered", option_id: "accept", answer_text: "looks right", answered_by: "admin" });
    expect((await request(`/v1/decisions/${id}/answer`, "POST", admin, { option: "reject" })).status).toBe(409);
    expect(await (await request(`/v1/decisions/${id}`, "GET", token)).json()).toMatchObject({ id, state: "answered", options: expect.any(Array), log: expect.any(Array) });
    expect((await request(`/v1/decisions/${id}`, "GET", other)).status).toBe(404);
    expect((await (await request("/v1/decisions", "GET", other)).json<{ decisions: unknown[] }>()).decisions).toHaveLength(0);
    expect((await (await request("/v1/decisions?state=answered", "GET", admin)).json<{ decisions: unknown[] }>()).decisions).toHaveLength(1);
    expect((await request("/v1/decisions?state=open", "GET", admin)).status).toBe(200);
    expect((await request("/v1/decisions?state=nope", "GET", admin)).status).toBe(400);
    expect((await request("/v1/decisions/00000000-0000-4000-8000-000000000000", "GET", admin)).status).toBe(404);
  });

  it("marks a decision overdue once with a silent edit and sends no reminder messages", async () => {
    const token = await source();
    const { id } = await create(token, { expires_at: "2026-11-07T14:00:00Z" });
    upstream.mockClear();
    advance(2 * 60 * 60 * 1000 - 1);
    await hub.alarm();
    expect(row(id).escalated_at).toBeNull();
    advance(1);
    await hub.alarm();
    expect(row(id)).toMatchObject({ escalation_count: 1, escalated_at: "2026-11-07T14:00:00.000Z" });
    expect(reminders()).toHaveLength(0);
    expect(String(calls("editMessageText")[0]?.text)).toContain("DECISION OVERDUE");
    for (let step = 0; step < 5; step += 1) {
      advance(2 * 60 * 60 * 1000);
      await hub.alarm();
    }
    expect(row(id).escalation_count).toBe(1);
    expect(reminders()).toHaveLength(0);
    await reply("1", { message_id: 101, text: `Decision overdue\nID: ${id}` });
    expect(row(id)).toMatchObject({ state: "answered", option_id: "accept" });
  });

  it("sends one silent summary of open decisions a week and none when nothing is open", async () => {
    const token = await source();
    const { id } = await create(token, { expires_at: "2026-11-07T14:00:00Z" });
    upstream.mockClear();
    advance(6 * 24 * 60 * 60 * 1000);
    await hub.alarm();
    expect(summaries()).toHaveLength(0);
    advance(24 * 60 * 60 * 1000);
    await hub.alarm();
    const summary = summaries();
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({ disable_notification: true });
    expect(String(summary[0]?.text)).toContain("Weekly summary of open decisions: 1");
    expect(String(summary[0]?.text)).toContain(decisionInput.title);
    upstream.mockClear();
    advance(24 * 60 * 60 * 1000);
    await hub.alarm();
    expect(summaries()).toHaveLength(0);
    await request(`/v1/decisions/${id}/answer`, "POST", admin, { option: "accept" });
    upstream.mockClear();
    advance(7 * 24 * 60 * 60 * 1000);
    await hub.alarm();
    expect(summaries()).toHaveLength(0);
  });

  it("holds a source back from Telegram after five decisions in an hour and lists the rest in the summary", async () => {
    const token = await source();
    for (let index = 0; index < 5; index += 1) await create(token, { title: `Question ${index}`, external_ref: `ref-${index}` });
    expect(calls("sendMessage")).toHaveLength(5);
    upstream.mockClear();
    const held = await request("/v1/decisions", "POST", token, { ...decisionInput, title: "Question 5", external_ref: "ref-5" });
    expect(held.status).toBe(201);
    expect(await held.json()).toMatchObject({ delivered: false, held: "flood" });
    expect(asked("Question 5")).toHaveLength(0);
    expect(upstream.mock.calls.filter(([url]) => String(url).endsWith("/sendMessage"))).toHaveLength(0);
    const heldId = (db.prepare("SELECT id FROM decisions WHERE external_ref = 'ref-5'").get() as { id: string }).id;
    expect(row(heldId)).toMatchObject({ state: "open", telegram_message_id: null });
    expect(await (await request(`/v1/decisions/${heldId}`, "GET", token)).json()).toMatchObject({ log: [expect.objectContaining({ route: "hold", detail: "flood" })] });
    advance(61 * 60 * 1000);
    const later = await request("/v1/decisions", "POST", token, { ...decisionInput, title: "Question 6", external_ref: "ref-6" });
    expect(await later.json()).toMatchObject({ delivered: true });
    expect(asked("Question 6")).toHaveLength(1);
    expect((await request("/v1/decisions", "POST", await source("other"), { ...decisionInput, external_ref: "ref-other" })).status).toBe(201);
  });

  it("keeps an identical open question from buzzing again but still records it", async () => {
    const token = await source();
    await create(token, { external_ref: "first" });
    upstream.mockClear();
    const twin = await request("/v1/decisions", "POST", token, { ...decisionInput, external_ref: "second" });
    expect(twin.status).toBe(201);
    expect(await twin.json()).toMatchObject({ delivered: false, held: "duplicate" });
    expect(asked(decisionInput.title)).toHaveLength(0);
    expect((await (await request("/v1/decisions?state=open", "GET", admin)).json<{ decisions: unknown[] }>()).decisions).toHaveLength(2);
  });

  it("applies the requester's default after the second deadline and tells the requester", async () => {
    const token = await source();
    const { id } = await create(token, { expires_at: "2026-11-07T14:00:00Z", default_option: "ask", default_at: "2026-11-07T18:00:00Z", callback_url: "https://bot.example.com/cb" });
    advance(7 * 60 * 60 * 1000);
    await hub.alarm();
    expect(row(id)).toMatchObject({ state: "defaulted", option_id: "ask", answered_by: "default", callback_state: "delivered" });
    const sent = upstream.mock.calls.find(([url]) => String(url) === "https://bot.example.com/cb");
    expect(JSON.parse(String(sent?.[1]?.body))).toMatchObject({ decision_id: id, outcome: "defaulted", option_id: "ask", option_label: "Ask for more detail" });
    expect(String(calls("editMessageText").at(-1)?.text)).toContain("DECIDED BY DEFAULT: Ask for more detail");
  });

  it("delivers a signed callback that the requester can verify with its token hash", async () => {
    const token = await source();
    const { id } = await create(token, { callback_url: "https://bot.example.com/cb" });
    await tap(`dec:${id}:0`);
    expect(row(id)).toMatchObject({ callback_state: "pending", callback_next_at: expect.any(String) });
    await hub.alarm();
    const call = upstream.mock.calls.find(([url]) => String(url) === "https://bot.example.com/cb");
    const init = call?.[1] as RequestInit & { headers: Record<string, string> };
    expect(init.redirect).toBe("manual");
    const tokenHash = (db.prepare("SELECT token_hash FROM sources").get() as { token_hash: string }).token_hash;
    expect(init.headers["x-cresset-signature"]).toBe(await signCallback(tokenHash, init.headers["x-cresset-timestamp"] ?? "", String(init.body)));
    expect(init.headers["x-cresset-decision"]).toBe(id);
    expect(JSON.parse(String(init.body))).toMatchObject({ decision_id: id, external_ref: "issue-42", outcome: "answered", option_id: "accept" });
    expect(row(id)).toMatchObject({ callback_state: "delivered", callback_attempts: 1, callback_next_at: null });
  });

  it("retries a failing callback with backoff, then reports the failure and keeps the answer readable", async () => {
    const token = await source();
    const { id } = await create(token, { callback_url: "https://bot.example.com/cb" });
    callbackStatus = 500;
    await tap(`dec:${id}:0`);
    const waits = [60 * 1000, 5 * 60 * 1000, 30 * 60 * 1000];
    for (const wait of waits) {
      await hub.alarm();
      expect(row(id).callback_state).toBe("pending");
      advance(wait);
    }
    upstream.mockClear();
    await hub.alarm();
    expect(row(id)).toMatchObject({ callback_state: "failed", callback_attempts: 4, callback_next_at: null });
    expect(String(calls("sendMessage")[0]?.text)).toContain("Could not send your answer");
    expect(await (await request(`/v1/decisions/${id}`, "GET", token)).json()).toMatchObject({ state: "answered", option_id: "accept", callback_state: "failed" });
  });
});
