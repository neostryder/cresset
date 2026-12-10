import { describe, expect, it } from "vitest";
import { DEFAULT_PUSH_SETTINGS, shouldPush } from "../src/pushsettings";
import type { PushSettings } from "../src/pushsettings";
import { channelAvailable, decide, legacyRouting, seedConfig } from "../src/routing";
import type { RoutableEvent } from "../src/routing";
import { routeEvent } from "../src/route";
import type { Routing } from "../src/route";
import { isMuted } from "../src/mute";
import { TIERS } from "../src/tier";
import type { Tier } from "../src/tier";
import { EVENT_KINDS, EVENT_SCOPES } from "../src/types";
import type { EventKind, EventScope } from "../src/types";

/** A frozen copy of the hard-coded routing that shipped before the engine (commit 030bffe). It is the oracle: the engine must match it for every input. */
function legacyRouteEvent(event: { scope: EventScope; kind: EventKind; tier: Tier; body: string | null }, adapter: boolean): Routing {
  if (event.kind === "digest") return { telegram: false, discord: [], digest: true };
  if (event.scope === "owner") return { telegram: true, discord: [], digest: false };
  if (event.tier === 5) return { telegram: false, discord: [], digest: false };
  const urgent = event.tier <= 3;
  const critical = event.tier === 1;
  if (!adapter) return { telegram: event.scope === "admins" ? urgent : critical, discord: [], digest: false };
  if (event.scope === "community") return { telegram: critical, discord: ["community"], digest: false };
  return { telegram: critical, discord: urgent ? (event.body === null ? ["admins"] : ["admins", "admins-chatter"]) : ["admins-chatter"], digest: false };
}

const cases = EVENT_SCOPES.flatMap((scope) => EVENT_KINDS.flatMap((kind) => TIERS.flatMap((tier) => [null, "report"].flatMap((body) => [true, false].map((adapter) => ({ scope, kind, tier, body, adapter }))))));

const routable = (event: { scope: EventScope; kind: EventKind; tier: Tier; body: string | null }): RoutableEvent => ({
  source: "any", host: "h", component: "c", class: "k", project: null, category: "health", has_body: event.body !== null, scope: event.scope, kind: event.kind, tier: event.tier,
});

const noon = new Date("2026-11-07T12:00:00.000Z");
const asleep = new Date("2026-11-07T08:00:00.000Z");
const settingsVariants: { name: string; settings: PushSettings; now: Date }[] = [
  { name: "defaults", settings: DEFAULT_PUSH_SETTINGS, now: noon },
  { name: "critical only", settings: { ...DEFAULT_PUSH_SETTINGS, max_tier: 1 }, now: noon },
  { name: "quiet hours at night", settings: { ...DEFAULT_PUSH_SETTINGS, quiet: true }, now: asleep },
  { name: "quiet hours by day", settings: { ...DEFAULT_PUSH_SETTINGS, quiet: true }, now: noon },
];

describe("routing engine parity with the hard-coded routing", () => {
  it("covers the full matrix", () => {
    expect(cases).toHaveLength(360);
  });

  it("routeEvent gives the same answer as the frozen original for every input", () => {
    for (const test of cases) {
      const event = { scope: test.scope, kind: test.kind, tier: test.tier, body: test.body };
      expect(routeEvent(event, test.adapter), JSON.stringify(test)).toEqual(legacyRouteEvent(event, test.adapter));
    }
  });

  it("the seed rules give the same Telegram, Discord and digest answer as the original", () => {
    const config = seedConfig(DEFAULT_PUSH_SETTINGS);
    for (const test of cases) {
      const event = { scope: test.scope, kind: test.kind, tier: test.tier, body: test.body };
      const decision = decide(config, routable(event), { now: noon, mutes: {}, discordReady: test.adapter });
      expect(legacyRouting(decision), JSON.stringify(test)).toEqual(legacyRouteEvent(event, test.adapter));
    }
  });

  it("the seed rules push exactly when the original did", () => {
    for (const variant of settingsVariants) {
      const config = seedConfig(variant.settings);
      for (const test of cases) {
        const event = { scope: test.scope, kind: test.kind, tier: test.tier, body: test.body };
        const decision = decide(config, routable(event), { now: variant.now, mutes: {}, discordReady: test.adapter });
        const pushed = decision.steps.some((step) => step.kind === "push" && step.status === "send");
        const before = test.tier <= 2 && shouldPush(variant.settings, "event", test.tier, variant.now);
        expect(pushed, `${variant.name} ${JSON.stringify(test)}`).toBe(before);
      }
    }
  });

  it("a muted source delivers nothing except at tier 1, as before", () => {
    const config = seedConfig(DEFAULT_PUSH_SETTINGS);
    const mutes = { any: "2026-11-08T12:00:00.000Z" };
    for (const test of cases) {
      const event = { scope: test.scope, kind: test.kind, tier: test.tier, body: test.body };
      const decision = decide(config, routable(event), { now: noon, mutes, discordReady: test.adapter });
      const unmuted = decide(config, routable(event), { now: noon, mutes: {}, discordReady: test.adapter });
      const muted = isMuted(mutes, "any", test.tier);
      expect(decision.muted, JSON.stringify(test)).toBe(muted);
      const sent = decision.steps.filter((step) => step.status === "send");
      expect(sent.length > 0, JSON.stringify(test)).toBe(!muted && unmuted.steps.some((step) => step.status === "send"));
      expect(legacyRouting(decision), JSON.stringify(test)).toEqual(legacyRouting(unmuted));
    }
  });

  it("treats the Discord channels as unavailable without an adapter and everything else as available", () => {
    const config = seedConfig(DEFAULT_PUSH_SETTINGS);
    for (const channel of config.channels) {
      expect(channelAvailable(channel, { discordReady: false })).toBe(channel.kind !== "discord");
      expect(channelAvailable(channel, { discordReady: true })).toBe(true);
    }
  });
});
