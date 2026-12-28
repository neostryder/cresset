import { describe, expect, it, vi } from "vitest";
import { originKind, whereWords } from "../src/automation-strings";
import { toastClearMessage, toastMessage } from "../src/agents";
import type { Env } from "../src/types";
import { ADMIN, useHub } from "./harness";
import type { FakeSocket } from "./harness";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

const base64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
/** A push subscription with keys made fresh for the run, so the test carries no key material of its own. */
const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
const subscription = {
  endpoint: "https://fcm.googleapis.com/fcm/send/abc",
  p256dh: base64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)),
  auth: base64url(crypto.getRandomValues(new Uint8Array(16))),
};

describe("mark-read helpers", () => {
  it("names where an acknowledgment came from and which channel family it belongs to", () => {
    expect(whereWords("telegram_button")).toBe("Telegram");
    expect(whereWords("console")).toBe("the console");
    expect(whereWords("mcp:nightly")).toBe("an agent");
    expect(whereWords("watchdog")).toBe("Cresset");
    expect(originKind("telegram")).toBe("telegram");
    expect(originKind("imessage")).toBe("imessage");
    expect(originKind("console")).toBe("other");
  });

  it("carries the event id on a toast so the agent can close it later, and builds the close message", () => {
    expect(toastMessage("t1", { title: "a", body: "b", tier: 1, link: null, reminder: 0, event_id: "e1" }).event).toBe("e1");
    expect(toastMessage("t1", { title: "a", body: "b", tier: 1, link: null, reminder: 0 }).event).toBeNull();
    expect(toastClearMessage("e1")).toEqual({ t: "toast_clear", event: "e1" });
  });
});

describe("mark-read sync through the Hub", () => {
  const h = useHub(Hub);

  const everywhere = async () => {
    h.db.prepare("INSERT INTO agents (machine, os, version, toasts, first_seen, connected_at, last_seen, disconnected_at) VALUES ('alpha', 'win', '1', 1, ?, ?, ?, NULL)").run(new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
    const socket: FakeSocket = h.fakeSocket("alpha", (text) => {
      const message = JSON.parse(text) as { t: string; id: string };
      if (message.t === "toast") queueMicrotask(() => (h.hub as unknown as { webSocketMessage(socket: WebSocket, text: string): void }).webSocketMessage(socket as unknown as WebSocket, JSON.stringify({ t: "ack", id: message.id, ok: true })));
    });
    await h.request("/v1/push/subscribe", "POST", ADMIN, subscription);
    await h.saveConfig((config) => ({
      ...config,
      routes: [...config.routes, { id: "all", name: "Everywhere", hold: false, steps: [{ channel: "telegram", if_body: false, silent: false }, { channel: "push", if_body: false, silent: false }, { channel: "toast-desktop", if_body: false, silent: false }, { channel: "imessage-me", if_body: false, silent: false }, { channel: "email-me", if_body: false, silent: false }], fallback: [] }],
      rules: [{ id: "everywhere", name: "Everywhere", enabled: true, match: { source: "watchdog", host: "db-1", component: "postgres", class: "down" }, route: "all", options: { mute: "respect", quiet: "ignore" } }, ...config.rules],
    }));
    return socket;
  };
  const fcm = () => h.calls("https://fcm.googleapis.com/").length;
  const bb = () => h.calls("https://bb.example.com/").map(([, init]) => JSON.parse(String(init?.body)).message as string);
  const markRead = () => h.db.prepare("SELECT detail FROM deliveries WHERE route = 'mark_read'").all() as { detail: string }[];
  const ack = async (id: string) => h.request(`/v1/events/${id}/ack`, "POST", ADMIN, { via: "console" });

  it("delivers a desktop broadcast to capable agents even when one agent replies with a failure first", async () => {
    const windows = await everywhere();
    const now = new Date().toISOString();
    const register = h.db.prepare("INSERT INTO agents (machine, os, version, toasts, first_seen, connected_at, last_seen) VALUES (?, ?, '1', 1, ?, ?, ?)");
    register.run("mac", "macos", now, now, now);
    register.run("linux", "linux", now, now, now);
    const mac: FakeSocket = h.fakeSocket("mac", text => {
      const message = JSON.parse(text) as { t: string; id: string };
      if (message.t === "toast") {
        (h.hub as unknown as { webSocketMessage(socket: WebSocket, text: string): void }).webSocketMessage(mac as unknown as WebSocket, JSON.stringify({ t: "ack", id: message.id, ok: false, detail: "toast_failed" }));
      }
    });
    const linux = h.fakeSocket("linux");
    const { id } = await h.fire(await h.sourceToken(), {});
    await h.hub.alarm();
    const toastIds = (socket: FakeSocket) => socket.sent.map(text => JSON.parse(text) as { t: string; id: string }).filter(msg => msg.t === "toast").map(msg => msg.id);
    expect(toastIds(windows)).toHaveLength(1);
    expect(toastIds(mac)).toHaveLength(1);
    expect(toastIds(windows)).not.toEqual(toastIds(mac));
    expect(toastIds(linux)).toEqual([]);
    const delivered = h.db.prepare("SELECT status FROM deliveries WHERE event_id=? AND route='toast.send'").all(id);
    expect(delivered).toContainEqual({ status: "sent" });
  });

  it("clears the push, closes the toast, and sends one handled note once the iMessage had arrived", async () => {
    const socket = await everywhere();
    const token = await h.sourceToken();
    const { id } = await h.fire(token, {});
    await h.hub.alarm();
    expect(bb()).toHaveLength(1);
    await vi.waitFor(() => expect(fcm()).toBe(1));
    const pushes = fcm();
    expect((await ack(id)).status).toBe(200);
    await vi.waitFor(() => expect(fcm()).toBe(pushes + 1));
    expect(socket.sent.some((text) => JSON.parse(text).t === "toast_clear" && JSON.parse(text).event === id)).toBe(true);
    expect(markRead()).toEqual([{ detail: "push_cleared,toast_closed,imessage_note" }]);
    await h.hub.alarm();
    expect(bb()).toHaveLength(2);
    expect(bb()[1]).toContain("Handled");
    expect(bb()[1]).toContain("acknowledged in the console");
  });

  it("sends no handled note for an iMessage that never went out, and leaves email alone", async () => {
    await everywhere();
    const { id } = await h.fire(await h.sourceToken(), {});
    await ack(id);
    expect(markRead()[0]?.detail).not.toContain("imessage_note");
    await h.hub.alarm();
    expect(bb().every((text) => !text.includes("Handled"))).toBe(true);
    expect(h.calls("https://api.forwardemail.net/").every(([, init]) => !String(init?.body).includes("Handled"))).toBe(true);
  });

  it("works from a Telegram button too, without telling Telegram twice", async () => {
    const socket = await everywhere();
    const { id } = await h.fire(await h.sourceToken(), {});
    await h.hub.alarm();
    const response = await h.request("/v1/in/telegram", "POST", undefined, { callback_query: { id: "cb1", from: { id: 123 }, message: { chat: { id: 123 }, message_id: 42 }, data: `ack:${id}` } }, { "X-Telegram-Bot-Api-Secret-Token": "w" });
    expect(response.status).toBe(200);
    expect(h.events("watchdog")[0]?.acked_via).toBe("telegram_button");
    expect(socket.sent.some((text) => JSON.parse(text).t === "toast_clear")).toBe(true);
    expect(markRead()).toHaveLength(1);
    await h.hub.alarm();
    expect(bb()[1]).toContain("acknowledged in Telegram");
  });

  it("does nothing the second time an event is acknowledged", async () => {
    await everywhere();
    const { id } = await h.fire(await h.sourceToken(), {});
    await ack(id);
    await ack(id);
    expect(markRead()).toHaveLength(1);
  });

  it("skips the whole sync, or only the iMessage note, when told to", async () => {
    const socket = await everywhere();
    await h.request("/v1/automation", "POST", ADMIN, { mark_read: { imessage_note: false } });
    const token = await h.sourceToken();
    const first = await h.fire(token, { fingerprint: "one" });
    await h.hub.alarm();
    await ack(first.id);
    expect(markRead()[0]?.detail).toBe("push_cleared,toast_closed");
    await h.hub.alarm();
    expect(bb().every((text) => !text.includes("Handled"))).toBe(true);
    await h.request("/v1/automation", "POST", ADMIN, { mark_read: { enabled: false } });
    const sent = socket.sent.length;
    const second = await h.fire(token, { fingerprint: "two" });
    await ack(second.id);
    expect(markRead()).toHaveLength(1);
    expect(socket.sent.filter((text) => JSON.parse(text).t === "toast_clear")).toHaveLength(1);
    expect(socket.sent.length).toBeGreaterThanOrEqual(sent);
  });

  it("touches only the channels the event actually went to", async () => {
    await h.request("/v1/push/subscribe", "POST", ADMIN, subscription);
    const { id } = await h.fire(await h.sourceToken(), {});
    await vi.waitFor(() => expect(fcm()).toBe(1));
    const pushes = fcm();
    await ack(id);
    // the default owner route is Telegram plus push, so only the push is cleared
    await vi.waitFor(() => expect(fcm()).toBe(pushes + 1));
    expect(markRead()).toEqual([{ detail: "push_cleared" }]);
    expect(h.calls("https://bb.example.com/")).toHaveLength(0);
  });

  it("uses a bounded number of writes on acknowledgment", async () => {
    await everywhere();
    const { id } = await h.fire(await h.sourceToken(), {});
    await h.hub.alarm();
    const before = h.writes;
    await ack(id);
    // the state change, the acknowledgment source, the delivery record, and the queued note
    expect(h.writes - before).toBeLessThanOrEqual(6);
  });
});
