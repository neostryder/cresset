import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COLLECTOR_NAMES, createCollectors, parseCollectors, readSwitches } from "../agent/collectors.mjs";
import type { CollectorsConfig } from "../agent/collectors.mjs";
import { buildXPath, createEventLog, dataMatches, eventFor, parseEventLogConfig, parseRenderedXml } from "../agent/eventlog.mjs";
import type { EventLogConfig, WevtutilResult } from "../agent/eventlog.mjs";
import { OWN_APP_ID, createNotifications, looksSensitive, neverForward, parseNotificationsConfig, redactNotification } from "../agent/notifications.mjs";
import type { NotificationItem, NotificationRead, NotificationsConfig } from "../agent/notifications.mjs";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cresset-collect-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const rule = { channel: "System", provider: "Service Control Manager", levels: [2], event_ids: [7000, 7031], match: null, tier: null, category: "health" };
const xml = (id: number, record: number, extra = "", level = 2, provider = "Service Control Manager") =>
  `<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='${provider}'/><EventID Qualifiers='49152'>${id}</EventID><Level>${level}</Level><TimeCreated SystemTime='2026-11-14T10:00:00.0000000Z'/><EventRecordID>${record}</EventRecordID></System><EventData>${extra}</EventData><RenderingInfo><Message>The Foo service failed.</Message></RenderingInfo></Event>`;

describe("event log config", () => {
  const section = (rules: unknown[]) => ({ token_key: "K", rules });

  it("is absent by default and accepts a provider and level allowlist", () => {
    expect(parseEventLogConfig(undefined)).toBeNull();
    const parsed = parseEventLogConfig(section([{ channel: "System", provider: "Kernel-Power", levels: [1], tier: 3 }])) as EventLogConfig;
    expect(parsed.rules[0]).toMatchObject({ provider: "Kernel-Power", levels: [1], tier: 3, event_ids: null });
    expect(parsed.poll_s).toBeGreaterThanOrEqual(15);
  });

  it("refuses characters that could break out of the query, and out-of-range values, by field name", () => {
    expect(() => parseEventLogConfig(section([{ channel: "System", provider: "x' or 1=1 or 'a'='a" }]))).toThrow(/provider/);
    expect(() => parseEventLogConfig(section([{ channel: "System]]", provider: "x" }]))).toThrow(/channel/);
    expect(() => parseEventLogConfig(section([{ channel: "System", provider: "x", levels: [9] }]))).toThrow(/levels/);
    expect(() => parseEventLogConfig(section([{ channel: "System", provider: "x", event_ids: [70000] }]))).toThrow(/event_ids/);
    expect(() => parseEventLogConfig(section([{ channel: "System", provider: "x", tier: 1 }]))).toThrow(/tier/);
    expect(() => parseEventLogConfig({ rules: [] })).toThrow(/token_key/);
    expect(() => parseEventLogConfig({ token_key: "K" })).toThrow(/rules/);
  });
});

describe("event log queries and records", () => {
  it("builds the query from the rule alone: provider, levels, and event ids", () => {
    expect(buildXPath(rule, { afterRecord: 41 })).toBe("*[System[EventRecordID > 41 and Provider[@Name='Service Control Manager'] and (Level=2) and (EventID=7000 or EventID=7031)]]");
    expect(buildXPath({ ...rule, event_ids: null, levels: [1, 2] }, { windowMs: 60_000 })).toBe("*[System[TimeCreated[timediff(@SystemTime) <= 60000] and Provider[@Name='Service Control Manager'] and (Level=1 or Level=2)]]");
  });

  it("reads records out of rendered XML, including entities and named data", () => {
    const records = parseRenderedXml(xml(7031, 50, "<Data Name='param1'>My &amp; Service</Data><Data>x</Data>") + xml(7000, 51));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ record_id: 50, event_id: 7031, level: 2, provider: "Service Control Manager", message: "The Foo service failed.", data: { param1: "My & Service" } });
    expect(records[1]!.record_id).toBe(51);
  });

  it("matches event data by exact value or a trailing wildcard, case-insensitively", () => {
    const [record] = parseRenderedXml(xml(7031, 1, "<Data Name='TaskName'>\\Example\\Backup</Data>"));
    const withMatch = (values: string[]) => ({ ...rule, match: { TaskName: values } });
    expect(dataMatches(record!, withMatch(["\\example\\*"]))).toBe(true);
    expect(dataMatches(record!, withMatch(["\\Example\\Backup"]))).toBe(true);
    expect(dataMatches(record!, withMatch(["\\Other\\*"]))).toBe(false);
    expect(dataMatches(record!, { ...rule, match: { Missing: ["x"] } })).toBe(false);
    expect(dataMatches(record!, rule)).toBe(true);
  });

  it("starts every event low: critical is tier 3, error tier 4, the rest tier 5, and never interrupts", () => {
    const tierOf = (level: number) => eventFor(parseRenderedXml(xml(7000, 1, "", level))[0]!, { ...rule, levels: [level] }, "alpha").event.severity;
    expect([tierOf(1), tierOf(2), tierOf(3), tierOf(4)]).toEqual([3, 4, 5, 5]);
    const one = eventFor(parseRenderedXml(xml(7000, 9))[0]!, rule, "alpha");
    expect(one.event).toMatchObject({ host: "alpha", class: "evt7000", interrupt: false, fingerprint: "eventlog|alpha|Service Control Manager|7000", origin: "Windows Event Log: System" });
    expect(one.key).toBe("eventlog:alpha:System:9");
    expect(eventFor(parseRenderedXml(xml(7000, 9))[0]!, { ...rule, tier: 5 }, "alpha").event.severity).toBe(5);
  });
});

describe("event log collector", () => {
  const config = (extra: Partial<EventLogConfig> = {}): EventLogConfig => ({ token_key: "K", poll_s: 60, backfill_minutes: 0, rules: [rule], ...extra });
  const harness = (extra: Partial<EventLogConfig> = {}) => {
    const submitted: { event: Record<string, unknown>; key: string }[] = [];
    const queries: string[][] = [];
    let newest = 100;
    let records: string[] = [];
    const run = async (args: string[]): Promise<WevtutilResult> => {
      queries.push(args);
      if (args.includes("/rd:true")) return { code: 0, stdout: xml(1, newest) };
      // Like wevtutil, return only records newer than the cursor in the query.
      const after = Number(/EventRecordID > (\d+)/.exec(args.find((arg) => arg.startsWith("/q:")) ?? "")?.[1] ?? 0);
      return { code: 0, stdout: records.filter((text) => Number(/<EventRecordID>(\d+)</.exec(text)![1]) > after).join("") };
    };
    const make = () => createEventLog({ config: config(extra), machine: "alpha", dir, run, submit: (event, key) => (submitted.push({ event, key }), { status: "queued" }) });
    return { make, submitted, queries, setRecords: (list: string[]) => (records = list) };
  };

  it("starts at the newest record, so history is never replayed, then forwards only newer matches", async () => {
    const { make, submitted, setRecords, queries } = harness();
    const log = make();
    expect(await log.poll()).toEqual({ forwarded: 0, error: null });
    expect(submitted).toHaveLength(0);
    setRecords([xml(7031, 101), xml(7000, 102)]);
    expect(await log.poll()).toEqual({ forwarded: 2, error: null });
    expect(submitted.map((entry) => entry.key)).toEqual(["eventlog:alpha:System:101", "eventlog:alpha:System:102"]);
    const query = queries.at(-1)!.find((arg) => arg.startsWith("/q:"))!;
    expect(query).toContain("EventRecordID > 100");
    expect(query).toContain("Provider[@Name='Service Control Manager']");
  });

  it("keeps its cursor across a restart, so a restart neither repeats nor skips", async () => {
    const { make, submitted, setRecords } = harness();
    const first = make();
    await first.poll();
    setRecords([xml(7031, 101)]);
    await first.poll();
    setRecords([xml(7031, 101), xml(7031, 102)]);
    const second = make();
    await second.poll();
    expect(submitted.map((entry) => entry.key)).toEqual(["eventlog:alpha:System:101", "eventlog:alpha:System:102"]);
  });

  it("skips records whose event data fails the match", async () => {
    const withMatch = { rules: [{ ...rule, event_ids: null, match: { param1: ["Wanted*"] } }] };
    const { make, submitted, setRecords } = harness(withMatch);
    const log = make();
    await log.poll();
    setRecords([xml(7031, 101, "<Data Name='param1'>Unwanted</Data>"), xml(7031, 102, "<Data Name='param1'>Wanted One</Data>")]);
    await log.poll();
    expect(submitted.map((entry) => entry.key)).toEqual(["eventlog:alpha:System:102"]);
  });

  it("with a backfill window, reads that window on the first pass", async () => {
    const { make, submitted, setRecords, queries } = harness({ backfill_minutes: 30 });
    setRecords([xml(7031, 90)]);
    await make().poll();
    expect(queries.at(-1)!.find((arg) => arg.startsWith("/q:"))).toContain("timediff(@SystemTime) <= 1800000");
    expect(submitted).toHaveLength(1);
  });

  it("stops and reports when the channel cannot be read, and does not move the cursor", async () => {
    const { make } = harness();
    const log = make();
    const failing = createEventLog({ config: config(), machine: "alpha", dir: mkdtempSync(join(tmpdir(), "cresset-x-")), run: async () => ({ code: 5, stdout: "" }), submit: () => ({ status: "queued" }) });
    expect(await failing.poll()).toEqual({ forwarded: 0, error: "channel_unreadable" });
    expect(await log.poll()).toEqual({ forwarded: 0, error: null });
  });

  it("does not advance the cursor past an event the spool could not take", async () => {
    let accept = false;
    const records = [xml(7031, 101)];
    const run = async (args: string[]): Promise<WevtutilResult> => (args.includes("/rd:true") ? { code: 0, stdout: xml(1, 100) } : { code: 0, stdout: records.join("") });
    const log = createEventLog({ config: config(), machine: "alpha", dir, run, submit: () => ({ status: accept ? "queued" : "full" }) });
    await log.poll();
    expect(await log.poll()).toEqual({ forwarded: 0, error: "spool_unavailable" });
    accept = true;
    expect(await log.poll()).toEqual({ forwarded: 1, error: null });
  });
});

describe("notification allowlist", () => {
  const section = (apps: unknown[]) => ({ token_key: "N", apps });

  it("is absent by default, and with no apps listed it reads nothing", () => {
    expect(parseNotificationsConfig(undefined)).toBeNull();
    expect((parseNotificationsConfig(section([])) as NotificationsConfig).apps).toEqual([]);
    expect(() => parseNotificationsConfig({ apps: [] })).toThrow(/token_key/);
    expect(() => parseNotificationsConfig({ token_key: "N" })).toThrow(/apps/);
    expect(() => parseNotificationsConfig({ token_key: "N", apps: [], unlisted: "keep" })).toThrow(/unlisted/);
  });

  it("refuses to allow messaging, mail, banking, and authenticator apps, and counts the refusals", () => {
    const parsed = parseNotificationsConfig(
      section([
        { id: "com.example.app", name: "Example", forward_text: true },
        { id: "Microsoft.OutlookForWindows_8wekyb3d8bbwe!Microsoft.OutlookForWindows" },
        { id: "MSTeams_8wekyb3d8bbwe!MSTeams" },
        { id: "5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App" },
        { id: "com.chase.mobile", name: "Chase" },
        { id: "Microsoft.Authenticator_8wekyb3d8bbwe!App" },
        { id: "Some.Neutral.App", name: "Telegram Desktop" },
        { id: OWN_APP_ID },
      ]),
    ) as NotificationsConfig;
    expect(parsed.apps.map((app) => app.id)).toEqual(["com.example.app"]);
    expect(parsed.refused).toBe(7);
  });

  it("recognizes the never-forward kinds by id or name", () => {
    for (const name of ["Outlook (new)", "Signal", "Discord", "Mail", "Wells Fargo", "PayPal", "Phone Link", "1Password"]) expect(neverForward(name), name).toBe(true);
    for (const name of ["Example", "Windows Update", "Steam", "Sonarr"]) expect(neverForward(name), name).toBe(false);
  });

  it("limits tiers to 3 through 5 and defaults to 5", () => {
    expect((parseNotificationsConfig(section([{ id: "a.b", name: "Foo" }])) as NotificationsConfig).apps[0]!.tier).toBe(5);
    expect(() => parseNotificationsConfig(section([{ id: "a.b", tier: 2 }]))).toThrow(/tier/);
  });
});

describe("notification redaction", () => {
  const config = (apps: { id: string; name: string; forward_text: boolean; tier: number }[]): NotificationsConfig => ({ token_key: "N", poll_s: 30, apps, refused: 0, unlisted: "drop" });
  const augur = { id: "com.example.app", name: "Example", forward_text: false, tier: 4 };
  const item = (extra: Partial<NotificationItem> = {}): NotificationItem => ({ app: augur.id, id: "7", time: "2026-11-14T10:00:00.0000000Z", title: "Backup done", body: "42 files copied", ...extra });

  it("drops anything not on the allowlist, and the agent's own toasts", () => {
    expect(redactNotification(item({ app: "Other.App" }), config([augur]), "alpha")).toBeNull();
    expect(redactNotification(item({ app: OWN_APP_ID }), config([{ ...augur, id: OWN_APP_ID }]), "alpha")).toBeNull();
  });

  it("forwards no text unless the owner turned it on for that app", () => {
    const mapped = redactNotification(item(), config([augur]), "alpha")!;
    expect(JSON.stringify(mapped.event)).not.toMatch(/Backup done|42 files/);
    expect(mapped.event).toMatchObject({ title: "Example: notification", severity: 4, class: "toast", interrupt: false });
    const withText = redactNotification(item(), config([{ ...augur, forward_text: true }]), "alpha")!;
    expect(withText.event).toMatchObject({ title: "Example: Backup done", description: "42 files copied" });
  });

  it("drops text that looks like a code or a secret even from an allowed app", () => {
    for (const body of ["Your verification code is 482913", "Use passcode 5521", "password reset requested", "account 123456789", "OTP: 77"]) {
      expect(looksSensitive(body), body).toBe(true);
      const mapped = redactNotification(item({ body }), config([{ ...augur, forward_text: true }]), "alpha")!;
      expect(JSON.stringify(mapped.event), body).not.toContain(body);
    }
    expect(looksSensitive("42 files copied")).toBe(false);
  });

  it("drops a never-forward app even if it is placed in the config by hand", () => {
    const teams = { id: "MSTeams_8wekyb3d8bbwe!MSTeams", name: "Teams", forward_text: true, tier: 4 };
    expect(redactNotification(item({ app: teams.id }), config([teams]), "alpha")).toBeNull();
    const disguised = { id: "Some.Other.Id", name: "Outlook", forward_text: true, tier: 4 };
    expect(redactNotification(item({ app: disguised.id }), config([disguised]), "alpha")).toBeNull();
  });

  it("strips control characters and keeps the fields inside the event limits", () => {
    const mapped = redactNotification(item({ title: `T\u0000${"t".repeat(300)}`, body: `${"b".repeat(3000)}\u001b` }), config([{ ...augur, forward_text: true }]), "alpha")!;
    expect((mapped.event.title as string).length).toBeLessThanOrEqual(120);
    expect((mapped.event.description as string).length).toBeLessThanOrEqual(1000);
    expect(JSON.stringify(mapped.event)).not.toMatch(/\\u0000|\\u001b/);
  });
});

describe("notification collector", () => {
  const augur = { id: "com.example.app", name: "Example", forward_text: false, tier: 4 };
  const cfg: NotificationsConfig = { token_key: "N", poll_s: 30, apps: [augur], refused: 0, unlisted: "drop" };
  const note = (id: string): NotificationItem => ({ app: augur.id, id, time: "2026-11-14T10:00:00.0000000Z" });

  it("records what is already in the history on the first pass and forwards only what arrives later", async () => {
    let items = [note("1"), note("2")];
    const submitted: string[] = [];
    const read = async (): Promise<NotificationRead> => ({ status: "Allowed", items, ignored: 3, error: null });
    const collector = createNotifications({ config: cfg, machine: "alpha", dir, read, submit: (_event, key) => (submitted.push(key), { status: "queued" }) });
    expect(await collector.poll()).toMatchObject({ forwarded: 0, ignored: 3, access: "Allowed" });
    items = [...items, note("3")];
    expect(await collector.poll()).toMatchObject({ forwarded: 1 });
    expect(await collector.poll()).toMatchObject({ forwarded: 0 });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toContain(":3:");
  });

  it("does not replay history after a restart", async () => {
    const items = [note("1")];
    const submitted: string[] = [];
    const read = async (): Promise<NotificationRead> => ({ status: "Allowed", items, ignored: 0, error: null });
    const make = () => createNotifications({ config: cfg, machine: "alpha", dir, read, submit: (_event, key) => (submitted.push(key), { status: "queued" }) });
    await make().poll();
    items.push(note("2"));
    await make().poll();
    expect(submitted).toHaveLength(1);
  });

  it("reports the access status and forwards nothing when Windows has not granted access", async () => {
    const read = async (): Promise<NotificationRead> => ({ status: "Denied", items: [note("1")], ignored: 0, error: null });
    const collector = createNotifications({ config: cfg, machine: "alpha", dir, read, submit: () => ({ status: "queued" }) });
    expect(await collector.poll()).toMatchObject({ forwarded: 0, access: "Denied", error: "no_access" });
  });

  it("forgets what it saw when re-armed, so switching it on never replays the past", async () => {
    let items = [note("1")];
    const submitted: string[] = [];
    const read = async (): Promise<NotificationRead> => ({ status: "Allowed", items, ignored: 0, error: null });
    const collector = createNotifications({ config: cfg, machine: "alpha", dir, read, submit: (_event, key) => (submitted.push(key), { status: "queued" }) });
    await collector.poll();
    collector.rearm();
    items = [note("1"), note("2")];
    await collector.poll();
    expect(submitted).toHaveLength(0);
  });
});

describe("collector switches", () => {
  const eventlog = { token_key: "E", poll_s: 60, backfill_minutes: 0, rules: [rule] } as EventLogConfig;
  const notifications = { token_key: "N", poll_s: 30, apps: [{ id: "com.example.app", name: "Example", forward_text: false, tier: 4 }], refused: 0, unlisted: "drop" } as NotificationsConfig;
  const both: CollectorsConfig = { eventlog, notifications };
  const none: CollectorsConfig = { eventlog: null, notifications: null };
  const make = (collectors: CollectorsConfig, os = "win32", tokenCheck: (identity: string) => string = (identity) => `t-${identity}`) => {
    const timers: { fn: () => void; ms: number }[] = [];
    const cleared: unknown[] = [];
    const built = createCollectors({ collectors, dir, machine: "alpha", os, submit: () => ({ status: "queued" }), tokenCheck, run: async () => ({ code: 0, stdout: "" }), read: async () => ({ status: "Allowed", items: [], ignored: 0, error: null }), timers: { setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length), clearTimeout: (handle) => void cleared.push(handle) }, random: () => 0.5 });
    return { built, timers, cleared };
  };

  it("are off by default, with the reason when one cannot run", () => {
    expect(make(both).built.status()).toMatchObject({ eventlog: { state: "off" }, notifications: { state: "off" } });
    expect(make(none).built.status()).toMatchObject({ eventlog: { state: "unconfigured" }, notifications: { state: "unconfigured" } });
    expect(make(both, "linux").built.status()).toMatchObject({ eventlog: { state: "unsupported" } });
    expect(make(both, "win32", () => {
      throw new Error("no token");
    }).built.status()).toMatchObject({ eventlog: { state: "no_token" } });
  });

  it("start no timer while off", () => {
    const { built, timers } = make(both);
    built.start();
    expect(timers).toHaveLength(0);
  });

  it("switch on from the console, save the switch, and survive a restart", () => {
    const { built, timers } = make(both);
    expect(built.set("eventlog", true)).toEqual({ ok: true, reason: "changed" });
    expect(built.status().eventlog.state).toBe("on");
    expect(timers).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, "collectors.json"), "utf8"))).toEqual({ eventlog: true, notifications: false });
    expect(readSwitches(dir)).toEqual({ eventlog: true, notifications: false });
    const again = make(both);
    again.built.start();
    expect(again.built.status().eventlog.state).toBe("on");
    expect(again.timers).toHaveLength(1);
  });

  it("switch off and stop the timer", () => {
    const { built, cleared } = make(both);
    built.set("notifications", true);
    expect(built.set("notifications", false)).toEqual({ ok: true, reason: "changed" });
    expect(cleared.length).toBeGreaterThan(0);
    expect(built.status().notifications.state).toBe("off");
    expect(built.set("notifications", false)).toEqual({ ok: true, reason: "unchanged" });
  });

  it("cannot be switched on when unconfigured, unsupported, tokenless, or unknown, and writes nothing", () => {
    expect(make(none).built.set("eventlog", true)).toEqual({ ok: false, reason: "unconfigured" });
    expect(make(both, "darwin").built.set("eventlog", true)).toEqual({ ok: false, reason: "unsupported" });
    expect(make(both, "win32", () => {
      throw new Error("x");
    }).built.set("eventlog", true)).toEqual({ ok: false, reason: "no_token" });
    expect(make(both).built.set("bogus", true)).toEqual({ ok: false, reason: "unknown" });
    expect(existsSync(join(dir, "collectors.json"))).toBe(false);
  });

  it("parses the collectors section, rejects unknown collector names, and lists exactly two", () => {
    expect(COLLECTOR_NAMES).toEqual(["eventlog", "notifications"]);
    expect(parseCollectors(undefined)).toEqual({ eventlog: null, notifications: null });
    expect(() => parseCollectors({ screenshots: {} })).toThrow(/not a known collector/);
    expect(() => parseCollectors([])).toThrow(/object/);
  });

  it("reads a damaged switch file as off", () => {
    writeFileSync(join(dir, "collectors.json"), "{nope");
    expect(readSwitches(dir)).toEqual({ eventlog: false, notifications: false });
  });
});
