import { describe, expect, it } from "vitest";
import { fingerprint } from "../src/crypto";
import { parseEvent } from "../src/schema";
import { input, now } from "./fixtures";

describe("event schema", () => {
  it("normalizes severity, defaults, times, and the source fingerprint", async () => {
    const event = await parseEvent(input, "monitor", now);
    expect(event).toMatchObject({ source: "monitor", tier: 2, kind: "alert", assessment: "unknown", count: 1, interrupt: true, first_seen: now, last_seen: now });
    expect(event.fingerprint).toBe(await fingerprint("monitor", "db-1", "postgres", "down"));
    expect(event).not.toHaveProperty("severity");
  });

  it.each([1, 2, 3, 4, 5])("defaults interrupt for numeric tier %i", async (severity) => {
    expect((await parseEvent({ ...input, severity }, "monitor", now)).interrupt).toBe(severity <= 2);
  });

  it("preserves explicit options and normalizes timezone offsets", async () => {
    const event = await parseEvent({ ...input, interrupt: false, count: 7, fingerprint: "custom", first_seen: "2026-11-07T04:00:00-07:00", last_seen: "2026-11-07T05:00:00-07:00", assessment: "real" }, "monitor", now);
    expect(event).toMatchObject({ interrupt: false, count: 7, fingerprint: "custom", first_seen: "2026-11-07T11:00:00.000Z", last_seen: now, assessment: "real" });
  });

  it("defaults each absent timestamp to now", async () => {
    expect(await parseEvent({ ...input, first_seen: "2026-11-06T12:00:00.000Z" }, "monitor", now)).toMatchObject({ first_seen: "2026-11-06T12:00:00.000Z", last_seen: now });
  });

  it.each([
    ["2026-11-07T12:05:00Z", "2026-11-07T12:05:00.000Z"],
    ["2026-11-07T12:05:00.001Z", now],
    ["2099-01-01T00:00:00Z", now],
  ])("clamps future timestamps beyond five minutes for %s", async (timestamp, expected) => {
    expect(await parseEvent({ ...input, first_seen: timestamp, last_seen: timestamp }, "monitor", now)).toMatchObject({ first_seen: expected, last_seen: expected });
  });

  it("checks timestamp ordering after clamping", async () => {
    expect(await parseEvent({ ...input, first_seen: "2099-01-01T00:00:00Z" }, "monitor", now)).toMatchObject({ first_seen: now, last_seen: now });
    expect(await parseEvent({ ...input, last_seen: "2099-01-01T00:00:00Z" }, "monitor", now)).toMatchObject({ first_seen: now, last_seen: now });
    await expect(parseEvent({ ...input, first_seen: "2026-11-07T12:01:00Z", last_seen: "2099-01-01T00:00:00Z" }, "monitor", now)).rejects.toThrow();
  });

  it.each([
    { severity: 0 }, { severity: 6 }, { severity: 1.5 }, { severity: "fatal" },
    { source: "spoof" }, { count: 0 }, { count: -1 }, { count: 1.5 }, { kind: "command" },
    { title: "a".repeat(121) }, { description: "a".repeat(1001) },
    { next_step: "a".repeat(501) }, { evidence_tail: "a".repeat(2001) },
    { first_seen: "yesterday" }, { last_seen: "2026-11-06T00:00:00Z", first_seen: now },
    { class: "two words" }, { owner: "" }, { host: "\u0000" },
  ])("rejects invalid input %j", async (patch) => {
    await expect(parseEvent({ ...input, ...patch }, "monitor", now)).rejects.toThrow();
  });
});
