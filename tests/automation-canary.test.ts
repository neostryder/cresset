import { describe, expect, it, vi } from "vitest";
import { canaryDescription, canaryTitle } from "../src/watch";
import type { Env } from "../src/types";
import { ADMIN, useHub } from "./harness";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

type Canary = { enabled: boolean; next_at: string | null; last: { at: string; results: { id: string; ok: boolean; detail: string }[]; skipped: { id: string; reason: string }[] } | null; plan: { test: { id: string }[]; skipped: { id: string; reason: string }[] } };

describe("canary words", () => {
  it("names the channel and the reason in the alert", () => {
    expect(canaryTitle("iMessage: Me")).toBe("Daily test through iMessage: Me failed");
    expect(canaryDescription("iMessage: Me", "http_500")).toContain("(http_500)");
  });
});

describe("daily canary", () => {
  const h = useHub(Hub);
  const status = async (): Promise<Canary> => (await (await h.request("/v1/automation", "GET", ADMIN)).json<{ status: { canary: Canary } }>()).status.canary;
  const run = async (): Promise<{ ran: boolean; result: { results: { id: string; ok: boolean; detail: string }[] } }> => (await h.request("/v1/automation/canary", "POST", ADMIN, { run: true })).json();
  const bb = () => h.calls("https://bb.example.com/").length;
  const telegram = () => h.calls("https://api.telegram.org/").length;
  const canaryEvents = () => h.db.prepare("SELECT tier, state, title FROM events WHERE source = 'cresset' AND fingerprint LIKE 'canary:%'").all() as { tier: number; state: string; title: string }[];

  it("previews what it would test and what it would leave out, and sends nothing", async () => {
    const before = h.upstream.mock.calls.length;
    const plan = (await status()).plan;
    expect(plan.test.map((channel) => channel.id)).toEqual(expect.arrayContaining(["telegram", "imessage-me"]));
    expect(plan.skipped.find((channel) => channel.id === "toast-desktop")?.reason).toBe("not_set_up");
    expect(h.upstream.mock.calls.length).toBe(before);
  });

  it("sends one test through each working owner channel and shows the last result", async () => {
    const { result } = await run();
    expect(result.results.every((entry) => entry.ok)).toBe(true);
    expect(result.results.map((entry) => entry.id)).toEqual(expect.arrayContaining(["telegram", "imessage-me"]));
    expect(telegram()).toBeGreaterThanOrEqual(1);
    expect(bb()).toBe(1);
    const last = (await status()).last;
    expect(last?.results.length).toBe(result.results.length);
    expect(canaryEvents()).toEqual([]);
  });

  it("alerts at tier 2 about a failed channel, and clears the alert when the channel passes again", async () => {
    h.failing.add("https://bb.example.com/");
    const first = await run();
    expect(first.result.results.find((entry) => entry.id === "imessage-me")?.ok).toBe(false);
    expect(canaryEvents()).toEqual([{ tier: 2, state: "open", title: "Daily test through iMessage: Me failed" }].map((row) => expect.objectContaining({ tier: row.tier, state: row.state })));
    const health = (await h.routingState()).health["imessage-me"];
    expect(health?.state).toBe("failing");
    h.failing.delete("https://bb.example.com/");
    await run();
    expect(canaryEvents().map((row) => row.state)).toEqual(["resolved"]);
  });

  it("raises one alert for a channel that keeps failing, not one per day", async () => {
    h.failing.add("https://bb.example.com/");
    await run();
    await run();
    expect(canaryEvents()).toHaveLength(1);
  });

  it("leaves out a channel the owner turned the canary off for", async () => {
    await h.request("/v1/automation", "POST", ADMIN, { canary: { off: ["imessage-me"] } });
    const { result } = await run();
    expect(result.results.map((entry) => entry.id)).not.toContain("imessage-me");
    expect(bb()).toBe(0);
    expect((await status()).plan.skipped.find((channel) => channel.id === "imessage-me")?.reason).toBe("turned_off");
  });

  it("runs by itself at the daily time, and not at all when it is off", async () => {
    const next = (await status()).next_at;
    expect(next).not.toBeNull();
    vi.setSystemTime(new Date(Date.parse(next!) + 1000));
    await h.hub.alarm();
    const after = await status();
    expect(after.last?.at).toBe(new Date().toISOString());
    expect(Date.parse(after.next_at!)).toBeGreaterThan(Date.now());
    await h.request("/v1/automation", "POST", ADMIN, { canary: { enabled: false } });
    expect((await status()).next_at).toBe(after.next_at);
    vi.setSystemTime(new Date(Date.parse(after.next_at!) + 1000));
    await h.hub.alarm();
    expect((await status()).last?.at).toBe(after.last?.at);
    expect((await status()).enabled).toBe(false);
  });

  it("stays inside the subrequest budget for a run with every channel in use", async () => {
    const { result } = await run();
    // one send per channel, and a push counts once for each phone subscribed
    expect(result.results.length).toBeLessThanOrEqual(10);
    expect(h.upstream.mock.calls.length).toBeLessThanOrEqual(44);
  });
});
