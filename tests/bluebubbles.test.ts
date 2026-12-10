import { describe, expect, it } from "vitest";
import { bluebubblesEvent, bluebubblesReply, ignoredChats } from "../src/bluebubbles";
import { parseEvent } from "../src/schema";

const message = (data: Record<string, unknown> = {}, type = "new-message") => ({
  type,
  data: { guid: "msg-1", text: "Dinner at 7?", isFromMe: false, dateCreated: 1794115036930, handle: { address: "+15555550100" }, chats: [{ displayName: "", chatIdentifier: "+15555550100" }], attachments: [], ...data },
});

describe("bluebubblesEvent", () => {
  it("maps a received message to a tier 4 event with a per-message fingerprint", async () => {
    const mapped = bluebubblesEvent(message());
    expect(mapped).toMatchObject({ host: "imessage", component: "+15555550100", class: "message", severity: "info", title: "Message from +15555550100", description: "Dinner at 7?", fingerprint: "bluebubbles:msg-1", first_seen: "2026-11-08T05:17:16.930Z" });
    const event = await parseEvent(mapped, "bluebubbles", "2026-11-08T06:00:00.000Z");
    expect(event.tier).toBe(4);
    expect(event.interrupt).toBe(false);
  });

  it.each([
    ["other event types", message({}, "updated-message")],
    ["sent messages", message({ isFromMe: true })],
    ["tapbacks", message({ associatedMessageType: 2000 })],
    ["tapback names", message({ associatedMessageType: "love" })],
    ["a missing guid", message({ guid: "" })],
    ["a non-object", "text"],
    ["null", null],
  ])("ignores %s", (_name, payload) => {
    expect(bluebubblesEvent(payload)).toBeUndefined();
  });

  it("keeps plain messages whose reaction field is empty or zero", () => {
    for (const value of [null, 0, "0", ""]) expect(bluebubblesEvent(message({ associatedMessageType: value }))).toBeDefined();
  });

  it("uses the group name, joins subject and text, and notes attachments", () => {
    const mapped = bluebubblesEvent(message({ subject: "Plans", text: "Bring chairs", chats: [{ displayName: "Game night" }], attachments: [{}, {}] }));
    expect(mapped).toMatchObject({ component: "Game night", description: "Plans\nBring chairs\n[2 attachments]" });
    expect(bluebubblesEvent(message({ text: null, attachments: [{}] }))).toMatchObject({ description: "[1 attachment]" });
  });

  it("falls back for empty messages and unknown senders", () => {
    expect(bluebubblesEvent(message({ text: "  ", handle: null, chats: null }))).toMatchObject({ title: "Message from unknown sender", component: "direct", description: "(empty message)" });
  });

  it("strips control characters and truncates to the event limits", async () => {
    const mapped = bluebubblesEvent(message({ text: `a\u0000b${"x".repeat(2000)}`, handle: { address: "y".repeat(500) } }))!;
    expect(String(mapped.description).length).toBeLessThanOrEqual(1000);
    expect(String(mapped.description).startsWith("a b")).toBe(true);
    expect(String(mapped.title).length).toBeLessThanOrEqual(120);
    await expect(parseEvent(mapped, "bluebubbles")).resolves.toMatchObject({ tier: 4 });
  });

  it("omits times when the date is missing", () => {
    const mapped = bluebubblesEvent(message({ dateCreated: null }))!;
    expect(mapped).not.toHaveProperty("first_seen");
  });
});

describe("bridged chats", () => {
  const family = { guid: "any;+;family", displayName: "The Fam" };
  it("parses the comma-separated setting", () => {
    expect([...ignoredChats(" a, b ,,c ")]).toEqual(["a", "b", "c"]);
    expect(ignoredChats(undefined).size).toBe(0);
  });

  it("never turns a message from a bridged chat into an event or a reply", () => {
    const ignored = ignoredChats("any;+;family");
    const inFamily = message({ chats: [family], text: "ok" });
    expect(bluebubblesEvent(inFamily, ignored)).toBeUndefined();
    expect(bluebubblesReply(inFamily, ignored)).toBeUndefined();
    expect(bluebubblesEvent(inFamily)).toBeDefined();
    expect(bluebubblesReply(inFamily)).toBeDefined();
    expect(bluebubblesEvent(message({ chats: [{ guid: "any;-;owner" }] }), ignored)).toBeDefined();
  });
});
