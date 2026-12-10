import type { Change } from "./proposals";
import { TIER_NAMES } from "./tier";

export const NOISE_DAYS = 7;
/** A source is only proposed for demotion when fewer than this share of its low-tier alerts were ever acknowledged. */
export const IGNORE_BELOW = 0.2;
/** A source that nobody acknowledged at all, with this many times the minimum, is proposed for log-only instead of the digest. */
export const LOG_ONLY_MULTIPLE = 3;
/** At most this many proposals go out in one report, so the queue never floods. */
export const MAX_REPORT_PROPOSALS = 5;
export const REPORT_SOURCES = 10;

/** One source's week, straight from the events table. "Low" means tier 3 and below in urgency: warnings, information, and transactional alerts. */
export type SourceStats = {
  source: string;
  events: number;
  occurrences: number;
  acked: number;
  ignored: number;
  held: number;
  worst: number;
  low_acked: number;
  low_ignored: number;
};

export type FlapLine = { group: string; summaries: number; title: string };
export type MutedLine = { source: string; until: string };

export type Planned = { source: string; route: "digest" | "log-only"; label: string; rationale: string; changes: Change[] };

export type NoiseReport = {
  since: string;
  until: string;
  events: number;
  sources: (SourceStats & { ack_rate: number | null })[];
  flaps: FlapLine[];
  muted: MutedLine[];
  proposals: { source: string; route: string; label: string; rationale: string }[];
  held_total: number;
};

/** The share of alerts that someone acknowledged, or null when there was nothing to acknowledge. */
export function ackRate(acked: number, ignored: number): number | null {
  const total = acked + ignored;
  return total === 0 ? null : acked / total;
}

export function percent(rate: number | null): string {
  return rate === null ? "n/a" : `${Math.round(rate * 100)}%`;
}

/** A rule id built from a source name: lowercase letters, digits, and dashes only. */
export function noiseRuleId(source: string): string {
  return `noise-${source.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`.slice(0, 40).replace(/-+$/g, "");
}

/**
 * The demotions worth proposing: sources whose low-tier alerts were mostly never acknowledged, busiest first. Tier 1 and 2 are never touched,
 * muted sources and sources that already have a noise rule are skipped, and nothing is proposed twice while one is still pending.
 */
export function planProposals(stats: SourceStats[], minEvents: number, skip: { rules: Set<string>; muted: Set<string>; pendingLabels: Set<string> }): Planned[] {
  const out: Planned[] = [];
  const ranked = [...stats].sort((a, b) => b.low_ignored - a.low_ignored || a.source.localeCompare(b.source));
  for (const row of ranked) {
    if (out.length >= MAX_REPORT_PROPOSALS) break;
    if (row.low_ignored < minEvents || skip.muted.has(row.source)) continue;
    const rate = ackRate(row.low_acked, row.low_ignored);
    if (rate === null || rate >= IGNORE_BELOW) continue;
    const id = noiseRuleId(row.source);
    if (skip.rules.has(id)) continue;
    const route = row.low_acked === 0 && row.low_ignored >= minEvents * LOG_ONLY_MULTIPLE ? "log-only" : "digest";
    const label = (route === "log-only" ? `Store ${row.source}'s low alerts without notifying` : `Send ${row.source}'s low alerts to the weekly digest`).slice(0, 80);
    // A proposal queued under an older wording still names the source, so match on that and the same source is never queued twice.
    if ([...skip.pendingLabels].some((pending) => pending.includes(`${row.source}'s low alerts`))) continue;
    const effect = route === "log-only" ? "those alerts would still be stored and listed in the console, but none would notify" : "those alerts would wait for the weekly digest instead of notifying";
    const rationale = `${row.source} sent ${row.low_ignored + row.low_acked} warning-or-lower alerts this week, and ${row.low_acked} ${row.low_acked === 1 ? "was" : "were"} acknowledged (${percent(rate)}). With this change, ${effect}. Critical and error alerts from ${row.source} are not affected.`.slice(0, 1000);
    out.push({
      source: row.source, route, label, rationale,
      changes: [{ op: "upsert_rule", rule: { id, name: `Noise: ${row.source}`.slice(0, 80), enabled: true, match: { source: row.source, tier_min: 3 }, route, options: { mute: "respect", quiet: "respect" } } }],
    });
  }
  return out;
}

export function reportTitle(events: number, sources: number): string {
  return `Weekly noise report: ${events} event${events === 1 ? "" : "s"} from ${sources} source${sources === 1 ? "" : "s"}`.slice(0, 120);}

/** The body the owner reads in Telegram: the busiest sources, how often each was acknowledged, what was held back or muted, and what waits for approval. */
export function reportBody(report: NoiseReport): string {
  const lines = report.sources.slice(0, 5).map((row) => `${row.source}: ${row.events} events, ${percent(row.ack_rate)} acknowledged${row.held > 0 ? `, ${row.held} folded into summaries` : ""}, most severe ${TIER_NAMES[row.worst as 1 | 2 | 3 | 4 | 5]}`);
  const labels = report.proposals.map((proposal) => proposal.label).join("; ");
  const tail = [
    report.flaps.length === 0 ? undefined : `Collapsed into summaries: ${report.flaps.slice(0, 3).map((flap) => `${flap.group} (${flap.summaries} summaries)`).join(", ")}.`,
    report.muted.length === 0 ? undefined : `Currently muted: ${report.muted.map((mute) => mute.source).join(", ")}.`,
    report.proposals.length === 0 ? "No changes proposed this week." : report.proposals.length === 1 ? `A proposed change needs your approval in the console: ${labels}.` : `${report.proposals.length} proposed changes need your approval in the console: ${labels}.`,
  ].filter((line): line is string => line !== undefined);
  return [...lines, ...tail].join("\n").slice(0, 1000);
}
