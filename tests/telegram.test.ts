import { describe, expect, it, vi } from "vitest";
import { answerCallbackQuery, editMessageText, escapeHtml, formatMessage, sendMessage, setWebhook, telegramCall } from "../src/telegram";
import { now, storedEvent } from "./fixtures";

describe("notice messages", () => {
  it("shows the title, then the body with its line breaks, and no event bookkeeping", async () => {
    const event = await storedEvent({ kind: "notice", title: "Morning digest <ready>", description: "Short summary.", body: "Line one\nLine two & more", link: "https://example.com/digest" });
    const message = formatMessage(event);
    expect(message.text).toBe("<b>Morning digest &lt;ready&gt;</b>\n\nLine one\nLine two &amp; more\n\nhttps://example.com/digest");
    expect(message.text).not.toMatch(/Host:|Component:|Count:|Assessment:|ID:/);
    expect(message.reply_markup.inline_keyboard).toEqual([[{ text: "Ack", callback_data: `ack:${event.id}` }]]);
  });

  it("falls back to the description, shows the state, and drops the buttons once acknowledged", async () => {
    const event = await storedEvent({ kind: "notice", state: "acked", acked_at: now, description: "Only a description." });
    const message = formatMessage(event);
    expect(message.text).toBe(`<b>Database unavailable</b>\n\nOnly a description.\n\nACKED: ${now}`);
    expect(message.reply_markup.inline_keyboard).toEqual([]);
  });

  it("keeps the full format for every other kind", async () => {
    expect(formatMessage(await storedEvent({ kind: "alert" })).text).toContain("Host: db-1");
    expect(formatMessage(await storedEvent({ kind: "status" })).text).toContain("Count: 1");
  });
});

describe("Telegram formatting", () => {
  it("escapes HTML and includes event details and the ack keyboard", async () => {
    const event = await storedEvent({ title: '<database> & "queue"', description: "<b>not markup</b>", owner: "ops & db", next_step: "Restart <db>", evidence_tail: "a < b && c > d" });
    const message = formatMessage(event);
    expect(message.parse_mode).toBe("HTML");
    expect(message.text).toContain("<b>ERROR</b>");
    expect(message.text).toContain("&lt;database&gt; &amp; &quot;queue&quot;");
    expect(message.text).toContain("&lt;b&gt;not markup&lt;/b&gt;");
    expect(message.text).toContain("Host: db-1\nComponent: postgres\nCount: 1");
    expect(message.text).toContain("Assessment: unknown\nOwner: ops &amp; db\nNext step: Restart &lt;db&gt;");
    expect(message.text).toContain("<pre>a &lt; b &amp;&amp; c &gt; d</pre>");
    expect(message.reply_markup.inline_keyboard).toEqual([[
      { text: "Ack", callback_data: `ack:${event.id}` },
      { text: "Snooze 4h", callback_data: `snz:${event.id}` },
      { text: "Investigate", callback_data: `inv:${event.id}` },
    ]]);
    for (const button of message.reply_markup.inline_keyboard[0] ?? []) expect(button.callback_data.length).toBeLessThanOrEqual(64);
    expect(message.text).toContain(`ID: <code>${event.id}</code>`);
    expect(escapeHtml("'&<>\"")).toBe("&#39;&amp;&lt;&gt;&quot;");
  });

  it("shows the acknowledgement time and offers only Investigate", async () => {
    const event = await storedEvent({ state: "acked", acked_at: now });
    const message = formatMessage(event);
    expect(message.text).toContain(`ACKED: ${now}`);
    expect(message.reply_markup.inline_keyboard).toEqual([[{ text: "Investigate", callback_data: `inv:${event.id}` }]]);
  });

  it("renders each lifecycle state and hides buttons that no longer apply", async () => {
    const investigation = { id: "i", event_id: "e", state: "claimed", requested_by: "admin", requested_at: now, agent: "claude <1>", model: null, claimed_at: now, updated_at: now, summary: null } as const;
    const working = formatMessage({ ...await storedEvent({ state: "investigating" }), investigation });
    expect(working.text).toContain("State: investigating (claude &lt;1&gt;)");
    expect(working.reply_markup.inline_keyboard).toEqual([]);
    const requested = formatMessage({ ...await storedEvent(), investigation: { ...investigation, state: "requested", agent: null } });
    expect(requested.text).toContain("Investigation: requested, waiting for a runner");
    expect(requested.reply_markup.inline_keyboard[0]?.map((button) => button.text)).toEqual(["Ack", "Snooze 4h"]);
    expect(formatMessage(await storedEvent({ state: "snoozed", snoozed_until: "2026-11-07T16:00:00.000Z" })).text).toContain("State: snoozed until 2026-11-07T16:00:00.000Z");
    const resolved = formatMessage(await storedEvent({ state: "resolved", resolved_at: now, resolution: "Merged the <PR>" }));
    expect(resolved.text).toContain(`RESOLVED: ${now} Merged the &lt;PR&gt;`);
    expect(resolved.reply_markup.inline_keyboard).toEqual([]);
    expect(formatMessage(await storedEvent({ origin: "pr-drift-watch.py on charlie" })).text).toContain("Origin: pr-drift-watch.py on charlie");
  });

  it("fits worst-case escaped input without broken entities, tags, or Unicode", async () => {
    const message = formatMessage(await storedEvent({ title: "&".repeat(120), host: "<".repeat(255), component: ">".repeat(120), description: '"'.repeat(1000), owner: "&".repeat(128), next_step: "<".repeat(500), evidence_tail: "\u{1f600}&".repeat(666), state: "acked", acked_at: now }));
    expect(message.text.length).toBeLessThanOrEqual(4096);
    expect(message.text).toContain("...");
    expect(message.text).toMatch(/<pre>.*\.\.\.<\/pre>$/s);
    expect(message.text.replace(/&(amp|lt|gt|quot|#39);/g, "")).not.toContain("&");
    expect(message.text).not.toMatch(/[\uD800-\uDFFF]/u);
  });
});

describe("Telegram API", () => {
  it("sends HTML, notification preferences, and a timeout signal", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true, result: { message_id: 42 } }));
    const result = await sendMessage("test-placeholder", "123", await storedEvent(), true, fetcher);
    expect(result).toEqual({ status: "sent", detail: "ok", code: 200, messageId: 42 });
    const options = fetcher.mock.calls[0]?.[1];
    expect(JSON.parse(String(options?.body))).toMatchObject({ chat_id: "123", parse_mode: "HTML", disable_notification: true });
    expect(options?.signal).toBeInstanceOf(AbortSignal);
  });

  it("edits acknowledged messages, answers callbacks, and registers allowed updates", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ ok: true, result: true }));
    await editMessageText("test-placeholder", "123", await storedEvent({ state: "resolved", resolved_at: now }), fetcher);
    await answerCallbackQuery("test-placeholder", "callback-id", fetcher);
    await setWebhook("test-placeholder", "test-placeholder", "https://example.com/v1/in/telegram", fetcher);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toMatchObject({ message_id: 123, reply_markup: { inline_keyboard: [] } });
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toEqual({ callback_query_id: "callback-id" });
    expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body))).toMatchObject({ allowed_updates: ["callback_query", "message", "message_reaction"] });
  });

  it.each([
    [() => new Response("upstream", { status: 429 }), "http_429", 429],
    [() => Response.json({ ok: false, error_code: 400, description: "do not retain upstream text" }), "api_400", 400],
    [() => Response.json({ ok: true, result: {} }), "invalid_response", 502],
    [() => Response.json({}), "invalid_response", 502],
    [() => new Response("not json"), "network", 502],
  ] as const)("maps API failures without retaining response bodies", async (response, detail, code) => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => response());
    expect(await telegramCall("test-placeholder", "sendMessage", {}, fetcher)).toEqual({ status: "failed", detail, code });
  });

  it.each([
    [new TypeError("test"), "network"],
    [new DOMException("test", "TimeoutError"), "timeout"],
  ])("maps network and timeout failures", async (error, detail) => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(error);
    expect(await telegramCall("test-placeholder", "sendMessage", {}, fetcher)).toMatchObject({ status: "failed", detail });
  });

  it.each([
    ["editMessageText", "Bad Request: message is not modified: specified new message content and reply markup are exactly the same", "sent", "unchanged", 200],
    ["editMessageText", "Bad Request: message to edit not found", "failed", "http_400", 400],
    ["sendMessage", "Bad Request: message is not modified", "failed", "http_400", 400],
  ] as const)("maps an HTTP 400 from %s with description %s", async (method, description, status, detail, code) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: false, error_code: 400, description }, { status: 400 }));
    expect(await telegramCall("test-placeholder", method, {}, fetcher)).toEqual({ status, detail, code });
  });
});
