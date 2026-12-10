import { describe, expect, it } from "vitest";
import { acknowledgeEvent, mergeOpenEvent } from "../src/ingest";
import { parseEvent } from "../src/schema";
import { input, now, storedEvent } from "./fixtures";

describe("ingest state transitions", () => {
  it("merges open events and creates a new event after acknowledgement", async () => {
    const existing = await storedEvent();
    const incoming = await parseEvent({ ...input, count: 3, first_seen: "2026-11-06T00:00:00Z", last_seen: "2026-11-07T12:05:00Z" }, "monitor", now);
    const merged = mergeOpenEvent(existing, incoming)!;
    expect(merged).toMatchObject({ id: existing.id, state: "open", count: 4, first_seen: "2026-11-06T00:00:00.000Z", last_seen: "2026-11-07T12:05:00.000Z" });
    const acked = acknowledgeEvent(merged, now);
    expect(acked).toMatchObject({ state: "acked", acked_at: now, count: 4 });
    expect(acknowledgeEvent(acked, "2026-11-08T00:00:00.000Z")).toBe(acked);
    expect(mergeOpenEvent(acked, incoming)).toBeUndefined();
    expect(existing).toMatchObject({ state: "open", count: 1 });
  });

  it("preserves the latest timestamp when an older duplicate arrives", async () => {
    const existing = await storedEvent();
    const incoming = await parseEvent({ ...input, first_seen: "2026-11-06T12:00:00Z", last_seen: "2026-11-06T12:00:00Z" }, "monitor", now);
    expect(mergeOpenEvent(existing, incoming)?.last_seen).toBe(now);
  });

  it("isolates source and fingerprint identity", async () => {
    const existing = await storedEvent();
    const incoming = await parseEvent(input, "other", now);
    expect(mergeOpenEvent(existing, incoming)).toBeUndefined();
    expect(mergeOpenEvent(existing, { ...incoming, source: existing.source })).toBeUndefined();
    expect(mergeOpenEvent(undefined, incoming)).toBeUndefined();
  });

  it("rejects unsafe aggregate counts", async () => {
    const existing = await storedEvent({ count: Number.MAX_SAFE_INTEGER });
    const incoming = { ...await parseEvent(input, "monitor", now), count: 1 };
    expect(() => mergeOpenEvent(existing, incoming)).toThrow("count_overflow");
  });
});
