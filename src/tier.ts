export const TIERS = [1, 2, 3, 4, 5] as const;
export type Tier = (typeof TIERS)[number];
export const TIER_NAMES = {
  1: "critical",
  2: "error",
  3: "warning",
  4: "info",
  5: "transactional",
} as const;

export const SEVERITY_ALIASES = { actionable: 3, informational: 4 } as const;
export type Severity = Tier | (typeof TIER_NAMES)[Tier] | keyof typeof SEVERITY_ALIASES;

export function normalizeSeverity(severity: Severity): Tier {
  if (typeof severity === "number") return severity;
  if (severity in SEVERITY_ALIASES) return SEVERITY_ALIASES[severity as keyof typeof SEVERITY_ALIASES];
  return TIERS.find((tier) => TIER_NAMES[tier] === severity)!;
}

/** Notices are reading material: they are always sent, and silently at tier 4 or 5. */
export function deliveryPlan(tier: Tier, interrupt: boolean, kind?: string): { send: boolean; silent: boolean } {
  return {
    send: tier !== 5 || kind === "notice",
    silent: tier >= 4 || (tier <= 2 && !interrupt),
  };
}
