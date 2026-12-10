import type { Automation } from "./automation";
import type { FlapOptions } from "./routing";
import { TIER_NAMES } from "./tier";

/** The source name Cresset uses for the events it raises about itself: flap summaries, watch alerts, canary failures, and the weekly report. */
export const INTERNAL_SOURCE = "cresset";

export type FlapSettings = { threshold: number; window_min: number; summary_min: number };

/** The settings that apply to one rule's events, or undefined when collapsing is off globally or for that rule. A rule's own values win over the global ones. */
export function flapSettingsFor(global: Automation["flap"], rule: FlapOptions | undefined): FlapSettings | undefined {
  if (!global.enabled || rule?.off === true) return undefined;
  return { threshold: rule?.threshold ?? global.threshold, window_min: rule?.window_min ?? global.window_min, summary_min: rule?.summary_min ?? global.summary_min };
}

/** A source that sends more than this many times the group threshold of alerts inside the window is collapsed as a whole, whatever their component or class. */
export const SOURCE_BURST_FACTOR = 4;

export function groupKey(source: string, component: string, klass: string): string {
  return `${source}|${component}|${klass}`;
}

/** "hour", "2 hours", "day", or "45 minutes": the span of a flap window in words. */
export function spanWords(minutes: number): string {
  if (minutes === 60) return "hour";
  if (minutes === 1440) return "day";
  if (minutes % 1440 === 0) return `${minutes / 1440} days`;
  if (minutes % 60 === 0) return `${minutes / 60} hours`;
  return `${minutes} minutes`;
}

/** The title of a summary notice: how many alerts, how severe, and over what span. */
export function flapTitle(source: string, count: number, worst: number, mildest: number, windowMin: number): string {
  const span = spanWords(windowMin);
  const name = TIER_NAMES[worst as 1 | 2 | 3 | 4 | 5];
  if (worst === mildest) return `${count} ${name} alert${count === 1 ? "" : "s"} from ${source} in the last ${span}`.slice(0, 120);
  return `${source} sent ${count} alerts in the last ${span}, worst ${name}`.slice(0, 120);
}

/** The body of a summary notice: the last title, how many were held back, and where the full list lives. */
export function flapDescription(lastTitle: string, suppressed: number, count: number, since: string): string {
  const held = suppressed === 0 ? "none have been held back since the last summary" : suppressed === 1 ? "1 has been held back instead of sent as a separate alert since the last summary" : `${suppressed} have been held back instead of sent as separate alerts since the last summary`;
  return `Last alert: ${lastTitle}. Cresset began collapsing these alerts ${since}, and ${held}. All ${count} events are stored and listed in the console.`.slice(0, 1000);
}
