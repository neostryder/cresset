import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/types";
import { input } from "./fixtures";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

describe("owner-only sources", () => {
  let db: DatabaseSync;
  let hub: InstanceType<typeof Hub>;
  const admin = "test-admin-placeholder";

  beforeEach(() => {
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
    const ctx = { storage: { sql, setAlarm: vi.fn() }, blockConcurrencyWhile: async (callback: () => Promise<void>) => callback() } as unknown as DurableObjectState;
    const env = { ADMIN_TOKEN: admin, TELEGRAM_BOT_TOKEN: "test-bot-placeholder", TELEGRAM_WEBHOOK_SECRET: "test-webhook-placeholder", TELEGRAM_CHAT_ID: "123" } as Env;
    hub = new Hub(ctx, env);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ ok: true, result: { message_id: 42 } })));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    db.close();
  });

  const request = (path: string, method = "GET", token?: string, body?: unknown): Promise<Response> =>
    hub.fetch(new Request(`https://cresset.test${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));

  async function mint(name: string, extra: Record<string, unknown> = {}): Promise<string> {
    const response = await request("/v1/sources", "POST", admin, { name, ...extra });
    expect(response.status).toBe(201);
    return (await response.json<{ token: string }>()).token;
  }

  const storedScope = (title: string) => db.prepare("SELECT scope FROM events WHERE title = ?").get(title)?.scope;

  it("leaves the scope a normal source asks for alone", async () => {
    const token = await mint("watchdog");
    expect((await request("/v1/events", "POST", token, { ...input, title: "Plain", scope: "community" })).status).toBe(201);
    expect(storedScope("Plain")).toBe("community");
  });

  it("forces every event from an owner-only source to owner scope", async () => {
    const token = await mint("release-job", { owner_only: true });
    expect((await request("/v1/events", "POST", token, { ...input, title: "Asked for community", scope: "community" })).status).toBe(201);
    expect((await request("/v1/events", "POST", token, { ...input, title: "Asked for admins", scope: "admins", component: "other" })).status).toBe(201);
    expect(storedScope("Asked for community")).toBe("owner");
    expect(storedScope("Asked for admins")).toBe("owner");
  });

  it("turns the flag on and off for an existing source, for the admin only", async () => {
    const token = await mint("gce");
    expect((await request("/v1/sources/gce/owner-only", "POST", token, { owner_only: true })).status).toBe(401);
    expect((await request("/v1/sources/gce/owner-only", "POST", undefined, { owner_only: true })).status).toBe(401);
    expect((await request("/v1/sources/nobody/owner-only", "POST", admin, { owner_only: true })).status).toBe(404);
    expect((await request("/v1/sources/gce/owner-only", "POST", admin, { owner_only: "yes" })).status).toBeGreaterThanOrEqual(400);

    expect(await (await request("/v1/sources/gce/owner-only", "POST", admin, { owner_only: true })).json()).toEqual({ name: "gce", owner_only: true });
    await request("/v1/events", "POST", token, { ...input, title: "After on", scope: "community" });
    expect(storedScope("After on")).toBe("owner");

    await request("/v1/sources/gce/owner-only", "POST", admin, { owner_only: false });
    await request("/v1/events", "POST", token, { ...input, title: "After off", scope: "community", component: "other" });
    expect(storedScope("After off")).toBe("community");
  });

  it("lists sources with the flag and without any token hash", async () => {
    await mint("watchdog");
    await mint("release-job", { owner_only: true });
    expect((await request("/v1/sources", "GET")).status).toBe(401);
    const token = await mint("agentless");
    expect((await request("/v1/sources", "GET", token)).status).toBe(401);
    const listed = await (await request("/v1/sources", "GET", admin)).json<{ sources: Record<string, unknown>[] }>();
    expect(listed.sources.map((row) => [row.name, row.owner_only])).toEqual([["agentless", false], ["release-job", true], ["watchdog", false]]);
    expect(JSON.stringify(listed)).not.toContain("token_hash");
  });
});
