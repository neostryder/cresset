import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentDetailSchema, agentMessageSchema, parseAgentDetail } from "../src/agents";
import type { Env } from "../src/types";
import { input } from "./fixtures";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

type FakeSocket = { tags: string[]; attachment: unknown; sent: string[]; closed: boolean; send(text: string): void; close(): void; serializeAttachment(value: unknown): void; deserializeAttachment(): unknown };
type AgentRow = { machine: string; version: string; state: string; detail: ReturnType<typeof parseAgentDetail> };

const status = (over: Record<string, unknown> = {}) => ({
  spool: { depth: 0, oldest_s: null, dead: 0, held: false },
  intake: { on: true, port: 47311 },
  investigations: { handler: true, running: false },
  collectors: { eventlog: { state: "off", last_event_at: null, detail: "" }, notifications: { state: "unconfigured", last_event_at: null, detail: "" } },
  ...over,
});

describe("agent status and the phase 6 routes", () => {
  let db: DatabaseSync;
  let hub: InstanceType<typeof Hub>;
  let sockets: FakeSocket[];
  const admin = "test-admin-placeholder";

  const fakeSocket = (tag: string): FakeSocket => {
    const socket: FakeSocket = {
      tags: [tag], attachment: { machine: tag, last_seen: Date.now(), db_at: Date.now() }, sent: [], closed: false,
      send(text) { socket.sent.push(text); },
      close() { socket.closed = true; },
      serializeAttachment(value) { socket.attachment = value; },
      deserializeAttachment() { return socket.attachment; },
    };
    sockets.push(socket);
    return socket;
  };
  const say = (socket: FakeSocket, message: unknown) => hub.webSocketMessage(socket as unknown as WebSocket, JSON.stringify(message));
  const seed = (machine = "alpha") => {
    const at = new Date().toISOString();
    db.prepare("INSERT INTO agents (machine, os, version, toasts, first_seen, connected_at, last_seen, disconnected_at) VALUES (?, '', '', 1, ?, ?, ?, NULL)").run(machine, at, at, at);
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
    const ctx = {
      storage: { sql, setAlarm: vi.fn() },
      blockConcurrencyWhile: async (callback: () => Promise<void>) => callback(),
      getWebSockets: (tag?: string) => sockets.filter((socket) => !socket.closed && (tag === undefined || socket.tags.includes(tag))),
      getWebSocketAutoResponseTimestamp: () => new Date(),
    } as unknown as DurableObjectState;
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ ok: true, result: { message_id: 42 } })));
    hub = new Hub(ctx, { ADMIN_TOKEN: admin, TELEGRAM_BOT_TOKEN: "b", TELEGRAM_WEBHOOK_SECRET: "w", TELEGRAM_CHAT_ID: "123" } as Env);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    db.close();
  });

  const request = (path: string, method = "GET", token?: string, body?: unknown): Promise<Response> =>
    hub.fetch(new Request(`https://cresset.test${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  const sourceToken = async (name: string, ownerOnly = false): Promise<string> => (await (await request("/v1/sources", "POST", admin, { name, owner_only: ownerOnly })).json<{ token: string }>()).token;
  const agents = async (): Promise<AgentRow[]> => (await (await request("/v1/routing", "GET", admin)).json<{ agents: AgentRow[] }>()).agents;
  const minutes = (n: number) => vi.setSystemTime(new Date(Date.now() + n * 60_000));

  describe("status in the heartbeat", () => {
    it("accepts a bounded status block and refuses extra fields or oversized values", () => {
      expect(agentMessageSchema.safeParse({ t: "hello", os: "windows", version: "1.1.0", toast: true, status: status() }).success).toBe(true);
      expect(agentMessageSchema.safeParse({ t: "hb", status: status(), force: true }).success).toBe(true);
      expect(agentMessageSchema.safeParse({ t: "hb", status: status({ extra: 1 }) }).success).toBe(false);
      expect(agentMessageSchema.safeParse({ t: "hb", status: status({ spool: { depth: -1, oldest_s: null, dead: 0, held: false } }) }).success).toBe(false);
      expect(agentMessageSchema.safeParse({ t: "hb", status: status({ collectors: { eventlog: { state: "hacked", last_event_at: null, detail: "" } } }) }).success).toBe(false);
      expect(agentDetailSchema.safeParse(status()).success).toBe(true);
    });

    it("keeps only well-formed saved status when reading it back", () => {
      expect(parseAgentDetail(null)).toBeNull();
      expect(parseAgentDetail("{broken")).toBeNull();
      expect(parseAgentDetail(JSON.stringify({ spool: "no" }))).toBeNull();
      expect(parseAgentDetail(JSON.stringify(status()))?.spool?.depth).toBe(0);
    });

    it("stores the status from hello and shows it with the agent, including spool depth and collector state", async () => {
      seed();
      const socket = fakeSocket("alpha");
      say(socket, { t: "hello", os: "windows", version: "1.1.0", toast: true, status: status({ spool: { depth: 3, oldest_s: 70, dead: 1, held: false } }) });
      const [row] = await agents();
      expect(row).toMatchObject({ machine: "alpha", version: "1.1.0" });
      expect(row!.detail).toMatchObject({ spool: { depth: 3, oldest_s: 70, dead: 1 }, intake: { on: true, port: 47311 }, collectors: { eventlog: { state: "off" } } });
    });

    it("writes a changed status at most once a minute, and a forced one after five seconds", async () => {
      seed();
      const socket = fakeSocket("alpha");
      say(socket, { t: "hello", os: "windows", version: "1.1.0", toast: true, status: status() });
      const depth = async () => (await agents())[0]!.detail?.spool?.depth;
      vi.setSystemTime(Date.now() + 20_000);
      say(socket, { t: "hb", status: status({ spool: { depth: 9, oldest_s: 5, dead: 0, held: false } }) });
      expect(await depth()).toBe(0);
      vi.setSystemTime(Date.now() + 45_000);
      say(socket, { t: "hb", status: status({ spool: { depth: 9, oldest_s: 5, dead: 0, held: false } }) });
      expect(await depth()).toBe(9);
      vi.setSystemTime(Date.now() + 2_000);
      say(socket, { t: "hb", status: status({ spool: { depth: 11, oldest_s: 5, dead: 0, held: false } }), force: true });
      expect(await depth()).toBe(9);
      vi.setSystemTime(Date.now() + 4_000);
      say(socket, { t: "hb", status: status({ spool: { depth: 11, oldest_s: 5, dead: 0, held: false } }), force: true });
      expect(await depth()).toBe(11);
    });

    it("does not write at all for an unchanged status before the heartbeat interval", async () => {
      seed();
      const socket = fakeSocket("alpha");
      say(socket, { t: "hello", os: "windows", version: "1.1.0", toast: true, status: status() });
      const before = db.prepare("SELECT last_seen FROM agents WHERE machine = 'alpha'").get();
      minutes(2);
      say(socket, { t: "hb", status: status(), force: true });
      expect(db.prepare("SELECT last_seen FROM agents WHERE machine = 'alpha'").get()).toEqual(before);
    });
  });

  describe("collector switch route", () => {
    it("tells the connected agent to switch a collector, for the admin only", async () => {
      seed();
      const socket = fakeSocket("alpha");
      expect((await request("/v1/agents/alpha/collectors/eventlog", "POST", undefined, { on: true })).status).toBe(401);
      expect((await request("/v1/agents/alpha/collectors/eventlog", "POST", await sourceToken("agent-alpha"), { on: true })).status).toBe(401);
      const reply = await request("/v1/agents/alpha/collectors/eventlog", "POST", admin, { on: true });
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual({ ok: true, machine: "alpha", name: "eventlog", on: true });
      expect(socket.sent.map((text) => JSON.parse(text))).toEqual([{ t: "collector", name: "eventlog", on: true }]);
    });

    it("refuses an unknown collector or machine, a bad body, and an offline agent", async () => {
      seed();
      expect((await request("/v1/agents/alpha/collectors/screenshots", "POST", admin, { on: true })).status).toBe(404);
      expect((await request("/v1/agents/nobody/collectors/eventlog", "POST", admin, { on: true })).status).toBe(404);
      expect((await request("/v1/agents/alpha/collectors/eventlog", "POST", admin, { on: "yes" })).status).toBe(400);
      expect((await request("/v1/agents/alpha/collectors/eventlog", "POST", admin, { on: true })).status).toBe(409);
    });
  });

  describe("investigations through an agent's own token", () => {
    const requestInvestigation = async (title: string, source = "watchdog"): Promise<{ eventId: string; investigationId: string }> => {
      const token = await sourceToken(source);
      const event = await (await request("/v1/events", "POST", token, { ...input, severity: "error", title })).json<{ id: string }>();
      const made = await (await request(`/v1/events/${event.id}/investigate`, "POST", admin, {})).json<{ investigation: { id: string } }>();
      return { eventId: event.id, investigationId: made.investigation.id };
    };

    it("lists only the requested ones, claims under the agent's own name, and returns the packet", async () => {
      const { investigationId } = await requestInvestigation("Disk is full");
      const agent = await sourceToken("agent-alpha");
      const listed = await (await request("/v1/investigations?state=fixed", "GET", agent)).json<{ investigations: { id: string; state: string }[] }>();
      expect(listed.investigations.map((item) => [item.id, item.state])).toEqual([[investigationId, "requested"]]);
      const claim = await request(`/v1/investigations/${investigationId}/claim`, "POST", agent, { agent: "someone-else", model: "gpt" });
      expect(claim.status).toBe(200);
      const body = await claim.json<{ investigation: { agent: string; state: string }; packet: { title: string } }>();
      expect(body.investigation).toMatchObject({ agent: "agent-alpha", state: "claimed" });
      expect(body.packet.title).toBe("Disk is full");
      expect((await request("/v1/investigations", "GET", agent)).status).toBe(200);
    });

    it("lets the agent report only on what it claimed, and a fixed report resolves the event", async () => {
      const { investigationId, eventId } = await requestInvestigation("Service stuck");
      const agent = await sourceToken("agent-alpha");
      const other = await sourceToken("agent-bravo");
      await request(`/v1/investigations/${investigationId}/claim`, "POST", agent, {});
      expect((await request(`/v1/investigations/${investigationId}/report`, "POST", other, { state: "fixed", summary: "x" })).status).toBe(404);
      expect((await request(`/v1/investigations/${investigationId}/claim`, "POST", other, {})).status).toBeGreaterThanOrEqual(400);
      const done = await request(`/v1/investigations/${investigationId}/report`, "POST", agent, { state: "fixed", summary: "Restarted the service." });
      expect(done.status).toBe(200);
      expect((await (await request(`/v1/events/${eventId}`, "GET", admin)).json<{ state: string }>()).state).toBe("resolved");
    });

    it("keeps an ordinary source and an anonymous caller out", async () => {
      const { investigationId } = await requestInvestigation("Plain");
      const plain = await sourceToken("claude-notify");
      for (const token of [plain, undefined]) {
        expect((await request("/v1/investigations", "GET", token)).status).toBe(401);
        expect((await request(`/v1/investigations/${investigationId}/claim`, "POST", token, {})).status).toBe(401);
        expect((await request(`/v1/investigations/${investigationId}/report`, "POST", token, { state: "failed", summary: "x" })).status).toBe(401);
      }
    });
  });

  describe("collector sources", () => {
    it("forces owner scope on an owner-only collector source, so toast text never reaches a shared channel", async () => {
      const token = await sourceToken("alpha-notifications", true);
      const posted = await request("/v1/events", "POST", token, { ...input, scope: "community", title: "Example: notification" });
      expect(posted.status).toBeLessThan(300);
      const { id } = await posted.json<{ id: string }>();
      expect((await (await request(`/v1/events/${id}`, "GET", admin)).json<{ scope: string; source: string }>())).toMatchObject({ scope: "owner", source: "alpha-notifications" });
    });
  });
});
