import { describe, expect, it, vi } from "vitest";
import { agoWords, quietDeadline, quietDescription, quietTitle } from "../src/watch";
import type { Env } from "../src/types";
import { ADMIN, useHub } from "./harness";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

describe("dead-man helpers", () => {
  it("counts the deadline from the last time the sender was heard, or from registration when it never was", () => {
    expect(quietDeadline("2026-11-14T19:00:00.000Z", "2026-11-01T00:00:00.000Z", 10, 5)).toBe(Date.parse("2026-11-14T19:15:00.000Z"));
    expect(quietDeadline(null, "2026-11-14T19:00:00.000Z", 60, 0)).toBe(Date.parse("2026-11-14T20:00:00.000Z"));
  });

  it("words time spans and the alert the way the owner reads them", () => {
    expect(agoWords(60_000)).toBe("1 minute");
    expect(agoWords(90 * 60_000)).toBe("90 minutes");
    expect(agoWords(5 * 3600_000)).toBe("5 hours");
    expect(agoWords(72 * 3600_000)).toBe("3 days");
    expect(quietTitle("Edge relays")).toBe("Edge relays has stopped reporting");
    expect(quietDescription("Edge relays", 5, 10, null, 0)).toContain("has not heard from Edge relays since it was registered");
  });
});

describe("dead-man's switch through the Hub", () => {
  const h = useHub(Hub);

  const register = async (extra: Record<string, unknown> = {}, id = "relays") =>
    h.request("/v1/integrations", "PUT", ADMIN, { integrations: [{ id, name: "Edge relays", layer: "shared", source: "relays", expect_every_min: 10, grace_min: 5, ...extra }] });
  const alerts = () => h.events("cresset").filter((event) => event.fingerprint.startsWith("watch:"));
  const backs = () => h.events("cresset").filter((event) => event.fingerprint.startsWith("watch-back:"));
  const sentTexts = () => h.telegramBodies();

  it("stores the expectation on the registry row and reads it back", async () => {
    expect((await register()).status).toBe(200);
    const listed = await (await h.request("/v1/integrations", "GET", ADMIN)).json<{ integrations: { id: string; expect_every_min: number | null; grace_min: number; watch_tier: number }[] }>();
    expect(listed.integrations[0]).toMatchObject({ id: "relays", expect_every_min: 10, grace_min: 5, watch_tier: 2 });
    const patched = await h.request("/v1/integrations/relays", "POST", ADMIN, { expect_every_min: null, grace_min: 0, watch_tier: 1 });
    expect(patched.status).toBe(200);
    const after = await (await h.request("/v1/integrations", "GET", ADMIN)).json<{ integrations: { expect_every_min: number | null; grace_min: number; watch_tier: number }[] }>();
    expect(after.integrations[0]).toMatchObject({ expect_every_min: null, grace_min: 0, watch_tier: 1 });
  });

  it("stays silent before the deadline, then raises one tier 2 alert past the grace period", async () => {
    await register();
    await h.sourceToken("relays");
    h.minutes(14);
    await h.hub.alarm();
    expect(alerts()).toHaveLength(0);
    h.minutes(2);
    await h.hub.alarm();
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toMatchObject({ source: "cresset", kind: "alert", tier: 2, state: "open", title: "Edge relays has stopped reporting" });
    expect(alerts()[0]?.description).toContain("It should report every 10 minutes, with 5 minutes of grace");
    expect(sentTexts().some((body) => body.includes("Edge relays has stopped reporting"))).toBe(true);
    h.minutes(20);
    await h.hub.alarm();
    expect(alerts()).toHaveLength(1);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM watches").get()).toEqual({ n: 1 });
  });

  it("uses the sender's own tier", async () => {
    await register({ watch_tier: 1 });
    h.minutes(16);
    await h.hub.alarm();
    expect(alerts()[0]?.tier).toBe(1);
  });

  it("resolves the alert and sends a back notice on the request that proves the sender is alive", async () => {
    await register();
    const token = await h.sourceToken("relays");
    h.minutes(30);
    await h.hub.alarm();
    const [alert] = alerts();
    expect(alert?.state).toBe("open");
    await h.fire(token, { fingerprint: "heartbeat", title: "heartbeat", severity: "transactional", kind: "status" });
    const [after] = alerts();
    expect(after).toMatchObject({ state: "resolved", resolution: "relays is sending again" });
    expect(backs()).toHaveLength(1);
    expect(backs()[0]).toMatchObject({ kind: "notice", tier: 4, title: "Edge relays is reporting again" });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM watches").get()).toEqual({ n: 0 });
    h.minutes(8);
    await h.hub.alarm();
    expect(alerts()).toHaveLength(1);
  });

  it("goes quiet again later and raises a fresh alert", async () => {
    await register();
    const token = await h.sourceToken("relays");
    h.minutes(30);
    await h.hub.alarm();
    await h.fire(token, { fingerprint: "heartbeat", title: "heartbeat", severity: "transactional", kind: "status" });
    h.minutes(30);
    await h.hub.alarm();
    expect(alerts()).toHaveLength(2);
    expect(alerts().filter((event) => event.state === "open")).toHaveLength(1);
  });

  it("ignores a sender with no expectation, and the global switch turns every watch off", async () => {
    await register({ expect_every_min: null });
    h.minutes(600);
    await h.hub.alarm();
    expect(alerts()).toHaveLength(0);
    await register();
    expect((await h.request("/v1/automation", "POST", ADMIN, { deadman: { enabled: false } })).status).toBe(200);
    h.minutes(600);
    await h.hub.alarm();
    expect(alerts()).toHaveLength(0);
  });

  it("closes an open alert quietly when the owner stops watching that sender", async () => {
    await register();
    h.minutes(30);
    await h.hub.alarm();
    expect(alerts()[0]?.state).toBe("open");
    expect((await h.request("/v1/integrations/relays", "POST", ADMIN, { expect_every_min: null })).status).toBe(200);
    await h.hub.alarm();
    expect(alerts()[0]).toMatchObject({ state: "resolved", resolution: "Edge relays is no longer watched" });
    expect(backs()).toHaveLength(0);
    h.minutes(30);
    await h.hub.alarm();
    expect(alerts()).toHaveLength(1);
  });

  it("schedules the alarm for the earliest deadline", async () => {
    await h.request("/v1/automation", "POST", ADMIN, { owner_digest: { enabled: false } });
    const setAlarm = h.ctx.storage.setAlarm as ReturnType<typeof vi.fn>;
    await register();
    const at = setAlarm.mock.calls.map((call) => Number(call[0])).at(-1);
    expect(at).toBe(Date.now() + 15 * 60_000);
  });

  it("does not add a write to ordinary traffic beyond the usage row it already had", async () => {
    await register();
    const token = await h.sourceToken("relays");
    await h.fire(token, { fingerprint: "a", title: "a", severity: "transactional", kind: "status" });
    const before = h.writes;
    await h.fire(token, { fingerprint: "b", title: "b", severity: "transactional", kind: "status" });
    expect(h.writes - before).toBeLessThanOrEqual(3);
  });

  it("raises an alert for a desktop agent that has been gone past the grace period, and closes it when it returns", async () => {
    h.db.prepare("INSERT INTO agents (machine, os, version, toasts, first_seen, connected_at, last_seen, disconnected_at) VALUES ('alpha', 'win', '1', 1, ?, NULL, ?, ?)").run(new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
    h.minutes(15);
    await h.hub.alarm();
    expect(alerts()).toHaveLength(0);
    h.minutes(10);
    await h.hub.alarm();
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toMatchObject({ tier: 3, title: "The alpha agent has gone quiet" });
    h.fakeSocket("alpha");
    h.minutes(10);
    await h.hub.alarm();
    expect(alerts()[0]?.state).toBe("resolved");
    expect(backs()[0]?.title).toBe("The alpha agent is reporting again");
  });

  it("does not watch agents when that switch is off", async () => {
    await h.request("/v1/automation", "POST", ADMIN, { deadman: { agents: false } });
    h.db.prepare("INSERT INTO agents (machine, os, version, toasts, first_seen, connected_at, last_seen, disconnected_at) VALUES ('alpha', 'win', '1', 1, ?, NULL, ?, ?)").run(new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
    h.minutes(120);
    await h.hub.alarm();
    expect(alerts()).toHaveLength(0);
  });

  const failDeliveries = async (token: string, count: number, start = 0) => {
    for (let index = start; index < start + count; index += 1) await h.fire(token, { fingerprint: `fail-${index}`, title: `Failing ${index}`, severity: "error" });
  };

  it("alerts when deliveries keep failing across different events, and recovers after a quiet spell", async () => {
    h.failing.add("https://api.telegram.org/");
    const token = await h.sourceToken();
    await failDeliveries(token, 2);
    await h.hub.alarm();
    expect(alerts()).toHaveLength(0);
    await failDeliveries(token, 1, 2);
    h.failing.clear();
    await h.hub.alarm();
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toMatchObject({ title: "Cresset is failing to deliver alerts", tier: 2 });
    expect(alerts()[0]?.description).toContain("telegram.send");
    h.minutes(11);
    await h.hub.alarm();
    expect(alerts()[0]?.state).toBe("resolved");
    expect(backs()[0]?.title).toBe("Delivery is working again");
  });

  it("sends the alert through the next working owner channel when Telegram is the thing that failed", async () => {
    h.failing.add("https://api.telegram.org/");
    await failDeliveries(await h.sourceToken(), 3);
    await h.hub.alarm();
    const [alert] = alerts();
    expect(alert).toBeDefined();
    const rows = h.db.prepare("SELECT route, status, detail FROM deliveries WHERE event_id = ?").all(alert!.id) as { route: string; status: string; detail: string }[];
    expect(rows.some((row) => row.route === "telegram.send" && row.status === "failed")).toBe(true);
    expect(rows.some((row) => row.route === "fallback" && row.status === "sent" && row.detail === "imessage-me")).toBe(true);
    await h.hub.alarm();
    expect(h.calls("https://bb.example.com/").length).toBeGreaterThan(0);
  });

  it("records that no channel could take the alert instead of dropping it silently", async () => {
    h.failing.add("https://api.telegram.org/");
    h.boot({});
    await failDeliveries(await h.sourceToken(), 3);
    await h.hub.alarm();
    const [alert] = alerts();
    expect(alert).toBeDefined();
    const rows = h.db.prepare("SELECT route, status, detail FROM deliveries WHERE event_id = ?").all(alert!.id) as { route: string; status: string; detail: string }[];
    expect(rows.some((row) => row.route === "fallback" && row.status === "failed" && row.detail === "no_working_channel")).toBe(true);
    expect(h.events("cresset")).toHaveLength(1);
  });

  it("does not watch delivery when that switch is off", async () => {
    await h.request("/v1/automation", "POST", ADMIN, { deadman: { delivery: false } });
    h.failing.add("https://api.telegram.org/");
    await failDeliveries(await h.sourceToken(), 5);
    await h.hub.alarm();
    expect(alerts()).toHaveLength(0);
  });
});
