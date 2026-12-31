import { EVENT_KINDS, EVENT_SCOPES } from "./adapter-wire.mjs";
import type { Hub } from "./hub";
import type { NormalizedEvent } from "./schema";

export interface Env {
  HUB: DurableObjectNamespace<Hub>;
  ADMIN_TOKEN: string;
  DISCORD_ADAPTER_URL?: string;
  DISCORD_ADAPTER_SECRET?: string;
  DISCORD_TARGETS?: string;
  DISCORD_RECIPIENT?: string;
  TOAST_MACHINE?: string;
  PUSH_TIME_ZONE?: string;
  TYPESAFE_API_KEY?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  TELEGRAM_CHAT_ID: string;
  TELEGRAM_USER_IDS?: string;
  BLUEBUBBLES_WEBHOOK_SECRET?: string;
  BLUEBUBBLES_URL?: string;
  BLUEBUBBLES_PASSWORD?: string;
  BLUEBUBBLES_ACCESS_ID?: string;
  BLUEBUBBLES_ACCESS_SECRET?: string;
  IMESSAGE_OWNER_ADDRESS?: string;
  /** Comma-separated BlueBubbles chat guids that a bridge owns; messages in them never become events or replies. */
  BLUEBUBBLES_IGNORE_CHATS?: string;
  FORWARDEMAIL_API_TOKEN?: string;
  EMAIL_FROM?: string;
  EMAIL_TO?: string;
  /** Where report mail goes: the mailbox that collects cron reports, kept apart from the owner's alert address. */
  EMAIL_REPORTS_TO?: string;
  TEAMS_WEBHOOK_URL?: string;
  /** https origin for console and file links when the Hub has not stored one from a request. */
  PUBLIC_ORIGIN?: string;
  /** mailto: address used as the web push subject. */
  VAPID_SUBJECT?: string;
}

export type Source = {
  id: string;
  name: string;
  token_hash: string;
  created_at: string;
  budget_per_day: number;
  disabled_at: string | null;
  scope: SourceScope;
  /** 1 forces every event from this source to owner scope, so none can reach a shared channel. */
  owner_only: number;
};

/** What a minted token may do: `send` posts events and decisions, `agent` also reads and acts, and the admin token is the owner's own. */
export const SOURCE_SCOPES = ["send", "agent"] as const;
export type SourceScope = (typeof SOURCE_SCOPES)[number];

export const EVENT_STATES = ["open", "investigating", "acked", "snoozed", "resolved"] as const;
export type EventState = (typeof EVENT_STATES)[number];

export { EVENT_KINDS, EVENT_SCOPES };
export type EventKind = (typeof EVENT_KINDS)[number];
export type EventScope = (typeof EVENT_SCOPES)[number];

export type RelatedLink = { label: string; url: string };

export type StoredEvent = Omit<NormalizedEvent, "owner" | "next_step" | "evidence_tail" | "interrupt" | "origin" | "reproduce" | "runbook" | "related" | "mail" | "project" | "repo" | "body" | "thread_key" | "link" | "category" | "recovers" | "recovers_class"> & {
  id: string;
  owner: string | null;
  next_step: string | null;
  evidence_tail: string | null;
  origin: string | null;
  reproduce: string | null;
  runbook: string | null;
  related: string | null;
  /** The mail parts of a report event as JSON, or null. */
  mail: string | null;
  project: string | null;
  repo: string | null;
  body: string | null;
  thread_key: string | null;
  link: string | null;
  category: string | null;
  held: number;
  digested_at: string | null;
  state: EventState;
  acked_at: string | null;
  /** The channel that acknowledged the event (telegram_button, console, mcp:<name>, and so on), kept with the acknowledgment so no extra write is needed. */
  acked_via: string | null;
  /** Set when flap aggregation collapsed this event into a periodic summary; the event itself is stored in full. */
  flap_key: string | null;
  snoozed_until: string | null;
  resolved_at: string | null;
  resolution: string | null;
  resolved_by: string | null;
  last_alert_at: string;
  telegram_message_id: number | null;
  created_at: string;
  redacted: number;
};

export const INVESTIGATION_STATES = ["requested", "claimed", "working", "fixed", "needs_human", "failed", "cancelled"] as const;
export type InvestigationState = (typeof INVESTIGATION_STATES)[number];

export type Investigation = {
  id: string;
  event_id: string;
  state: InvestigationState;
  requested_by: string;
  requested_at: string;
  agent: string | null;
  model: string | null;
  claimed_at: string | null;
  updated_at: string;
  summary: string | null;
};

export type Principal = { kind: "admin" } | { kind: "source"; source: Source } | { kind: "agent"; source: Source };

export const PROPOSAL_STATES = ["pending", "approved", "rejected", "failed"] as const;
export type ProposalState = (typeof PROPOSAL_STATES)[number];

export type Proposal = {
  id: string;
  state: ProposalState;
  proposed_by: string;
  label: string;
  rationale: string | null;
  changes: string;
  created_at: string;
  decided_at: string | null;
  decision_note: string | null;
  applied_version: number | null;
};

export const DECISION_STATES = ["open", "answered", "dismissed", "defaulted"] as const;
export type DecisionState = (typeof DECISION_STATES)[number];

export type DecisionOption = { id: string; label: string; emoji?: string };

export type CallbackState = "none" | "pending" | "delivered" | "failed";

export type Decision = {
  id: string;
  source: string;
  external_ref: string | null;
  project: string;
  title: string;
  description: string | null;
  source_url: string | null;
  options: string;
  decider: string;
  allow_text: number;
  state: DecisionState;
  option_id: string | null;
  answer_text: string | null;
  answered_by: string | null;
  answered_at: string | null;
  expires_at: string;
  default_option: string | null;
  default_at: string | null;
  escalated_at: string | null;
  escalation_count: number;
  callback_url: string | null;
  callback_state: CallbackState;
  callback_attempts: number;
  callback_next_at: string | null;
  telegram_message_id: number | null;
  last_alert_at: string;
  created_at: string;
  redacted: number;
  /** 1 when the asker marked the question urgent, which sends the later steps at once. */
  urgent: number;
  /** Minutes before the iMessage step; null means the automation setting decides, 0 means never. */
  escalate_min: number | null;
  /** When the next step is due, or null when none is waiting. */
  ladder_at: string | null;
  /** How many steps after the first have been sent. */
  ladder_rung: number;
  only_channel: string | null;
};
