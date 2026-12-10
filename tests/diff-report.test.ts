import { describe, expect, it, vi } from "vitest";
import { main } from "../cli/cresset.mjs";
import { diffReport, formatDiff, parseCompareLog, parseSince } from "../cli/diff.mjs";

const now = new Date("2026-11-14T12:00:00.000Z");
const since = new Date("2026-11-13T12:00:00.000Z");
const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000).toISOString();
const record = (over: Record<string, unknown> = {}) => ({ ts: at(10), sender: "claude-notify", kind: "event", key: "k", title: "Mirror update failed", direct: { ok: true }, cresset: { ok: true, id: "e1" }, spooled: false, ...over });
const event = (over: Record<string, unknown> = {}) => ({ id: "e1", title: "Mirror update failed", last_seen: at(10), ...over });

describe("parseSince and parseCompareLog", () => {
  it("reads durations and ISO times, and rejects anything else", () => {
    expect(parseSince("24h", now).toISOString()).toBe("2026-11-13T12:00:00.000Z");
    expect(parseSince("7d", now).toISOString()).toBe("2026-11-07T12:00:00.000Z");
    expect(parseSince("90m", now).toISOString()).toBe("2026-11-14T10:30:00.000Z");
    expect(parseSince("2026-11-01T00:00:00Z", now).toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(() => parseSince("soon", now)).toThrow();
  });

  it("skips torn or foreign lines", () => {
    const text = [JSON.stringify(record()), "{not json", "", JSON.stringify({ nothing: 1 }), JSON.stringify(record({ title: "b" }))].join("\n");
    expect(parseCompareLog(text).map((r) => r.title)).toEqual(["Mirror update failed", "b"]);
  });
});

describe("diffReport", () => {
  const run = (records: unknown[], events: unknown[], extra: Record<string, unknown> = {}) => diffReport({ records: records as never, eventsBySender: { "claude-notify": events as never }, since, now, ...extra });

  it("is clean when every direct delivery has its Cresset event", () => {
    const result = run([record()], [event()]);
    expect(result.clean).toBe(true);
    expect(result.senders[0]).toMatchObject({ records: 1, matched: 1, missing: [], extra: [] });
  });

  it("flags a notice Cresset acknowledged but does not hold", () => {
    const result = run([record()], []);
    expect(result.senders[0]?.missing).toHaveLength(1);
    expect(result.clean).toBe(false);
  });

  it("flags an extra Cresset event no delivery explains", () => {
    const result = run([record()], [event(), event({ id: "e2", title: "Something else" })]);
    expect(result.senders[0]?.extra).toEqual([expect.objectContaining({ id: "e2" })]);
  });

  it("treats a spooled item as pending inside the grace period and missing after it", () => {
    const spooled = record({ cresset: { ok: false, error: "down" }, spooled: true, ts: at(5) });
    expect(run([spooled], []).senders[0]).toMatchObject({ pending: 1, missing: [] });
    const old = record({ cresset: { ok: false }, spooled: true, ts: at(120) });
    expect(run([old], [])).toMatchObject({ clean: false });
    expect(run([old], []).senders[0]?.missing[0]?.reason).toContain("spool");
  });

  it("counts a spooled item as recovered once its event arrives", () => {
    const spooled = record({ cresset: { ok: false }, spooled: true, ts: at(60) });
    const result = run([spooled], [event({ id: "late", last_seen: at(30) })]);
    expect(result.senders[0]).toMatchObject({ recovered: 1, missing: [], extra: [] });
    expect(result.clean).toBe(true);
  });

  it("reports the worrying cases: only Cresset delivered, and neither path delivered", () => {
    const onlyCresset = run([record({ direct: { ok: false } })], [event()]);
    expect(onlyCresset.senders[0]?.direct_failed).toHaveLength(1);
    const neither = run([record({ direct: { ok: false }, cresset: { ok: false } })], []);
    expect(neither.senders[0]?.lost).toHaveLength(1);
  });

  it("ignores decisions and records outside the window, and groups merged events by id", () => {
    const outside = record({ ts: "2026-11-01T00:00:00Z" });
    const ask = record({ kind: "ask" });
    const twice = [record({ ts: at(20) }), record({ ts: at(10) })];
    const result = run([outside, ask, ...twice], [event({ last_seen: at(10) })]);
    expect(result.senders[0]).toMatchObject({ records: 2, matched: 2, extra: [] });
  });

  it("lists a sender that has Cresset events but no records", () => {
    const result = diffReport({ records: [], eventsBySender: { "familiar-vm-watch": [event({ id: "x" })] as never }, since, now });
    expect(result.senders[0]).toMatchObject({ sender: "familiar-vm-watch", records: 0 });
    expect(result.senders[0]?.extra).toHaveLength(1);
  });

  it("does not call a sender with no old path a failed direct delivery", () => {
    const noOldPath = record({ direct: { ok: false, configured: false } });
    const result = run([noOldPath], [event()]);
    expect(result.senders[0]).toMatchObject({ matched: 1, direct_failed: [] });
    expect(result.clean).toBe(true);
    // a configured old path that failed is still reported
    expect(run([record({ direct: { ok: false, configured: true } })], [event()]).senders[0]?.direct_failed).toHaveLength(1);
  });

  it("matches a repeat Cresset merged into one event, and still flags an id Cresset does not hold", () => {
    const merged = Array.from({ length: 5 }, (_, i) => record({ ts: at(50 - i), cresset: { ok: true, id: "e1", deduped: i > 0 } }));
    const result = run(merged, [event({ count: 5 })]);
    expect(result.senders[0]).toMatchObject({ records: 5, matched: 5, missing: [], extra: [] });
    expect(run([...merged, record({ cresset: { ok: true, id: "gone" } })], [event()]).senders[0]?.missing).toHaveLength(1);
  });

  it("skips records and events whose title holds a smoke marker, and can limit the report to senders", () => {
    const smoke = record({ title: "Cresset phase 4 smoke 13:01:00", cresset: { ok: false }, direct: { ok: false } });
    expect(run([smoke], []).clean).toBe(false);
    const skipped = run([smoke, record()], [event(), event({ id: "s", title: "CRESSET PHASE 4 SMOKE 13:01:00" })], { excludeTitles: ["cresset phase 4 smoke"] });
    expect(skipped.clean).toBe(true);
    expect(skipped.senders[0]).toMatchObject({ records: 1, matched: 1 });
    const other = record({ sender: "cred-tracker", cresset: { ok: false }, direct: { ok: false } });
    expect(run([other, record()], [event()], { onlySenders: ["claude-notify"] }).senders.map((row) => row.sender)).toEqual(["claude-notify"]);
  });

  it("prints a readable report", () => {
    const text = formatDiff(run([record()], [event(), event({ id: "e2", title: "Stray" })]));
    expect(text).toContain("claude-notify: 1 sent, 1 matched");
    expect(text).toContain("extra: ");
    expect(text).toContain("1 item flagged.");
    expect(formatDiff(run([record()], [event()]))).toContain("Clean:");
  });
});

describe("cresset diff-report", () => {
  const secret = "cra_test-token-placeholder-0123456789ABCDEFGHIJKL";
  const answer = (payload: unknown, isError = false) => Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(payload) }], ...(isError ? { isError: true } : {}) } });
  type Call = { name: string; arguments: Record<string, string> };
  // Behaves like Cresset: a lookup by id finds the stored event or answers 404, and a listing keeps the events of the asked source.
  const reply = (events: Array<Record<string, unknown>>, call: Call) => {
    if (call.name === "cresset_get_event") {
      const found = events.find((event) => event.id === call.arguments.id);
      return found === undefined ? answer({ error: "not_found", status: 404 }, true) : answer(found);
    }
    return answer({ events: events.filter((event) => event.source === undefined || event.source === call.arguments.source) });
  };
  const callsOf = (mock: { mock: { calls: ReadonlyArray<readonly [unknown, (RequestInit | undefined)?]> } }) => mock.mock.calls.map((call) => (JSON.parse(String(call[1]?.body)) as { params: Call }).params);

  async function run(argv: string[], logs: Record<string, string>, events: Array<Record<string, unknown>>, ssh: Record<string, string> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => reply(events, (JSON.parse(String(init?.body)) as { params: Call }).params));
    const code = await main(argv, { CRESSET_URL: "https://cresset.test", CRESSET_TOKEN: secret }, { out: (t) => out.push(t), err: (t) => err.push(t), now, readFile: (p) => logs[p] ?? "", sshRead: (h, p) => ssh[`${h}:${p}`] ?? "" }, fetchMock);
    return { code, out: out.join("\n"), err: err.join("\n"), fetchMock };
  }

  it("reads local and ssh logs and asks Cresset about each sender", async () => {
    const { code, out, fetchMock } = await run(["diff-report", "--log", "a.log", "--ssh-log", "charlie:/tmp/compare.log", "--since", "24h"], { "a.log": JSON.stringify(record()) }, [event()], { "charlie:/tmp/compare.log": JSON.stringify(record({ sender: "notifier-telegram", cresset: { ok: true, id: "g1" } })) });
    const calls = callsOf(fetchMock);
    expect(calls).toContainEqual({ name: "cresset_get_event", arguments: { id: "e1" } });
    expect(calls).toContainEqual({ name: "cresset_list_events", arguments: { source: "claude-notify", since: "2026-11-13T12:00:00.000Z", limit: 200 } });
    expect(out).toContain("claude-notify: 1 sent");
    expect(out).toContain("notifier-telegram");
    expect(code).toBe(1);
  });

  it("exits 1 and names the problem when something is missing", async () => {
    const { code, out } = await run(["diff-report", "--log", "a.log"], { "a.log": JSON.stringify(record()) }, []);
    expect(code).toBe(1);
    expect(out).toContain("missing: ");
  });

  it("exits 0 when clean and can print JSON", async () => {
    const { code, out } = await run(["diff-report", "--log", "a.log", "--format", "json"], { "a.log": JSON.stringify(record()) }, [event()]);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ clean: true, flagged: 0 });
  });

  it("finds the Cresset source behind a sender name and matches merged repeats by event id", async () => {
    // claude-hooks posts under claude-alpha-hooks, and five identical alerts share one event with count 5
    const hooks = Array.from({ length: 5 }, (_, i) => record({ sender: "claude-hooks", title: "Claude needs your input", direct: { ok: false, configured: false }, cresset: { ok: true, id: "h1", deduped: i > 0 }, ts: at(50 - i) }));
    const stored = { id: "h1", source: "claude-alpha-hooks", title: "Claude needs your input", last_seen: at(46), count: 5 };
    const { code, out, fetchMock } = await run(["diff-report", "--log", "a.log", "--sender", "claude-hooks"], { "a.log": hooks.map((r) => JSON.stringify(r)).join("\n") }, [stored]);
    expect(out).toContain("claude-hooks: 5 sent, 5 matched");
    expect(out).toContain("Clean:");
    expect(code).toBe(0);
    expect(callsOf(fetchMock).filter((call) => call.name === "cresset_list_events").map((call) => call.arguments.source)).toContain("claude-alpha-hooks");
  });

  it("still reports an id Cresset does not hold, and an event on the sender's source that no record explains", async () => {
    const gone = await run(["diff-report", "--log", "a.log"], { "a.log": JSON.stringify(record({ cresset: { ok: true, id: "e9" } })) }, [event()]);
    expect(gone.code).toBe(1);
    expect(gone.out).toContain("missing: ");
    const known = { id: "h1", source: "claude-alpha-hooks", title: "Mirror update failed", last_seen: at(10) };
    const stray = { id: "h2", source: "claude-alpha-hooks", title: "Codex finished a turn", last_seen: at(5) };
    const extra = await run(["diff-report", "--log", "a.log"], { "a.log": JSON.stringify(record({ sender: "claude-hooks", cresset: { ok: true, id: "h1" } })) }, [known, stray]);
    expect(extra.code).toBe(1);
    expect(extra.out).toContain("extra: ");
    expect(extra.out).toContain("Codex finished a turn");
  });

  it("drops smoke records with --exclude-title and limits the report with --sender", async () => {
    const smoke = record({ sender: "cred-tracker", title: "Cresset phase 4 smoke 13:01:00", cresset: { ok: false }, direct: { ok: false } });
    const logs = { "a.log": [JSON.stringify(record()), JSON.stringify(smoke)].join("\n") };
    expect((await run(["diff-report", "--log", "a.log"], logs, [event()])).code).toBe(1);
    const skipped = await run(["diff-report", "--log", "a.log", "--exclude-title", "phase 4 smoke"], logs, [event()]);
    expect(skipped.code).toBe(0);
    expect(skipped.out).not.toContain("cred-tracker");
    const only = await run(["diff-report", "--log", "a.log", "--sender", "claude-notify"], logs, [event()]);
    expect(only.code).toBe(0);
    expect(only.out).not.toContain("cred-tracker");
  });

  it("rejects a bad window and a bad ssh log", async () => {
    expect((await run(["diff-report", "--since", "soon"], {}, [])).code).toBe(2);
    expect((await run(["diff-report", "--ssh-log", "nocolon"], {}, [])).code).toBe(2);
  });
});
