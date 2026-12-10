import { describe, expect, it } from "vitest";
import { DEFAULT_PUSH_SETTINGS } from "../src/pushsettings";
import { MAX_RULES, channelAvailable, decide, delivery, effectiveCategory, matches, parseRoutingConfig, pushSettingsOf, seedConfig, specificity, withPushSettings } from "../src/routing";
import type { RoutableEvent, RoutingConfig } from "../src/routing";

const noon = new Date("2026-11-07T12:00:00.000Z");
const night = new Date("2026-11-07T01:00:00.000Z");
const ctx = { now: noon, mutes: {}, discordReady: true };
const event = (overrides: Partial<RoutableEvent> = {}): RoutableEvent => ({ source: "augur", host: "alpha", component: "usage", class: "quota", project: null, kind: "alert", scope: "owner", tier: 3, category: "usage", has_body: false, ...overrides });
const seed = (): RoutingConfig => parseRoutingConfig(seedConfig(DEFAULT_PUSH_SETTINGS));

function withRule(config: RoutingConfig, rule: Partial<RoutingConfig["rules"][number]> & { id: string }): RoutingConfig {
  return parseRoutingConfig({ ...config, rules: [{ name: rule.id, match: {}, route: "log-only", ...rule }, ...config.rules] });
}

describe("rule matching", () => {
  it("matches every field, with * as a wildcard", () => {
    const e = event({ project: "widget", host: "charlie-2" });
    expect(matches({ source: "augur", class: "quota", component: "usage", host: "charlie*", project: "widget", kind: "alert", scope: "owner", category: "usage", tier_min: 2, tier_max: 3 }, e)).toBe(true);
    for (const miss of [{ source: "aug" }, { class: "q" }, { component: "x" }, { host: "alpha*" }, { project: "other" }, { kind: "digest" }, { scope: "admins" }, { category: "health" }, { tier_min: 4 }, { tier_max: 2 }] as const) {
      expect(matches(miss as never, e), JSON.stringify(miss)).toBe(false);
    }
    expect(matches({ project: "widget" }, event({ project: null }))).toBe(false);
    expect(matches({ host: "a.b*" }, event({ host: "axb" }))).toBe(false);
  });

  it("scores narrower selectors higher, and a tier range counts once", () => {
    expect(specificity({})).toBe(0);
    expect(specificity({ tier_min: 1, tier_max: 2 })).toBe(specificity({ tier_max: 2 }));
    expect(specificity({ source: "a" })).toBeGreaterThan(specificity({ class: "a", component: "b" }) - 1);
    expect(specificity({ kind: "digest" })).toBeGreaterThan(specificity({ scope: "admins", tier_min: 1, tier_max: 3 }));
  });

  it("picks the most specific rule, then the higher one, and lists the rest as shadowed", () => {
    let config = withRule(seed(), { id: "augur-usage", match: { source: "augur" }, route: "admins-chatter" });
    config = withRule(config, { id: "augur-first", match: { source: "augur" }, route: "community" });
    const decision = decide(config, event(), ctx);
    expect(decision.rule).toMatchObject({ id: "augur-first" });
    expect(decision.shadowed.map((rule) => rule.id)).toEqual(["augur-usage", "owner-telegram"]);
    expect(decision.route.id).toBe("community");
  });

  it("falls to the default route when no rule matches and skips disabled rules", () => {
    const config = parseRoutingConfig({ ...seed(), rules: [{ id: "off", name: "off", enabled: false, match: {}, route: "telegram" }] });
    const decision = decide(config, event(), ctx);
    expect(decision.rule).toBeNull();
    expect(decision.route.id).toBe("log-only");
    expect(delivery(decision)).toEqual({ telegram: false, discord: [], push: false });
  });
});

describe("safety rules", () => {
  it("never lets an owner-scope event reach a shared channel, whatever the rules say", () => {
    const config = parseRoutingConfig({ ...seed(), routes: [...seed().routes, { id: "everything", name: "Everything", steps: ["telegram", "discord-admins", "discord-admins-chatter", "discord-community", "push"].map((channel) => ({ channel })) }], rules: [{ id: "all", name: "all", match: {}, route: "everything" }] });
    for (const tier of [1, 2, 3, 4, 5] as const) {
      const decision = decide(config, event({ scope: "owner", tier }), ctx);
      expect(delivery(decision).discord, `tier ${tier}`).toEqual([]);
      expect(decision.steps.filter((step) => step.kind === "discord").every((step) => step.status === "skipped" && step.reason === "owner_scope")).toBe(true);
    }
    expect(delivery(decide(config, event({ scope: "admins", tier: 1 }), ctx)).discord).toEqual(["admins", "admins-chatter", "community"]);
  });

  it("cannot make a channel shared or private by saving a different audience", () => {
    const config = parseRoutingConfig({ ...seed(), channels: seed().channels.map((channel) => ({ ...channel, audience: channel.kind === "discord" ? "owner" : "shared" })) });
    expect(config.channels.filter((channel) => channel.kind === "discord").every((channel) => channel.audience === "shared")).toBe(true);
    expect(config.channels.filter((channel) => channel.kind !== "discord").every((channel) => channel.audience === "owner")).toBe(true);
  });

  it("never mutes tier 1, mutes lower tiers, and honors the rule's mute option", () => {
    const muted = { ...ctx, mutes: { augur: "2026-11-08T12:00:00.000Z" } };
    expect(delivery(decide(seed(), event({ tier: 1 }), muted)).telegram).toBe(true);
    const quiet = decide(seed(), event({ tier: 2 }), muted);
    expect(quiet.muted).toBe(true);
    expect(delivery(quiet)).toEqual({ telegram: false, discord: [], push: false });
    expect(quiet.steps.every((step) => step.reason === "muted")).toBe(true);
    const ignoring = parseRoutingConfig({ ...seed(), rules: seed().rules.map((rule) => ({ ...rule, options: { ...rule.options, mute: "ignore" } })) });
    expect(delivery(decide(ignoring, event({ tier: 2 }), muted)).telegram).toBe(true);
  });

  it("applies quiet hours to push only, lets tier 1 through, and honors the quiet option and the tier override", () => {
    const sleepy = withPushSettings(seed(), { ...DEFAULT_PUSH_SETTINGS, quiet: true });
    const at = (tier: 1 | 2, config = sleepy) => decide(config, event({ tier }), { ...ctx, now: night });
    expect(delivery(at(2))).toEqual({ telegram: true, discord: [], push: false });
    expect(at(2).steps.find((step) => step.kind === "push")?.reason).toBe("quiet_hours");
    expect(delivery(at(1)).push).toBe(true);
    const ignoring = parseRoutingConfig({ ...sleepy, rules: sleepy.rules.map((rule) => ({ ...rule, options: { ...rule.options, quiet: "ignore" } })) });
    expect(delivery(at(2, ignoring)).push).toBe(true);
    const capped = parseRoutingConfig({ ...seed(), rules: seed().rules.map((rule) => ({ ...rule, options: { ...rule.options, push_max_tier: 3 } })) });
    expect(delivery(decide(capped, event({ tier: 3 }), ctx)).push).toBe(true);
    expect(decide(seed(), event({ tier: 3 }), ctx).steps.find((step) => step.kind === "push")?.reason).toBe("tier_cap");
  });

  it("only decides: the engine has no way to drop an event, and Log only still resolves to a route", () => {
    const decision = decide(seed(), event({ scope: "admins", tier: 5 }), ctx);
    expect(decision.route.id).toBe("log-only");
    expect(decision.steps).toEqual([]);
  });
});

describe("routes, fallback, and availability", () => {
  it("adds the fallback steps when a channel is unavailable or disabled, and not when the body is merely missing", () => {
    const e = event({ scope: "admins", tier: 3, has_body: false });
    expect(delivery(decide(seed(), e, ctx))).toEqual({ telegram: false, discord: ["admins"], push: false });
    const down = decide(seed(), e, { ...ctx, discordReady: false });
    expect(delivery(down).telegram).toBe(true);
    expect(down.steps.find((step) => step.kind === "telegram")?.via).toBe("fallback");
    const off = parseRoutingConfig({ ...seed(), channels: seed().channels.map((channel) => (channel.id === "discord-admins" ? { ...channel, enabled: false } : channel)) });
    expect(decide(off, e, ctx).steps.find((step) => step.channel === "discord-admins")?.reason).toBe("disabled");
    expect(delivery(decide(off, e, ctx)).telegram).toBe(true);
    expect(decide(seed(), e, ctx).steps.find((step) => step.channel === "discord-admins-chatter")?.reason).toBe("no_body");
  });

  it("does not duplicate a channel the route already uses", () => {
    const steps = decide(seed(), event({ scope: "admins", tier: 1 }), { ...ctx, discordReady: false }).steps.filter((step) => step.kind === "telegram");
    expect(steps).toHaveLength(1);
  });

  it("treats only the Discord channels as dependent on the adapter", () => {
    for (const channel of seed().channels) expect(channelAvailable(channel, { discordReady: false })).toBe(channel.kind !== "discord");
  });

  it("holds an item for the digest through the digest route", () => {
    const decision = decide(seed(), event({ kind: "digest", scope: "admins" }), ctx);
    expect(decision.hold).toBe(true);
    expect(decision.rule?.id).toBe("digest-items");
  });
});

describe("config validation", () => {
  const bad = (change: (config: Record<string, unknown>) => void) => {
    const config = structuredClone(seed()) as unknown as Record<string, unknown>;
    change(config);
    return () => parseRoutingConfig(config);
  };

  it("accepts the seed rules and round-trips them", () => {
    expect(parseRoutingConfig(JSON.parse(JSON.stringify(seed())))).toEqual(seed());
  });

  it.each([
    ["an unknown default route", (c: Record<string, unknown>) => { c.default_route = "nope"; }],
    ["a rule that points at a missing route", (c: Record<string, unknown>) => { (c.rules as { route: string }[])[0]!.route = "nope"; }],
    ["a step that points at a missing channel", (c: Record<string, unknown>) => { (c.routes as { steps: unknown[] }[])[0]!.steps.push({ channel: "nope" }); }],
    ["duplicate rule ids", (c: Record<string, unknown>) => { (c.rules as { id: string }[])[1]!.id = (c.rules as { id: string }[])[0]!.id; }],
    ["the same channel twice in one route", (c: Record<string, unknown>) => { (c.routes as { steps: unknown[] }[])[0]!.steps.push({ channel: "telegram" }); }],
    ["a Discord channel with an unknown target", (c: Record<string, unknown>) => { (c.channels as { config: unknown }[])[1]!.config = { target: "general" }; }],
    ["a push channel with invalid settings", (c: Record<string, unknown>) => { (c.channels as { config: unknown }[])[4]!.config = { max_tier: 5 }; }],
    ["a Telegram channel with settings", (c: Record<string, unknown>) => { (c.channels as { config: unknown }[])[0]!.config = { chat: 1 }; }],
    ["a reversed tier range", (c: Record<string, unknown>) => { (c.rules as { match: unknown }[])[0]!.match = { tier_min: 4, tier_max: 2 }; }],
    ["an unknown match field", (c: Record<string, unknown>) => { (c.rules as { match: unknown }[])[0]!.match = { colour: "red" }; }],
    ["an unknown category", (c: Record<string, unknown>) => { (c.rules as { match: unknown }[])[0]!.match = { category: "weather" }; }],
    ["an invalid id", (c: Record<string, unknown>) => { (c.rules as { id: string }[])[0]!.id = "Bad Id"; }],
    ["too many rules", (c: Record<string, unknown>) => { c.rules = Array.from({ length: MAX_RULES + 1 }, (_, index) => ({ id: `r${index}`, name: "r", match: {}, route: "log-only" })); }],
  ])("rejects %s", (_name, change) => {
    expect(bad(change)).toThrow();
  });

  it("reads and replaces the push settings on the push channel", () => {
    const next = withPushSettings(seed(), { ...DEFAULT_PUSH_SETTINGS, quiet: true, max_tier: 1 });
    expect(pushSettingsOf(next)).toMatchObject({ quiet: true, max_tier: 1 });
    expect(pushSettingsOf(seed())).toEqual(DEFAULT_PUSH_SETTINGS);
  });
});

describe("category", () => {
  it("uses the sender's value, else derives from kind and class", () => {
    expect(effectiveCategory({ category: "security", kind: "alert", class: "down" })).toBe("security");
    expect(effectiveCategory({ category: null, kind: "digest", class: "x" })).toBe("digest");
    expect(effectiveCategory({ kind: "moderation", class: "x" })).toBe("community");
    expect(effectiveCategory({ kind: "triage", class: "x" })).toBe("workitem");
    expect(effectiveCategory({ kind: "alert", class: "quota-low" })).toBe("usage");
    expect(effectiveCategory({ kind: "alert", class: "login_failed" })).toBe("security");
    expect(effectiveCategory({ kind: "status", class: "heartbeat" })).toBe("presence");
    expect(effectiveCategory({ kind: "alert", class: "backup-failed" })).toBe("job");
    expect(effectiveCategory({ kind: "alert", class: "toast" })).toBe("local");
    expect(effectiveCategory({ kind: "alert", class: "down" })).toBe("health");
    expect(effectiveCategory({ kind: "notice", class: "message" })).toBe("job");
    expect(effectiveCategory({ category: "bogus", kind: "alert", class: "down" })).toBe("health");
  });
});
