import { describe, expect, it, vi } from "vitest";
import { bluebubblesFreeReply, bluebubblesReply } from "../src/bluebubbles";
import { JEV_ENDPOINT, alertReplyRequest, classifyAlertReply } from "../src/jev";
import type { Env } from "../src/types";
import { ADMIN, secrets, useHub } from "./harness";
import type { FakeSocket } from "./harness";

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
const GUID_A = "AAAAAAAA-1111-2222-3333-444444444444";
const GUID_B = "BBBBBBBB-1111-2222-3333-444444444444";

describe("bluebubblesReply and bluebubblesFreeReply targets", () => {
  it("strips the tapback prefix and reads the thread originator of a typed reply", () => {
    expect(bluebubblesReply(bbMessage({ associatedMessageType: 2000, associatedMessageGuid: `p:0/${GUID_A}` }))).toMatchObject({ intent: "ack", target: GUID_A });
    expect(bluebubblesReply(bbMessage({ associatedMessageType: 2001, associatedMessageGuid: `bp:${GUID_A}` }))).toMatchObject({ target: GUID_A });
    expect(bluebubblesReply(bbMessage({ text: "ok", threadOriginatorGuid: GUID_B }))).toMatchObject({ intent: "ack", target: GUID_B });
    expect(bluebubblesReply(bbMessage({ text: "ok" }))).not.toHaveProperty("target");
    expect(bluebubblesReply(bbMessage({ text: "ok", threadOriginatorGuid: "x y" }))).not.toHaveProperty("target");
  });

  it("offers a plain typed message of up to 300 characters, and nothing else", () => {
    expect(bluebubblesFreeReply(bbMessage({ text: "I am on it", threadOriginatorGuid: GUID_A }))).toMatchObject({ text: "I am on it", address: OWNER, target: GUID_A });
    expect(bluebubblesFreeReply(bbMessage({ text: "x".repeat(300) }))).toBeDefined();
    for (const data of [{ text: "x".repeat(301) }, { text: "  " }, { text: null }, { isFromMe: true }, { attachments: [{}] }, { associatedMessageType: 2000 }, { handle: null }]) {
      expect(bluebubblesFreeReply(bbMessage(data)), JSON.stringify(data)).toBeUndefined();
    }
    expect(bluebubblesFreeReply({ type: "updated-message", data: {} })).toBeUndefined();
  });
});

describe("classifyAlertReply", () => {
  const alert = { title: "db-1 down", description: `Postgres refused the login, ${"pass" + "word"}: hunter2-placeholder`, tier: 2 };
  const answer = (choice: string, noul: number) => new Response(JSON.stringify({ answers: { pick: { choice }, sure: { noul } } }));
  const fetcher = (response: Response | Error) => vi.fn<typeof fetch>().mockImplementation(async () => {
    if (response instanceof Error) throw response;
    return response;
  });

  it("returns the intent when Jev is sure, and sends the alert and the reply redacted", async () => {
    const f = fetcher(answer("ack", 0.95));
    expect(await classifyAlertReply("k", alert, "I'm on it", f)).toEqual({ intent: "ack", detail: "ack", status: "sent" });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe(JEV_ENDPOINT);
    expect(JSON.parse(String(init?.body))).toEqual(alertReplyRequest(alert, "I'm on it"));
    expect(String(init?.body)).not.toContain("hunter2-placeholder");
    expect(await classifyAlertReply("k", alert, "what broke?", fetcher(answer("detail", 0.9)))).toMatchObject({ intent: "detail" });
  });

  it("returns no intent for none, an unsure answer, a bad answer, a failure, and a missing key", async () => {
    expect(await classifyAlertReply("k", alert, "later", fetcher(answer("none", 0.99)))).toEqual({ detail: "no_match", status: "sent" });
    expect(await classifyAlertReply("k", alert, "maybe", fetcher(answer("ack", 0.5)))).toEqual({ detail: "unsure", status: "sent" });
    expect(await classifyAlertReply("k", alert, "x", fetcher(answer("snooze", 0.99)))).toEqual({ detail: "bad_answer", status: "failed" });
    expect(await classifyAlertReply("k", alert, "x", fetcher(new Response("{}", { status: 500 })))).toEqual({ detail: "http_500", status: "failed" });
    expect(await classifyAlertReply("k", alert, "x", fetcher(new Error("down")))).toEqual({ detail: "unreachable", status: "failed" });
    expect(await classifyAlertReply(undefined, alert, "x")).toEqual({ detail: "no_key", status: "failed" });
  });
});

describe("replies that name an alert, and replies a model reads", () => {
  const h = useHub(Hub);
  const hook = "/v1/in/bluebubbles/test-bb-hook-placeholder";
  const messageEvents = () => h.db.prepare("SELECT title FROM events WHERE source = 'bluebubbles'").all() as { title: string }[];
  const states = () => Object.fromEntries((h.db.prepare("SELECT title, state, acked_via FROM events WHERE source = 'watchdog'").all() as { title: string; state: string; acked_via: string | null }[]).map((row) => [row.title, `${row.state}${row.acked_via === null ? "" : `:${row.acked_via}`}`]));
  const post = (data: Record<string, unknown>) => h.request(hook, "POST", undefined, bbMessage(data));

  /** Message text by BlueBubbles guid, and what Jev answers, for the stubbed network. */
  const world = { texts: {} as Record<string, string>, jev: { choice: "ack", noul: 0.95 }, jevCalls: 0 };
  const stub = () => {
    const original = h.upstream.getMockImplementation()!;
    h.upstream.mockImplementation(async (url, init) => {
      const text = String(url);
      if (text.startsWith("https://bb.example.com/api/v1/message/") && init?.method !== "POST") {
        const guid = decodeURIComponent(new URL(text).pathname.split("/").at(-1)!);
        return guid in world.texts ? Response.json({ status: 200, data: { guid, text: world.texts[guid] } }) : new Response("{}", { status: 404 });
      }
      if (text === JEV_ENDPOINT) {
        world.jevCalls += 1;
        return Response.json({ answers: { pick: { choice: world.jev.choice }, sure: { noul: world.jev.noul } } });
      }
      return original(url, init);
    });
  };

  /** Two open alerts, both sent over iMessage: "First alert" earlier, "Second alert" later. */
  const twoAlerts = async (extra: Partial<Env> = { TYPESAFE_API_KEY: "test-jev-placeholder" }) => {
    h.boot({ ...secrets, ...extra });
    world.texts = {};
    world.jev = { choice: "ack", noul: 0.95 };
    world.jevCalls = 0;
    stub();
    await h.sourceToken("bluebubbles");
    await h.saveConfig((config) => ({
      ...config,
      routes: [...config.routes, { id: "both", name: "Both", hold: false, steps: [{ channel: "telegram", if_body: false, silent: false }, { channel: "imessage-me", if_body: false, silent: false }], fallback: [] }],
      rules: [{ id: "both-rule", name: "Both", enabled: true, match: { source: "watchdog", host: "db-1", component: "postgres", class: "down" }, route: "both", options: { mute: "respect", quiet: "ignore" } }, ...config.rules],
    }));
    const token = await h.sourceToken();
    const first = await h.fire(token, { severity: "error", fingerprint: "a", title: "First alert" });
    await h.hub.alarm();
    h.minutes(1);
    const second = await h.fire(token, { severity: "error", fingerprint: "b", title: "Second alert" });
    await h.hub.alarm();
    world.texts[GUID_A] = "[Error] First alert\n\nPostgres is down.\n\nFrom watchdog";
    world.texts[GUID_B] = "[Error] Second alert\n\nPostgres is down.\n\nFrom watchdog";
    return { first: first.id, second: second.id };
  };

  it("acknowledges only the alert a tapback landed on, not the newest one", async () => {
    const { first } = await twoAlerts();
    const response = await post({ text: "Loved", associatedMessageType: 2000, associatedMessageGuid: `p:0/${GUID_A}` });
    expect(await response.json()).toMatchObject({ ok: true, reply: "ack", alert: first });
    expect(states()).toEqual({ "First alert": "acked:imessage", "Second alert": "open" });
  });

  it("asks for the detail of the alert a question-mark tapback landed on", async () => {
    await twoAlerts();
    await post({ text: "Questioned", associatedMessageType: 2005, associatedMessageGuid: `p:0/${GUID_A}` });
    await h.hub.alarm();
    const last = h.calls("https://bb.example.com/").filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init?.body)).message as string).at(-1) ?? "";
    expect(last).toContain("First alert");
    expect(states()).toEqual({ "First alert": "open", "Second alert": "open" });
  });

  it("leaves every alert open when the tapped message cannot be matched to one", async () => {
    await twoAlerts();
    await post({ text: "Loved", associatedMessageType: 2000, associatedMessageGuid: "p:0/NOT-A-KNOWN-MESSAGE-GUID" });
    expect(states()).toEqual({ "First alert": "open", "Second alert": "open" });
  });

  it("says an alert is already handled when its message is tapped again", async () => {
    await twoAlerts();
    await post({ text: "Loved", associatedMessageType: 2000, associatedMessageGuid: `p:0/${GUID_A}` });
    await post({ text: "Loved", associatedMessageType: 2000, associatedMessageGuid: `p:0/${GUID_A}` });
    await h.hub.alarm();
    expect(states()["Second alert"]).toBe("open");
    const last = h.calls("https://bb.example.com/").filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init?.body)).message as string).at(-1) ?? "";
    expect(last).toContain("already");
  });

  it("reads a free-form reply with a model and acknowledges the alert it was threaded to", async () => {
    await twoAlerts();
    const response = await post({ text: "I'm already looking at this one, thanks", threadOriginatorGuid: GUID_A });
    expect(await response.json()).toMatchObject({ ok: true, reply: "ack", read: "model" });
    expect(states()).toEqual({ "First alert": "acked:imessage", "Second alert": "open" });
    expect(messageEvents()).toEqual([]);
    expect(h.deliveries("jev.reply")).toEqual([{ status: "sent", detail: "ack" }]);
    expect(world.jevCalls).toBe(1);
  });

  it("answers a free-form question with the alert's detail and leaves it open", async () => {
    await twoAlerts();
    world.jev = { choice: "detail", noul: 0.9 };
    await post({ text: "wait what actually happened there?" });
    await h.hub.alarm();
    expect(states()).toEqual({ "First alert": "open", "Second alert": "open" });
    expect(h.db.prepare("SELECT detail FROM deliveries WHERE route = 'reply'").all()).toEqual([{ detail: "detail:imessage" }]);
  });

  it("keeps a free-form message as an ordinary message when the model says none or is unsure", async () => {
    await twoAlerts();
    world.jev = { choice: "none", noul: 0.99 };
    await post({ text: "call me when you can" });
    world.jev = { choice: "ack", noul: 0.4 };
    await post({ text: "maybe, not sure" });
    expect(messageEvents()).toHaveLength(2);
    expect(states()).toEqual({ "First alert": "open", "Second alert": "open" });
  });

  it("does not call the model from another address, with the setting off, or when no alert is open", async () => {
    await twoAlerts();
    await post({ text: "I'm on it", handle: { address: "+15555550999" } });
    expect(world.jevCalls).toBe(0);
    await h.request("/v1/automation", "POST", ADMIN, { replies: { model: false } });
    await post({ text: "I'm on it" });
    expect(world.jevCalls).toBe(0);
    expect(messageEvents()).toHaveLength(2);
    await h.request("/v1/automation", "POST", ADMIN, { replies: { model: true } });
    h.db.prepare("UPDATE events SET state = 'acked' WHERE source = 'watchdog'").run();
    await post({ text: "I'm on it" });
    expect(world.jevCalls).toBe(0);
  });

  it("does not call the model without a key", async () => {
    await twoAlerts({});
    await post({ text: "I'm on it" });
    expect(world.jevCalls).toBe(0);
    expect(messageEvents()).toHaveLength(1);
  });

  it("does not read the same message twice", async () => {
    await twoAlerts();
    await post({ guid: "same", text: "got that one handled" });
    await post({ guid: "same", text: "got that one handled" });
    expect(world.jevCalls).toBe(1);
  });

  it("still lets the owner switch model reading and toast clicks off from the settings", async () => {
    await twoAlerts();
    const saved = await (await h.request("/v1/automation", "POST", ADMIN, { replies: { model: false, toast_click: false } })).json<{ settings: { replies: unknown } }>();
    expect(saved.settings.replies).toEqual({ enabled: true, model: false, toast_click: false });
  });
});

describe("a click on a desktop toast", () => {
  const h = useHub(Hub);
  const say = (socket: FakeSocket, message: unknown) => (h.hub as unknown as { webSocketMessage(socket: WebSocket, text: string): void }).webSocketMessage(socket as unknown as WebSocket, JSON.stringify(message));
  const rows = () => h.db.prepare("SELECT state, acked_via FROM events WHERE source = 'watchdog'").all() as { state: string; acked_via: string | null }[];

  const withToast = async () => {
    h.db.prepare("INSERT INTO agents (machine, os, version, toasts, first_seen, connected_at, last_seen, disconnected_at) VALUES ('alpha', 'win', '1', 1, ?, ?, ?, NULL)").run(new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
    const socket: FakeSocket = h.fakeSocket("alpha", (text) => {
      const message = JSON.parse(text) as { t: string; id: string };
      if (message.t === "toast") queueMicrotask(() => say(socket, { t: "ack", id: message.id, ok: true }));
    });
    await h.saveConfig((config) => ({
      ...config,
      routes: [...config.routes, { id: "all", name: "Everywhere", hold: false, steps: [{ channel: "telegram", if_body: false, silent: false }, { channel: "toast-desktop", if_body: false, silent: false }], fallback: [] }],
      rules: [{ id: "everywhere", name: "Everywhere", enabled: true, match: { source: "watchdog", host: "db-1", component: "postgres", class: "down" }, route: "all", options: { mute: "respect", quiet: "ignore" } }, ...config.rules],
    }));
    const { id } = await h.fire(await h.sourceToken(), { severity: "error" });
    await h.hub.alarm();
    return { socket, id };
  };

  it("acknowledges the alert, and closes the toast on every agent that showed it", async () => {
    const { socket, id } = await withToast();
    expect(socket.sent.some((text) => JSON.parse(text).t === "toast")).toBe(true);
    say(socket, { t: "toast_click", event: id });
    await vi.waitFor(() => expect(rows()).toEqual([{ state: "acked", acked_via: "toast" }]));
    expect(h.db.prepare("SELECT detail FROM deliveries WHERE route = 'reply'").all()).toEqual([{ detail: "ack:toast" }]);
    await vi.waitFor(() => expect(socket.sent.some((text) => JSON.parse(text).t === "toast_clear" && JSON.parse(text).event === id)).toBe(true));
  });

  it("ignores a click for an event that is already handled, an unknown event, and a malformed id", async () => {
    const { socket, id } = await withToast();
    await h.request(`/v1/events/${id}/ack`, "POST", ADMIN, { via: "console" });
    say(socket, { t: "toast_click", event: id });
    say(socket, { t: "toast_click", event: "00000000-0000-0000-0000-000000000000" });
    say(socket, { t: "toast_click", event: "not an id" });
    await h.hub.alarm();
    expect(rows()).toEqual([{ state: "acked", acked_via: "console" }]);
  });

  it("does nothing when toast clicks are switched off", async () => {
    const { socket, id } = await withToast();
    await h.request("/v1/automation", "POST", ADMIN, { replies: { toast_click: false } });
    say(socket, { t: "toast_click", event: id });
    await h.hub.alarm();
    expect(rows()).toEqual([{ state: "open", acked_via: null }]);
  });
});
