import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { boundedBody, oversizedLength } from "./body";
import { INTEGRATION_MD } from "./integration-doc";
import { changesSchema } from "./proposals";
import { CATEGORIES } from "./routing";
import { EVENT_KINDS, EVENT_SCOPES } from "./types";
import type { Env } from "./types";

export type McpScope = "send" | "agent" | "admin";

/** Which token scopes may call each tool. A tool outside a token's scope is neither listed nor callable. */
export const TOOL_SCOPES = {
  cresset_notify: ["send", "agent"],
  cresset_ask: ["send", "agent"],
  cresset_list_events: ["agent", "admin"],
  cresset_get_event: ["agent", "admin"],
  cresset_ack: ["agent", "admin"],
  cresset_snooze: ["agent", "admin"],
  cresset_resolve: ["agent", "admin"],
  cresset_investigate: ["agent", "admin"],
  cresset_status: ["agent", "admin"],
  cresset_integrations: ["agent", "admin"],
  cresset_automation: ["agent", "admin"],
  cresset_channels: ["agent", "admin"],
  cresset_routes: ["agent", "admin"],
  cresset_route_preview: ["agent", "admin"],
  cresset_route_propose: ["agent", "admin"],
  cresset_docs: ["send", "agent", "admin"],
} as const satisfies Record<string, readonly McpScope[]>;

export type ToolName = keyof typeof TOOL_SCOPES;

export const allowed = (tool: string, scope: McpScope): boolean => Object.hasOwn(TOOL_SCOPES, tool) && (TOOL_SCOPES[tool as ToolName] as readonly McpScope[]).includes(scope);

/** The text an MCP client sees at connect time: the agent quick start section of the canonical guide. */
export function mcpInstructions(doc: string = INTEGRATION_MD): string {
  const match = /^## Agent quick start\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(doc);
  return (match?.[1] ?? "Cresset routes alerts from tools and agents to the owner. Read the cresset://docs/integration resource for the full guide.").trim();
}

type HubCall = (method: string, path: string, body?: unknown) => Promise<{ status: number; data: unknown }>;

function hubCaller(env: Env, token: string): HubCall {
  return async (method, path, body) => {
    const init: RequestInit = { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } };
    if (body !== undefined) init.body = JSON.stringify(body);
    const response = await env.HUB.get(env.HUB.idFromName("hub")).fetch(new Request(`https://hub${path}`, init));
    const text = await response.text();
    let data: unknown = {};
    try {
      data = text === "" ? {} : JSON.parse(text);
    } catch {
      data = { error: "bad_response" };
    }
    return { status: response.status, data };
  };
}

const respond = (value: unknown, isError = false): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) });

async function passthrough(call: HubCall, method: string, path: string, body?: unknown, shape: (data: unknown) => unknown = (data) => data): Promise<CallToolResult> {
  const result = await call(method, path, body);
  return result.status >= 200 && result.status < 300 ? respond(shape(result.data)) : respond({ ...(typeof result.data === "object" && result.data !== null ? result.data : {}), status: result.status }, true);
}

const text = (max: number, description: string) => z.string().min(1).max(max).describe(description);
const eventId = z.uuid().describe("The id returned by cresset_notify, cresset_ask, or cresset_list_events.");
const tierNumber = z.number().int().min(1).max(5);
const severity = z.union([tierNumber, z.enum(["critical", "error", "warning", "info", "transactional"])]);

const eventFields = {
  title: text(120, "One line saying what happened."),
  description: text(1000, "Two or three sentences with the facts a reader needs."),
  severity: severity.default("info").describe("1 to 5 or a name. 1 critical, 2 error, 3 warning, 4 info, 5 transactional. Tier 1 and 2 interrupt the owner."),
  host: text(255, "The machine or system the event came from.").default("mcp"),
  component: text(120, "The part of that system, such as a job or service name.").default("agent"),
  class: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).default("notice").describe("A short stable name for this kind of event. The same source, host, component, and class merge into one event."),
  kind: z.enum(EVENT_KINDS).default("notice"),
  scope: z.enum(EVENT_SCOPES).default("owner").describe("Who may see the event. owner reaches only the owner's private channels."),
  category: z.enum(CATEGORIES).optional(),
  project: z.string().min(1).max(80).optional(),
  repo: z.string().min(1).max(120).optional(),
  body: z.string().min(1).max(8000).optional().describe("Longer detail. Stored in full and shown on demand."),
  next_step: z.string().min(1).max(500).optional(),
  link: z.string().regex(/^https?:\/\/\S+$/).max(500).optional(),
  fingerprint: z.string().min(1).max(256).optional().describe("Set this to control which events merge."),
  thread_key: z.string().min(1).max(120).optional(),
  interrupt: z.boolean().optional(),
} as const;

const simulateEvent = {
  event_id: z.uuid().optional().describe("Replay a stored event. Leave out to describe one by hand with the fields below."),
  source: z.string().min(1).max(80).default("simulator"),
  host: z.string().min(1).max(80).default("simulator"),
  component: z.string().min(1).max(80).default("simulator"),
  class: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).default("test"),
  kind: z.enum(EVENT_KINDS).default("alert"),
  scope: z.enum(EVENT_SCOPES).default("owner"),
  tier: tierNumber.default(3),
  project: z.string().min(1).max(80).optional(),
  category: z.enum(CATEGORIES).optional(),
  has_body: z.boolean().default(false),
  at: z.iso.datetime({ offset: true }).optional().describe("The moment to test, for quiet hours. Defaults to now."),
  changes: changesSchema.optional().describe("Test the event against the saved rules with these proposed changes applied. Nothing is saved."),
};

const SNOOZE_DEFAULT_MINUTES = 60;

/** Builds the tool set for one token. Every call goes back through the Hub with the caller's own token, so the Hub enforces the scope a second time. */
export function buildServer(call: HubCall, scope: McpScope, name: string): McpServer {
  const server = new McpServer({ name: "cresset", version: "1.0.0" }, { instructions: mcpInstructions() });
  const tool = <Shape extends z.ZodRawShape>(toolName: ToolName, title: string, description: string, shape: Shape, handler: (input: z.infer<z.ZodObject<Shape>>) => Promise<CallToolResult>, readOnly = false): void => {
    if (!allowed(toolName, scope)) return;
    server.registerTool(toolName, { title, description, inputSchema: z.object(shape), annotations: { readOnlyHint: readOnly, openWorldHint: false } }, (input: unknown) => handler(input as z.infer<z.ZodObject<Shape>>));
  };

  tool("cresset_notify", "Send a notification", "Post an event to the owner. Cresset routes it by the owner's rules and may merge it into an open event with the same fingerprint. Returns the event id, the tier, and which route applied.", eventFields, (input) => {
    const { severity: level, ...rest } = input;
    return passthrough(call, "POST", "/v1/events", { ...rest, severity: level });
  });

  tool("cresset_ask", "Ask the owner to decide", "Post a decision with two to eight options. The owner answers in Discord, Telegram, iMessage, the console, or a push notification, and the first answer wins. Read the answer later by passing the returned decision id to cresset_get_event.", {
    project: text(80, "The project the question belongs to."),
    title: text(120, "The question, in one line."),
    description: z.string().min(1).max(1000).optional(),
    options: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/), label: text(60, "The button text."), emoji: z.string().min(1).max(16).optional().describe("The reaction or tapback that picks this option. Thumbs up and thumbs down pick the first two options when none is set.") })).min(2).max(8),
    external_ref: z.string().min(1).max(200).optional().describe("Set this so a retry returns the same decision instead of asking twice."),
    expires_at: z.iso.datetime({ offset: true }).optional(),
    default_option: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/).optional().describe("The option that applies if nobody answers by default_at."),
    default_at: z.iso.datetime({ offset: true }).optional(),
    allow_text: z.boolean().default(true),
    urgent: z.boolean().default(false).describe("Send the iMessage step at once instead of after the wait."),
    escalate_min: z.number().int().min(0).max(1440).optional().describe("Minutes to wait before the iMessage step. 0 means never. Leave out to use the owner's setting."),
    only: z.enum(["imessage"]).optional().describe("To ask a question over iMessage alone, set this to imessage."),
  }, (input) => passthrough(call, "POST", "/v1/decisions", input));

  tool("cresset_list_events", "List events", "List stored events, newest first, across every source.", {
    state: z.enum(["open", "investigating", "acked", "snoozed", "resolved"]).optional(),
    max_tier: tierNumber.optional().describe("Only events at this tier or more urgent, so 2 returns tiers 1 and 2."),
    limit: z.number().int().min(1).max(200).default(25),
    source: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/).optional().describe("Only events from this source."),
    since: z.iso.datetime({ offset: true }).optional().describe("Only events last seen at or after this time."),
  }, (input) => {
    const query = new URLSearchParams({ limit: String(input.limit) });
    if (input.source !== undefined) query.set("source", input.source);
    if (input.since !== undefined) query.set("since", input.since);
    if (input.state !== undefined) query.set("state", input.state);
    if (input.max_tier !== undefined) query.set("max_tier", String(input.max_tier));
    return passthrough(call, "GET", `/v1/events?${query.toString()}`);
  }, true);

  tool("cresset_integrations", "List registered senders", "List registered senders with their mode, owner chat, last event, and whether they bypass Cresset. The response includes default_mode for new senders and unregistered recent sources. This tool is read-only.", {}, () => passthrough(call, "GET", "/v1/integrations"), true);

  tool("cresset_automation", "Read automation settings", "Read the switches for what Cresset does on its own: reminders, repeat collapsing, the dead-man's switch, the weekly noise report, the evening digest, mark-read sync, presence routing, the canary, and short replies. Returns the current settings, the defaults, and status such as the next report and open watches. This tool is read-only; the owner changes settings in the console.", {}, () => passthrough(call, "GET", "/v1/automation"), true);

  tool("cresset_get_event", "Read one event or decision", "Read one event, or a decision when the id came from cresset_ask. Set packet to true for an event's investigation packet: history of the same fingerprint, recent deliveries, and investigations.", {
    id: eventId,
    packet: z.boolean().default(false),
  }, async (input) => {
    const event = await call("GET", input.packet ? `/v1/events/${input.id}/packet` : `/v1/events/${input.id}`);
    if (event.status === 404 && !input.packet) {
      const decision = await call("GET", `/v1/decisions/${input.id}`);
      if (decision.status === 200) return respond({ type: "decision", ...(decision.data as object) });
    }
    return event.status === 200 ? respond(event.data) : respond({ ...(event.data as object), status: event.status }, true);
  }, true);

  tool("cresset_ack", "Acknowledge an event", "Mark an event as seen. It stays stored and re-alerts only if the problem returns after it quiets.", { id: eventId }, (input) => passthrough(call, "POST", `/v1/events/${input.id}/ack`, {}));

  tool("cresset_snooze", "Snooze an event", "Hold an open event quiet for a while. Maximum seven days.", {
    id: eventId,
    minutes: z.number().int().min(1).max(10080).default(SNOOZE_DEFAULT_MINUTES),
  }, (input) => passthrough(call, "POST", `/v1/events/${input.id}/state`, { state: "snoozed", snooze_until: new Date(Date.now() + input.minutes * 60_000).toISOString() }));

  tool("cresset_resolve", "Resolve an event", "Close an event with a note saying what fixed it. The note is recorded with your agent name.", {
    id: eventId,
    resolution: text(1000, "What was done or why no action is needed."),
  }, (input) => passthrough(call, "POST", `/v1/events/${input.id}/state`, { state: "resolved", resolution: input.resolution }));

  tool("cresset_investigate", "Request an investigation", "Queue an investigation request for an event so a runner picks it up. Returns the existing request if one is already active.", { id: eventId }, (input) => passthrough(call, "POST", `/v1/events/${input.id}/investigate`, {}));

  tool("cresset_status", "Cresset status", "Report who you are to Cresset, the health of delivery, the saved routing version, and how many routing proposals wait for the owner.", {}, async () => {
    const [me, health, routing, pending] = await Promise.all([call("GET", "/v1/whoami"), call("GET", "/v1/health"), call("GET", "/v1/routing"), call("GET", "/v1/routing/proposals?state=pending&limit=200")]);
    if (health.status !== 200) return respond({ error: "health_unavailable", status: health.status }, true);
    const saved = routing.data as { version?: number | null; config?: { rules?: unknown[]; routes?: unknown[]; channels?: unknown[] } };
    return respond({
      you: me.data,
      health: health.data,
      routing: { version: saved.version ?? null, rules: saved.config?.rules?.length ?? 0, routes: saved.config?.routes?.length ?? 0, channels: saved.config?.channels?.length ?? 0 },
      proposals_pending: ((pending.data as { proposals?: unknown[] }).proposals ?? []).length,
    });
  }, true);

  tool("cresset_channels", "List channels", "List the delivery channels, who can read each one, and whether each is ready to send.", {}, (_input) => passthrough(call, "GET", "/v1/routing", undefined, (data) => {
    const state = data as { config: { channels: { id: string; name: string; kind: string; audience: string; enabled: boolean }[] }; available: Record<string, boolean> };
    return { channels: state.config.channels.map((channel) => ({ id: channel.id, name: channel.name, kind: channel.kind, audience: channel.audience, enabled: channel.enabled, ready: state.available[channel.id] === true })) };
  }), true);

  tool("cresset_routes", "Read routing rules", "Read the saved routing: default route, routes, and rules in priority order, plus the version and any pending proposals.", {}, async () => {
    const [routing, pending] = await Promise.all([call("GET", "/v1/routing"), call("GET", "/v1/routing/proposals?state=pending&limit=50")]);
    if (routing.status !== 200) return respond({ ...(routing.data as object), status: routing.status }, true);
    const state = routing.data as { version: number | null; config: { default_route: string; routes: unknown[]; rules: unknown[] }; can_undo: boolean };
    return respond({ version: state.version, default_route: state.config.default_route, routes: state.config.routes, rules: state.config.rules, pending_proposals: (pending.data as { proposals?: unknown[] }).proposals ?? [] });
  }, true);

  tool("cresset_route_preview", "Preview a route", "Show which rule, route, and channels an event would get, including quiet hours and muted sources. Pass changes to preview a proposal before you send it.", simulateEvent, (input) => {
    const { event_id, at, changes, ...fake } = input;
    const body: Record<string, unknown> = event_id === undefined ? { event: fake } : { event_id };
    if (at !== undefined) body.at = at;
    if (changes !== undefined) body.changes = changes;
    return passthrough(call, "POST", "/v1/routing/simulate", body);
  }, true);

  tool("cresset_route_propose", "Propose a routing change", "Ask the owner to change routing. The change is validated against the saved rules and then waits in the console queue. It applies only if the owner approves it. You can never write rules directly.", {
    label: text(80, "A short title for the change."),
    rationale: z.string().min(1).max(1000).optional().describe("Why the change helps. The owner reads this when deciding."),
    changes: changesSchema.describe("One to twenty edits. Each has an op: upsert_rule, remove_rule, upsert_route, remove_route, set_default_route, or set_channel_enabled."),
  }, (input) => passthrough(call, "POST", "/v1/routing/proposals", input));

  tool("cresset_docs", "Read the integration guide", "Return the full Cresset integration guide as Markdown.", {}, () => Promise.resolve({ content: [{ type: "text", text: INTEGRATION_MD }] }), true);

  server.registerResource("integration", "cresset://docs/integration", { title: "Cresset integration guide", description: "How to connect, the token scopes, every tool, and examples.", mimeType: "text/markdown" }, (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: INTEGRATION_MD }] }));
  void name;
  return server;
}

const jsonRpcError = (status: number, code: number, message: string, id: unknown = null, headers: Record<string, string> = {}): Response => Response.json({ jsonrpc: "2.0", error: { code, message }, id }, { status, headers });

type RpcMessage = { method?: unknown; id?: unknown; params?: { name?: unknown } };

/** The MCP endpoint: bearer auth, a scope check on every tool call, then the SDK's stateless streamable HTTP handler. */
export async function handleMcp(request: Request, env: Env): Promise<Response> {
  const header = request.headers.get("Authorization");
  const token = header !== null && header.length <= 300 ? /^Bearer (\S+)$/.exec(header)?.[1] : undefined;
  const unauthorized = (): Response => jsonRpcError(401, -32001, "unauthorized", null, { "WWW-Authenticate": 'Bearer realm="cresset"' });
  if (token === undefined) return unauthorized();
  const call = hubCaller(env, token);
  const me = await call("GET", "/v1/whoami");
  const identity = me.data as { scope?: McpScope; name?: string };
  if (me.status !== 200 || identity.scope === undefined) return unauthorized();
  const scope = identity.scope;

  let parsed: unknown;
  let bytes: Uint8Array | undefined;
  if (request.method === "POST") {
    if (oversizedLength(request.headers.get("Content-Length"))) return jsonRpcError(413, -32600, "too_large");
    bytes = await boundedBody(request.body);
    if (bytes === undefined) return jsonRpcError(413, -32600, "too_large");
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return jsonRpcError(400, -32700, "parse_error");
    }
    for (const message of (Array.isArray(parsed) ? parsed : [parsed]) as RpcMessage[]) {
      if (message?.method === "tools/call" && typeof message.params?.name === "string" && Object.hasOwn(TOOL_SCOPES, message.params.name) && !allowed(message.params.name, scope)) {
        return jsonRpcError(403, -32003, `forbidden: a ${scope} token cannot call ${message.params.name}`, message.id ?? null);
      }
    }
  }

  const handler = createMcpHandler(() => buildServer(call, scope, identity.name ?? "unknown"));
  const forwarded = bytes === undefined ? request : new Request(request, { body: bytes });
  return handler.fetch(forwarded, { authInfo: { token: "redacted", clientId: identity.name ?? "unknown", scopes: [scope] }, ...(parsed === undefined ? {} : { parsedBody: parsed }) });
}
