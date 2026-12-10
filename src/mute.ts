/** Source mutes: a muted source keeps logging events but stops notifying for tier 2 and below. */

export type Mutes = Record<string, string>;

/** Longest mute, in hours. */
export const MAX_MUTE_HOURS = 168;

export function readMutes(saved: string | undefined, now: Date): Mutes {
  if (saved === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(saved);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: Mutes = {};
    for (const [source, until] of Object.entries(parsed)) {
      if (typeof until === "string" && Date.parse(until) > now.getTime()) out[source] = until;
    }
    return out;
  } catch {
    return {};
  }
}

/** Critical events (tier 1) are never muted. */
export function isMuted(mutes: Mutes, source: string, tier: number): boolean {
  return tier > 1 && Object.hasOwn(mutes, source);
}

/** Sets or clears one mute; zero hours clears it. */
export function withMute(mutes: Mutes, source: string, hours: number, now: Date): Mutes {
  const next = { ...mutes };
  if (hours <= 0) delete next[source];
  else next[source] = new Date(now.getTime() + hours * 3600_000).toISOString();
  return next;
}
