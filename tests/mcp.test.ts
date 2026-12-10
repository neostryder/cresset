import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTEGRATION_MD } from "../src/integration-doc";
import { TOOL_SCOPES, mcpInstructions } from "../src/mcp";
import type { Env } from "../src/types";
import { input } from "./fixtures";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");
const { default: app } = await import("../src/worker");

type Rpc = { status: number; body: { result?: Record<string, unknown>; error?: { code: number; message: string } } };
type ToolOut = { isError: boolean; data: Record<string, unknown> };

describe("MCP endpoint", () => {
  let db: DatabaseSync;
  let env: Env;
  let hub: InstanceType<typeof Hub>;
  const admin = "test-admin-placeholder";
  let agent: string;
  let sender: string;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-07T12:00:00.000Z"));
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
    const ctx = { storage: { sql, setAlarm: vi.fn() }, blockConcurrencyWhile: async (callback: () => Promise<void>) => callback(), waitUntil: vi.fn() } as unknown as DurableObjectState;
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (url) => Response.json({ ok: true, result: String(url).endsWith("/sendMessage") ? { message_id: 42 } : true })));
    const bare = { ADMIN_TOKEN: admin, TELEGRAM_BOT_TOKEN: "test-bot-placeholder", TELEGRAM_WEBHOOK_SECRET: "w", TELEGRAM_CHAT_ID: "123", DISCORD_ADAPTER_URL: "https://adapter.example.com/cresset", DISCORD_ADAPTER_SECRET: "test-adapter-placeholder" } as Env;
    hub = new Hub(ctx, bare);
    env = { ...bare, HUB: { idFromName: () => "hub", get: () => ({ fetch: (request: Request) => hub.fetch(request) }) } } as unknown as Env;
    agent = await mint("claude-test", "agent");
    sender = await mint("sender-test", "send");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    db.close();
  });

  const rest = (path: string, method = "GET", token?: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    return Promise.resolve(app.fetch(new Request(`https://cresset.test${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env));
  };

  async function mint(name: string, scope: "send" | "agent"): Promise<string> {
    const response = await rest("/v1/sources", "POST", admin, { name, scope });
    return (await response.json<{ token: string }>()).token;
  }

  async function rpc(token: string | undefined, method: string, params?: unknown, id = 1): Promise<Rpc> {
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await app.fetch(new Request("https://cresset.test/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }) }), env);
    const text = await response.text();
    const payload = response.headers.get("content-type")?.includes("event-stream") ? (/^data: (.*)$/m.exec(text)?.[1] ?? "{}") : text;
    return { status: response.status, body: JSON.parse(payload) as Rpc["body"] };
  }

  async function tool(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolOut & { status: number }> {
    const reply = await rpc(token, "tools/call", { name, arguments: args });
    const result = reply.body.result as { isError?: boolean; content?: { text: string }[] } | undefined;
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
    } catch {
      data = { raw: result?.content?.[0]?.text };
    }
    return { status: reply.status, isError: result?.isError === true || reply.body.error !== undefined, data: reply.body.error ? { error: reply.body.error.message } : data };
  }

  const ownerRule = { id: "agent-rule", name: "Agent rule", match: { source: "sender-test" }, route: "log-only" };

  describe("protocol and authentication", () => {
    it("answers 401 with no token, a malformed token, or an unknown token", async () => {
      expect((await rpc(undefined, "tools/list")).status).toBe(401);
      expect((await rpc("not-a-token", "tools/list")).status).toBe(401);
      expect((await rpc(`cra_${"A".repeat(43)}`, "tools/list")).status).toBe(401);
    });

    it("runs initialize, lists tools, and calls a tool", async () => {
      const init = await rpc(agent, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
      expect(init.status).toBe(200);
      expect(init.body.result).toMatchObject({ serverInfo: { name: "cresset" } });
      expect(String(init.body.result?.instructions).length).toBeGreaterThan(10);
      const list = await rpc(agent, "tools/list");
      const names = ((list.body.result?.tools ?? []) as { name: string }[]).map((entry) => entry.name).sort();
      expect(names).toEqual(Object.keys(TOOL_SCOPES).sort());
      const schema = ((list.body.result?.tools ?? []) as { name: string; inputSchema: { type: string } }[]).find((entry) => entry.name === "cresset_notify");
      expect(schema?.inputSchema.type).toBe("object");
      const status = await tool(agent, "cresset_status");
      expect(status.isError).toBe(false);
      expect(status.data).toMatchObject({ you: { scope: "agent", name: "claude-test" }, routing: { version: 1 }, proposals_pending: 0 });
    });

    it("serves the canonical guide as a resource and a tool", async () => {
      const resource = await rpc(agent, "resources/read", { uri: "cresset://docs/integration" });
      expect((resource.body.result?.contents as { text: string }[])[0]?.text).toBe(INTEGRATION_MD);
      const docs = await rpc(sender, "tools/call", { name: "cresset_docs", arguments: {} });
      expect(JSON.stringify(docs.body.result)).toContain("Cresset");
      expect(mcpInstructions("# T\n\n## Agent quick start\n\nDo this.\n\n## Next\n\nno")).toBe("Do this.");
    });

    it("rejects other HTTP verbs without crashing", async () => {
      const response = await app.fetch(new Request("https://cresset.test/mcp", { method: "GET", headers: { Authorization: `Bearer ${agent}`, Accept: "text/event-stream" } }), env);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
    });
  });

  describe("scope enforcement", () => {
    const calls: Record<string, Record<string, unknown>> = {
      cresset_notify: { title: "t", description: "d" },
      cresset_ask: { project: "p", title: "q", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] },
      cresset_list_events: {},
      cresset_get_event: { id: "11111111-2222-3333-4444-555555555555" },
      cresset_ack: { id: "11111111-2222-3333-4444-555555555555" },
      cresset_snooze: { id: "11111111-2222-3333-4444-555555555555" },
      cresset_resolve: { id: "11111111-2222-3333-4444-555555555555", resolution: "done" },
      cresset_investigate: { id: "11111111-2222-3333-4444-555555555555" },
      cresset_status: {},
      cresset_integrations: {},
      cresset_automation: {},
      cresset_channels: {},
      cresset_routes: {},
      cresset_route_preview: {},
      cresset_route_propose: { label: "x", changes: [{ op: "set_default_route", id: "digest" }] },
      cresset_docs: {},
    };

    it("covers every tool in this matrix", () => {
      expect(Object.keys(calls).sort()).toEqual(Object.keys(TOOL_SCOPES).sort());
    });

    for (const [name, scopes] of Object.entries(TOOL_SCOPES)) {
      it(`${name}: send token ${(scopes as readonly string[]).includes("send") ? "may call" : "gets 403"}`, async () => {
        const out = await tool(sender, name, calls[name]);
        if ((scopes as readonly string[]).includes("send")) expect(out.status).toBe(200);
        else {
          expect(out.status).toBe(403);
          expect(out.isError).toBe(true);
        }
      });
      it(`${name}: agent token ${(scopes as readonly string[]).includes("agent") ? "may call" : "gets 403"}`, async () => {
        const out = await tool(agent, name, calls[name]);
        if ((scopes as readonly string[]).includes("agent")) expect(out.status).toBe(200);
        else expect(out.status).toBe(403);
      });
      it(`${name}: admin token ${(scopes as readonly string[]).includes("admin") ? "may call" : "gets 403"}`, async () => {
        const out = await tool(admin, name, calls[name]);
        if ((scopes as readonly string[]).includes("admin")) expect(out.status).toBe(200);
        else expect(out.status).toBe(403);
      });
    }

    it("lists only the tools a scope may call", async () => {
      const names = (token: string) => rpc(token, "tools/list").then((reply) => ((reply.body.result?.tools ?? []) as { name: string }[]).map((entry) => entry.name).sort());
      expect(await names(sender)).toEqual(["cresset_ask", "cresset_docs", "cresset_notify"]);
      expect(await names(admin)).not.toContain("cresset_notify");
      expect(await names(admin)).toContain("cresset_route_propose");
    });

    it("rejects a forbidden call hidden inside a batch", async () => {
      const response = await app.fetch(new Request("https://cresset.test/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${sender}` }, body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "cresset_routes", arguments: {} } }]) }), env);
      expect(response.status).toBe(403);
    });

    it("enforces scope again inside the Hub for a client that skips MCP", async () => {
      for (const path of ["/v1/routing", "/v1/health", "/v1/routing/proposals", "/v1/events"]) {
        const expected = path === "/v1/events" ? 200 : 401;
        expect((await rest(path, "GET", sender)).status).toBe(expected);
      }
      expect((await rest("/v1/routing/simulate", "POST", sender, { event: {} })).status).toBe(401);
      expect((await rest("/v1/routing/proposals", "POST", sender, { label: "x", changes: [{ op: "set_default_route", id: "digest" }] })).status).toBe(401);
      expect((await rest("/v1/events/11111111-2222-3333-4444-555555555555/ack", "POST", sender, {})).status).toBe(401);
    });

    it("never lets an agent write rules, mint, revoke, approve, or push settings", async () => {
      const config = ((await (await rest("/v1/routing", "GET", admin)).json()) as { config: unknown }).config;
      expect((await rest("/v1/routing", "POST", agent, { config })).status).toBe(401);
      expect((await rest("/v1/routing/undo", "POST", agent, {})).status).toBe(401);
      expect((await rest("/v1/routing/restore", "POST", agent, { version: 1 })).status).toBe(401);
      expect((await rest("/v1/sources", "POST", agent, { name: "evil", scope: "agent" })).status).toBe(401);
      expect((await rest("/v1/sources/sender-test", "DELETE", agent)).status).toBe(401);
      expect((await rest("/v1/push/settings", "POST", agent, {})).status).toBe(401);
      const direct = await hub.fetch(new Request("https://hub/v1/sources/sender-test/mute", { method: "POST", headers: { Authorization: `Bearer ${agent}`, "Content-Type": "application/json" }, body: JSON.stringify({ hours: 1 }) }));
      expect(direct.status).toBe(401);
      expect((await rest("/v1/admin/telegram/webhook", "POST", agent, {})).status).toBe(401);
      const proposed = await tool(agent, "cresset_route_propose", { label: "x", changes: [{ op: "set_default_route", id: "digest" }] });
      const id = (proposed.data as { id: string }).id;
      expect((await rest(`/v1/routing/proposals/${id}/approve`, "POST", agent, {})).status).toBe(401);
      expect((await rest(`/v1/routing/proposals/${id}/reject`, "POST", agent, {})).status).toBe(401);
    });

    it("does not let a revoked agent token keep working", async () => {
      expect((await tool(agent, "cresset_status")).status).toBe(200);
      expect((await rest("/v1/sources/claude-test", "DELETE", admin)).status).toBe(200);
      expect((await rpc(agent, "tools/list")).status).toBe(401);
    });

    it("stores agent tokens as hashes and prefixes them by kind", async () => {
      expect(agent).toMatch(/^cra_[A-Za-z0-9_-]{43}$/);
      expect(sender).toMatch(/^crs_[A-Za-z0-9_-]{43}$/);
      const rows = db.prepare("SELECT name, scope, token_hash FROM sources ORDER BY name").all() as { name: string; scope: string; token_hash: string }[];
      expect(rows.map((row) => [row.name, row.scope])).toEqual([["claude-test", "agent"], ["sender-test", "send"]]);
      expect(rows.every((row) => /^[a-f0-9]{64}$/.test(row.token_hash))).toBe(true);
    });

    it("keeps existing source tokens working unchanged", async () => {
      const legacy = (await (await rest("/v1/sources", "POST", admin, { name: "legacy" })).json<{ token: string; scope: string }>());
      expect(legacy.scope).toBe("send");
      expect((await rest("/v1/events", "POST", legacy.token, input)).status).toBe(201);
      expect((await rest("/v1/whoami", "GET", legacy.token)).status).toBe(200);
      expect(await (await rest("/v1/whoami", "GET", admin)).json()).toEqual({ scope: "admin", name: "admin" });
    });
  });

  describe("event tools", () => {
    it("sends, reads, acks, snoozes, resolves, and requests investigation", async () => {
      const sent = await tool(sender, "cresset_notify", { title: "Backup failed", description: "The nightly backup exited with code 2.", severity: "error", host: "charlie", component: "backup" });
      expect(sent.isError).toBe(false);
      const id = sent.data.id as string;
      expect(sent.data).toMatchObject({ tier: 2, deduped: false });
      const listed = await tool(agent, "cresset_list_events", { max_tier: 2 });
      expect((listed.data.events as { id: string; source: string }[]).map((event) => [event.id, event.source])).toContainEqual([id, "sender-test"]);
      expect((await tool(agent, "cresset_get_event", { id })).data).toMatchObject({ id, title: "Backup failed" });
      expect((await tool(agent, "cresset_get_event", { id, packet: true })).isError).toBe(false);
      expect((await tool(agent, "cresset_snooze", { id, minutes: 30 })).data).toMatchObject({ state: "snoozed" });
      expect((await tool(agent, "cresset_ack", { id })).data).toMatchObject({ state: "acked" });
      expect((await tool(agent, "cresset_investigate", { id })).data).toMatchObject({ investigation: { requested_by: "agent:claude-test" } });
      const resolved = await tool(agent, "cresset_resolve", { id, resolution: "Disk space freed." });
      expect(resolved.data).toMatchObject({ state: "resolved" });
      expect(db.prepare("SELECT resolved_by FROM events WHERE id = ?").get(id)).toMatchObject({ resolved_by: "agent:claude-test" });
    });

    it("returns tool errors for bad input and unknown ids without throwing", async () => {
      expect((await tool(agent, "cresset_ack", { id: "11111111-2222-3333-4444-555555555555" })).isError).toBe(true);
      expect((await tool(agent, "cresset_notify", { title: "", description: "d" })).isError).toBe(true);
      expect((await tool(agent, "cresset_snooze", { id: "11111111-2222-3333-4444-555555555555", minutes: 99999 })).isError).toBe(true);
    });

    it("asks a decision and reads it back by id", async () => {
      const asked = await tool(agent, "cresset_ask", { project: "sample-project", title: "Ship it?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }], external_ref: "ship-1" });
      expect(asked.isError).toBe(false);
      const id = asked.data.id as string;
      expect((await tool(agent, "cresset_ask", { project: "sample-project", title: "Ship it?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }], external_ref: "ship-1" })).data).toMatchObject({ id, deduped: true });
      expect((await tool(agent, "cresset_get_event", { id })).data).toMatchObject({ type: "decision", id, state: "open" });
    });

    it("lists channels without any settings and reports routes with pending proposals", async () => {
      const channels = (await tool(agent, "cresset_channels")).data.channels as { id: string; audience: string; ready: boolean; config?: unknown }[];
      expect(channels.find((channel) => channel.id === "telegram")).toMatchObject({ audience: "owner", ready: true });
      expect(channels.every((channel) => channel.config === undefined)).toBe(true);
      const routes = (await tool(agent, "cresset_routes")).data;
      expect(routes).toMatchObject({ version: 1, default_route: "log-only" });
      expect((routes.rules as unknown[]).length).toBeGreaterThan(0);
    });
  });

  describe("routing proposals", () => {
    const propose = (changes: unknown[], label = "Quiet the sender") => tool(agent, "cresset_route_propose", { label, rationale: "Too chatty.", changes });
    const version = async () => ((await (await rest("/v1/routing", "GET", admin)).json()) as { version: number }).version;
    const ruleIds = async () => ((await (await rest("/v1/routing", "GET", admin)).json()) as { config: { rules: { id: string }[] } }).config.rules.map((rule) => rule.id);

    it("stores a pending proposal and leaves the saved rules alone", async () => {
      const before = await version();
      const out = await propose([{ op: "upsert_rule", rule: ownerRule }]);
      expect(out.isError).toBe(false);
      expect(out.data).toMatchObject({ state: "pending", proposed_by: "agent:claude-test", label: "Quiet the sender" });
      expect((out.data.summary as string[])[0]).toContain("Agent rule");
      expect(await version()).toBe(before);
      expect(await ruleIds()).not.toContain("agent-rule");
      expect(((await tool(agent, "cresset_routes")).data.pending_proposals as unknown[]).length).toBe(1);
      expect((await tool(agent, "cresset_status")).data).toMatchObject({ proposals_pending: 1 });
    });

    it("applies an approved proposal through the same versioned save, with undo", async () => {
      const before = await version();
      const id = (await propose([{ op: "upsert_rule", rule: ownerRule, position: 0 }])).data.id as string;
      const approved = await rest(`/v1/routing/proposals/${id}/approve`, "POST", admin, { note: "Looks right." });
      expect(approved.status).toBe(200);
      const body = await approved.json<{ proposal: { state: string; applied_version: number; decision_note: string }; routing: { version: number; versions: { label: string }[] } }>();
      expect(body.proposal).toMatchObject({ state: "approved", applied_version: before + 1, decision_note: "Looks right." });
      expect(body.routing.versions[0]?.label).toBe("Proposal: Quiet the sender");
      expect((await ruleIds())[0]).toBe("agent-rule");
      expect((await rest("/v1/routing/proposals/" + id + "/approve", "POST", admin, {})).status).toBe(409);
      await rest("/v1/routing/undo", "POST", admin, {});
      expect(await ruleIds()).not.toContain("agent-rule");
    });

    it("applies nothing when the owner rejects", async () => {
      const before = await version();
      const id = (await propose([{ op: "upsert_rule", rule: ownerRule }])).data.id as string;
      const rejected = await rest(`/v1/routing/proposals/${id}/reject`, "POST", admin, { note: "No." });
      expect(rejected.status).toBe(200);
      expect(await rejected.json()).toMatchObject({ state: "rejected", decision_note: "No.", applied_version: null });
      expect(await version()).toBe(before);
      expect(await ruleIds()).not.toContain("agent-rule");
      expect((await rest(`/v1/routing/proposals/${id}/approve`, "POST", admin, {})).status).toBe(409);
    });

    it("rejects an invalid proposal up front with the issues, and stores nothing", async () => {
      const out = await propose([{ op: "upsert_rule", rule: { ...ownerRule, route: "no-such-route" } }]);
      expect(out.isError).toBe(true);
      expect(out.data).toMatchObject({ error: "invalid", status: 422 });
      expect((await propose([{ op: "remove_rule", id: "ghost" }])).data).toMatchObject({ error: "unknown_target" });
      expect((await propose([{ op: "set_channel_enabled", id: "telegram", enabled: true }])).data).toMatchObject({ error: "no_change" });
      expect((await propose([{ op: "write_secret", value: "x" }])).isError).toBe(true);
      expect(db.prepare("SELECT count(*) AS n FROM routing_proposals").get()).toMatchObject({ n: 0 });
    });

    it("marks a proposal failed when the rules changed so it no longer applies", async () => {
      const id = (await propose([{ op: "remove_rule", id: (await ruleIds())[0] }])).data.id as string;
      const config = ((await (await rest("/v1/routing", "GET", admin)).json()) as { config: { rules: { id: string }[] } }).config;
      await rest("/v1/routing", "POST", admin, { config: { ...config, rules: config.rules.slice(1) } });
      const out = await rest(`/v1/routing/proposals/${id}/approve`, "POST", admin, {});
      expect(out.status).toBe(409);
      expect(db.prepare("SELECT state FROM routing_proposals WHERE id = ?").get(id)).toMatchObject({ state: "failed" });
    });

    it("limits how many proposals one agent can leave pending", async () => {
      for (let n = 0; n < 10; n += 1) expect((await propose([{ op: "upsert_rule", rule: { ...ownerRule, id: `rule-${n}` } }], `p${n}`)).isError).toBe(false);
      expect((await propose([{ op: "upsert_rule", rule: { ...ownerRule, id: "rule-x" } }])).data).toMatchObject({ error: "too_many_pending", status: 429 });
    });

    it("previews a proposal without saving it", async () => {
      const before = await version();
      const preview = await tool(agent, "cresset_route_preview", { source: "sender-test", tier: 3, changes: [{ op: "upsert_rule", rule: { ...ownerRule, route: "log-only" } }] });
      expect(preview.data).toMatchObject({ with_changes: true, decision: { rule: { id: "agent-rule" } } });
      expect(await version()).toBe(before);
      const plain = await tool(agent, "cresset_route_preview", { source: "sender-test", tier: 3 });
      expect((plain.data.decision as { rule: unknown }).rule).not.toMatchObject({ id: "agent-rule" });
    });

    it("keeps owner-scope events off shared channels even if an approved rule asks for them", async () => {
      const id = (await propose([
        { op: "upsert_route", route: { id: "everywhere", name: "Everywhere", steps: [{ channel: "discord-admins" }, { channel: "telegram" }] } },
        { op: "upsert_rule", rule: { id: "all-to-everywhere", name: "All to everywhere", match: { scope: "owner", source: "sender-test" }, route: "everywhere" }, position: 0 },
      ])).data.id as string;
      await rest(`/v1/routing/proposals/${id}/approve`, "POST", admin, {});
      const preview = await tool(agent, "cresset_route_preview", { source: "sender-test", tier: 3, scope: "owner" });
      const steps = (preview.data.decision as { steps: { channel: string; status: string; reason?: string }[] }).steps;
      expect(steps.find((step) => step.channel === "discord-admins")).toMatchObject({ status: "skipped", reason: "owner_scope" });
      expect(steps.find((step) => step.channel === "telegram")).toMatchObject({ status: "send" });
      const stored = await tool(sender, "cresset_notify", { title: "Hello", description: "Stored regardless." });
      expect(stored.isError).toBe(false);
      expect(db.prepare("SELECT count(*) AS n FROM events").get()).toMatchObject({ n: 1 });
    });
  });
});
