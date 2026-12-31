import { describe, expect, it, vi } from "vitest";
import { bluebubblesAnswer } from "../src/bluebubbles";
import { AUTOMATION_STRINGS } from "../src/automation-strings";
import { optionForEmoji, signCallback, tapbackEmoji } from "../src/decision";
import { decisionImessage, ladderStart } from "../src/decision-delivery";
import type { Decision, Env } from "../src/types";
import { decisionInput } from "./fixtures";
import { ADMIN, secrets, useHub } from "./harness";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

const OWNER = "+15555550123";
const ADAPTER = "https://adapter.example.com/cresset/discord";
const ADAPTER_SECRET = "test-adapter-secret-placeholder";
const options = [
  { id: "accept", label: "Accept the report" },
  { id: "reject", label: "Reject the report" },
  { id: "ask", label: "Ask for more detail", emoji: "\u{2753}" },
];

describe("optionForEmoji", () => {
  it("maps thumbs up and heart to the first option, thumbs down to the second, and an option's own emoji to itself", () => {
    expect(optionForEmoji(options, "\u{1F44D}")?.id).toBe("accept");
    expect(optionForEmoji(options, "\u{1F44D}\u{1F3FD}")?.id).toBe("accept");
    expect(optionForEmoji(options, "\u{2764}\u{FE0F}")?.id).toBe("accept");
    expect(optionForEmoji(options, "\u{1F44E}")?.id).toBe("reject");
    expect(optionForEmoji(options, "\u{2753}")?.id).toBe("ask");
  });

  it("chooses nothing for any other emoji, an empty one, or an emoji two options share", () => {
    expect(optionForEmoji(options, "\u{1F525}")).toBeUndefined();
    expect(optionForEmoji(options, "")).toBeUndefined();
    expect(optionForEmoji(options, undefined)).toBeUndefined();
    const twins = [{ id: "a", label: "A", emoji: "\u{1F525}" }, { id: "b", label: "B", emoji: "\u{1F525}" }];
    expect(optionForEmoji(twins, "\u{1F525}")).toBeUndefined();
  });

  it("reads the iMessage tapback numbers and names, and ignores removals", () => {
    expect(tapbackEmoji(2001)).toBe("\u{1F44D}");
    expect(tapbackEmoji("dislike")).toBe("\u{1F44E}");
    expect(tapbackEmoji(2000)).toBe("\u{2764}\u{FE0F}");
    expect(tapbackEmoji(3001)).toBeUndefined();
    expect(tapbackEmoji(null)).toBeUndefined();
  });
});

describe("ladderStart", () => {
  const now = "2026-12-04T12:00:00.000Z";
  const base = { urgent: 0, escalate_min: null, expires_at: "2026-12-06T12:00:00.000Z" } as Decision;
  const settings = { discord_dm: true, escalate: true, escalate_after_min: 15 };

  it("waits the setting's minutes, sends an urgent question at once, and honors the asker's own wait", () => {
    expect(ladderStart(base, settings, now)).toEqual({ at: "2026-12-04T12:15:00.000Z", immediate: false });
    expect(ladderStart({ ...base, urgent: 1 }, settings, now)).toEqual({ at: now, immediate: true });
    expect(ladderStart({ ...base, escalate_min: 5 }, settings, now).at).toBe("2026-12-04T12:05:00.000Z");
  });

  it("skips the step when it is off, when the asker set zero, or when it would fall after the deadline", () => {
    expect(ladderStart(base, { ...settings, escalate: false }, now).at).toBeNull();
    expect(ladderStart({ ...base, escalate_min: 0 }, settings, now).at).toBeNull();
    expect(ladderStart({ ...base, expires_at: "2026-12-04T12:10:00.000Z" }, settings, now).at).toBeNull();
  });

  it("prints a long question once in an iMessage-only message, and keeps a description that adds to the title", () => {
    const only = { ...base, id: "x", project: "p", only_channel: "imessage", source_url: null, allow_text: 1, options: JSON.stringify(options) } as Decision;
    const long = "May I merge the branch that changes how jobs wait for an answer?";
    expect(decisionImessage({ ...only, title: "May I merge the branch that...", description: long }).body.split("\n\n")[0]).toBe(`p: ${long}`);
    expect(decisionImessage({ ...only, title: "May I merge?", description: "The checks passed." }).body.startsWith("p: May I merge?\n\nThe checks passed.\n\n1. ")).toBe(true);
  });

  it("names every option with its number and tapback in the iMessage", () => {
    const text = decisionImessage({ ...base, id: "11111111-1111-1111-1111-111111111111", project: "sample-project", title: "Pick", description: null, source_url: null, allow_text: 1, options: JSON.stringify(options) } as Decision);
    expect(text.body).toContain("1. Accept the report (\u{1F44D})");
    expect(text.body).toContain("2. Reject the report (\u{1F44E})");
    expect(text.body).toContain("3. Ask for more detail (\u{2753})");
    expect(text.body).toContain("Decision ID: 11111111-1111-1111-1111-111111111111");
  });
});

describe("bluebubblesAnswer", () => {
  const message = (data: Record<string, unknown> = {}) => ({ type: "new-message", data: { guid: "m-1", text: "1", isFromMe: false, handle: { address: OWNER }, attachments: [], ...data } });

  it("reads an added tapback as its emoji and typed text as text, with the message each landed on", () => {
    expect(bluebubblesAnswer(message({ associatedMessageType: 2001, associatedMessageGuid: "p:0/AAAAAAAA-1111-2222-3333-444444444444" }))).toMatchObject({ emoji: "\u{1F44D}", target: "AAAAAAAA-1111-2222-3333-444444444444" });
    expect(bluebubblesAnswer(message({ text: "2", threadOriginatorGuid: "BBBBBBBB-1111-2222-3333-444444444444" }))).toMatchObject({ text: "2", target: "BBBBBBBB-1111-2222-3333-444444444444" });
  });

  it("ignores the Mac's own messages, removals, attachments, and long text", () => {
    for (const data of [{ isFromMe: true }, { associatedMessageType: 3001 }, { attachments: [{}] }, { text: "x".repeat(400) }, { text: " " }, { handle: null }]) {
      expect(bluebubblesAnswer(message(data)), JSON.stringify(data)).toBeUndefined();
    }
  });
});

describe("the decision ladder through the Hub", () => {
  const h = useHub(Hub);
  const hook = "/v1/in/bluebubbles/test-bb-hook-placeholder";
  const world = { texts: {} as Record<string, string> };

  const boot = async (recipient?: string) => {
    h.boot({ ...secrets, DISCORD_ADAPTER_URL: ADAPTER, DISCORD_ADAPTER_SECRET: ADAPTER_SECRET, ...(recipient === undefined ? {} : { DISCORD_RECIPIENT: recipient }) });
    world.texts = {};
    const original = h.upstream.getMockImplementation()!;
    h.upstream.mockImplementation(async (url, init) => {
      const text = String(url);
      if (text === ADAPTER) return new Response("{}", { status: 200 });
      if (text.startsWith("https://bb.example.com/api/v1/message/") && init?.method !== "POST") {
        const guid = decodeURIComponent(new URL(text).pathname.split("/").at(-1)!);
        return guid in world.texts ? Response.json({ status: 200, data: { guid, text: world.texts[guid] } }) : new Response("{}", { status: 404 });
      }
      return original(url, init);
    });
    await h.sourceToken("bluebubbles");
    return h.sourceToken("hermes");
  };

  const ask = async (token: string, extra: Record<string, unknown> = {}) => {
    const response = await h.request("/v1/decisions", "POST", token, { ...decisionInput, ...extra });
    expect(response.status).toBe(201);
    return (await response.json<{ id: string }>()).id;
  };
  const row = (id: string) => h.db.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as Record<string, unknown>;
  const adapterBodies = () => h.calls(ADAPTER).map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
  const imessages = () => h.calls("https://bb.example.com/").filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init?.body)).message as string);
  const post = (data: Record<string, unknown>) => h.request(hook, "POST", undefined, { type: "new-message", data: { guid: `m-${Math.random().toString(36).slice(2)}`, isFromMe: false, handle: { address: OWNER }, attachments: [], ...data } });
  const discord = async (body: Record<string, unknown>, secret = ADAPTER_SECRET) => {
    const raw = JSON.stringify(body);
    const timestamp = String(Math.floor(Date.now() / 1000));
    return h.hub.fetch(new Request("https://cresset.test/v1/in/discord", { method: "POST", headers: { "content-type": "application/json", "x-cresset-timestamp": timestamp, "x-cresset-signature": await signCallback(secret, timestamp, raw) }, body: raw }));
  };

  it("sends the question to Discord direct messages first and the iMessage only after the wait", async () => {
    const token = await boot();
    const id = await ask(token);
    await h.hub.alarm();
    expect(adapterBodies().filter((body) => body.action === "decision")).toHaveLength(1);
    expect(adapterBodies()[0]).toMatchObject({ action: "decision", decision_id: id, recipient: "owner", urgent: false });
    expect(imessages()).toHaveLength(0);
    h.minutes(16);
    await h.hub.alarm();
    await h.hub.alarm();
    const sent = imessages();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`Decision ID: ${id}`);
    expect(row(id)).toMatchObject({ ladder_rung: 1, ladder_at: null, state: "open" });
  });

  it("sends an iMessage-only question nowhere else, as a short message, and says when the answer arrived", async () => {
    const token = await boot();
    const id = await messaged(token, { only: "imessage", urgent: false, external_ref: "only-1", title: "May I merge?", description: undefined });
    expect(adapterBodies()).toHaveLength(0);
    expect(h.telegramBodies()).toHaveLength(0);
    expect(imessages()).toEqual([`sample-project: May I merge?\n\n1. Accept the report (\u{1F44D})\n2. Reject the report (\u{1F44E})\n3. Ask for more detail\n\nID: ${id}`]);
    await post({ text: "1" });
    await h.hub.alarm();
    expect(row(id)).toMatchObject({ state: "answered", answered_by: "imessage" });
    expect(imessages().at(-1)).toBe(AUTOMATION_STRINGS.answer_received.replace("{answer}", "Accept the report"));
    expect(adapterBodies()).toHaveLength(0);
    expect(h.telegramBodies()).toHaveLength(0);
  });

  const imessageOnly = async () => {
    const saved = await h.request("/v1/automation", "POST", ADMIN, { decisions: { imessage_only: true } });
    expect(saved.status).toBe(200);
  };

  it("asks by iMessage alone when the owner's switch is on", async () => {
    const token = await boot();
    await imessageOnly();
    const id = await ask(token, { external_ref: "switch-1" });
    await h.hub.alarm();
    expect(row(id)).toMatchObject({ only_channel: "imessage" });
    expect(imessages()).toHaveLength(1);
    expect(adapterBodies()).toHaveLength(0);
    expect(h.telegramBodies()).toHaveLength(0);
  });

  it("takes the question to Telegram when that iMessage cannot be sent", async () => {
    const token = await boot();
    await imessageOnly();
    const original = h.upstream.getMockImplementation()!;
    h.upstream.mockImplementation(async (url, init) => (String(url).startsWith("https://bb.example.com/") ? new Response("{}", { status: 502 }) : original(url, init)));
    const id = await ask(token, { external_ref: "switch-2" });
    await h.hub.alarm();
    const bodies = h.telegramBodies().map((body) => JSON.stringify(body));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(decisionInput.title);
    expect(row(id).telegram_message_id).not.toBeNull();
  });

  it("holds a flood of iMessage-only questions like any other", async () => {
    const token = await boot();
    for (let n = 0; n < 5; n++) await ask(token, { only: "imessage", external_ref: `flood-${n}`, title: `Question ${n}` });
    const response = await h.request("/v1/decisions", "POST", token, { ...decisionInput, only: "imessage", external_ref: "flood-5", title: "Question 5" });
    expect(await response.json()).toMatchObject({ delivered: false, held: "flood" });
  });

  it("refuses an iMessage-only question when there is no iMessage channel", async () => {
    const token = await boot();
    await h.saveConfig((config) => ({ ...config, channels: config.channels.map((channel) => (channel.kind === "imessage" ? { ...channel, enabled: false } : channel)) }));
    const response = await h.request("/v1/decisions", "POST", token, { ...decisionInput, only: "imessage" });
    expect(response.status).toBe(409);
  });

  it("sends an urgent question to iMessage at once", async () => {
    const token = await boot();
    const id = await ask(token, { urgent: true, external_ref: "urgent-1" });
    await h.hub.alarm();
    expect(imessages()).toHaveLength(1);
    expect(row(id)).toMatchObject({ ladder_rung: 1, urgent: 1 });
  });

  it("never sends the iMessage once Discord has answered, and closes the Discord message for the configured recipient", async () => {
    const token = await boot("on-call");
    const id = await ask(token);
    await h.hub.alarm();
    expect(adapterBodies()[0]).toMatchObject({ action: "decision", recipient: "on-call" });
    const response = await discord({ decision_id: id, option_id: "reject", user_id: "42" });
    expect(await response.json()).toMatchObject({ ok: true, state: "answered", option_id: "reject", option_label: "Reject the report" });
    h.minutes(20);
    await h.hub.alarm();
    await h.hub.alarm();
    expect(imessages()).toHaveLength(0);
    expect(row(id)).toMatchObject({ state: "answered", option_id: "reject", answered_by: "discord" });
    expect(adapterBodies()).toContainEqual(expect.objectContaining({ action: "decision_update", decision_id: id, option_id: "reject", recipient: "on-call" }));
  });

  it("rejects an unsigned or wrongly signed Discord answer and reports a question that is already settled", async () => {
    const token = await boot();
    const id = await ask(token);
    expect((await discord({ decision_id: id, option_id: "accept" }, "wrong-secret-placeholder")).status).toBe(401);
    expect((await h.request("/v1/in/discord", "POST", undefined, { decision_id: id, option_id: "accept" })).status).toBe(401);
    expect(row(id).state).toBe("open");
    await discord({ decision_id: id, option_id: "accept" });
    expect(await (await discord({ decision_id: id, option_id: "reject" })).json()).toMatchObject({ ok: false, error: "already_decided", option_id: "accept" });
    expect(row(id).option_id).toBe("accept");
  });

  it("takes a Discord reaction or reply as an answer, and leaves a stray emoji or unmatched text alone", async () => {
    const token = await boot();
    const id = await ask(token);
    expect(await (await discord({ decision_id: id, emoji: "\u{1F525}" })).json()).toMatchObject({ ok: false, error: "emoji_not_an_option" });
    expect(row(id).state).toBe("open");
    expect(await (await discord({ decision_id: id, emoji: "\u{1F44E}" })).json()).toMatchObject({ ok: true, option_id: "reject" });
    const second = await ask(token, { external_ref: "two" });
    expect(await (await discord({ decision_id: second, text: "use the third approach" })).json()).toMatchObject({ ok: true });
    expect(row(second)).toMatchObject({ state: "answered", option_id: null, answer_text: "use the third approach" });
  });

  const messaged = async (token: string, extra: Record<string, unknown> = {}) => {
    const id = await ask(token, { urgent: true, ...extra });
    await h.hub.alarm();
    world.texts["AAAAAAAA-1111-2222-3333-444444444444"] = imessages().at(-1) ?? "";
    return id;
  };

  it("answers with a tapback on the question's message, and does not let a tapback on other messages answer", async () => {
    const token = await boot();
    const id = await messaged(token);
    await post({ associatedMessageType: 2001, associatedMessageGuid: "p:0/NOT-A-KNOWN-MESSAGE-GUID" });
    expect(row(id).state).toBe("open");
    await post({ associatedMessageType: 2003, associatedMessageGuid: "p:0/AAAAAAAA-1111-2222-3333-444444444444" });
    expect(row(id).state).toBe("open");
    const response = await post({ associatedMessageType: 2002, associatedMessageGuid: "p:0/AAAAAAAA-1111-2222-3333-444444444444" });
    expect(await response.json()).toMatchObject({ ok: true, decision: true });
    expect(row(id)).toMatchObject({ state: "answered", option_id: "reject", answered_by: "imessage" });
  });

  it("answers with a number, an option word, or free text typed to the question", async () => {
    const token = await boot();
    const first = await messaged(token);
    await post({ text: "1" });
    expect(row(first)).toMatchObject({ state: "answered", option_id: "accept", answered_by: "imessage" });
    const second = await messaged(token, { external_ref: "second" });
    await post({ text: "reject", threadOriginatorGuid: "AAAAAAAA-1111-2222-3333-444444444444" });
    expect(row(second)).toMatchObject({ state: "answered", option_id: "reject" });
    const third = await messaged(token, { external_ref: "third" });
    await post({ text: "do it Thursday instead" });
    expect(row(third)).toMatchObject({ state: "answered", option_id: null, answer_text: "do it Thursday instead" });
  });

  it("ignores an answer from anyone but the owner's address", async () => {
    const token = await boot();
    const id = await messaged(token);
    await post({ text: "1", handle: { address: "+15555550999" } });
    expect(row(id).state).toBe("open");
  });

  it("sends a short handled note to iMessage when Discord answers after the iMessage went out", async () => {
    const token = await boot();
    const id = await messaged(token);
    const before = imessages().length;
    await discord({ decision_id: id, option_id: "accept" });
    await h.hub.alarm();
    await h.hub.alarm();
    const after = imessages();
    expect(after.length).toBe(before + 1);
    expect(after.at(-1)).toContain("Handled");
  });
});

describe("a question the adapter refuses", () => {
  const h = useHub(Hub);

  it("logs the adapter's reason on the question and retries until it goes through", async () => {
    h.boot({ ...secrets, DISCORD_ADAPTER_URL: ADAPTER, DISCORD_ADAPTER_SECRET: ADAPTER_SECRET });
    const original = h.upstream.getMockImplementation()!;
    let refuse = true;
    h.upstream.mockImplementation(async (url, init) => {
      if (String(url) === ADAPTER) return refuse ? Response.json({ ok: false, failed: ["decision"], reason: "dm_closed" }, { status: 502 }) : new Response("{}", { status: 200 });
      return original(url, init);
    });
    const token = await h.sourceToken("hermes");
    const response = await h.request("/v1/decisions", "POST", token, { ...decisionInput });
    const { id } = await response.json<{ id: string }>();
    await h.hub.alarm();
    const log = () => h.db.prepare("SELECT status, detail FROM decision_log WHERE decision_id = ? AND route = 'discord.dm' AND status != 'queued' ORDER BY at, rowid").all(id) as { status: string; detail: string }[];
    expect(log()[0]).toEqual({ status: "failed", detail: "attempt_1 http_502 dm_closed" });
    refuse = false;
    h.minutes(2);
    await h.hub.alarm();
    expect(log().at(-1)?.status).toBe("sent");
  });
});
