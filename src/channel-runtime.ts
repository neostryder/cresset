import { AGENT_MESSAGE_LIMIT, TOAST_ACK_MS, agentMachine, agentMessageSchema, agentState, parseAgentDetail, presenceRequest, toastClearMessage, toastMessage } from "./agents";
import type { AgentStatus, CollectorCommand } from "./agents";
import { emailIssue, sendEmail } from "./email";
import type { LoadedMail } from "./email";
import { joinChunks, toBase64 } from "./files";
import { imessageIssue, sendImessage } from "./imessage";
import { testOutboundPayload } from "./outbound";
import type { Fetcher, OutboundAction, OutboundPayload, SendResult } from "./outbound";
import type { Channel, ChannelKind } from "./routing";
import type { Store } from "./store";
import { sendTeams, teamsUrlIssue } from "./teams";
import type { Env } from "./types";

export type HealthState = "ok" | "failing" | "needs_setup" | "untested" | "offline" | "off";

export type ChannelHealth = { state: HealthState; detail: string; ok_at: string | null; fail_at: string | null };

type HealthRecord = { ok_at?: string; fail_at?: string; detail?: string; last?: "ok" | "fail" };

type Attachment = { machine: string; last_seen: number; db_at: number };

const HEALTH_KEY = "channel_health";
const DB_HEARTBEAT_MS = 270_000;
/** A change in the spool or a collector shows in the console within a minute; a heartbeat that changed nothing still waits for the long interval. */
const DB_CHANGE_MS = 60_000;
const DB_FORCE_MS = 5_000;

const ACTION_BY_KIND: Partial<Record<ChannelKind, OutboundAction>> = { imessage: "imessage", email: "email", teams: "teams", toast: "toast" };

export function actionOf(kind: string): OutboundAction | undefined {
  return ACTION_BY_KIND[kind as ChannelKind];
}

/**
 * Everything the Hub needs for the four outbox channels that are not the Discord adapter: whether each is set up, one send per action,
 * the saved health of each channel, and the desktop agents' WebSockets (Durable Object hibernation API).
 */
export class ChannelRuntime {
  private readonly acks = new Map<string, { socket: WebSocket; settle: (result: SendResult) => void }>();
  private readonly presence = new Map<string, (machine: string, idle: number | null) => void>();

  constructor(private readonly ctx: DurableObjectState, private readonly env: Env, private readonly store: Store, private readonly fetcher: () => Fetcher = () => fetch, private readonly onToastClick: (eventId: string) => void = () => {}) {}

  /** The first reason a kind cannot send, or undefined when it is ready. */
  setupIssue(kind: ChannelKind): string | undefined {
    if (kind === "imessage") return imessageIssue(this.env);
    if (kind === "email") return emailIssue(this.env);
    if (kind === "teams") return teamsUrlIssue(this.env.TEAMS_WEBHOOK_URL);
    if (kind === "toast") return this.toastMachines().length === 0 ? "no_agent" : undefined;
    return undefined;
  }

  ready(): Partial<Record<ChannelKind, boolean>> {
    return { imessage: this.setupIssue("imessage") === undefined, email: this.setupIssue("email") === undefined, teams: this.setupIssue("teams") === undefined, toast: this.setupIssue("toast") === undefined };
  }

  toastMachines(): string[] {
    return this.store.agents().filter(row => row.toasts === 1 && row.os !== "linux").map(row => row.machine);
  }

  /** One delivery. Never throws. */
  async send(payload: OutboundPayload): Promise<SendResult> {
    const fetcher = this.fetcher();
    if (payload.action === "imessage") return sendImessage(this.env, payload, fetcher);
    if (payload.action === "email") {
      if (payload.mail === undefined) return sendEmail(this.env, payload, fetcher);
      const mail = this.loadMail(payload.mail);
      return mail === undefined ? { ok: false, detail: "mail_file_missing" } : sendEmail(this.env, payload, fetcher, mail);
    }
    if (payload.action === "teams") return sendTeams(this.env, payload, fetcher);
    return this.sendToast(payload);
  }

  /** A report's stored files read back as a message, or undefined when any of them has expired or is gone. */
  private loadMail(parts: NonNullable<OutboundPayload["mail"]>): LoadedMail | undefined {
    const now = new Date().toISOString();
    const decoder = new TextDecoder();
    const read = (id: string) => {
      const found = this.store.loadFile(id, now);
      return found === undefined ? undefined : { file: found.file, bytes: joinChunks(found.chunks, found.file.bytes) };
    };
    const mail: LoadedMail = { attachments: [], ...(parts.subject === undefined ? {} : { subject: parts.subject }) };
    if (parts.html !== undefined) {
      const found = read(parts.html);
      if (found === undefined) return undefined;
      mail.html = decoder.decode(found.bytes);
    }
    if (parts.text !== undefined) {
      const found = read(parts.text);
      if (found === undefined) return undefined;
      mail.text = decoder.decode(found.bytes);
    }
    for (const id of parts.attachments) {
      const found = read(id);
      if (found === undefined) return undefined;
      mail.attachments.push({ filename: found.file.name, content: toBase64(found.bytes), contentType: found.file.type });
    }
    return mail;
  }

  /** The Test button: one clearly marked message through the channel, with the result recorded as its health. */
  async test(channel: Channel, now: string): Promise<SendResult> {
    const action = actionOf(channel.kind);
    if (action === undefined) return { ok: false, detail: "unsupported" };
    const machine = channel.kind === "toast" ? String(channel.config.machine ?? "") : "";
    const result = await this.send(testOutboundPayload(action, channel.id, machine));
    this.record(channel.id, result, now);
    return result;
  }

  record(channelId: string, result: SendResult, now: string): void {
    const all = this.readHealth();
    const previous = all[channelId] ?? {};
    all[channelId] = result.ok ? { ...previous, ok_at: now, detail: result.detail, last: "ok" } : { ...previous, fail_at: now, detail: result.detail, last: "fail" };
    this.store.setMeta(HEALTH_KEY, JSON.stringify(all));
  }

  private readHealth(): Record<string, HealthRecord> {
    const text = this.store.meta(HEALTH_KEY);
    if (text === undefined) return {};
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, HealthRecord>) : {};
    } catch {
      return {};
    }
  }

  /** The health of every channel: setup problems first, then the agent's connection for toasts, then the result of the last send or test. */
  health(channels: Channel[], now: number): Record<string, ChannelHealth> {
    const saved = this.readHealth();
    const agents = this.agents(now);
    const out: Record<string, ChannelHealth> = {};
    for (const channel of channels) {
      const record = saved[channel.id] ?? {};
      const base = { ok_at: record.ok_at ?? null, fail_at: record.fail_at ?? null };
      const make = (state: HealthState, detail: string): ChannelHealth => ({ state, detail, ...base });
      const issue = this.setupIssue(channel.kind);
      if (!channel.enabled) out[channel.id] = make("off", "");
      else if (issue !== undefined) out[channel.id] = make("needs_setup", issue);
      else if (channel.kind === "toast") {
        const machine = String(channel.config.machine ?? "");
        const mine = agents.filter((agent) => agent.toasts && (machine === "" || agent.machine === machine));
        out[channel.id] = mine.some((agent) => agent.state === "online") ? make(record.last === "fail" ? "failing" : "ok", record.detail ?? "online") : make("offline", mine.length === 0 ? "no_agent" : "agent_offline");
      } else if (record.ok_at === undefined && record.fail_at === undefined) out[channel.id] = make("untested", "");
      else out[channel.id] = make(record.last === "fail" ? "failing" : "ok", record.detail ?? "");
    }
    return out;
  }

  /** Each registered machine with a connection state taken from its live socket. */
  agents(now: number): AgentStatus[] {
    return this.store.agents().map((row) => {
      const sockets = this.ctx.getWebSockets(row.machine);
      let heard: number | undefined;
      for (const socket of sockets) {
        const stamp = this.ctx.getWebSocketAutoResponseTimestamp?.(socket)?.getTime();
        const attachment = socket.deserializeAttachment() as Attachment | null;
        heard = Math.max(heard ?? 0, stamp ?? 0, attachment?.last_seen ?? 0);
      }
      return { machine: row.machine, os: row.os, version: row.version, state: agentState(sockets.length > 0, heard, now), last_seen: row.last_seen, connected_at: row.connected_at, toasts: row.toasts === 1 && row.os !== "linux", detail: parseAgentDetail(row.status) };
    });
  }

  /** Accepts an agent's WebSocket under the machine name, replacing any older connection from the same machine. */
  upgrade(sourceName: string, now: string): Response | undefined {
    const machine = agentMachine(sourceName);
    if (machine === undefined) return undefined;
    for (const old of this.ctx.getWebSockets(machine)) {
      try {
        old.close(1000, "replaced");
      } catch {
        // already closed
      }
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [machine]);
    server.serializeAttachment({ machine, last_seen: Date.parse(now), db_at: Date.parse(now) } satisfies Attachment);
    this.store.agentSeen(machine, now, {}, true);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Called for every message the agent sends beyond the "ping" the Worker answers on its own. */
  onMessage(socket: WebSocket, raw: string | ArrayBuffer, now: number): void {
    const attachment = socket.deserializeAttachment() as Attachment | null;
    if (attachment === null || typeof raw !== "string" || raw.length > AGENT_MESSAGE_LIMIT) return;
    let message;
    try {
      message = agentMessageSchema.safeParse(JSON.parse(raw));
    } catch {
      return;
    }
    if (!message.success) return;
    const next: Attachment = { ...attachment, last_seen: now };
    const stamp = new Date(now).toISOString();
    const data = message.data;
    if (data.t === "presence") {
      this.presence.get(data.id)?.(attachment.machine, data.idle_s);
    } else if (data.t === "toast_click") {
      this.onToastClick(data.event);
    } else if (data.t === "ack") {
      const ack = this.acks.get(data.id);
      if (ack?.socket === socket) {
        this.acks.delete(data.id);
        ack.settle({ ok: data.ok, detail: data.ok ? "shown" : data.detail || "agent_error" });
      }
    } else if (data.t === "hello") {
      this.store.agentSeen(attachment.machine, stamp, { os: data.os, version: data.version, toasts: data.toast, status: data.status === undefined ? undefined : JSON.stringify(data.status) }, true);
      next.db_at = now;
    } else {
      const text = data.status === undefined ? undefined : JSON.stringify(data.status);
      const changed = text !== undefined && text !== this.store.agentStatusText(attachment.machine);
      // A forced heartbeat answers an owner's console toggle, so the console sees the new state at once. It is still held to a short gap.
      const gap = data.force === true ? DB_FORCE_MS : DB_CHANGE_MS;
      if (now - attachment.db_at >= DB_HEARTBEAT_MS || (changed && now - attachment.db_at >= gap)) {
        this.store.agentSeen(attachment.machine, stamp, { os: data.os, version: data.version, status: text }, false);
        next.db_at = now;
      }
    }
    socket.serializeAttachment(next);
  }

  onClose(socket: WebSocket, now: string): void {
    const attachment = socket.deserializeAttachment() as Attachment | null;
    if (attachment === null) return;
    if (this.ctx.getWebSockets(attachment.machine).some((other) => other !== socket)) return;
    this.store.agentGone(attachment.machine, now);
  }

  /** Tells one connected agent to switch a collector. Returns false when the machine has no live connection. */
  sendCollector(machine: string, command: CollectorCommand): boolean {
    let sent = false;
    for (const socket of this.ctx.getWebSockets(machine)) {
      try {
        socket.send(JSON.stringify(command));
        sent = true;
      } catch {
        // a dead socket is reported by the missing heartbeat
      }
    }
    return sent;
  }

  /**
   * Asks every connected agent how long its machine has been idle and waits for the answers, up to `limitMs`. Resolves with one entry per agent that
   * answered; an agent that is off, slow, or cannot tell is simply missing or null, and the caller then treats the owner as away.
   */
  probePresence(limitMs: number): Promise<{ machine: string; idle_s: number | null }[]> {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return Promise.resolve([]);
    const id = crypto.randomUUID();
    const text = JSON.stringify(presenceRequest(id));
    const answers: { machine: string; idle_s: number | null }[] = [];
    let asked = 0;
    for (const socket of sockets) {
      try {
        socket.send(text);
        asked += 1;
      } catch {
        // a dead socket does not answer
      }
    }
    if (asked === 0) return Promise.resolve([]);
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.presence.delete(id);
        resolve(answers);
      };
      const timer = setTimeout(finish, limitMs);
      this.presence.set(id, (machine, idle) => {
        answers.push({ machine, idle_s: idle });
        if (answers.length >= asked) finish();
      });
    });
  }

  /** Asks the agents on a machine (or every agent, for an empty name) to close an event's toast. Returns how many agents it reached. */
  clearToast(machine: string, eventId: string): number {
    const text = JSON.stringify(toastClearMessage(eventId));
    let sent = 0;
    for (const socket of machine === "" ? this.ctx.getWebSockets() : this.ctx.getWebSockets(machine)) {
      try {
        socket.send(text);
        sent += 1;
      } catch {
        // a dead socket has nothing to close
      }
    }
    return sent;
  }

  private async sendToast(payload: OutboundPayload): Promise<SendResult> {
    const machines = this.toastMachines().filter(machine => !payload.machine || machine === payload.machine);
    const sockets = machines.flatMap(machine => this.ctx.getWebSockets(machine));
    if (sockets.length === 0) return { ok: false, detail: "agent_offline" };
    const results = await Promise.all(sockets.map(socket => new Promise<SendResult>((resolve) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.acks.delete(id);
        resolve({ ok: false, detail: "no_ack" });
      }, TOAST_ACK_MS);
      const settle = (result: SendResult) => {
        clearTimeout(timer);
        this.acks.delete(id);
        resolve(result);
      };
      this.acks.set(id, { socket, settle });
      try {
        socket.send(JSON.stringify(toastMessage(id, payload)));
      } catch {
        settle({ ok: false, detail: "agent_offline" });
      }
    })));
    return results.find(result => result.ok) ?? results[0] ?? { ok: false, detail: "agent_offline" };
  }
}
