import { describe, expect, it, vi } from "vitest";
import { parseIdle } from "../agent/cresset-agent.mjs";
import type { Env } from "../src/types";
import { ADMIN, useHub } from "./harness";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

const base64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
const subscription = {
  endpoint: "https://fcm.googleapis.com/fcm/send/abc",
  p256dh: base64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)),
  auth: base64url(crypto.getRandomValues(new Uint8Array(16))),
};

describe("idle probe output", () => {
  it("reads whole seconds on Windows and the ioreg counter on macOS, and reports anything else as unknown", () => {
    expect(parseIdle("win32", "42\r\n")).toBe(42);
    expect(parseIdle("win32", "-1")).toBeNull();
    expect(parseIdle("win32", "soon")).toBeNull();
    expect(parseIdle("darwin", '    | "HIDIdleTime" = 7500000000\n')).toBe(7);
    expect(parseIdle("darwin", "nothing here")).toBeNull();
    expect(parseIdle("linux", "5")).toBeNull();
  });
});

describe("presence-aware routing", () => {
  const h = useHub(Hub);

  /** A desktop agent for machine "alpha" that answers a presence question with `idle`, or stays silent when idle is undefined. */
  const desktop = async (idle: number | null | undefined, presence: "toast" | "none" = "toast") => {
    const stamp = new Date().toISOString();
    h.db.prepare("INSERT INTO agents (machine, os, version, toasts, first_seen, connected_at, last_seen, disconnected_at) VALUES ('alpha', 'win', '1', 1, ?, ?, ?, NULL)").run(stamp, stamp, stamp);
    const socket = h.fakeSocket("alpha", (text) => {
      const message = JSON.parse(text) as { t: string; id: string };
      const hub = h.hub as unknown as { webSocketMessage(socket: WebSocket, text: string): void };
      if (message.t === "presence" && idle !== undefined) queueMicrotask(() => hub.webSocketMessage(socket as unknown as WebSocket, JSON.stringify({ t: "presence", id: message.id, idle_s: idle })));
      if (message.t === "toast") queueMicrotask(() => hub.webSocketMessage(socket as unknown as WebSocket, JSON.stringify({ t: "ack", id: message.id, ok: true })));
    });
    await h.request("/v1/push/subscribe", "POST", ADMIN, subscription);
    await h.saveConfig((config) => ({
      ...config,
      rules: [{ id: "present", name: "Present", enabled: true, match: { source: "watchdog", host: "db-1", component: "postgres", class: "down" }, route: config.rules.find((rule) => rule.id === "owner-all")?.route ?? config.routes[0]!.id, options: { mute: "respect", quiet: "ignore", ...(presence === "none" ? {} : { presence }) } }, ...config.rules],
    }));
    return socket;
  };
  const fcm = () => h.calls("https://fcm.googleapis.com/").length;
  const presenceRows = () => h.db.prepare("SELECT detail FROM deliveries WHERE route = 'presence'").all() as { detail: string }[];
  const toasts = (socket: { sent: string[] }) => socket.sent.filter((text) => JSON.parse(text).t === "toast");

  it("shows a toast instead of buzzing the phone for an error while the owner is at the desktop", async () => {
    const socket = await desktop(30);
    await h.fire(await h.sourceToken(), { severity: "error" });
    await h.hub.alarm();
    expect(fcm()).toBe(0);
    expect(toasts(socket)).toHaveLength(1);
    expect(presenceRows()).toEqual([{ detail: "phone_skipped,toast:alpha" }]);
  });

  it("never skips the phone for tier 1, and adds the toast", async () => {
    const socket = await desktop(30);
    await h.fire(await h.sourceToken(), { severity: "critical" });
    await h.hub.alarm();
    await vi.waitFor(() => expect(fcm()).toBe(1));
    expect(toasts(socket)).toHaveLength(1);
    expect(presenceRows()).toEqual([{ detail: "tier1_phone_kept,toast:alpha" }]);
  });

  it("buzzes the phone as usual when the owner has been idle past the active window", async () => {
    const socket = await desktop(3600);
    await h.fire(await h.sourceToken(), { severity: "error" });
    await vi.waitFor(() => expect(fcm()).toBe(1));
    expect(toasts(socket)).toHaveLength(0);
    expect(presenceRows()).toEqual([]);
  });

  it("falls back to the phone when the agent cannot tell, or never answers", async () => {
    await desktop(null);
    await h.fire(await h.sourceToken(), { severity: "error" });
    await vi.waitFor(() => expect(fcm()).toBe(1));
    expect(presenceRows()).toEqual([]);
  });

  it("does nothing unless the rule opts in, and the global switch can turn it off", async () => {
    const socket = await desktop(30, "none");
    const token = await h.sourceToken();
    await h.fire(token, { severity: "error", fingerprint: "a" });
    await vi.waitFor(() => expect(fcm()).toBe(1));
    expect(socket.sent.every((text) => JSON.parse(text).t !== "presence")).toBe(true);
    await h.saveConfig((config) => ({ ...config, rules: config.rules.map((rule) => (rule.id === "present" ? { ...rule, options: { ...rule.options, presence: "toast" as const } } : rule)) }));
    await h.request("/v1/automation", "POST", ADMIN, { presence: { enabled: false } });
    await h.fire(token, { severity: "error", fingerprint: "b" });
    await vi.waitFor(() => expect(fcm()).toBe(2));
    expect(presenceRows()).toEqual([]);
  });
});
