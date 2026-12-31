import { z } from "zod";
import type { RouteDecision } from "./routing";
import { inQuietHours, localClock, quietEndsAt } from "./pushsettings";
import type { PushSettings } from "./pushsettings";

/**
 * Phase 8 settings: one saved record with a switch for every automatic behavior. Each section can be turned off on its own,
 * and every default is the cautious one (an off switch stays off until the owner turns it on).
 */
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const channelId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/);

const unackedSchema = z.object({ enabled: z.boolean(), max_tier: z.number().int().min(1).max(4), every_min: z.number().int().min(5).max(1440), times: z.number().int().min(1).max(10) }).strict();
const flapSchema = z.object({ enabled: z.boolean(), threshold: z.number().int().min(2).max(100), window_min: z.number().int().min(5).max(1440), summary_min: z.number().int().min(5).max(1440) }).strict();
const deadmanSchema = z.object({ enabled: z.boolean(), agents: z.boolean(), agent_tier: z.number().int().min(1).max(4), agent_grace_min: z.number().int().min(10).max(1440), delivery: z.boolean(), delivery_failures: z.number().int().min(1).max(50) }).strict();
const noiseSchema = z.object({ enabled: z.boolean(), dow: z.number().int().min(0).max(6), at: clock, min_events: z.number().int().min(5).max(1000) }).strict();
const ownerDigestSchema = z.object({ enabled: z.boolean(), at: clock, min_tier: z.number().int().min(1).max(5), max_items: z.number().int().min(1).max(100) }).strict();
const markReadSchema = z.object({ enabled: z.boolean(), imessage_note: z.boolean() }).strict();
const presenceSchema = z.object({ enabled: z.boolean(), active_s: z.number().int().min(60).max(3600) }).strict();
const canarySchema = z.object({ enabled: z.boolean(), at: clock, off: z.array(channelId).max(40) }).strict();
const repliesSchema = z.object({ enabled: z.boolean(), model: z.boolean().default(true), toast_click: z.boolean().default(true) }).strict();
const decisionsSchema = z.object({ imessage_only: z.boolean(), discord_dm: z.boolean(), escalate: z.boolean(), escalate_after_min: z.number().int().min(1).max(1440) }).strict();

export const automationSchema = z.object({
  unacked: unackedSchema,
  flap: flapSchema,
  deadman: deadmanSchema,
  noise: noiseSchema,
  owner_digest: ownerDigestSchema,
  mark_read: markReadSchema,
  presence: presenceSchema,
  canary: canarySchema,
  replies: repliesSchema,
  decisions: decisionsSchema,
}).strict();

export type Automation = z.infer<typeof automationSchema>;

export const DEFAULT_AUTOMATION: Automation = {
  // Off: a route with its own ladder or repeat is unaffected; this is the catch-all re-notify rule for everything else.
  unacked: { enabled: false, max_tier: 2, every_min: 60, times: 3 },
  flap: { enabled: true, threshold: 5, window_min: 60, summary_min: 60 },
  deadman: { enabled: true, agents: true, agent_tier: 3, agent_grace_min: 20, delivery: true, delivery_failures: 3 },
  noise: { enabled: true, dow: 1, at: "08:00", min_events: 15 },
  owner_digest: { enabled: true, at: "18:00", min_tier: 4, max_items: 40 },
  mark_read: { enabled: true, imessage_note: true },
  presence: { enabled: true, active_s: 300 },
  canary: { enabled: true, at: "10:00", off: [] },
  replies: { enabled: true, model: true, toast_click: true },
  // A question goes to Discord DM and Telegram first; an iMessage follows when nobody has answered after this many minutes.
  // With imessage_only on, a question goes to iMessage alone, and to Telegram only when that message cannot be sent.
  decisions: { imessage_only: false, discord_dm: true, escalate: true, escalate_after_min: 15 },
};

export const automationPatchSchema = z.object({
  unacked: unackedSchema.partial().optional(),
  flap: flapSchema.partial().optional(),
  deadman: deadmanSchema.partial().optional(),
  noise: noiseSchema.partial().optional(),
  owner_digest: ownerDigestSchema.partial().optional(),
  mark_read: markReadSchema.partial().optional(),
  presence: presenceSchema.partial().optional(),
  canary: canarySchema.partial().optional(),
  replies: repliesSchema.partial().optional(),
  decisions: decisionsSchema.partial().optional(),
}).strict().refine((patch) => Object.keys(patch).length > 0, { message: "empty_patch" });

export type AutomationPatch = z.infer<typeof automationPatchSchema>;

const SECTIONS = Object.keys(DEFAULT_AUTOMATION) as (keyof Automation)[];

/** The patch laid over the current settings, section by section, then validated as a whole. Undefined when the result is invalid. */
export function mergeAutomation(current: Automation, patch: AutomationPatch): Automation | undefined {
  const next: Record<string, unknown> = {};
  for (const section of SECTIONS) next[section] = { ...current[section], ...(patch[section] ?? {}) };
  const parsed = automationSchema.safeParse(next);
  return parsed.success ? parsed.data : undefined;
}

/** What the Hub saved, with any section that is missing or no longer valid replaced by its default. */
export function readAutomation(saved: string | undefined): Automation {
  if (saved === undefined) return DEFAULT_AUTOMATION;
  try {
    const raw: unknown = JSON.parse(saved);
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return DEFAULT_AUTOMATION;
    const record = raw as Record<string, unknown>;
    const next: Record<string, unknown> = {};
    for (const section of SECTIONS) {
      const candidate = { ...DEFAULT_AUTOMATION[section], ...(typeof record[section] === "object" && record[section] !== null ? (record[section] as object) : {}) };
      const check = automationSchema.shape[section].safeParse(candidate);
      next[section] = check.success ? check.data : DEFAULT_AUTOMATION[section];
    }
    return automationSchema.parse(next);
  } catch {
    return DEFAULT_AUTOMATION;
  }
}

/** How an unacknowledged event gets re-sent: a ladder of rungs, a plain repeat, or the global unacknowledged-reminder rule. */
export type ReminderPlan =
  | { kind: "ladder"; first_min: number; every_min: number; times: number }
  | { kind: "repeat"; first_min: number; every_min: number; times: number }
  | { kind: "unacked"; first_min: number; every_min: number; times: number };

/** The plan for a new event, or undefined when nothing re-sends it. A route's own ladder or repeat always wins over the global rule. */
export function reminderPlan(decision: Pick<RouteDecision, "hold" | "ladder" | "repeat">, tier: number, settings: Automation["unacked"]): ReminderPlan | undefined {
  if (decision.hold) return undefined;
  const first = decision.ladder?.[0];
  if (first !== undefined) return { kind: "ladder", first_min: first.after_min, every_min: decision.repeat?.every_min ?? 0, times: decision.repeat?.times ?? 0 };
  if (decision.repeat !== undefined) return { kind: "repeat", first_min: decision.repeat.every_min, every_min: decision.repeat.every_min, times: decision.repeat.times };
  if (settings.enabled && tier <= settings.max_tier) return { kind: "unacked", first_min: settings.every_min, every_min: settings.every_min, times: settings.times };
  return undefined;
}

/** One plain sentence about what happens if nobody acknowledges the event, for the simulator and the event view. */
export function describeReminders(plan: ReminderPlan | undefined, decision: Pick<RouteDecision, "ladder">): string[] {
  if (plan === undefined) return [];
  const lines: string[] = [];
  let at = 0;
  if (plan.kind === "ladder") {
    for (const rung of decision.ladder ?? []) {
      at += rung.after_min;
      const names = rung.steps.filter((step) => step.status === "send").map((step) => step.name);
      lines.push(`If unacknowledged after ${at} min: ${names.length ? names.join(", ") : "no channel can send"}`);
    }
    if (plan.times > 0) lines.push(`Then every ${plan.every_min} min, up to ${plan.times} more time${plan.times === 1 ? "" : "s"}`);
  } else {
    lines.push(`Every ${plan.every_min} min while unacknowledged, up to ${plan.times} time${plan.times === 1 ? "" : "s"}${plan.kind === "unacked" ? " (from the unacknowledged-reminder rule)" : ""}`);
  }
  return lines;
}

/** When a reminder that falls due in quiet hours may go out: the end of quiet hours, or now. Tier 1 and rules that ignore quiet hours never wait. */
export function reminderNotBefore(settings: PushSettings, tier: number, respectQuiet: boolean, now: Date): number {
  if (!respectQuiet || tier === 1 || !inQuietHours(settings, now)) return now.getTime();
  return quietEndsAt(settings, now) ?? now.getTime();
}

/** The next weekly slot (day of week 0-6 and a local time) strictly after `after`, as epoch milliseconds in the given time zone. */
export function nextWeeklyAt(tz: string, dow: number, at: string, after: Date): number {
  const [hour, minute] = at.split(":").map(Number) as [number, number];
  for (let day = 0; day <= 8; day++) {
    const probe = new Date(after.getTime() + day * 86400_000);
    const local = localClock(tz, probe);
    const probeDow = new Date(`${local.day}T12:00:00Z`).getUTCDay();
    if (probeDow !== dow) continue;
    const slot = probe.getTime() + ((hour * 60 + minute) * 60 - (local.minutes * 60 + local.seconds)) * 1000;
    if (slot > after.getTime()) return slot;
  }
  return after.getTime() + 7 * 86400_000;
}

/** The next daily slot (a local time) strictly after `after`. */
export function nextDailyAt(tz: string, at: string, after: Date): number {
  const [hour, minute] = at.split(":").map(Number) as [number, number];
  const local = localClock(tz, after);
  const wait = (hour * 60 + minute) * 60 - (local.minutes * 60 + local.seconds);
  return after.getTime() + (wait > 0 ? wait : wait + 86400) * 1000;
}
