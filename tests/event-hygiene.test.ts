import { describe, expect, it, vi } from "vitest";
import { realertAfterMs, shouldRealert } from "../src/lifecycle";
import type { StoredEvent } from "../src/types";
import type { Env } from "../src/types";
import { ADMIN, useHub } from "./harness";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

describe("re-alert cadence", () => {
  const base = { state: "open", tier: 2, telegram_message_id: 7, created_at: "2026-11-01T00:00:00.000Z", last_alert_at: "2026-11-01T00:00:00.000Z" } as StoredEvent;

  it("starts at six hours and doubles with how long the event has been alerting, up to a week", () => {
    const hour = 3_600_000;
    expect(realertAfterMs(base)).toBe(6 * hour);
    expect(realertAfterMs({ ...base, last_alert_at: "2026-11-01T06:00:00.000Z" })).toBe(6 * hour);
    expect(realertAfterMs({ ...base, last_alert_at: "2026-11-01T12:00:00.000Z" })).toBe(12 * hour);
    expect(realertAfterMs({ ...base, last_alert_at: "2026-11-02T00:00:00.000Z" })).toBe(24 * hour);
    expect(realertAfterMs({ ...base, last_alert_at: "2026-11-20T00:00:00.000Z" })).toBe(7 * 24 * hour);
    expect(shouldRealert({ ...base, last_alert_at: "2026-11-02T00:00:00.000Z" }, "2026-11-02T23:59:00.000Z")).toBe(false);
    expect(shouldRealert({ ...base, last_alert_at: "2026-11-02T00:00:00.000Z" }, "2026-11-03T00:00:00.000Z")).toBe(true);
  });
});

describe("repeats, recoveries, and source bursts through the Hub", () => {
  const h = useHub(Hub);

  const down = (overrides: Record<string, unknown> = {}) => ({ host: "bravo", component: "checker", class: "down", severity: "error", title: "Checker is down", description: "Health check failed twice.", kind: "alert", fingerprint: "checker-down", ...overrides });
  const post = async (token: string, body: Record<string, unknown>) => (await h.request("/v1/events", "POST", token, body)).json<{ id: string; delivered: boolean; deduped: boolean; collapsed?: boolean; recovery?: boolean; resolved?: string[] }>();
  const sends = () => h.calls("https://api.telegram.org/").filter(([url]) => String(url).endsWith("/sendMessage")).length;

  it("folds repeats of an open alert into its count without sending again", async () => {
    const token = await h.sourceToken("watchdog");
    const first = await post(token, down());
    expect(first.delivered).toBe(true);
    const before = sends();
    for (let index = 0; index < 8; index += 1) expect(await post(token, down())).toMatchObject({ deduped: true });
    expect(sends()).toBe(before);
    expect(h.db.prepare("SELECT count FROM events WHERE id = ?").get(first.id)).toEqual({ count: 9 });
  });

  it("resolves the named event by fingerprint and stores the recovery resolved, without notifying", async () => {
    const token = await h.sourceToken("watchdog");
    const problem = await post(token, down());
    const before = sends();
    const recovery = await post(token, down({ class: "up", severity: "warning", kind: "notice", title: "Checker is back", description: "Health check passes again.", fingerprint: "checker-up", recovers: ["checker-down"] }));
    expect(recovery).toMatchObject({ recovery: true, delivered: false, resolved: [problem.id] });
    expect(h.events("watchdog").map((event) => [event.title, event.state])).toEqual([["Checker is down", "resolved"], ["Checker is back", "resolved"]]);
    expect(h.events("watchdog")[0]).toMatchObject({ resolution: "Recovered: Checker is back" });
    expect(h.db.prepare("SELECT resolved_by FROM events WHERE id = ?").get(problem.id)).toEqual({ resolved_by: "cresset" });
    expect(h.events("watchdog")[1]).toMatchObject({ resolution: "Recovery closed 1 open alert" });
    expect(sends()).toBe(before);
  });

  it("finds the problem by class for the same host and component when the sender used the default fingerprint", async () => {
    const token = await h.sourceToken("watchdog");
    const { fingerprint: _drop, ...bare } = down();
    const problem = await post(token, bare);
    const other = await post(token, { ...bare, component: "protectai", title: "ProtectAI is down" });
    const recovery = await post(token, { ...bare, class: "up", severity: "warning", kind: "notice", title: "Checker is back", recovers_class: ["down"] });
    expect(recovery.resolved).toEqual([problem.id]);
    expect(h.events("watchdog").find((event) => event.id === other.id)?.state).toBe("open");
  });

  it("closes an acknowledged problem too, and keeps a recovery that matched nothing as a resolved row", async () => {
    const token = await h.sourceToken("watchdog");
    const problem = await post(token, down());
    await h.request(`/v1/events/${problem.id}/ack`, "POST", ADMIN, {});
    const closed = await post(token, down({ class: "up", kind: "notice", title: "Checker is back", fingerprint: "checker-up", recovers: ["checker-down"] }));
    expect(closed.resolved).toEqual([problem.id]);
    const nothing = await post(token, down({ class: "up", kind: "notice", title: "Checker is back again", fingerprint: "checker-up-2", recovers: ["never-seen"] }));
    expect(nothing).toMatchObject({ recovery: true, delivered: false, resolved: [] });
    expect(h.events("watchdog").at(-1)).toMatchObject({ state: "resolved", resolution: "Recovery with no open alert to close" });
  });

  it("does not resolve another source's event with the same fingerprint", async () => {
    const mine = await h.sourceToken("watchdog");
    const theirs = await h.sourceToken("other");
    const problem = await post(theirs, down());
    const recovery = await post(mine, down({ class: "up", kind: "notice", title: "Back", fingerprint: "back", recovers: ["checker-down"] }));
    expect(recovery.resolved).toEqual([]);
    expect(h.events("other")[0]?.state).toBe("open");
    expect(problem.id).toBeTruthy();
  });

  it("collapses a source that keeps changing component and class once it passes four times the group threshold", async () => {
    const token = await h.sourceToken("watchdog");
    const out = [];
    for (let index = 0; index < 22; index += 1) out.push(await post(token, down({ component: `svc-${index}`, fingerprint: `fp-${index}`, title: `Service ${index} is down` })));
    expect(out.slice(0, 20).every((reply) => reply.collapsed === undefined && reply.delivered)).toBe(true);
    expect(out.slice(20).every((reply) => reply.collapsed === true && !reply.delivered)).toBe(true);
    const summaries = h.events("cresset").filter((event) => event.fingerprint.startsWith("flap:"));
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.title).toBe("21 error alerts from watchdog in the last hour");
    expect(h.events("watchdog").filter((event) => event.flap_key === "watchdog|*|*")).toHaveLength(2);
  });

  it("still delivers a fresh critical alert from a collapsed source", async () => {
    const token = await h.sourceToken("watchdog");
    for (let index = 0; index < 22; index += 1) await post(token, down({ component: `svc-${index}`, fingerprint: `fp-${index}` }));
    const critical = await post(token, down({ component: "disk", fingerprint: "disk-full", severity: "critical", title: "Disk is full" }));
    expect(critical).toMatchObject({ delivered: true });
    expect(critical.collapsed).toBeUndefined();
  });
});
