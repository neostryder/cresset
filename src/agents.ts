import { z } from "zod";

/** A local agent connects with the token of a source named `agent-<machine>`; the suffix is the machine name toast channels point at. */
const MACHINE = /^agent-([a-z0-9][a-z0-9-]{0,30})$/;

export function agentMachine(sourceName: string): string | undefined {
  return MACHINE.exec(sourceName)?.[1];
}

export const MACHINE_ID = z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/);

/** The agent pings every 30 seconds; the Worker answers without waking, and a quiet socket is stale after this long. */
export const AGENT_PING_SECONDS = 30;
export const AGENT_STALE_MS = 120_000;
/** The agent also sends a full heartbeat this often, which is the only heartbeat that writes to storage. */
export const AGENT_HEARTBEAT_SECONDS = 300;
/** How long the Worker waits for a toast acknowledgment before treating the delivery as failed. */
export const TOAST_ACK_MS = 10_000;

/** The collectors an agent can run. Each is off until the owner configures it on the machine and switches it on. */
export const COLLECTORS = ["eventlog", "notifications"] as const;
export type CollectorName = (typeof COLLECTORS)[number];
export const COLLECTOR_STATES = ["off", "on", "unconfigured", "unsupported", "no_token", "error"] as const;
/** The agent's own message-size ceiling for one heartbeat; the Hub refuses anything longer. */
export const AGENT_MESSAGE_LIMIT = 4000;

const count = z.number().int().min(0).max(1_000_000_000);
const collectorStatus = z.object({
  state: z.enum(COLLECTOR_STATES),
  last_event_at: z.iso.datetime({ offset: true }).nullable().default(null),
  detail: z.string().max(80).default(""),
}).strict();

/** What the agent reports about itself beyond its connection: the spool, the local intake, the investigation handler, and the collectors. */
export const agentDetailSchema = z.object({
  spool: z.object({ depth: count, oldest_s: count.nullable().default(null), dead: count.default(0), held: z.boolean().default(false) }).strict().optional(),
  intake: z.object({ on: z.boolean(), port: z.number().int().min(1).max(65535).nullable().default(null) }).strict().optional(),
  investigations: z.object({ handler: z.boolean(), running: z.boolean().default(false) }).strict().optional(),
  collectors: z.object({ eventlog: collectorStatus.optional(), notifications: collectorStatus.optional() }).strict().optional(),
}).strict();
export type AgentDetail = z.infer<typeof agentDetailSchema>;

export const agentMessageSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("hello"), os: z.string().max(40), version: z.string().max(40), toast: z.boolean().default(true), status: agentDetailSchema.optional() }),
  z.object({ t: z.literal("hb"), os: z.string().max(40).optional(), version: z.string().max(40).optional(), uptime_s: z.number().int().min(0).optional(), status: agentDetailSchema.optional(), force: z.boolean().optional() }),
  z.object({ t: z.literal("ack"), id: z.string().max(80), ok: z.boolean(), detail: z.string().max(80).default("") }),
  /** The owner clicked a toast the agent showed for an alert: the Hub treats it as an acknowledgment. */
  z.object({ t: z.literal("toast_click"), event: z.string().regex(/^[a-f0-9-]{36}$/) }),
  /** The answer to a presence question: seconds since the owner last touched the keyboard or mouse, or null when the agent cannot tell. */
  z.object({ t: z.literal("presence"), id: z.string().max(80), idle_s: z.number().int().min(0).max(31_536_000).nullable() }),
]);

/** Asks every agent how long its machine has been idle. */
export function presenceRequest(id: string): { t: "presence"; id: string } {
  return { t: "presence", id };
}
export type AgentMessage = z.infer<typeof agentMessageSchema>;

export type AgentRow = {
  machine: string;
  os: string;
  version: string;
  toasts: number;
  first_seen: string;
  connected_at: string | null;
  last_seen: string | null;
  disconnected_at: string | null;
  status: string | null;
};

export type AgentState = "online" | "stale" | "offline";

export type AgentStatus = { machine: string; os: string; version: string; state: AgentState; last_seen: string | null; connected_at: string | null; toasts: boolean; detail: AgentDetail | null };

/** Reads the saved detail back, and returns null for anything that no longer fits the schema. */
export function parseAgentDetail(text: string | null): AgentDetail | null {
  if (text === null) return null;
  try {
    const parsed = agentDetailSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The message that switches one collector on or off. The agent applies it only to a collector the owner has configured on that machine. */
export type CollectorCommand = { t: "collector"; name: CollectorName; on: boolean };

/** Online means a live socket that has answered a ping recently; stale means a live socket gone quiet; offline means no socket. */
export function agentState(connected: boolean, lastHeard: number | undefined, now: number): AgentState {
  if (!connected) return "offline";
  return lastHeard !== undefined && now - lastHeard <= AGENT_STALE_MS ? "online" : "stale";
}

export type ToastMessage = { t: "toast"; id: string; event: string | null; title: string; body: string; level: "critical" | "error" | "warning" | "info"; link: string | null };

/** Tells the agent to close the toast it showed for an event the owner handled somewhere else. The agent does not answer. */
export function toastClearMessage(eventId: string): { t: "toast_clear"; event: string } {
  return { t: "toast_clear", event: eventId };
}

export function toastMessage(id: string, payload: { title: string; body: string; tier: number; link: string | null; reminder: number; event_id?: string | null }): ToastMessage {
  const level = payload.tier <= 1 ? "critical" : payload.tier === 2 ? "error" : payload.tier === 3 ? "warning" : "info";
  const title = (payload.reminder > 0 ? `Reminder ${payload.reminder}: ` : "") + payload.title;
  return { t: "toast", id, event: payload.event_id ?? null, title: title.slice(0, 120), body: payload.body.slice(0, 600), level, link: payload.link };
}
