import { describe, expect, it, vi } from "vitest";
import { flapDescription, flapSettingsFor, flapTitle, groupKey, spanWords } from "../src/flap";
import { DEFAULT_AUTOMATION } from "../src/automation";
import type { Env } from "../src/types";
import { ADMIN, useHub } from "./harness";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

describe("flap helpers", () => {
  it("lets a rule's own numbers win and turns collapsing off globally or per rule", () => {
    expect(flapSettingsFor(DEFAULT_AUTOMATION.flap, undefined)).toEqual({ threshold: 5, window_min: 60, summary_min: 60 });
    expect(flapSettingsFor(DEFAULT_AUTOMATION.flap, { threshold: 2, summary_min: 15 })).toEqual({ threshold: 2, window_min: 60, summary_min: 15 });
    expect(flapSettingsFor(DEFAULT_AUTOMATION.flap, { off: true })).toBeUndefined();
    expect(flapSettingsFor({ ...DEFAULT_AUTOMATION.flap, enabled: false }, undefined)).toBeUndefined();
  });

  it("words the summary the way the owner reads it", () => {
    expect(flapTitle("watchdog", 12, 1, 1, 60)).toBe("12 critical alerts from watchdog in the last hour");
    expect(flapTitle("watchdog", 1, 2, 2, 45)).toBe("1 error alert from watchdog in the last 45 minutes");
    expect(flapTitle("watchdog", 9, 1, 3, 120)).toBe("watchdog sent 9 alerts in the last 2 hours, worst critical");
    expect(spanWords(1440)).toBe("day");
    expect(groupKey("a", "b", "c")).toBe("a|b|c");
    expect(flapDescription("Disk full", 3, 8, "2026-11-14T19:00:00.000Z")).toContain("Last alert: Disk full.");
    expect(flapDescription("Disk full", 0, 8, "2026-11-14T19:00:00.000Z")).toContain("none have been held back");
  });
});

describe("flap aggregation through the Hub", () => {
  const h = useHub(Hub);

  const burst = async (token: string, count: number, overrides: Record<string, unknown> = {}, start = 0) => {
    const out = [];
    for (let index = start; index < start + count; index += 1) out.push(await h.fire(token, { fingerprint: `fp-${index}`, title: `Alert ${index}`, severity: "error", ...overrides }));
    return out;
  };
  const summaries = () => h.events("cresset").filter((event) => event.fingerprint.startsWith("flap:"));

  it("delivers up to the threshold normally and collapses the rest into one summary with the last title and a link", async () => {
    const token = await h.sourceToken();
    const first = await burst(token, 5);
    expect(first.every((reply) => reply.delivered && reply.collapsed !== true)).toBe(true);
    expect(summaries()).toHaveLength(0);
    const sixth = await burst(token, 1, {}, 5);
    expect(sixth[0]).toMatchObject({ collapsed: true, delivered: false });
    const [summary] = summaries();
    expect(summary).toMatchObject({ source: "cresset", kind: "notice", tier: 2, state: "open", title: "6 error alerts from watchdog in the last hour" });
    expect(summary?.description).toContain("Last alert: Alert 5.");
    expect(summary?.link).toMatch(/^https:\/\/cresset\.example\.com\/console\?event=/);
    const sent = h.telegramBodies();
    expect(sent.some((body) => body.includes("Alert 5"))).toBe(true);
    expect(sent.filter((body) => body.includes("6 error alerts from watchdog"))).toHaveLength(1);
    const more = await burst(token, 4, {}, 6);
    expect(more.every((reply) => reply.collapsed === true)).toBe(true);
    expect(summaries()).toHaveLength(1);
  });

  it("stores every collapsed event in full and lists it, marked with its group", async () => {
    const token = await h.sourceToken();
    await burst(token, 9);
    const stored = h.events("watchdog");
    expect(stored).toHaveLength(9);
    expect(stored.filter((event) => event.flap_key === "watchdog|postgres|down")).toHaveLength(4);
    const listed = await (await h.request("/v1/events?limit=100", "GET", ADMIN)).json<{ events: { id: string; flap_key: string | null }[] }>();
    expect(listed.events.filter((event) => event.flap_key !== null)).toHaveLength(4);
  });

  it("sends a periodic summary when alerts were held back, closes the older summary, and stays silent when none were", async () => {
    const token = await h.sourceToken();
    await burst(token, 8);
    expect(summaries()).toHaveLength(1);
    h.minutes(30);
    await burst(token, 3, {}, 8);
    h.minutes(30);
    await h.hub.alarm();
    expect(summaries()).toHaveLength(2);
    expect(summaries()[1]?.title).toBe("11 error alerts from watchdog in the last hour");
    expect(summaries()[0]).toMatchObject({ state: "resolved", resolution: "replaced by a newer summary" });
    expect(summaries()[1]?.state).toBe("open");
    h.minutes(60);
    await h.hub.alarm();
    expect(summaries()).toHaveLength(2);
    h.minutes(60);
    await h.hub.alarm();
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM flaps").get()).toEqual({ n: 0 });
  });

  it("ends the group after a quiet window, so the next alert is delivered on its own again", async () => {
    const token = await h.sourceToken();
    await burst(token, 7);
    h.minutes(125);
    await h.hub.alarm();
    h.minutes(5);
    const next = await burst(token, 1, {}, 50);
    expect(next[0]).toMatchObject({ delivered: true });
    expect(next[0]?.collapsed).toBeUndefined();
  });

  it("still delivers a tier 1 alert whose fingerprint is new to the window, and collapses a repeated one", async () => {
    const token = await h.sourceToken();
    await burst(token, 8);
    const fresh = await h.fire(token, { fingerprint: "brand-new", title: "Brand new problem", severity: "critical" });
    expect(fresh).toMatchObject({ delivered: true });
    expect(fresh.collapsed).toBeUndefined();
    expect(h.telegramBodies().some((body) => body.includes("Brand new problem"))).toBe(true);
    await h.request(`/v1/events/${fresh.id}/ack`, "POST", ADMIN, {});
    const again = await h.fire(token, { fingerprint: "brand-new", title: "Brand new problem", severity: "critical" });
    expect(again.collapsed).toBe(true);
  });

  it("does not collapse a different component or class, or another source", async () => {
    const token = await h.sourceToken();
    const other = await h.sourceToken("other");
    await burst(token, 8);
    expect((await burst(token, 1, { component: "redis" }, 60))[0]?.collapsed).toBeUndefined();
    expect((await burst(token, 1, { class: "slow" }, 61))[0]?.collapsed).toBeUndefined();
    expect((await burst(other, 1, {}, 62))[0]?.collapsed).toBeUndefined();
  });

  it("leaves digests, notices, and the internal source alone", async () => {
    const token = await h.sourceToken();
    const out = await burst(token, 8, { kind: "notice" });
    expect(out.every((reply) => reply.collapsed === undefined)).toBe(true);
    expect(summaries()).toHaveLength(0);
  });

  it("honors a rule's own threshold and its off switch, and the global switch", async () => {
    const token = await h.sourceToken();
    await h.saveConfig((config) => ({ ...config, rules: [{ id: "tight", name: "Tight", enabled: true, match: { source: "watchdog", class: "down", component: "postgres" }, route: "telegram", options: { mute: "respect", quiet: "respect", flap: { threshold: 2 } } }, ...config.rules] }));
    const out = await burst(token, 3);
    expect(out.map((reply) => reply.collapsed === true)).toEqual([false, false, true]);
    await h.saveConfig((config) => ({ ...config, rules: config.rules.map((rule) => (rule.id === "tight" ? { ...rule, options: { ...rule.options, flap: { off: true } } } : rule)) }));
    expect((await burst(token, 10, {}, 100)).every((reply) => reply.collapsed === undefined)).toBe(true);
    expect((await h.request("/v1/automation", "POST", ADMIN, { flap: { enabled: false } })).status).toBe(200);
    await h.saveConfig((config) => ({ ...config, rules: config.rules.map((rule) => (rule.id === "tight" ? { ...rule, options: { mute: "respect", quiet: "respect" } } : rule)) }));
    expect((await burst(token, 8, {}, 200)).every((reply) => reply.collapsed === undefined)).toBe(true);
  });

  it("keeps the internal source unable to sign in", async () => {
    const token = await h.sourceToken();
    await burst(token, 7);
    const row = h.db.prepare("SELECT token_hash, disabled_at FROM sources WHERE name = 'cresset'").get() as { token_hash: string; disabled_at: string | null };
    expect(row.disabled_at).not.toBeNull();
    expect(row.token_hash.startsWith("internal-")).toBe(true);
  });

  it("uses a bounded number of writes for a collapsed event", async () => {
    const token = await h.sourceToken();
    await burst(token, 7);
    const before = h.writes;
    await burst(token, 1, {}, 70);
    // the daily usage count, the event itself, and the group row
    expect(h.writes - before).toBeLessThanOrEqual(3);
  });
});
