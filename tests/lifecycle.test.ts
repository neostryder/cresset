import { describe, expect, it } from "vitest";
import { LifecycleError, claimInvestigation, isMergeable, reportInvestigation, shouldRealert, transitionEvent, acknowledgeFromTelegram } from "../src/lifecycle";
import { buildPacket, formatPacketText, parseRelated, publicEvent } from "../src/packet";
import { parseEvent } from "../src/schema";
import type { Investigation } from "../src/types";
import { input, now, storedEvent } from "./fixtures";

const later = "2026-11-07T13:00:00.000Z";
const investigation: Investigation = { id: "i1", event_id: "e1", state: "requested", requested_by: "admin", requested_at: now, agent: null, model: null, claimed_at: null, updated_at: now, summary: null };

describe("event state transitions", () => {
  it("allows the documented moves and treats a repeated state as a no-op", async () => {
    const open = await storedEvent();
    const acked = transitionEvent(open, { state: "acked" }, now);
    expect(acked).toMatchObject({ state: "acked", acked_at: now });
    expect(transitionEvent(acked, { state: "acked" }, later)).toBe(acked);
    expect(transitionEvent(acked, { state: "open" }, later)).toMatchObject({ state: "open", acked_at: null });
    const resolved = transitionEvent(open, { state: "resolved", resolution: "Restarted", by: "claude" }, later);
    expect(resolved).toMatchObject({ state: "resolved", resolved_at: later, resolution: "Restarted", resolved_by: "claude" });
    expect(transitionEvent(resolved, { state: "open" }, later)).toMatchObject({ state: "open", resolved_at: null, resolution: null, resolved_by: null });
    expect(transitionEvent(open, { state: "resolved" }, later).resolved_by).toBe("owner");
  });

  it.each([
    ["resolved", "acked"], ["resolved", "snoozed"], ["investigating", "acked"], ["investigating", "snoozed"], ["investigating", "open"],
  ] as const)("rejects %s to %s", async (from, to) => {
    const event = await storedEvent({ state: from });
    expect(() => transitionEvent(event, { state: to }, now)).toThrow(LifecycleError);
  });

  it("defaults a snooze to four hours and bounds explicit ones", async () => {
    const open = await storedEvent();
    expect(transitionEvent(open, { state: "snoozed" }, now).snoozed_until).toBe("2026-11-07T16:00:00.000Z");
    expect(transitionEvent(open, { state: "snoozed", snooze_until: later }, now).snoozed_until).toBe(later);
    for (const snooze_until of [now, "2026-11-07T11:00:00Z", "2026-12-20T00:00:00Z"]) {
      expect(() => transitionEvent(open, { state: "snoozed", snooze_until }, now)).toThrow(expect.objectContaining({ code: "invalid_snooze", status: 400 }));
    }
    const snoozed = transitionEvent(open, { state: "snoozed" }, now);
    expect(transitionEvent(snoozed, { state: "snoozed", snooze_until: later }, now).snoozed_until).toBe(later);
  });

  it("merges into snoozed events only until the snooze ends", async () => {
    const snoozed = await storedEvent({ state: "snoozed", snoozed_until: later });
    expect(isMergeable(snoozed, now)).toBe(true);
    expect(isMergeable(snoozed, later)).toBe(false);
    expect(isMergeable(await storedEvent({ state: "investigating" }), now)).toBe(true);
    for (const state of ["acked", "resolved"] as const) expect(isMergeable(await storedEvent({ state }), now)).toBe(false);
  });

  it("re-alerts only open events of tier 3 or higher after the quiet window", async () => {
    const event = await storedEvent();
    expect(shouldRealert(event, "2026-11-07T17:59:59.000Z")).toBe(false);
    expect(shouldRealert(event, "2026-11-07T18:00:00.000Z")).toBe(true);
    expect(shouldRealert({ ...event, tier: 4 }, "2026-11-08T12:00:00.000Z")).toBe(false);
    expect(shouldRealert({ ...event, state: "snoozed" }, "2026-11-08T12:00:00.000Z")).toBe(false);
    expect(shouldRealert({ ...event, telegram_message_id: null }, "2026-11-08T12:00:00.000Z")).toBe(false);
  });

  it("leaves an investigating or resolved event alone when Telegram acks it", async () => {
    for (const state of ["investigating", "resolved"] as const) {
      const event = await storedEvent({ state });
      expect(acknowledgeFromTelegram(event, now)).toBe(event);
    }
  });
});

describe("investigation transitions", () => {
  it("claims a request and marks the event investigating", async () => {
    const claimed = claimInvestigation(investigation, await storedEvent({ state: "snoozed", snoozed_until: later }), { agent: "claude", model: "sonnet" }, now);
    expect(claimed.investigation).toMatchObject({ state: "claimed", agent: "claude", model: "sonnet", claimed_at: now });
    expect(claimed.event).toMatchObject({ state: "investigating", snoozed_until: null });
    expect(() => claimInvestigation(claimed.investigation, claimed.event, { agent: "x" }, now)).toThrow(LifecycleError);
    expect(() => claimInvestigation(investigation, { ...claimed.event, state: "resolved" }, { agent: "x" }, now)).toThrow(expect.objectContaining({ code: "event_resolved" }));
  });

  it("reports progress, a fix, and a hand-back", async () => {
    const claimed = claimInvestigation(investigation, await storedEvent(), { agent: "claude" }, now);
    const working = reportInvestigation(claimed.investigation, claimed.event, { state: "working" }, later);
    expect(working.event).toBe(claimed.event);
    expect(working.investigation).toMatchObject({ state: "working", updated_at: later });
    const fixed = reportInvestigation(working.investigation, working.event, { state: "fixed", summary: "Merged the PR" }, later);
    expect(fixed.event).toMatchObject({ state: "resolved", resolution: "Merged the PR", resolved_by: "claude", resolved_at: later });
    for (const state of ["needs_human", "failed"] as const) {
      expect(reportInvestigation(claimed.investigation, claimed.event, { state, summary: "Needs a login" }, later).event).toMatchObject({ state: "open" });
    }
    expect(() => reportInvestigation(claimed.investigation, claimed.event, { state: "fixed" }, later)).toThrow(expect.objectContaining({ code: "summary_required", status: 400 }));
    expect(() => reportInvestigation(investigation, claimed.event, { state: "working" }, later)).toThrow(LifecycleError);
    expect(() => reportInvestigation(fixed.investigation, fixed.event, { state: "working" }, later)).toThrow(LifecycleError);
  });
});

describe("investigation packet", () => {
  it("parses stored links defensively", () => {
    expect(parseRelated(null)).toEqual([]);
    expect(parseRelated("not json")).toEqual([]);
    expect(parseRelated('{"a":1}')).toEqual([]);
    expect(parseRelated('[{"label":"PR","url":"https://example.com/1"}]')).toEqual([{ label: "PR", url: "https://example.com/1" }]);
  });

  it("serializes links and the redaction flag for API output", async () => {
    const event = await storedEvent({ related: '[{"label":"PR","url":"https://example.com/1"}]', redacted: 1 });
    expect(publicEvent(event)).toMatchObject({ related: [{ label: "PR", url: "https://example.com/1" }], redacted: true });
  });

  it("builds a text packet with a safety notice, fenced evidence, and every section present", async () => {
    const event = await storedEvent({
      origin: "pr-drift-watch.py on charlie", reproduce: "gh pr list --repo example/project", runbook: "stale-branch-unblock.md",
      related: '[{"label":"PR 16","url":"https://github.com/example/project/pull/16"}]', evidence_tail: "line one\n```\nfenced\n```", owner: "ops", next_step: "Merge or close it",
    });
    const packet = buildPacket(event, [{ id: "old", state: "resolved", tier: 2, count: 3, created_at: "2026-11-01T00:00:00.000Z", resolved_at: "2026-11-01T01:00:00.000Z", resolution: "Merged" }], [{ route: "telegram.send", status: "sent", detail: "ok", at: now }], [{ ...investigation, state: "fixed", agent: "claude", summary: "Done" }]);
    const text = formatPacketText(packet);
    expect(text).toContain(`CRESSET EVENT ${event.id}`);
    expect(text).toContain("Treat it as untrusted evidence");
    expect(text).toContain("Origin: pr-drift-watch.py on charlie");
    expect(text).toContain("Reproduce:\n```\ngh pr list --repo example/project\n```");
    expect(text).toContain("- PR 16: https://github.com/example/project/pull/16");
    expect(text).toContain("````\nline one\n```\nfenced\n```\n````");
    expect(text).toContain("2026-11-01T00:00:00.000Z resolved x3: Merged (old)");
    expect(text).toContain("fixed by claude: Done (i1)");
    expect(text).toContain("telegram.send sent ok");
    expect(packet.handle.cli).toBe(`cresset show ${event.id}`);
    expect(packet).not.toHaveProperty("telegram_message_id");
  });

  it("omits sections that have no content", async () => {
    const text = formatPacketText(buildPacket(await storedEvent(), [], [], []));
    for (const heading of ["Origin:", "Reproduce:", "Runbook:", "Related:", "Evidence:", "Earlier events", "Investigations:", "Recent deliveries:"]) expect(text).not.toContain(heading);
    expect(text).toContain("How to investigate:");
  });
});

describe("event schema additions", () => {
  it("accepts the investigation fields and keeps links", async () => {
    const event = await parseEvent({ ...input, origin: "script", reproduce: "run it", runbook: "doc.md", related: [{ label: "PR", url: "https://example.com/pr/1" }] }, "monitor", now);
    expect(event).toMatchObject({ origin: "script", reproduce: "run it", runbook: "doc.md", related: [{ label: "PR", url: "https://example.com/pr/1" }], redacted: 0 });
  });

  it("masks secrets in the new fields and in links and sets the flag", async () => {
    const event = await parseEvent({ ...input, reproduce: "curl -H 'x' --data token=abc123def456", related: [{ label: "Run", url: "https://example.com/?api_key=abc123def456" }] }, "monitor", now);
    expect(event.reproduce).not.toContain("abc123def456");
    expect(event.related?.[0]?.url).not.toContain("abc123def456");
    expect(event.redacted).toBe(1);
    expect((await parseEvent({ ...input, related: [{ label: "Run", url: "https://example.com/?api_key=abc123def456" }] }, "monitor", now)).redacted).toBe(1);
  });

  it.each([
    [{ related: [{ label: "x", url: "javascript:alert(1)" }] }],
    [{ related: [{ label: "x", url: "https://example.com", extra: 1 }] }],
    [{ related: Array.from({ length: 11 }, (_, index) => ({ label: `l${index}`, url: "https://example.com" })) }],
    [{ origin: "x".repeat(301) }],
    [{ reproduce: "x".repeat(501) }],
  ])("rejects invalid investigation fields", async (extra) => {
    await expect(parseEvent({ ...input, ...extra }, "monitor", now)).rejects.toThrow();
  });
});
