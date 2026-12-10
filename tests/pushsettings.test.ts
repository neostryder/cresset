import { describe, expect, it } from "vitest";
import { DEFAULT_PUSH_SETTINGS, humanSpan, inQuietHours, localDay, nextNudgeAt, nudgeDue, readPushSettings, shouldPush } from "../src/pushsettings";

const quiet = { ...DEFAULT_PUSH_SETTINGS, quiet: true, quiet_from: "22:00", quiet_to: "07:00", tz: "America/Phoenix" };
const at = (iso: string) => new Date(iso);

describe("quiet hours", () => {
  it("covers a window that crosses midnight, in the saved time zone", () => {
    expect(inQuietHours(quiet, at("2026-11-09T06:00:00Z"))).toBe(true);
    expect(inQuietHours(quiet, at("2026-11-09T13:59:00Z"))).toBe(true);
    expect(inQuietHours(quiet, at("2026-11-09T14:00:00Z"))).toBe(false);
    expect(inQuietHours(quiet, at("2026-11-09T04:59:00Z"))).toBe(false);
    expect(inQuietHours(quiet, at("2026-11-09T05:00:00Z"))).toBe(true);
  });

  it("covers a same-day window and treats equal times as off", () => {
    const day = { ...quiet, quiet_from: "13:00", quiet_to: "15:30" };
    expect(inQuietHours(day, at("2026-11-09T20:00:00Z"))).toBe(true);
    expect(inQuietHours(day, at("2026-11-09T22:30:00Z"))).toBe(false);
    expect(inQuietHours({ ...quiet, quiet_from: "08:00", quiet_to: "08:00" }, at("2026-11-09T15:00:00Z"))).toBe(false);
    expect(inQuietHours({ ...quiet, quiet: false }, at("2026-11-09T06:00:00Z"))).toBe(false);
  });
});

describe("what sends an alert", () => {
  const night = at("2026-11-09T08:00:00Z");
  const noon = at("2026-11-09T19:00:00Z");

  it("sends critical and high events and decisions by default", () => {
    expect(shouldPush(DEFAULT_PUSH_SETTINGS, "event", 1, noon)).toBe(true);
    expect(shouldPush(DEFAULT_PUSH_SETTINGS, "event", 2, noon)).toBe(true);
    expect(shouldPush(DEFAULT_PUSH_SETTINGS, "event", 3, noon)).toBe(false);
    expect(shouldPush(DEFAULT_PUSH_SETTINGS, "decision", 1, noon)).toBe(true);
  });

  it("limits events to critical and can silence decisions", () => {
    expect(shouldPush({ ...DEFAULT_PUSH_SETTINGS, max_tier: 1 }, "event", 2, noon)).toBe(false);
    expect(shouldPush({ ...DEFAULT_PUSH_SETTINGS, decisions: false }, "decision", 1, noon)).toBe(false);
  });

  it("lets only critical events through during quiet hours", () => {
    expect(shouldPush(quiet, "event", 1, night)).toBe(true);
    expect(shouldPush(quiet, "event", 2, night)).toBe(false);
    expect(shouldPush(quiet, "decision", 1, night)).toBe(false);
    expect(shouldPush(quiet, "decision", 1, noon)).toBe(true);
  });

  it("falls back to the defaults for anything it cannot read", () => {
    expect(readPushSettings(undefined)).toEqual(DEFAULT_PUSH_SETTINGS);
    expect(readPushSettings("not json")).toEqual(DEFAULT_PUSH_SETTINGS);
    expect(readPushSettings(JSON.stringify({ ...quiet, tz: "Nope/Zone" }))).toEqual(DEFAULT_PUSH_SETTINGS);
    expect(readPushSettings(JSON.stringify(quiet))).toEqual(quiet);
  });
});

describe("the daily nudge", () => {
  const on = { ...DEFAULT_PUSH_SETTINGS, nudge: true, nudge_at: "09:00", tz: "America/Phoenix" };

  it("is due once the time has passed on a day without a nudge, and never when off", () => {
    expect(nudgeDue(on, at("2026-11-09T15:59:00Z"), undefined)).toBe(false);
    expect(nudgeDue(on, at("2026-11-09T16:00:00Z"), undefined)).toBe(true);
    expect(nudgeDue(on, at("2026-11-09T20:00:00Z"), "2026-11-09")).toBe(false);
    expect(nudgeDue(on, at("2026-11-10T20:00:00Z"), "2026-11-09")).toBe(true);
    expect(nudgeDue({ ...on, nudge: false }, at("2026-11-09T20:00:00Z"), undefined)).toBe(false);
  });

  it("names the local day in the saved time zone", () => {
    expect(localDay(on, at("2026-11-10T05:00:00Z"))).toBe("2026-11-09");
    expect(localDay(on, at("2026-11-10T07:00:00Z"))).toBe("2026-11-10");
  });

  it("schedules the next nudge for today, tomorrow, or never", () => {
    expect(nextNudgeAt(on, at("2026-11-09T14:00:00Z"), undefined)).toBe(at("2026-11-09T16:00:00Z").getTime());
    expect(nextNudgeAt(on, at("2026-11-09T20:00:00Z"), "2026-11-09")).toBe(at("2026-11-10T16:00:00Z").getTime());
    expect(nextNudgeAt(on, at("2026-11-09T20:00:00Z"), undefined)).toBe(at("2026-11-09T20:00:00Z").getTime());
    expect(nextNudgeAt({ ...on, nudge: false }, at("2026-11-09T14:00:00Z"), undefined)).toBeUndefined();
  });

  it("sends a nudge only when the setting is on, even in quiet hours", () => {
    expect(shouldPush(on, "nudge", 1, at("2026-11-09T08:00:00Z"))).toBe(true);
    expect(shouldPush({ ...on, quiet: true }, "nudge", 1, at("2026-11-09T08:00:00Z"))).toBe(true);
    expect(shouldPush(DEFAULT_PUSH_SETTINGS, "nudge", 1)).toBe(false);
  });

  it("fills the new fields for settings saved before they existed", () => {
    const old = JSON.stringify({ max_tier: 1, decisions: true, quiet: false, quiet_from: "22:00", quiet_to: "07:00", tz: "America/Denver" });
    expect(readPushSettings(old)).toMatchObject({ max_tier: 1, nudge: false, nudge_at: "09:00", tz: "America/Denver" });
  });

  it("writes a short span", () => {
    expect(humanSpan(30_000)).toBe("1 min");
    expect(humanSpan(5 * 60_000)).toBe("5 min");
    expect(humanSpan(3 * 3600_000)).toBe("3 h");
    expect(humanSpan(72 * 3600_000)).toBe("3 d");
  });
});
