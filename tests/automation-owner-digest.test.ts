import { beforeEach, describe, expect, it, vi } from "vitest";
import { FORWARDEMAIL_URL } from "../src/email";
import type { Env } from "../src/types";
import { ADMIN, secrets, useHub } from "./harness";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");
const evening = "2026-11-15T01:00:00.000Z";

describe("owner evening digest", () => {
  const h = useHub(Hub);
  const patch = (settings: Record<string, unknown>) => h.request("/v1/automation", "POST", ADMIN, settings);
  const status = async () => (await (await h.request("/v1/automation", "GET", ADMIN)).json<{
    settings: { owner_digest: { enabled: boolean; at: string; min_tier: number; max_items: number } };
    status: { owner_digest: { next_at: string | null; last_at: string | null; pending: boolean } };
  }>());
  const mail = () => h.calls(FORWARDEMAIL_URL).map(([, init]) => JSON.parse(String(init?.body)) as { subject: string; text: string });
  const digested = (id: string) => h.db.prepare("SELECT digested_at FROM events WHERE id = ?").get(id)?.digested_at;
  const tick = async (at: string) => {
    vi.setSystemTime(new Date(at));
    await h.hub.alarm();
  };
  const fire = (token: string, title: string, extra: Record<string, unknown> = {}) => h.fire(token, { title, fingerprint: title, severity: 4, ...extra });

  beforeEach(async () => {
    const settings = await (await h.request("/v1/push/settings", "GET", ADMIN)).json<Record<string, unknown>>();
    expect((await h.request("/v1/push/settings", "POST", ADMIN, { ...settings, tz: "America/Phoenix" })).status).toBe(200);
    expect((await patch({ noise: { enabled: false }, canary: { enabled: false }, deadman: { enabled: false } })).status).toBe(200);
    await h.saveConfig((config) => ({
      ...config,
      rules: [{ id: "owner-log", name: "Log owner events", enabled: true, match: { scope: "owner" }, route: "log-only", options: { mute: "ignore", quiet: "ignore" } }, ...config.rules],
    }));
  });

  it("loads defaults for old settings and validates partial patches", async () => {
    h.db.prepare("UPDATE meta SET value = ? WHERE key = 'automation'").run(JSON.stringify({ canary: { enabled: false } }));
    const loaded = await status();
    expect(loaded.settings.owner_digest).toEqual({ enabled: true, at: "18:00", min_tier: 4, max_items: 40 });
    expect(loaded.status.owner_digest.next_at).toBe(evening);
    expect((await patch({ owner_digest: { at: "24:00" } })).status).toBe(422);
    expect((await patch({ owner_digest: { min_tier: 0 } })).status).toBe(422);
    expect((await patch({ owner_digest: { max_items: 0 } })).status).toBe(422);
    expect((await patch({ owner_digest: { at: "17:30" } })).status).toBe(200);
    expect((await status()).status.owner_digest.next_at).toBe("2026-11-15T00:30:00.000Z");
  });

  it("selects undelivered owner events and adds counts by source and title", async () => {
    const backup = await h.sourceToken("backup");
    const monitor = await h.sourceToken("monitor");
    const first = await fire(backup, "Job finished", { severity: 5, count: 2 });
    const second = await fire(backup, "Job finished", { fingerprint: "another job", count: 3 });
    const third = await fire(monitor, "Job finished", { count: 4 });
    const failed = await fire(backup, "Delivery failed");
    const excluded = [
      await fire(backup, "Warning", { severity: 3 }),
      await fire(backup, "Admin item", { severity: 5, scope: "admins" }),
      await fire(backup, "Digest item", { kind: "digest" }),
    ];
    const acked = await fire(backup, "Acknowledged");
    const resolved = await fire(backup, "Resolved");
    expect((await h.request(`/v1/events/${acked.id}/ack`, "POST", ADMIN)).status).toBe(200);
    expect((await h.request(`/v1/events/${resolved.id}/state`, "POST", ADMIN, { state: "resolved" })).status).toBe(200);
    excluded.push(acked, resolved);
    const record = h.db.prepare("INSERT INTO deliveries VALUES (?, ?, ?, ?, ?, ?)");
    record.run("failed", failed.id, "email.send", "failed", "http_500", new Date().toISOString());
    for (const route of ["telegram.send", "push.send", "imessage.send", "email.send", "toast.send", "discord.dm", "teams.send"]) {
      const event = await fire(backup, route);
      record.run(route, event.id, route, "sent", "ok", new Date().toISOString());
      excluded.push(event);
    }
    await tick(evening);
    expect(mail()).toEqual([{ to: secrets.EMAIL_TO, from: secrets.EMAIL_FROM, subject: "Cresset evening digest: 3 entries", text: [
      "- backup: Delivery failed (tier 4, 1x)",
      "- backup: Job finished (tier 4, 5x)",
      "- monitor: Job finished (tier 4, 4x)",
      "",
      "https://cresset.example.com/console",
    ].join("\n") }]);
    for (const event of [first, second, third, failed]) expect(digested(event.id)).toBe(evening);
    for (const event of excluded) expect(digested(event.id)).toBeNull();
  });

  it("records a successful push and leaves that event out of the digest", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
    const p256dh = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey) as ArrayBuffer).toString("base64url");
    const auth = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
    expect((await h.request("/v1/push/subscribe", "POST", ADMIN, { endpoint: "https://fcm.googleapis.com/fcm/send/abc", p256dh, auth })).status).toBe(200);
    await h.saveConfig((config) => ({
      ...config,
      routes: [...config.routes, { id: "push-only", name: "Push only", hold: false, steps: [{ channel: "push", silent: false, if_body: false }], fallback: [] }],
      rules: [{ id: "push-info", name: "Push info", enabled: true, match: { scope: "owner", component: "postgres" }, route: "push-only", options: { mute: "ignore", quiet: "ignore", push_max_tier: 4 } }, ...config.rules],
    }));
    const event = await fire(await h.sourceToken(), "Phone notification");
    await vi.waitFor(() => expect(h.deliveries("push.send")).toEqual([{ detail: "accepted", status: "sent" }]));
    await tick(evening);
    expect(mail()).toEqual([]);
    expect(digested(event.id)).toBeNull();
  });

  it("advances the cutoff on an empty day and sends at most once per local day", async () => {
    const token = await h.sourceToken();
    const old = await fire(token, "Old warning", { severity: 3 });
    await tick(evening);
    expect(mail()).toEqual([]);
    expect((await status()).status.owner_digest.last_at).toBe(evening);
    await tick("2026-11-15T02:00:00.000Z");
    const next = await fire(token, "New information");
    await patch({ owner_digest: { at: "19:00", min_tier: 3 } });
    await tick("2026-11-15T03:00:00.000Z");
    expect(mail()).toEqual([]);
    await tick("2026-11-16T02:00:00.000Z");
    expect(mail()).toHaveLength(1);
    expect(mail()[0]?.text).toContain("New information");
    expect(mail()[0]?.text).not.toContain("Old warning");
    expect(digested(old.id)).toBeNull();
    expect(digested(next.id)).toBe("2026-11-16T02:00:00.000Z");
    await tick("2026-11-16T03:00:00.000Z");
    await tick("2026-11-17T02:00:00.000Z");
    expect(mail()).toHaveLength(1);
  });

  it("includes warnings at tier 3 and counts groups omitted by max_items", async () => {
    await patch({ owner_digest: { min_tier: 3, max_items: 1 } });
    const token = await h.sourceToken();
    const warning = await fire(token, "A warning", { severity: 3 });
    const omitted = await fire(token, "Other information");
    await tick(evening);
    expect(mail()[0]?.subject).toBe("Cresset evening digest: 2 entries");
    expect(mail()[0]?.text).toContain("- watchdog: A warning (tier 3, 1x)\n- 1 more entry did not fit in this email.");
    expect(digested(warning.id)).toBe(evening);
    expect(digested(omitted.id)).toBe(evening);
  });

  it("sends nothing while the setting is disabled", async () => {
    await patch({ owner_digest: { enabled: false } });
    const event = await fire(await h.sourceToken(), "Saved");
    await tick(evening);
    expect(h.upstream).not.toHaveBeenCalled();
    expect(digested(event.id)).toBeNull();
    expect((await status()).status.owner_digest).toMatchObject({ next_at: null, last_at: null });
  });

  it.each(["missing", "disabled"])("records a %s channel and leaves events undigested", async (mode) => {
    const token = await h.sourceToken();
    const event = await fire(token, "Saved");
    const { config: original } = await h.routingState();
    await h.saveConfig((config) => ({
      ...config,
      channels: mode === "missing" ? config.channels.filter((channel) => channel.id !== "email-me") : config.channels.map((channel) => channel.id === "email-me" ? { ...channel, enabled: false } : channel),
      routes: mode === "missing" ? config.routes.filter((route) => route.id !== "email-low") : config.routes,
    }));
    await tick(evening);
    expect(h.upstream).not.toHaveBeenCalled();
    expect(digested(event.id)).toBeNull();
    const health = h.db.prepare("SELECT json_extract(value, '$.email-me.detail') AS detail FROM meta WHERE key = 'channel_health'").get();
    expect(health?.detail).toBe(mode === "missing" ? "missing_channel" : "disabled");
    await h.saveConfig(() => original);
    await tick("2026-11-16T01:00:00.000Z");
    expect(mail()).toHaveLength(1);
    expect(digested(event.id)).toBe("2026-11-16T01:00:00.000Z");
  });

  it("retries the same outbox email and marks events only after delivery", async () => {
    const event = await fire(await h.sourceToken(), "Saved");
    h.failing.add(FORWARDEMAIL_URL);
    await tick(evening);
    expect(mail()).toHaveLength(1);
    expect(digested(event.id)).toBeNull();
    expect((await status()).status.owner_digest.pending).toBe(true);
    h.failing.clear();
    const retry = "2026-11-15T01:01:00.000Z";
    await tick(retry);
    expect(mail()).toHaveLength(2);
    expect(mail()[0]).toEqual(mail()[1]);
    expect(digested(event.id)).toBe(retry);
    expect((await status()).status.owner_digest.pending).toBe(false);
  });

  it("waits until the next local evening after a retry delivers the prior digest", async () => {
    const token = await h.sourceToken();
    await fire(token, "First day");
    h.failing.add(FORWARDEMAIL_URL);
    await tick(evening);
    h.failing.clear();
    await tick("2026-11-15T07:01:00.000Z");
    await fire(token, "Second day");
    await tick("2026-11-16T01:00:00.000Z");
    expect(mail()).toHaveLength(2);
    await tick("2026-11-17T01:00:00.000Z");
    expect(mail()).toHaveLength(3);
    expect(mail()[2]?.text).toContain("Second day");
  });

  it("keeps the local evening slot when the time zone changes its UTC offset", async () => {
    const pushSettings = await (await h.request("/v1/push/settings", "GET", ADMIN)).json<Record<string, unknown>>();
    expect((await h.request("/v1/push/settings", "POST", ADMIN, { ...pushSettings, tz: "America/New_York" })).status).toBe(200);
    await tick("2027-03-13T23:00:00.000Z");
    expect((await status()).status.owner_digest.next_at).toBe("2027-03-14T22:00:00.000Z");
  });

  it("keeps the weekly digest on Discord and owner items in email", async () => {
    const adapter = "https://adapter.example.com/cresset";
    h.boot({ ...secrets, DISCORD_ADAPTER_URL: adapter, DISCORD_ADAPTER_SECRET: "test-adapter-placeholder" } as Partial<Env>);
    const token = await h.sourceToken();
    const admin = await fire(token, "Admin digest", { scope: "admins", kind: "digest" });
    const owner = await fire(token, "Owner information");
    await tick(evening);
    expect(mail()).toHaveLength(1);
    expect(mail()[0]?.text).toContain("Owner information");
    expect(h.calls(adapter)).toHaveLength(0);
    await tick("2026-11-21T19:00:00.000Z");
    const posts = h.calls(adapter);
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0]?.[1]?.body))).toMatchObject({ title: "Weekly digest: 1 item", destinations: ["admins-chatter"], body: "- info: Admin digest" });
    expect(digested(admin.id)).toBe("2026-11-21T19:00:00.000Z");
    expect(digested(owner.id)).toBe(evening);
    expect(mail()).toHaveLength(1);
  });
});
