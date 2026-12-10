import { describe, expect, it, vi } from "vitest";
import { ackRate, noiseRuleId, percent, planProposals, reportBody, reportTitle } from "../src/noise";
import type { NoiseReport, SourceStats } from "../src/noise";
import type { Env } from "../src/types";
import { ADMIN, useHub } from "./harness";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

const stat = (over: Partial<SourceStats>): SourceStats => ({ source: "chatty", events: 40, occurrences: 40, acked: 0, ignored: 40, held: 0, worst: 3, low_acked: 0, low_ignored: 40, ...over });
const none = { rules: new Set<string>(), muted: new Set<string>(), pendingLabels: new Set<string>() };

describe("noise math", () => {
  it("computes acknowledgment rates and words them", () => {
    expect(ackRate(1, 3)).toBe(0.25);
    expect(ackRate(0, 0)).toBeNull();
    expect(percent(0.256)).toBe("26%");
    expect(percent(null)).toBe("n/a");
    expect(noiseRuleId("Edge Relays!")).toBe("noise-edge-relays");
    expect(noiseRuleId("a".repeat(80)).length).toBeLessThanOrEqual(40);
  });

  it("proposes a digest demotion for a mostly ignored source and log-only for one nobody ever acknowledged", () => {
    const planned = planProposals([stat({ source: "chatty", low_acked: 2, low_ignored: 30 }), stat({ source: "dead-weight", low_acked: 0, low_ignored: 60 })], 15, none);
    expect(planned.map((plan) => [plan.source, plan.route])).toEqual([["dead-weight", "log-only"], ["chatty", "digest"]]);
    expect(planned[1]?.changes[0]).toMatchObject({ op: "upsert_rule", rule: { id: "noise-chatty", match: { source: "chatty", tier_min: 3 }, route: "digest" } });
    expect(planned[1]?.rationale).toContain("Critical and error alerts from chatty are not affected");
  });

  it("leaves alone a source that was acknowledged, a quiet one, a muted one, one with a rule, and one already pending", () => {
    const stats = [stat({ source: "read", low_acked: 20, low_ignored: 20 }), stat({ source: "small", low_ignored: 5 }), stat({ source: "muted" }), stat({ source: "ruled" }), stat({ source: "waiting" })];
    const planned = planProposals(stats, 15, { rules: new Set(["noise-ruled"]), muted: new Set(["muted"]), pendingLabels: new Set(["Send waiting's low alerts to the weekly digest"]) });
    expect(planned).toEqual([]);
  });

  it("treats a pending proposal under an older wording as already queued for that source", () => {
    const stats = [{ source: "waiting", events: 40, acked: 0, ignored: 40, held: 0, low_acked: 0, low_ignored: 40 }] as Parameters<typeof planProposals>[0];
    expect(planProposals(stats, 15, { ...none, pendingLabels: new Set(["Hold waiting's low alerts for the digest"]) })).toEqual([]);
  });

  it("caps the proposals in one report", () => {
    const stats = Array.from({ length: 9 }, (_, index) => stat({ source: `s${index}`, low_acked: 1, low_ignored: 40 + index }));
    expect(planProposals(stats, 15, none)).toHaveLength(5);
  });

  it("words the report with the busiest sources, flapping groups, mutes, and waiting proposals", () => {
    const report: NoiseReport = {
      since: "a", until: "b", events: 120, held_total: 7,
      sources: [{ ...stat({ source: "chatty", events: 100, held: 7 }), ack_rate: 0.1 }, { ...stat({ source: "quiet", events: 20, worst: 1 }), ack_rate: null }],
      flaps: [{ group: "chatty/db/down", summaries: 3, title: "t" }], muted: [{ source: "old", until: "x" }],
      proposals: [{ source: "chatty", route: "digest", label: "Send chatty's low alerts to the weekly digest", rationale: "r" }],
    };
    const text = reportBody(report);
    expect(text).toContain("chatty: 100 events, 10% acknowledged, 7 folded into summaries, most severe warning");
    expect(text).toContain("quiet: 20 events, n/a acknowledged, most severe critical");
    expect(text).toContain("Collapsed into summaries: chatty/db/down (3 summaries).");
    expect(text).toContain("Currently muted: old.");
    expect(text).toContain("A proposed change needs your approval in the console");
    expect(reportTitle(1, 1)).toBe("Weekly noise report: 1 event from 1 source");
  });
});

describe("weekly noise report through the Hub", () => {
  const h = useHub(Hub);

  const chatter = async (token: string, count: number, overrides: Record<string, unknown> = {}, start = 0) => {
    for (let index = start; index < start + count; index += 1) await h.fire(token, { fingerprint: `n-${overrides.component ?? "c"}-${index}`, title: `Chatter ${index}`, severity: "warning", scope: "owner", ...overrides });
  };
  const reports = () => h.events("cresset").filter((event) => event.fingerprint.startsWith("noise:"));
  const run = async (send: boolean) => (await h.request("/v1/automation/noise", "POST", ADMIN, { send })).json<{ sent: boolean; report: NoiseReport & { event_id?: string } }>();
  const proposals = async () => (await (await h.request("/v1/routing/proposals?state=pending", "GET", ADMIN)).json<{ proposals: { label: string; proposed_by: string; changes: unknown }[] }>()).proposals;

  it("previews the numbers without sending, storing a report, or queuing a proposal", async () => {
    const token = await h.sourceToken("chatty");
    await chatter(token, 20, { component: "a" });
    const preview = await run(false);
    expect(preview.sent).toBe(false);
    expect(preview.report.events).toBe(20);
    expect(preview.report.sources[0]).toMatchObject({ source: "chatty", events: 20, acked: 0, ignored: 20, ack_rate: 0 });
    expect(preview.report.proposals).toHaveLength(1);
    expect(reports()).toHaveLength(0);
    expect(await proposals()).toHaveLength(0);
  });

  it("sends the report to the owner as a digest notice and queues one proposal for the owner to approve", async () => {
    const token = await h.sourceToken("chatty");
    await chatter(token, 20, { component: "a" });
    const sent = await run(true);
    expect(sent.sent).toBe(true);
    expect(reports()).toHaveLength(1);
    expect(reports()[0]).toMatchObject({ source: "cresset", kind: "digest", tier: 4, title: "Weekly noise report: 20 events from 1 source" });
    expect(h.telegramBodies().some((body) => body.includes("Weekly noise report") && body.includes("chatty: 20 events"))).toBe(true);
    const waiting = await proposals();
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ proposed_by: "cresset", label: "Send chatty's low alerts to the weekly digest" });
    const before = (await h.routingState()).config.rules.length;
    expect(before).toBeGreaterThan(0);
    expect((await h.routingState()).config.rules.some((rule) => rule.id === "noise-chatty")).toBe(false);
  });

  it("counts acknowledged alerts as handled, so a read source is not proposed", async () => {
    const token = await h.sourceToken("chatty");
    const ids: string[] = [];
    for (let index = 0; index < 20; index += 1) ids.push((await h.fire(token, { fingerprint: `x-${index}`, title: `Alert ${index}`, severity: "warning", scope: "owner" })).id);
    for (const id of ids.slice(0, 10)) await h.request(`/v1/events/${id}/ack`, "POST", ADMIN, {});
    const preview = await run(false);
    expect(preview.report.sources[0]).toMatchObject({ acked: 10, ignored: 10, ack_rate: 0.5 });
    expect(preview.report.proposals).toHaveLength(0);
  });

  it("does not count Cresset's own events, and lists flapping groups and active mutes", async () => {
    const token = await h.sourceToken("chatty");
    for (let index = 0; index < 8; index += 1) await h.fire(token, { fingerprint: `f-${index}`, title: `Flap ${index}`, severity: "error" });
    await h.sourceToken("other");
    await h.request("/v1/sources/other/mute", "POST", ADMIN, { hours: 24 });
    const preview = await run(false);
    expect(preview.report.sources.map((row) => row.source)).toEqual(["chatty"]);
    expect(preview.report.flaps[0]).toMatchObject({ group: "chatty/postgres/down", summaries: 1 });
    expect(preview.report.muted.map((row) => row.source)).toEqual(["other"]);
    expect(preview.report.sources[0]?.held).toBeGreaterThan(0);
  });

  it("proposes nothing for a source with only critical and error alerts", async () => {
    const token = await h.sourceToken("chatty");
    await chatter(token, 30, { severity: "error", component: "a" });
    expect((await run(false)).report.proposals).toHaveLength(0);
  });

  it("applies a proposed demotion only when the owner approves it, and it then routes that source's warnings to the digest", async () => {
    const token = await h.sourceToken("chatty");
    await chatter(token, 20, { component: "a" });
    await run(true);
    const [waiting] = (await (await h.request("/v1/routing/proposals?state=pending", "GET", ADMIN)).json<{ proposals: { id: string }[] }>()).proposals;
    const approved = await h.request(`/v1/routing/proposals/${waiting!.id}/approve`, "POST", ADMIN, {});
    expect(approved.status).toBe(200);
    const rule = (await h.routingState()).config.rules.find((candidate) => candidate.id === "noise-chatty");
    expect(rule).toMatchObject({ route: "digest", match: { source: "chatty", tier_min: 3 } });
    const sent = h.telegramBodies().length;
    await h.fire(token, { fingerprint: "after", title: "After approval", severity: "warning", scope: "owner" });
    expect(h.telegramBodies().length).toBe(sent);
    const critical = await h.fire(token, { fingerprint: "crit", title: "Still critical", severity: "critical", scope: "owner" });
    expect(critical.delivered).toBe(true);
  });

  it("does not queue the same proposal twice across reports", async () => {
    const token = await h.sourceToken("chatty");
    await chatter(token, 20, { component: "a" });
    await run(true);
    await run(true);
    expect(await proposals()).toHaveLength(1);
  });

  it("runs on schedule from the alarm, once a week, and the next run moves a week out", async () => {
    const token = await h.sourceToken("chatty");
    await chatter(token, 20, { component: "a" });
    await h.hub.alarm();
    const status = await (await h.request("/v1/automation", "GET", ADMIN)).json<{ status: { noise: { enabled: boolean; next_at: string | null; last: unknown } } }>();
    const first = status.status.noise.next_at!;
    expect(Date.parse(first)).toBeGreaterThan(Date.now());
    expect(reports()).toHaveLength(0);
    vi.setSystemTime(new Date(Date.parse(first) + 60_000));
    await h.hub.alarm();
    expect(reports()).toHaveLength(1);
    const after = await (await h.request("/v1/automation", "GET", ADMIN)).json<{ status: { noise: { next_at: string | null; last: { event_id: string } | null } } }>();
    expect(Date.parse(after.status.noise.next_at!) - Date.parse(first)).toBe(7 * 86400_000);
    expect(after.status.noise.last?.event_id).toBe(reports()[0]?.id);
    await h.hub.alarm();
    expect(reports()).toHaveLength(1);
  });

  it("stays off when the switch is off, and a change to the slot moves the next run", async () => {
    await h.hub.alarm();
    const first = (await (await h.request("/v1/automation", "GET", ADMIN)).json<{ status: { noise: { next_at: string } } }>()).status.noise.next_at;
    await h.request("/v1/automation", "POST", ADMIN, { noise: { dow: 3, at: "17:30" } });
    const moved = (await (await h.request("/v1/automation", "GET", ADMIN)).json<{ status: { noise: { next_at: string } } }>()).status.noise.next_at;
    expect(moved).not.toBe(first);
    expect(moved).toBe("2026-11-18T17:30:00.000Z");
    await h.request("/v1/automation", "POST", ADMIN, { noise: { enabled: false } });
    vi.setSystemTime(new Date(Date.parse(moved) + 60_000));
    await h.hub.alarm();
    expect(reports()).toHaveLength(0);
  });

  it("seeds a rule so the report reaches Telegram instead of waiting for the digest", async () => {
    const rule = (await h.routingState()).config.rules.find((candidate) => candidate.id === "cresset-report");
    expect(rule).toMatchObject({ match: { source: "cresset", kind: "digest" }, route: "telegram" });
  });
});
