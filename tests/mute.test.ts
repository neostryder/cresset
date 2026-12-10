import { describe, expect, it } from "vitest";
import { isMuted, readMutes, withMute } from "../src/mute";

const now = new Date("2026-11-09T12:00:00Z");

describe("source mutes", () => {
  it("drops expired and malformed entries when reading", () => {
    const saved = JSON.stringify({ watchdog: "2026-11-09T13:00:00.000Z", old: "2026-11-09T11:00:00.000Z", bad: 5 });
    expect(readMutes(saved, now)).toEqual({ watchdog: "2026-11-09T13:00:00.000Z" });
    expect(readMutes(undefined, now)).toEqual({});
    expect(readMutes("not json", now)).toEqual({});
    expect(readMutes("[1]", now)).toEqual({});
  });

  it("never mutes critical events", () => {
    const mutes = { watchdog: "2026-11-09T13:00:00.000Z" };
    expect(isMuted(mutes, "watchdog", 1)).toBe(false);
    expect(isMuted(mutes, "watchdog", 2)).toBe(true);
    expect(isMuted(mutes, "other", 3)).toBe(false);
  });

  it("sets a mute for the given hours and clears it at zero", () => {
    const set = withMute({}, "watchdog", 24, now);
    expect(set).toEqual({ watchdog: "2026-11-10T12:00:00.000Z" });
    expect(withMute(set, "watchdog", 0, now)).toEqual({});
  });
});
