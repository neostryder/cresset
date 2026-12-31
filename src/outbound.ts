import { TIER_NAMES } from "./tier";
import type { StoredEvent } from "./types";

/** The channel kinds whose messages leave through the Hub outbox: the signed Discord adapter, BlueBubbles, ForwardEmail, a Teams webhook, and the desktop agent. */
export const OUTBOUND_ACTIONS = ["imessage", "email", "teams", "toast"] as const;
export type OutboundAction = (typeof OUTBOUND_ACTIONS)[number];

export type SendResult = { ok: boolean; detail: string };

export type OutboundPayload = {
  action: OutboundAction;
  channel: string;
  event_id: string | null;
  source: string;
  tier: number;
  severity: string;
  project: string | null;
  title: string;
  body: string;
  link: string | null;
  /** 1 or more when the message is a repeat of one nobody has acknowledged yet. */
  reminder: number;
  /** Channels to try once if this delivery fails for good, so a broken channel never swallows a message. */
  fallback: string[];
  /** The machine a desktop toast is for; empty means every connected agent. */
  machine: string;
  test: boolean;
  /** The body is the whole message: no severity headline and no line naming the sender. */
  plain?: boolean;
  owner_digest_ids?: string[];
  /** The question this message asks, so another channel can take it over when the send fails. */
  decision_id?: string;
  /** A report to mail as it is. Present only for an email delivery of an event that carries mail. */
  mail?: MailParts;
};

/** The stored files that make a report's message: the email channel reads them by id when it sends. */
export type MailParts = { html?: string; text?: string; attachments: string[]; subject?: string };

export function isOutboundAction(value: unknown): value is OutboundAction {
  return typeof value === "string" && (OUTBOUND_ACTIONS as readonly string[]).includes(value);
}

export function outboundPayload(action: OutboundAction, channel: string, event: StoredEvent, extra: Partial<Pick<OutboundPayload, "reminder" | "fallback" | "machine">> = {}): OutboundPayload {
  return {
    action, channel, event_id: event.id, source: event.source, tier: event.tier, severity: TIER_NAMES[event.tier as 1 | 2 | 3 | 4 | 5], project: event.project,
    title: event.title, body: action === "imessage" ? brief(event.description || (event.body ?? "")) : event.body ?? event.description, link: event.link, reminder: extra.reminder ?? 0, fallback: extra.fallback ?? [], machine: extra.machine ?? "", test: false,
    ...(action === "email" ? mailOf(event) : {}),
  };
}

/** The mail parts of a stored event as an outbound field, or nothing when the event carries none or the stored JSON is unreadable. */
function mailOf(event: StoredEvent): { mail: MailParts } | Record<string, never> {
  if (event.mail === null || event.mail === undefined) return {};
  try {
    const value = JSON.parse(event.mail) as { html?: string; text?: string; attachments?: string[]; subject?: string };
    return { mail: { ...(value.html === undefined ? {} : { html: value.html }), ...(value.text === undefined ? {} : { text: value.text }), attachments: value.attachments ?? [], ...(value.subject === undefined ? {} : { subject: value.subject }) } };
  } catch {
    return {};
  }
}

export function testOutboundPayload(action: OutboundAction, channel: string, machine = ""): OutboundPayload {
  const words: Record<OutboundAction, string> = { imessage: "iMessage", email: "email", teams: "Teams", toast: "desktop toast" };
  return {
    action, channel, event_id: null, source: "cresset", tier: 4, severity: TIER_NAMES[4], project: null, title: "Cresset test",
    body: `If you can read this, ${words[action]} delivery works.`, link: null, reminder: 0, fallback: [], machine, test: true,
  };
}

function flat(text: string, max: number): string {
  const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\r\n?/g, "\n").trim();
  return clean.length > max ? `${clean.slice(0, max - 3).trimEnd()}...` : clean;
}

/** A phone message carries the first sentences rather than the whole report, ending at a sentence or a line where one is close enough. */
function brief(text: string, max = 280): string {
  const clean = flat(text, Number.MAX_SAFE_INTEGER);
  if (clean.length <= max) return clean;
  const head = clean.slice(0, max);
  const end = Math.max(head.lastIndexOf(". "), head.lastIndexOf("\n"));
  return end >= max / 3 ? head.slice(0, end + 1).trimEnd() : flat(clean, max);
}

function heading(payload: OutboundPayload): string {
  const label = payload.test ? "Test" : payload.severity.charAt(0).toUpperCase() + payload.severity.slice(1);
  const repeat = payload.reminder > 0 ? ` (reminder ${payload.reminder})` : "";
  return `[${label}${repeat}] ${flat(payload.title, 160)}`;
}

/** Plain text for iMessage, email, and Teams: a tagged headline, the body, and the link, in that order. */
export function plainMessage(payload: OutboundPayload, max = 1500): string {
  if (payload.plain === true) return flat(payload.body, max);
  const source = payload.project ? `${payload.source} / ${payload.project}` : payload.source;
  const parts = [heading(payload), payload.body ? flat(payload.body, max) : "", payload.link ?? "", payload.test ? "" : `From ${source}`].filter(Boolean);
  return flat(parts.join("\n\n"), max);
}

export function emailSubject(payload: OutboundPayload): string {
  return `Cresset: ${heading(payload).replace(/\s+/g, " ")}`.slice(0, 200);
}

export type Fetcher = typeof fetch;

/** One POST with a deadline. Never throws and never returns a response body, since a body could echo a credential back. */
export async function postWith(url: string, init: RequestInit, timeoutMs: number, fetcher: Fetcher = fetch, okStatuses: (status: number) => boolean = (status) => status >= 200 && status < 300): Promise<SendResult> {
  try {
    const response = await fetcher(url, { ...init, method: "POST", redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    return { ok: okStatuses(response.status), detail: `http_${response.status}` };
  } catch (error) {
    return { ok: false, detail: error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : "network" };
  }
}
