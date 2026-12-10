import { z } from "zod";

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

const zone = z.string().max(64).refine((value) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
});

export const pushSettingsSchema = z.object({
  max_tier: z.union([z.literal(1), z.literal(2)]),
  decisions: z.boolean(),
  quiet: z.boolean(),
  quiet_from: clock,
  quiet_to: clock,
  nudge: z.boolean().default(false),
  nudge_at: clock.default("09:00"),
  tz: zone,
}).strict();

export type PushSettings = z.infer<typeof pushSettingsSchema>;

export const DEFAULT_PUSH_SETTINGS: PushSettings = { max_tier: 2, decisions: true, quiet: false, quiet_from: "22:00", quiet_to: "07:00", nudge: false, nudge_at: "09:00", tz: "UTC" };

export function readPushSettings(saved: string | undefined, timeZone?: string): PushSettings {
  const defaults = timeZone !== undefined && zone.safeParse(timeZone).success ? { ...DEFAULT_PUSH_SETTINGS, tz: timeZone } : DEFAULT_PUSH_SETTINGS;
  if (saved === undefined) return defaults;
  try {
    const parsed = pushSettingsSchema.safeParse(JSON.parse(saved));
    return parsed.success ? parsed.data : defaults;
  } catch {
    return defaults;
  }
}

const minutes = (value: string): number => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));

export function localClock(tz: string, now: Date): { day: string; minutes: number; seconds: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23" }).formatToParts(now);
  const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? "0";
  return { day: `${get("year")}-${get("month")}-${get("day")}`, minutes: Number(get("hour")) * 60 + Number(get("minute")), seconds: Number(get("second")) };
}

/** The local calendar day of an instant, as YYYY-MM-DD in the saved time zone. */
export const localDay = (settings: PushSettings, now: Date): string => localClock(settings.tz, now).day;

/** True once the daily reminder time has passed on a day that has not had its reminder. */
export function nudgeDue(settings: PushSettings, now: Date, lastDay: string | undefined): boolean {
  if (!settings.nudge) return false;
  const local = localClock(settings.tz, now);
  return local.day !== lastDay && local.minutes >= minutes(settings.nudge_at);
}

/** Epoch milliseconds of the next daily reminder, or undefined when reminders are off. */
export function nextNudgeAt(settings: PushSettings, now: Date, lastDay: string | undefined): number | undefined {
  if (!settings.nudge) return undefined;
  if (nudgeDue(settings, now, lastDay)) return now.getTime();
  const local = localClock(settings.tz, now);
  let wait = minutes(settings.nudge_at) * 60 - (local.minutes * 60 + local.seconds);
  if (local.day === lastDay) wait += 86400;
  return now.getTime() + wait * 1000;
}

/** A short span such as "5 min", "3 h", or "2 d". */
export function humanSpan(ms: number): string {
  const mins = Math.max(1, Math.round(Math.abs(ms) / 60000));
  if (mins < 60) return `${mins} min`;
  const hours = Math.round(mins / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`;
}

export function inQuietHours(settings: PushSettings, now: Date): boolean {
  if (!settings.quiet) return false;
  const at = localClock(settings.tz, now).minutes;
  const from = minutes(settings.quiet_from);
  const to = minutes(settings.quiet_to);
  if (from === to) return false;
  return from < to ? at >= from && at < to : at >= from || at < to;
}

/** The instant quiet hours next end (the next quiet_to on the clock), or undefined when quiet hours are off or the window is empty. Only meaningful while `inQuietHours` is true. */
export function quietEndsAt(settings: PushSettings, now: Date): number | undefined {
  if (!settings.quiet) return undefined;
  const from = minutes(settings.quiet_from);
  const to = minutes(settings.quiet_to);
  if (from === to) return undefined;
  const local = localClock(settings.tz, now);
  let wait = to * 60 - (local.minutes * 60 + local.seconds);
  if (wait <= 0) wait += 86400;
  return now.getTime() + wait * 1000;
}

/** Quiet hours let only critical events through. */
export function shouldPush(settings: PushSettings, kind: "event" | "decision" | "nudge", tier: number, now: Date = new Date()): boolean {
  if (kind === "nudge") return settings.nudge;
  const quiet = inQuietHours(settings, now);
  if (kind === "event") return tier <= settings.max_tier && (!quiet || tier === 1);
  return settings.decisions && !quiet;
}
