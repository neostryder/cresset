import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentMachine, agentState, toastMessage } from "../src/agents";
import { emailIssue, emailRequest, sendEmail } from "../src/email";
import { imessageIssue, imessageMessageText, imessageRequest, sendImessage } from "../src/imessage";
import { emailSubject, outboundPayload, plainMessage, postWith, testOutboundPayload } from "../src/outbound";
import { DEFAULT_PUSH_SETTINGS } from "../src/pushsettings";
import { channelAvailable, decide, parseRoutingConfig, seedConfig, withPhase5 } from "../src/routing";
import type { RoutableEvent, RoutingConfig } from "../src/routing";
import { sendTeams, teamsBody, teamsReady, teamsUrlIssue } from "../src/teams";
import type { Env } from "../src/types";
import { input, storedEvent } from "./fixtures";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

const secrets = {
  BLUEBUBBLES_URL: "https://bb.example.com",
  BLUEBUBBLES_PASSWORD: "test-bb-password-placeholder",
  BLUEBUBBLES_ACCESS_ID: "test-access-id-placeholder",
  BLUEBUBBLES_ACCESS_SECRET: "test-access-secret-placeholder",
  IMESSAGE_OWNER_ADDRESS: "+15555550123",
  FORWARDEMAIL_API_TOKEN: "test-mail-token-placeholder",
  EMAIL_FROM: "alerts@example.com",
  EMAIL_TO: "owner@example.com",
  TEAMS_WEBHOOK_URL: "https://prod-00.westus.logic.azure.com/workflows/test-flow-placeholder",
};

const ok = (status = 200) => new Response(status === 204 ? null : "{}", { status });

describe("message text", () => {
  it("tags the severity, keeps body and link, and names the source", async () => {
    const event = await storedEvent({ tier: 1, title: "Disk full", description: "", body: "The volume is at 100 percent.", link: "https://example.com/run/1", source: "watchdog", project: "infra" });
    const text = plainMessage(outboundPayload("imessage", "imessage-me", event));
    expect(text).toBe("[Critical] Disk full\n\nThe volume is at 100 percent.\n\nhttps://example.com/run/1\n\nFrom watchdog / infra");
    expect(emailSubject(outboundPayload("email", "email-me", event, { reminder: 2 }))).toBe("Cresset: [Critical (reminder 2)] Disk full");
  });

  it("texts the summary rather than the report, and cuts a long one at a sentence", async () => {
    const report = await storedEvent({ title: "T", description: "The backup failed.", body: "line\n".repeat(200) });
    expect(plainMessage(outboundPayload("imessage", "imessage-me", report))).not.toContain("line");
    expect(plainMessage(outboundPayload("teams", "teams-me", report))).toContain("line");
    const long = await storedEvent({ title: "T", description: `The volume is full. ${"The writes are failing now. ".repeat(20)}` });
    const sent = outboundPayload("imessage", "imessage-me", long).body;
    expect(sent.length).toBeLessThanOrEqual(280);
    expect(sent.endsWith(".")).toBe(true);
  });

  it("bounds the length and strips control characters", async () => {
    const event = await storedEvent({ title: "T", body: `${"x".repeat(5000)}\u0007` });
    const text = plainMessage(outboundPayload("teams", "teams-me", event), 300);
    expect(text.length).toBeLessThanOrEqual(300);
    expect(text.endsWith("...")).toBe(true);
    expect(text).not.toContain("\u0007");
  });

  it("marks a test message as a test", () => {
    expect(plainMessage(testOutboundPayload("teams", "teams-me"))).toBe("[Test] Cresset test\n\nIf you can read this, Teams delivery works.");
  });
});

describe("postWith", () => {
  it("returns the status, a timeout, or a network error, and never a body", async () => {
    expect(await postWith("https://x.example", {}, 1000, async () => new Response("secret body", { status: 502 }))).toEqual({ ok: false, detail: "http_502" });
    expect(await postWith("https://x.example", {}, 1000, async () => ok(204))).toEqual({ ok: true, detail: "http_204" });
    expect(await postWith("https://x.example", {}, 1000, async () => Promise.reject(new TypeError("boom")))).toEqual({ ok: false, detail: "network" });
    const abort = Object.assign(new Error("deadline"), { name: "TimeoutError" });
    expect(await postWith("https://x.example", {}, 1000, async () => Promise.reject(abort))).toEqual({ ok: false, detail: "timeout" });
  });
});

describe("iMessage sender", () => {
  const payload = testOutboundPayload("imessage", "imessage-me");

  it("sends one plain-text message to the owner's address through the Access-guarded tunnel", () => {
    const { url, init } = imessageRequest(secrets, payload);
    expect(new URL(url).origin + new URL(url).pathname).toBe("https://bb.example.com/api/v1/message/text");
    expect(new URL(url).searchParams.get("password")).toBe(secrets.BLUEBUBBLES_PASSWORD);
    const headers = init.headers as Record<string, string>;
    expect(headers["CF-Access-Client-Id"]).toBe(secrets.BLUEBUBBLES_ACCESS_ID);
    expect(headers["CF-Access-Client-Secret"]).toBe(secrets.BLUEBUBBLES_ACCESS_SECRET);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ chatGuid: "iMessage;-;+15555550123", method: "apple-script" });
    expect(Object.keys(body).sort()).toEqual(["chatGuid", "message", "method", "tempGuid"]);
    expect(String(body.message)).toContain("If you can read this, iMessage delivery works.");
  });

  it("sends and reads messages using a direct BlueBubbles URL without Access headers", async () => {
    const direct = { ...secrets, BLUEBUBBLES_URL: "http://bb.example.com:1234", BLUEBUBBLES_ACCESS_ID: undefined, BLUEBUBBLES_ACCESS_SECRET: undefined };
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ data: { text: "Message text" } }));
    expect(imessageIssue(direct)).toBeUndefined();
    expect(await sendImessage(direct, payload, fetcher)).toEqual({ ok: true, detail: "http_200" });
    expect(await imessageMessageText(direct, "message-id", fetcher)).toBe("Message text");
    expect(fetcher.mock.calls.map(([url, init]) => [new URL(String(url)).pathname, init?.headers])).toEqual([
      ["/api/v1/message/text", { "content-type": "application/json" }],
      ["/api/v1/message/message-id", {}],
    ]);
  });

  it("names a missing or malformed setting without quoting it", () => {
    expect(imessageIssue(secrets)).toBeUndefined();
    expect(imessageIssue({ ...secrets, BLUEBUBBLES_PASSWORD: undefined })).toBe("not_configured");
    expect(imessageIssue({ ...secrets, BLUEBUBBLES_ACCESS_ID: undefined })).toBe("not_configured");
    expect(imessageIssue({ ...secrets, BLUEBUBBLES_ACCESS_SECRET: undefined })).toBe("not_configured");
    expect(imessageIssue({ ...secrets, BLUEBUBBLES_URL: "http://bb.example.com" })).toBe("bad_url");
    expect(imessageIssue({ ...secrets, BLUEBUBBLES_URL: "not a url" })).toBe("bad_url");
    expect(imessageIssue({ ...secrets, IMESSAGE_OWNER_ADDRESS: "a;b" })).toBe("bad_address");
  });

  it("reports the status and never puts a secret in the result", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(ok(200));
    expect(await sendImessage(secrets, payload, fetcher)).toEqual({ ok: true, detail: "http_200" });
    const failed = await sendImessage(secrets, payload, async () => ok(500));
    expect(failed).toEqual({ ok: false, detail: "http_500" });
    expect(JSON.stringify(failed)).not.toContain("placeholder");
    expect(await sendImessage({}, payload, fetcher)).toEqual({ ok: false, detail: "not_configured" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("email sender", () => {
  const payload = testOutboundPayload("email", "email-me");

  it("posts to ForwardEmail with the token as the basic-auth user name", async () => {
    const request = emailRequest(secrets, payload);
    expect((request.headers as Record<string, string>).authorization).toBe(`Basic ${btoa(`${secrets.FORWARDEMAIL_API_TOKEN}:`)}`);
    expect(JSON.parse(String(request.body))).toMatchObject({ from: secrets.EMAIL_FROM, to: secrets.EMAIL_TO, subject: "Cresset: [Test] Cresset test" });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(ok(200));
    expect(await sendEmail(secrets, payload, fetcher)).toEqual({ ok: true, detail: "http_200" });
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://api.forwardemail.net/v1/emails");
  });

  it("refuses to send without a token or with a bad address", async () => {
    expect(emailIssue({ ...secrets, FORWARDEMAIL_API_TOKEN: undefined })).toBe("not_configured");
    expect(emailIssue({ ...secrets, EMAIL_TO: "owner@example.com, other@example.com" })).toBe("bad_address");
    expect(await sendEmail({}, payload, async () => ok())).toEqual({ ok: false, detail: "not_configured" });
  });
});

describe("Teams sender", () => {
  const payload = testOutboundPayload("teams", "teams-me");

  it("accepts only Workflows hosts over https", () => {
    expect(teamsUrlIssue(secrets.TEAMS_WEBHOOK_URL)).toBeUndefined();
    expect(teamsUrlIssue("https://abc.environment.api.powerplatform.com/workflows/x")).toBeUndefined();
    expect(teamsUrlIssue(undefined)).toBe("not_configured");
    expect(teamsUrlIssue("http://prod-00.westus.logic.azure.com/x")).toBe("bad_url");
    expect(teamsUrlIssue("https://evil.example.com/workflows/x")).toBe("bad_url");
    expect(teamsUrlIssue("https://logic.azure.com.evil.example/x")).toBe("bad_url");
    expect(teamsReady({})).toBe(false);
  });

  it("posts one adaptive card and treats 202 as delivered", async () => {
    const body = JSON.parse(teamsBody(payload)) as { type: string; attachments: { contentType: string; content: { body: { text: string }[] } }[] };
    expect(body.type).toBe("message");
    expect(body.attachments[0]?.contentType).toBe("application/vnd.microsoft.card.adaptive");
    expect(body.attachments[0]?.content.body[0]?.text).toContain("Teams delivery works");
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(ok(202));
    expect(await sendTeams(secrets, payload, fetcher)).toEqual({ ok: true, detail: "http_202" });
    expect(await sendTeams({ TEAMS_WEBHOOK_URL: "https://evil.example.com/x" }, payload, fetcher)).toEqual({ ok: false, detail: "bad_url" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("agent helpers", () => {
  it("takes the machine from the source name and judges the connection by the last ping", () => {
    expect(agentMachine("agent-alpha")).toBe("alpha");
    expect(agentMachine("agent-")).toBeUndefined();
    expect(agentMachine("claude-notify")).toBeUndefined();
    expect(agentMachine("agent-Alpha")).toBeUndefined();
    expect(agentState(false, 1000, 1000)).toBe("offline");
    expect(agentState(true, 1000, 1000 + 60_000)).toBe("online");
    expect(agentState(true, 1000, 1000 + 200_000)).toBe("stale");
    expect(agentState(true, undefined, 5)).toBe("stale");
  });

  it("builds a bounded toast with a level from the tier", () => {
    const message = toastMessage("id-1", { title: "x".repeat(300), body: "y".repeat(2000), tier: 1, link: null, reminder: 2 });
    expect(message.level).toBe("critical");
    expect(message.title.length).toBe(120);
    expect(message.body.length).toBe(600);
    expect(toastMessage("id", { title: "t", body: "", tier: 4, link: null, reminder: 0 })).toMatchObject({ level: "info", title: "t" });
  });
});

describe("routing for the new kinds", () => {
  const ctx = { now: new Date("2026-11-14T12:00:00.000Z"), mutes: {}, discordReady: true };
  const event = (overrides: Partial<RoutableEvent> = {}): RoutableEvent => ({ source: "watchdog", host: "alpha", component: "w", class: "down", project: null, kind: "alert", scope: "owner", category: "health", tier: 1, has_body: true, ...overrides });
  const withRule = (route: string, match: Record<string, unknown> = { source: "watchdog" }): RoutingConfig => {
    const config = withPhase5(seedConfig(DEFAULT_PUSH_SETTINGS), "workstation");
    return parseRoutingConfig({ ...config, rules: [{ id: "pick", name: "Pick", match, route }, ...config.rules] });
  };

  it("adds the four channels and routes once, with no rules, and leaves later edits alone", () => {
    const seed = seedConfig(DEFAULT_PUSH_SETTINGS);
    const config = withPhase5(seed);
    expect(config.channels.map((channel) => channel.kind).slice(-4)).toEqual(["imessage", "email", "toast", "teams"]);
    expect(config.channels.slice(-4).every((channel) => channel.audience === "owner")).toBe(true);
    expect(config.rules).toEqual(seed.rules);
    expect(config.routes.find((route) => route.id === "wake-me")).toMatchObject({ steps: [{ channel: "imessage-me" }, { channel: "telegram" }, { channel: "push" }], repeat: { every_min: 10, times: 3 } });
    expect(withPhase5(config)).toBe(config);
    const renamed = parseRoutingConfig({ ...config, channels: config.channels.map((channel) => (channel.id === "imessage-me" ? { ...channel, name: "Mine" } : channel)) });
    expect(withPhase5(renamed).channels.find((channel) => channel.id === "imessage-me")?.name).toBe("Mine");
  });

  it("does not change what the seed routing does with any old event", () => {
    const before = decide(seedConfig(DEFAULT_PUSH_SETTINGS), event({ tier: 2 }), ctx);
    const after = decide(withPhase5(seedConfig(DEFAULT_PUSH_SETTINGS)), event({ tier: 2 }), ctx);
    expect(after.steps).toEqual(before.steps);
    expect(after.route).toEqual(before.route);
  });

  it("validates the toast machine and the repeat settings", () => {
    const base = withPhase5(seedConfig(DEFAULT_PUSH_SETTINGS));
    const channel = (config: unknown) => ({ ...base, channels: [...base.channels, { id: "t2", name: "T2", kind: "toast", config }] });
    expect(parseRoutingConfig(channel({ machine: "bravo" })).channels.at(-1)?.config).toEqual({ machine: "bravo" });
    expect(parseRoutingConfig(channel({})).channels.at(-1)?.config).toEqual({ machine: "" });
    expect(() => parseRoutingConfig(channel({ machine: "Not Valid" }))).toThrow();
    expect(() => parseRoutingConfig(channel({ machine: "bravo", extra: 1 }))).toThrow();
    const withRepeat = (repeat: unknown) => ({ ...base, routes: base.routes.map((route) => (route.id === "wake-me" ? { ...route, repeat } : route)) });
    expect(() => parseRoutingConfig(withRepeat({ every_min: 0, times: 3 }))).toThrow();
    expect(() => parseRoutingConfig(withRepeat({ every_min: 5, times: 11 }))).toThrow();
    expect(() => parseRoutingConfig(withRepeat({ every_min: 5, times: 3, extra: true }))).toThrow();
  });

  it("sends an owner-scope event to every new channel, which the shared-channel guard never blocks", () => {
    for (const [route, kind] of [["wake-me", "imessage"], ["email-low", "email"], ["toast-desk", "toast"], ["teams-self", "teams"]] as const) {
      const decision = decide(withRule(route), event({ scope: "owner" }), ctx);
      expect(decision.route.id).toBe(route);
      expect(decision.steps.find((step) => step.kind === kind)).toMatchObject({ status: "send" });
    }
  });

  it("skips a channel that is not set up and sends the route's fallback instead", () => {
    const config = withRule("email-low");
    const decision = decide(config, event(), { ...ctx, ready: { email: false } });
    expect(decision.steps).toEqual([expect.objectContaining({ channel: "email-me", status: "skipped", reason: "unavailable" }), expect.objectContaining({ channel: "telegram", status: "send", via: "fallback" })]);
    const channel = config.channels.find((candidate) => candidate.id === "email-me")!;
    expect(channelAvailable(channel, { discordReady: true, ready: { email: false } })).toBe(false);
    expect(channelAvailable(channel, { discordReady: true })).toBe(true);
  });

  it("keeps the fallback and the repeat setting on the decision, and names the toast machine", () => {
    const decision = decide(withRule("toast-desk"), event(), ctx);
    expect(decision.steps[0]).toMatchObject({ kind: "toast", machine: "workstation" });
    expect(decision.onFailure.map((step) => step.channel)).toEqual(["telegram"]);
    expect(decide(withRule("wake-me"), event(), ctx).repeat).toEqual({ every_min: 10, times: 3 });
    expect(decide(withRule("email-low"), event(), ctx).repeat).toBeUndefined();
  });

  it("never mutes tier 1 on the new channels but mutes lower tiers with their source", () => {
    const muted = { ...ctx, mutes: { watchdog: "2026-11-15T12:00:00.000Z" } };
    expect(decide(withRule("wake-me"), event({ tier: 1 }), muted).steps.every((step) => step.status === "send")).toBe(true);
    expect(decide(withRule("wake-me"), event({ tier: 3 }), muted).steps.every((step) => step.status === "skipped")).toBe(true);
  });
});

type FakeSocket = { tags: string[]; attachment: unknown; sent: string[]; closed: boolean; send(text: string): void; close(): void; serializeAttachment(value: unknown): void; deserializeAttachment(): unknown };

describe("the new channels through the Hub", () => {
  let db: DatabaseSync;
  let env: Env;
  let hubCtx: DurableObjectState;
  let hub: InstanceType<typeof Hub>;
  let upstream: ReturnType<typeof vi.fn<typeof fetch>>;
  let sockets: FakeSocket[];
  let failBlueBubbles: boolean;
  const admin = "test-admin-placeholder";

  const boot = (extra: Partial<Env> = secrets): void => {
    env = { ADMIN_TOKEN: admin, TELEGRAM_BOT_TOKEN: "test-bot-placeholder", TELEGRAM_WEBHOOK_SECRET: "w", TELEGRAM_CHAT_ID: "123", ...extra } as Env;
    hub = new Hub(hubCtx, env);
  };

  const fakeSocket = (tag: string, onSend?: (text: string) => void): FakeSocket => {
    const socket: FakeSocket = {
      tags: [tag], attachment: { machine: tag, last_seen: Date.now(), db_at: Date.now() }, sent: [], closed: false,
      send(text) { socket.sent.push(text); onSend?.(text); },
      close() { socket.closed = true; },
      serializeAttachment(value) { socket.attachment = value; },
      deserializeAttachment() { return socket.attachment; },
    };
    sockets.push(socket);
    return socket;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-14T12:00:00.000Z"));
    db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    const sql = {
      exec(query: string, ...values: (string | number | null)[]) {
        if (/^\s*(?:CREATE|ALTER)/.test(query)) {
          db.exec(query);
          return { toArray: () => [] };
        }
        const rows = db.prepare(query).all(...values);
        return { toArray: () => rows };
      },
    };
    sockets = [];
    failBlueBubbles = false;
    hubCtx = {
      storage: { sql, setAlarm: vi.fn() },
      blockConcurrencyWhile: async (callback: () => Promise<void>) => callback(),
      getWebSockets: (tag?: string) => sockets.filter((socket) => !socket.closed && (tag === undefined || socket.tags.includes(tag))),
      getWebSocketAutoResponseTimestamp: () => new Date(),
    } as unknown as DurableObjectState;
    upstream = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const text = String(url);
      if (text.startsWith("https://bb.example.com/")) return failBlueBubbles ? ok(500) : ok(200);
      if (text.startsWith("https://api.forwardemail.net/")) return ok(200);
      if (text.includes("logic.azure.com")) return ok(202);
      return Response.json({ ok: true, result: { message_id: 42 } });
    });
    vi.stubGlobal("fetch", upstream);
    boot();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    db.close();
  });

  const request = (path: string, method = "GET", token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> =>
    hub.fetch(new Request(`https://cresset.test${path}`, { method, headers: { "Content-Type": "application/json", ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  const calls = (prefix: string) => upstream.mock.calls.filter(([url]) => String(url).startsWith(prefix));
  const outbox = () => db.prepare("SELECT * FROM outbox ORDER BY created_at, rowid").all() as { state: string; payload: string; attempts: number }[];
  const deliveries = (route: string) => db.prepare("SELECT status, detail FROM deliveries WHERE route = ? ORDER BY rowid").all(route) as { status: string; detail: string }[];

  type State = { version: number; config: RoutingConfig; available: Record<string, boolean>; health: Record<string, { state: string; detail: string }> };
  const routingState = async (): Promise<State> => (await request("/v1/routing", "GET", admin)).json<State>();

  async function pointRule(route: string, source = "watchdog"): Promise<void> {
    const state = await routingState();
    const config = { ...state.config, rules: [{ id: "pick", name: "Pick", enabled: true, match: { source }, route, options: { mute: "respect", quiet: "respect" } }, ...state.config.rules] };
    expect((await request("/v1/routing", "POST", admin, { config, label: "Pick a route", base_version: state.version })).status).toBe(200);
  }

  const sourceToken = async (name = "watchdog"): Promise<string> => (await (await request("/v1/sources", "POST", admin, { name })).json<{ token: string }>()).token;
  const fire = async (token: string, overrides: Record<string, unknown> = {}): Promise<{ id: string }> => (await request("/v1/events", "POST", token, { ...input, scope: "owner", severity: "critical", ...overrides })).json<{ id: string }>();
  const minutes = (n: number) => vi.setSystemTime(new Date(Date.now() + n * 60_000));

  it("starts with the four channels, a route for each, and no rule that uses them", async () => {
    const state = await routingState();
    expect(state.config.channels.map((channel) => channel.id)).toEqual(expect.arrayContaining(["imessage-me", "email-me", "toast-desktop", "teams-me"]));
    expect(state.config.rules.some((rule) => ["wake-me", "email-low", "toast-desk", "teams-self"].includes(rule.route))).toBe(false);
    expect(state.version).toBe(1);
  });

  it("seeds a missing toast route on a Hub with an existing toast channel", async () => {
    const state = await routingState();
    const existing = { id: "toast-workstation", name: "Workstation", kind: "toast", enabled: true, audience: "owner", config: { machine: "workstation" } };
    const config = {
      ...state.config,
      channels: [...state.config.channels.filter((channel) => channel.kind !== "toast"), existing],
      routes: state.config.routes.filter((route) => route.id !== "toast-desk"),
    };
    expect((await request("/v1/routing", "POST", admin, { config, label: "Old config", base_version: state.version })).status).toBe(200);
    db.prepare("DELETE FROM meta WHERE key = 'phase5_seeded'").run();
    boot();
    const upgraded = await routingState();
    expect(upgraded.config.channels.filter((channel) => channel.kind === "toast")).toEqual([existing]);
    expect(upgraded.config.routes.find((route) => route.id === "toast-desk")).toMatchObject({ name: "Workstation", steps: [{ channel: "toast-workstation" }] });
    boot();
    expect(await routingState()).toMatchObject({ version: upgraded.version });
  });

  it("reports each channel's setup: iMessage, email, and Teams from their secrets, the toast from a registered agent", async () => {
    let state = await routingState();
    expect(state.available).toMatchObject({ "imessage-me": true, "email-me": true, "teams-me": true, "toast-desktop": false });
    expect(state.health).toMatchObject({ "imessage-me": { state: "untested" }, "toast-desktop": { state: "needs_setup", detail: "no_agent" } });
    boot({});
    state = await routingState();
    expect(state.available).toMatchObject({ "imessage-me": false, "email-me": false, "teams-me": false });
    expect(state.health).toMatchObject({ "imessage-me": { state: "needs_setup", detail: "not_configured" }, "teams-me": { state: "needs_setup" } });
  });

  it("tests each channel from the Channels page, records the health, and reports a failure", async () => {
    expect(await (await request("/v1/channels/imessage-me/test", "POST", admin, {})).json()).toEqual({ ok: true, detail: "sent" });
    expect(await (await request("/v1/channels/email-me/test", "POST", admin, {})).json()).toEqual({ ok: true, detail: "sent" });
    expect(await (await request("/v1/channels/teams-me/test", "POST", admin, {})).json()).toEqual({ ok: true, detail: "sent" });
    const sent = JSON.parse(String(calls("https://bb.example.com/")[0]?.[1]?.body)) as { message: string };
    expect(sent.message).toContain("[Test] Cresset test");
    expect((await routingState()).health).toMatchObject({ "imessage-me": { state: "ok" }, "email-me": { state: "ok" }, "teams-me": { state: "ok" } });
    failBlueBubbles = true;
    expect(await (await request("/v1/channels/imessage-me/test", "POST", admin, {})).json()).toEqual({ ok: false, detail: "http_500" });
    expect((await routingState()).health["imessage-me"]).toMatchObject({ state: "failing", detail: "http_500" });
    expect((await request("/v1/channels/imessage-me/test", "POST", await sourceToken("other"), {})).status).toBe(401);
    boot({});
    expect(await (await request("/v1/channels/teams-me/test", "POST", admin, {})).json()).toEqual({ ok: false, detail: "not_configured" });
  });

  it("sends a critical owner event to iMessage, Telegram, and push through the Wake me route", async () => {
    await pointRule("wake-me");
    const token = await sourceToken();
    const response = await fire(token, { title: "Disk full" });
    expect(response).toBeTruthy();
    const row = JSON.parse(outbox().find((candidate) => candidate.payload.includes('"imessage"'))?.payload ?? "{}") as Record<string, unknown>;
    expect(row).toMatchObject({ action: "imessage", channel: "imessage-me", tier: 1, title: "Disk full", reminder: 0 });
    expect(calls("https://api.telegram.org/").length).toBeGreaterThan(0);
    await hub.alarm();
    const call = calls("https://bb.example.com/")[0];
    expect(call).toBeDefined();
    expect(deliveries("imessage.send")).toEqual([{ status: "sent", detail: "attempt_1 http_200" }]);
    expect(outbox()[0]?.state).toBe("sent");
    expect((await routingState()).health["imessage-me"]).toMatchObject({ state: "ok" });
  });

  it("retries a failed iMessage, tells Telegram when a critical one fails and has no fallback, and gives up visibly", async () => {
    await pointRule("wake-me");
    failBlueBubbles = true;
    const { id } = await fire(await sourceToken());
    await request(`/v1/events/${id}/ack`, "POST", admin, {});
    const telegramBefore = calls("https://api.telegram.org/").length;
    await hub.alarm();
    expect(outbox()[0]).toMatchObject({ state: "pending", attempts: 1 });
    expect(deliveries("imessage.send")[0]).toEqual({ status: "failed", detail: "attempt_1 http_500" });
    const notices = calls("https://api.telegram.org/").slice(telegramBefore).map(([, init]) => String(init?.body));
    expect(notices.some((body) => body.includes("Could not send to imessage-me"))).toBe(true);
    for (let attempt = 2; attempt <= 6; attempt += 1) {
      minutes(8 * 60);
      await hub.alarm();
    }
    expect(outbox()[0]).toMatchObject({ state: "failed", attempts: 6 });
    const last = String(calls("https://api.telegram.org/").at(-1)?.[1]?.body);
    expect(last).toContain("Gave up sending to imessage-me");
    expect(deliveries("imessage.send").length).toBe(6);
  });

  it("delivers the route's fallback once when a channel fails, so an email problem never swallows the alert", async () => {
    await pointRule("email-low");
    upstream.mockImplementation(async (url) => (String(url).startsWith("https://api.forwardemail.net/") ? ok(503) : Response.json({ ok: true, result: { message_id: 42 } })));
    await fire(await sourceToken(), { severity: "warning" });
    const telegramBefore = calls("https://api.telegram.org/").length;
    await hub.alarm();
    expect(calls("https://api.telegram.org/").length).toBeGreaterThan(telegramBefore);
    expect(deliveries("fallback")).toEqual([{ status: "sent", detail: "telegram" }]);
    minutes(10);
    await hub.alarm();
    expect(deliveries("fallback").length).toBe(1);
    expect((await routingState()).health["email-me"]).toMatchObject({ state: "failing", detail: "http_503" });
  });

  it("falls back at once when a channel is not set up, and shows the skip in the decision", async () => {
    boot({ ...secrets, TEAMS_WEBHOOK_URL: undefined } as unknown as Partial<Env>);
    await pointRule("teams-self");
    const token = await sourceToken();
    await fire(token, { severity: "error" });
    expect(outbox().length).toBe(0);
    expect(calls("https://api.telegram.org/").length).toBeGreaterThan(0);
  });

  it("repeats an unacknowledged critical event on the Wake me schedule, and stops when it is acknowledged", async () => {
    await pointRule("wake-me");
    const token = await sourceToken();
    const { id } = await fire(token, { title: "Disk full" });
    await hub.alarm();
    expect(calls("https://bb.example.com/").length).toBe(1);
    minutes(9);
    await hub.alarm();
    expect(calls("https://bb.example.com/").length).toBe(1);
    minutes(1);
    await hub.alarm();
    expect(calls("https://bb.example.com/").length).toBe(2);
    expect(JSON.parse(String(calls("https://bb.example.com/")[1]?.[1]?.body)).message).toContain("(reminder 1)");
    expect(deliveries("reminder")).toEqual([{ status: "sent", detail: "reminder_1_of_3" }]);
    expect((await request(`/v1/events/${id}/ack`, "POST", admin, {})).status).toBe(200);
    minutes(10);
    await hub.alarm();
    // no third reminder; the one new message is the short "handled" note
    expect(calls("https://bb.example.com/").length).toBe(3);
    expect(JSON.parse(String(calls("https://bb.example.com/")[2]?.[1]?.body)).message).toContain("Handled");
    expect(db.prepare("SELECT COUNT(*) AS n FROM reminders").get()).toEqual({ n: 0 });
  });

  it("stops after the configured number of repeats", async () => {
    await pointRule("wake-me");
    await fire(await sourceToken());
    for (let step = 0; step < 6; step += 1) {
      minutes(10);
      await hub.alarm();
      await hub.alarm();
    }
    expect(deliveries("reminder").length).toBe(3);
    expect(calls("https://bb.example.com/").length).toBe(4);
  });

  describe("desktop agent", () => {
    it("accepts only a source named agent-<machine> on an upgrade request", async () => {
      expect((await request("/v1/agent/ws")).status).toBe(401);
      const plain = await sourceToken("claude-notify");
      expect((await request("/v1/agent/ws", "GET", plain, undefined, { Upgrade: "websocket" })).status).toBe(403);
      const agent = await sourceToken("agent-alpha");
      expect((await request("/v1/agent/ws", "GET", agent)).status).toBe(426);
      expect((await request("/v1/agent/ws", "GET", admin, undefined, { Upgrade: "websocket" })).status).toBe(401);
    });

    it("registers an agent from its hello, throttles heartbeat writes, and marks a closed agent offline", async () => {
      db.prepare("INSERT INTO agents (machine, os, version, toasts, first_seen, connected_at, last_seen, disconnected_at) VALUES ('alpha', '', '', 1, ?, ?, ?, NULL)").run(new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
      const socket = fakeSocket("alpha");
      hub.webSocketMessage(socket as unknown as WebSocket, JSON.stringify({ t: "hello", os: "windows", version: "1.0.0", toast: true }));
      expect(db.prepare("SELECT os, version FROM agents WHERE machine = 'alpha'").get()).toEqual({ os: "windows", version: "1.0.0" });
      const stamp = db.prepare("SELECT last_seen FROM agents WHERE machine = 'alpha'").get();
      minutes(1);
      hub.webSocketMessage(socket as unknown as WebSocket, JSON.stringify({ t: "hb" }));
      expect(db.prepare("SELECT last_seen FROM agents WHERE machine = 'alpha'").get()).toEqual(stamp);
      minutes(5);
      hub.webSocketMessage(socket as unknown as WebSocket, JSON.stringify({ t: "hb", uptime_s: 400 }));
      expect(db.prepare("SELECT last_seen FROM agents WHERE machine = 'alpha'").get()).not.toEqual(stamp);
      hub.webSocketMessage(socket as unknown as WebSocket, "not json");
      hub.webSocketMessage(socket as unknown as WebSocket, JSON.stringify({ t: "hello", os: 5 }));
      const online = await routingState();
      expect(online.health["toast-desktop"]).toMatchObject({ state: "ok" });
      hub.webSocketClose(socket as unknown as WebSocket);
      expect(db.prepare("SELECT disconnected_at FROM agents WHERE machine = 'alpha'").get()?.disconnected_at).toBeTruthy();
    });

    it("shows a toast on the connected agent, and counts the acknowledgment as delivery", async () => {
      db.prepare("INSERT INTO agents (machine, os, version, toasts, first_seen, connected_at, last_seen, disconnected_at) VALUES ('alpha', 'windows', '1.0.0', 1, ?, ?, ?, NULL)").run(new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
      const socket = fakeSocket("alpha", (text) => {
        const message = JSON.parse(text) as { t: string; id: string };
        if (message.t === "toast") hub.webSocketMessage(socket as unknown as WebSocket, JSON.stringify({ t: "ack", id: message.id, ok: true }));
      });
      expect(await (await request("/v1/channels/toast-desktop/test", "POST", admin, {})).json()).toEqual({ ok: true, detail: "sent" });
      const shown = JSON.parse(socket.sent[0] ?? "{}") as Record<string, unknown>;
      expect(shown).toMatchObject({ t: "toast", title: "Cresset test", level: "info" });
      await pointRule("toast-desk");
      await fire(await sourceToken(), { severity: "error", title: "Build broke" });
      await hub.alarm();
      expect(deliveries("toast.send")).toEqual([{ status: "sent", detail: "attempt_1 shown" }]);
      expect(socket.sent.length).toBe(2);
    });

    it("reports an offline agent as a failed delivery that is retried and falls back", async () => {
      db.prepare("INSERT INTO agents (machine, os, version, toasts, first_seen, connected_at, last_seen, disconnected_at) VALUES ('alpha', 'windows', '1.0.0', 1, ?, ?, ?, ?)").run(new Date().toISOString(), new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
      expect(await (await request("/v1/channels/toast-desktop/test", "POST", admin, {})).json()).toEqual({ ok: false, detail: "agent_offline" });
      expect((await routingState()).health["toast-desktop"]).toMatchObject({ state: "offline", detail: "agent_offline" });
      await pointRule("toast-desk");
      await fire(await sourceToken(), { severity: "warning" });
      const telegramBefore = calls("https://api.telegram.org/").length;
      await hub.alarm();
      expect(deliveries("toast.send")).toEqual([{ status: "failed", detail: "attempt_1 agent_offline" }]);
      expect(calls("https://api.telegram.org/").length).toBeGreaterThan(telegramBefore);
      expect(outbox()[0]?.state).toBe("pending");
    });

    it("answers with a failure when the agent reports one", async () => {
      db.prepare("INSERT INTO agents (machine, os, version, toasts, first_seen, connected_at, last_seen, disconnected_at) VALUES ('alpha', 'windows', '1.0.0', 1, ?, ?, ?, NULL)").run(new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
      const socket = fakeSocket("alpha", (text) => {
        const message = JSON.parse(text) as { id: string };
        hub.webSocketMessage(socket as unknown as WebSocket, JSON.stringify({ t: "ack", id: message.id, ok: false, detail: "toast_blocked" }));
      });
      expect(await (await request("/v1/channels/toast-desktop/test", "POST", admin, {})).json()).toEqual({ ok: false, detail: "toast_blocked" });
    });
  });
});
