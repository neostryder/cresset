import { describe, expect, it, vi } from "vitest";
import { bluebubblesReply } from "../src/bluebubbles";
import { detailText, normalizeReply, reactionIntent, replyIntent, sameAddress, tapbackIntent } from "../src/replies";
import type { Env } from "../src/types";
import { ADMIN, useHub } from "./harness";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

const OWNER = "+15555550123";
const bbMessage = (data: Record<string, unknown> = {}) => ({
  type: "new-message",
  data: { guid: `m-${Math.random().toString(36).slice(2)}`, text: "ok", isFromMe: false, handle: { address: OWNER }, chats: [{ chatIdentifier: OWNER }], attachments: [], ...data },
});

describe("reply tables", () => {
  it("normalizes case, spacing, skin tones, and trailing punctuation", () => {
    expect(normalizeReply("  OK!! ")).toBe("ok");
    expect(normalizeReply("\u{1F44D}\u{1F3FD}")).toBe("\u{1F44D}");
    expect(normalizeReply("❤️")).toBe("❤");
    expect(normalizeReply("Got   it.")).toBe("got it");
  });

  it("reads thumbs up, heart, ok, and thanks as acknowledgments and a question mark as a request for detail", () => {
    for (const text of ["\u{1F44D}", "\u{1F44D}\u{1F3FD}", "❤️", "ok", "OK.", "Okay", "got it", "\u{1F44C}", "thanks!"]) expect(replyIntent(text), text).toBe("ack");
    for (const text of ["?", "??", "What?", "more", "❓"]) expect(replyIntent(text), text).toBe("detail");
  });

  it("leaves everything else alone, including words that could answer a question", () => {
    for (const text of ["yes", "no", "call me", "ok but why is it down", "", "   ", "x".repeat(60)]) expect(replyIntent(text), text).toBeUndefined();
    expect(replyIntent(null)).toBeUndefined();
  });

  it("maps tapbacks by number or name, and ignores the rest and removals", () => {
    expect(tapbackIntent(2000)).toBe("ack");
    expect(tapbackIntent("like")).toBe("ack");
    expect(tapbackIntent(2005)).toBe("detail");
    expect(tapbackIntent("question")).toBe("detail");
    for (const type of [2002, 2003, 2004, 3000, 3001, "dislike", "laugh", "", null, undefined]) expect(tapbackIntent(type), String(type)).toBeUndefined();
  });

  it("maps Telegram reactions by emoji", () => {
    expect(reactionIntent(["\u{1F44D}"])).toBe("ack");
    expect(reactionIntent(["\u{1F525}", "❤"])).toBe("ack");
    expect(reactionIntent(["\u{1F914}"])).toBe("detail");
    expect(reactionIntent(["\u{1F525}"])).toBeUndefined();
    expect(reactionIntent([undefined])).toBeUndefined();
  });

  it("compares addresses by digits for phone numbers and ignoring case for email", () => {
    expect(sameAddress("+15555550123", "+1 (555) 555-0123")).toBe(true);
    expect(sameAddress("5555550123", "+15555550123")).toBe(true);
    expect(sameAddress("a@Example.com", "A@example.COM")).toBe(true);
    expect(sameAddress("+15555550123", "+15555550124")).toBe(false);
    expect(sameAddress("+15555550123", undefined)).toBe(false);
    expect(sameAddress("123", "123")).toBe(false);
  });

  it("builds a detail answer with the count, the dates, and the link", () => {
    const text = detailText({ title: "db-1 down", description: "Postgres refused connections.", tier: 1, state: "open", count: 3, first_seen: "2026-11-14T19:00:00.000Z", link: "https://example.com/e" });
    expect(text).toContain("Postgres refused connections.");
    expect(text).toContain("Seen 3 times since 2026-11-14T19:00:00.000Z");
    expect(text.endsWith("https://example.com/e")).toBe(true);
  });

  it("parses an owner reply from a BlueBubbles payload and nothing else", () => {
    expect(bluebubblesReply(bbMessage({ text: "\u{1F44D}" }))).toMatchObject({ intent: "ack", address: OWNER });
    expect(bluebubblesReply(bbMessage({ text: "Liked \"db-1 down\"", associatedMessageType: 2001 }))).toMatchObject({ intent: "ack" });
    expect(bluebubblesReply(bbMessage({ associatedMessageType: 2002 }))).toBeUndefined();
    expect(bluebubblesReply(bbMessage({ isFromMe: true }))).toBeUndefined();
    expect(bluebubblesReply(bbMessage({ text: "ok", attachments: [{}] }))).toBeUndefined();
    expect(bluebubblesReply(bbMessage({ text: "dinner at 7?" }))).toBeUndefined();
    expect(bluebubblesReply({ type: "updated-message", data: {} })).toBeUndefined();
  });
});

describe("replies through the Hub", () => {
  const h = useHub(Hub);
  const hook = `/v1/in/bluebubbles/test-bb-hook-placeholder`;
  const bb = () => h.calls("https://bb.example.com/").map(([, init]) => JSON.parse(String(init?.body)) as { message: string });
  const tg = () => h.telegramBodies();
  const messageEvents = () => h.db.prepare("SELECT title FROM events WHERE source = 'bluebubbles'").all() as { title: string }[];
  const eventRow = () => h.db.prepare("SELECT id, state, acked_via, telegram_message_id FROM events WHERE source = 'watchdog' ORDER BY created_at DESC LIMIT 1").get() as { id: string; state: string; acked_via: string | null; telegram_message_id: number | null };
  const replyRows = () => h.db.prepare("SELECT detail FROM deliveries WHERE route = 'reply'").all() as { detail: string }[];
  const post = async (data: Record<string, unknown>) => h.request(hook, "POST", undefined, bbMessage(data));

  /** An open alert that has been delivered over iMessage, with the BlueBubbles source ready to receive replies. */
  const alert = async (fingerprint = "one", fresh = true) => {
    if (fresh) await setup();
    const fired = await h.fire(await h.sourceToken(), { severity: "error", fingerprint });
    await h.hub.alarm();
    return fired.id;
  };
  const setup = async () => {
    await h.sourceToken("bluebubbles");
    await h.saveConfig((config) => ({
      ...config,
      routes: [...config.routes, { id: "both", name: "Both", hold: false, steps: [{ channel: "telegram", if_body: false, silent: false }, { channel: "imessage-me", if_body: false, silent: false }], fallback: [] }],
      rules: [{ id: "both-rule", name: "Both", enabled: true, match: { source: "watchdog", host: "db-1", component: "postgres", class: "down" }, route: "both", options: { mute: "respect", quiet: "ignore" } }, ...config.rules],
    }));
  };

  it("acknowledges the newest iMessage alert on a thumbs up from the owner, and confirms in iMessage", async () => {
    const id = await alert();
    const response = await post({ text: "\u{1F44D}" });
    expect(await response.json()).toMatchObject({ ok: true, reply: "ack" });
    expect(eventRow()).toMatchObject({ id, state: "acked", acked_via: "imessage" });
    expect(messageEvents()).toEqual([]);
    expect(replyRows()).toEqual([{ detail: "ack:imessage" }]);
    await h.hub.alarm();
    expect(bb().at(-1)?.message).toContain("Acknowledged");
  });

  it("sends the detail for a question mark and leaves the alert open", async () => {
    await alert();
    await post({ text: "?" });
    expect(eventRow().state).toBe("open");
    await h.hub.alarm();
    const last = bb().at(-1)?.message ?? "";
    expect(last).toContain("Tier 2, open");
    expect(replyRows()).toEqual([{ detail: "detail:imessage" }]);
  });

  it("treats a love tapback as an acknowledgment and ignores a dislike", async () => {
    await alert();
    await post({ text: "Disliked", associatedMessageType: 2002 });
    expect(eventRow().state).toBe("open");
    await post({ text: "Loved", associatedMessageType: "love" });
    expect(eventRow().state).toBe("acked");
  });

  it("says so when nothing is open", async () => {
    await h.sourceToken("bluebubbles");
    await post({ text: "ok" });
    await h.hub.alarm();
    expect(messageEvents()).toEqual([]);
    expect(bb().at(-1)?.message).toContain("Nothing is open");
  });

  it("keeps a typed message that is not in the table, and anything from someone else's address, as an ordinary message event", async () => {
    await alert();
    await post({ text: "call me when you can" });
    await post({ text: "ok", handle: { address: "+15555550999" } });
    expect(messageEvents()).toHaveLength(2);
    expect(eventRow().state).toBe("open");
  });

  it("does not act twice when the same message arrives again", async () => {
    await alert("a");
    await alert("b", false);
    await post({ guid: "same", text: "ok" });
    await post({ guid: "same", text: "ok" });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM events WHERE source = 'watchdog' AND state = 'acked'").get()).toEqual({ n: 1 });
  });

  it("goes back to the old behavior when replies are turned off", async () => {
    await alert();
    await h.request("/v1/automation", "POST", ADMIN, { replies: { enabled: false } });
    await post({ text: "ok" });
    expect(eventRow().state).toBe("open");
    expect(messageEvents()).toHaveLength(1);
  });

  const telegram = (body: unknown) => h.request("/v1/in/telegram", "POST", undefined, body, { "X-Telegram-Bot-Api-Secret-Token": "w" });
  const text = (value: string, extra: Record<string, unknown> = {}) => ({ message: { message_id: 900, text: value, chat: { id: 123 }, from: { id: 123 }, ...extra } });

  it("acknowledges the newest Telegram alert on a plain thumbs up or ok", async () => {
    const fired = await h.fire(await h.sourceToken(), { severity: "error" });
    expect((await telegram(text("\u{1F44D}"))).status).toBe(200);
    expect(eventRow()).toMatchObject({ id: fired.id, state: "acked", acked_via: "telegram" });
    expect(tg().at(-1)).toContain("Acknowledged");
  });

  it("answers a question mark sent as a reply to an alert's message with that alert's detail", async () => {
    await h.fire(await h.sourceToken(), { severity: "error", fingerprint: "old" });
    await h.fire(await h.sourceToken(), { severity: "error", fingerprint: "new" });
    const first = h.db.prepare("SELECT id, title FROM events WHERE fingerprint = 'old'").get() as { id: string; title: string };
    h.db.prepare("UPDATE events SET telegram_message_id = 77 WHERE id = ?").run(first.id);
    await telegram(text("?", { reply_to_message: { message_id: 77, text: first.title } }));
    expect(tg().at(-1)).toContain("Tier 2, open");
    expect(h.db.prepare("SELECT state FROM events WHERE id = ?").get(first.id)).toEqual({ state: "open" });
  });

  it("acknowledges the event a thumbs up reaction is on", async () => {
    const fired = await h.fire(await h.sourceToken(), { severity: "error" });
    await telegram({ message_reaction: { chat: { id: 123 }, message_id: 42, user: { id: 123 }, old_reaction: [], new_reaction: [{ type: "emoji", emoji: "\u{1F44D}" }] } });
    expect(h.db.prepare("SELECT state, acked_via FROM events WHERE id = ?").get(fired.id)).toEqual({ state: "acked", acked_via: "telegram" });
  });

  it("ignores a Telegram reply from anyone but the owner, and ordinary chat", async () => {
    await h.fire(await h.sourceToken(), { severity: "error" });
    await telegram(text("ok", { from: { id: 999 } }));
    await telegram(text("what time is it"));
    expect(eventRow().state).toBe("open");
  });

  it("uses a bounded number of writes for an acknowledgment by reply", async () => {
    await alert();
    const before = h.writes;
    await post({ text: "ok" });
    // the source's usage row, the reply guid, the state change, the acknowledgment source, two delivery records, and the queued confirmation
    expect(h.writes - before).toBeLessThanOrEqual(9);
  });
});
