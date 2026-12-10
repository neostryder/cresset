import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, vi } from "vitest";
import type { RoutingConfig } from "../src/routing";
import type { Env } from "../src/types";
import { input } from "./fixtures";

export type FakeSocket = { tags: string[]; attachment: unknown; sent: string[]; closed: boolean; send(text: string): void; close(): void; serializeAttachment(value: unknown): void; deserializeAttachment(): unknown };

export const secrets = {
  BLUEBUBBLES_URL: "https://bb.example.com",
  BLUEBUBBLES_PASSWORD: "test-bb-password-placeholder",
  BLUEBUBBLES_ACCESS_ID: "test-access-id-placeholder",
  BLUEBUBBLES_ACCESS_SECRET: "test-access-secret-placeholder",
  IMESSAGE_OWNER_ADDRESS: "+15555550123",
  FORWARDEMAIL_API_TOKEN: "test-mail-token-placeholder",
  EMAIL_FROM: "alerts@example.com",
  EMAIL_TO: "owner@example.com",
  TEAMS_WEBHOOK_URL: "https://prod-00.westus.logic.azure.com/workflows/test-flow-placeholder",
  BLUEBUBBLES_WEBHOOK_SECRET: "test-bb-hook-placeholder",
};

export const ADMIN = "test-admin-placeholder";

type HubClass = new (ctx: DurableObjectState, env: Env) => { fetch(request: Request): Promise<Response>; alarm(): Promise<void> };

/**
 * One Hub on an in-memory SQLite database with a fake clock and a stubbed network, shared by the Phase 8 test files.
 * Call it inside a `describe`; the hooks it registers rebuild everything for each test. Write counts are kept in `writes`.
 */
export function useHub(Hub: HubClass, start = "2026-11-14T19:00:00.000Z") {
  const h = {
    db: undefined as unknown as DatabaseSync,
    env: undefined as unknown as Env,
    hub: undefined as unknown as InstanceType<HubClass>,
    ctx: undefined as unknown as DurableObjectState,
    upstream: undefined as unknown as ReturnType<typeof vi.fn<typeof fetch>>,
    sockets: [] as FakeSocket[],
    writes: 0,
    failing: new Set<string>(),
    boot(extra: Partial<Env> = secrets as Partial<Env>): void {
      h.env = { ADMIN_TOKEN: ADMIN, TELEGRAM_BOT_TOKEN: "test-bot-placeholder", TELEGRAM_WEBHOOK_SECRET: "w", TELEGRAM_CHAT_ID: "123", ...extra } as Env;
      h.hub = new Hub(h.ctx, h.env);
    },
    request(path: string, method = "GET", token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
      return h.hub.fetch(new Request(`https://cresset.test${path}`, { method, headers: { "Content-Type": "application/json", ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    },
    calls(prefix: string) {
      return h.upstream.mock.calls.filter(([url]) => String(url).startsWith(prefix));
    },
    telegramBodies(): string[] {
      return h.calls("https://api.telegram.org/").map(([, init]) => String(init?.body));
    },
    minutes(n: number): void {
      vi.setSystemTime(new Date(Date.now() + n * 60_000));
    },
    deliveries(route: string) {
      return h.db.prepare("SELECT status, detail FROM deliveries WHERE route = ? ORDER BY rowid").all(route) as { status: string; detail: string }[];
    },
    events(source?: string) {
      const rows = (source === undefined ? h.db.prepare("SELECT * FROM events ORDER BY created_at, rowid") : h.db.prepare("SELECT * FROM events WHERE source = ? ORDER BY created_at, rowid")).all(...(source === undefined ? [] : [source]));
      return rows as { id: string; source: string; title: string; description: string; tier: number; kind: string; state: string; fingerprint: string; flap_key: string | null; link: string | null; resolution: string | null; acked_via: string | null; component: string; class: string }[];
    },
    reminders() {
      return h.db.prepare("SELECT * FROM reminders").all() as { event_id: string; next_at: string; sent: number; rung: number }[];
    },
    async sourceToken(name = "watchdog", extra: Record<string, unknown> = {}): Promise<string> {
      return (await (await h.request("/v1/sources", "POST", ADMIN, { name, ...extra })).json<{ token: string }>()).token;
    },
    async fire(token: string, overrides: Record<string, unknown> = {}): Promise<{ id: string; collapsed?: boolean; delivered: boolean; deduped: boolean }> {
      return (await h.request("/v1/events", "POST", token, { ...input, scope: "owner", severity: "critical", ...overrides })).json();
    },
    async routingState(): Promise<{ version: number; config: RoutingConfig; available: Record<string, boolean>; health: Record<string, { state: string; detail: string }> }> {
      return (await h.request("/v1/routing", "GET", ADMIN)).json();
    },
    async saveConfig(change: (config: RoutingConfig) => RoutingConfig, label = "Test edit"): Promise<void> {
      const state = await h.routingState();
      const response = await h.request("/v1/routing", "POST", ADMIN, { config: change(state.config), label, base_version: state.version });
      if (response.status !== 200) throw new Error(`routing save failed: ${response.status} ${await response.text()}`);
    },
    fakeSocket(tag: string, onSend?: (text: string) => void): FakeSocket {
      const socket: FakeSocket = {
        tags: [tag], attachment: { machine: tag, last_seen: Date.now(), db_at: Date.now() }, sent: [], closed: false,
        send(text) { socket.sent.push(text); onSend?.(text); },
        close() { socket.closed = true; },
        serializeAttachment(value) { socket.attachment = value; },
        deserializeAttachment() { return socket.attachment; },
      };
      h.sockets.push(socket);
      return socket;
    },
  };

  let background: Promise<unknown>[];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(start));
    h.db = new DatabaseSync(":memory:");
    h.db.exec("PRAGMA foreign_keys = ON");
    h.writes = 0;
    background = [];
    h.sockets = [];
    h.failing = new Set();
    const sql = {
      exec(query: string, ...raw: (string | number | null | ArrayBuffer)[]) {
        const values = raw.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value)) as (string | number | null)[];
        if (/^\s*(?:CREATE|ALTER)/.test(query)) {
          h.db.exec(query);
          return { toArray: () => [] };
        }
        const statement = h.db.prepare(query);
        if (/^\s*(?:INSERT|UPDATE|DELETE)/i.test(query)) {
          h.writes += Number(statement.run(...values).changes);
          return { toArray: () => [] };
        }
        const rows = statement.all(...values);
        return { toArray: () => rows };
      },
    };
    h.ctx = {
      storage: {
        sql,
        setAlarm: vi.fn(),
        transactionSync<T>(callback: () => T): T {
          h.db.exec("BEGIN");
          try {
            const result = callback();
            h.db.exec("COMMIT");
            return result;
          } catch (error) {
            h.db.exec("ROLLBACK");
            throw error;
          }
        },
      },
      blockConcurrencyWhile: async (callback: () => Promise<void>) => callback(),
      waitUntil: (work: Promise<unknown>) => { background.push(work); },
      getWebSockets: (tag?: string) => h.sockets.filter((socket) => !socket.closed && (tag === undefined || socket.tags.includes(tag))),
      getWebSocketAutoResponseTimestamp: () => new Date(),
    } as unknown as DurableObjectState;
    h.upstream = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const text = String(url);
      for (const prefix of h.failing) if (text.startsWith(prefix)) return new Response("{}", { status: 500 });
      if (text.startsWith("https://bb.example.com/") || text.startsWith("https://api.forwardemail.net/")) return new Response("{}", { status: 200 });
      if (text.includes("logic.azure.com")) return new Response(null, { status: 202 });
      return Response.json({ ok: true, result: { message_id: 42 } });
    });
    vi.stubGlobal("fetch", h.upstream);
    h.boot();
  });

  afterEach(async () => {
    await Promise.all(background);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    h.db.close();
  });

  return h;
}
