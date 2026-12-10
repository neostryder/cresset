import { describe, expect, it } from "vitest";
import { deliveryPlan, normalizeSeverity, TIER_NAMES, TIERS } from "../src/tier";

describe("tiers", () => {
  it.each(TIERS)("normalizes tier %i and its name", (tier) => {
    expect(normalizeSeverity(tier)).toBe(tier);
    expect(normalizeSeverity(TIER_NAMES[tier])).toBe(tier);
  });

  it.each([
    [1, true, true, false], [1, false, true, true],
    [2, true, true, false], [2, false, true, true],
    [3, true, true, false], [3, false, true, false],
    [4, true, true, true], [4, false, true, true],
    [5, true, false, true], [5, false, false, true],
  ] as const)("plans tier %i with interrupt %s", (tier, interrupt, send, silent) => {
    expect(deliveryPlan(tier, interrupt)).toEqual({ send, silent });
  });

  it.each([
    [3, true, true, false], [3, false, true, false],
    [4, true, true, true], [4, false, true, true],
    [5, true, true, true], [5, false, true, true],
  ] as const)("sends a notice at tier %i with interrupt %s, silently from tier 4", (tier, interrupt, send, silent) => {
    expect(deliveryPlan(tier, interrupt, "notice")).toEqual({ send, silent });
  });
});
