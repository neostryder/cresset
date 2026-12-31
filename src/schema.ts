import { z } from "zod";
import { decisionOptionId as optionId } from "./adapter-wire.mjs";
import { fingerprint } from "./crypto";
import { FILE_ID } from "./files";
import { redactEvent, redactLinks } from "./redact";
import { CATEGORIES } from "./routing";
import { normalizeSeverity } from "./tier";
import { EVENT_KINDS, EVENT_SCOPES, SOURCE_SCOPES } from "./types";

const text = (max: number) => z.string().min(1).max(max).refine((value) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value));

const link = z.object({ label: text(80), url: z.string().regex(/^https?:\/\/\S+$/).max(500) }).strict();

const fileId = z.string().regex(FILE_ID);

/**
 * A report to mail as it is: the files a sender already uploaded (an HTML body, a plain-text body, up to three attachments). The email channel
 * builds the message from them, so the event itself stays a short notice and only the mail carries the full report.
 */
export const mailSchema = z.object({
  html: fileId.optional(),
  text: fileId.optional(),
  attachments: z.array(fileId).max(3).optional(),
  subject: text(200).optional(),
}).strict().refine((value) => value.html !== undefined || value.text !== undefined, { message: "mail_needs_a_body" });

export const eventSchema = z.object({
  host: text(255),
  component: text(120),
  class: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
  severity: z.union([
    z.number().int().min(1).max(5),
    z.enum(["critical", "error", "warning", "info", "transactional", "actionable", "informational"]),
  ]).transform((value) => normalizeSeverity(value as Parameters<typeof normalizeSeverity>[0])),
  title: text(120),
  description: text(1000),
  assessment: z.enum(["real", "false_alarm", "unknown"]).default("unknown"),
  owner: text(128).optional(),
  next_step: text(500).optional(),
  fingerprint: text(256).optional(),
  evidence_tail: text(2000).optional(),
  origin: text(300).optional(),
  reproduce: text(500).optional(),
  runbook: text(300).optional(),
  related: z.array(link).max(10).optional(),
  first_seen: z.iso.datetime({ offset: true }).optional(),
  last_seen: z.iso.datetime({ offset: true }).optional(),
  count: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(1),
  kind: z.enum(EVENT_KINDS).default("alert"),
  scope: z.enum(EVENT_SCOPES).default("owner"),
  category: z.enum(CATEGORIES).optional(),
  project: text(80).optional(),
  repo: text(120).optional(),
  body: text(8000).optional(),
  mail: mailSchema.optional(),
  thread_key: text(120).optional(),
  link: z.string().regex(/^https?:\/\/\S+$/).max(500).optional(),
  interrupt: z.boolean().optional(),
  /** Fingerprints of this source's open events that this event ends: a recovery. Each one is resolved and this event is stored already resolved, so it notifies nobody. */
  recovers: z.array(text(256)).max(10).optional(),
  /** Classes of this source's open events for the same host and component that this event ends: a recovery from a sender that lets Cresset derive the fingerprint. */
  recovers_class: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,40}$/)).max(10).optional(),
}).strict();

export async function parseEvent(input: unknown, source: string, now = new Date().toISOString()) {
  const parsed = eventSchema.parse(input);
  const masked = redactEvent(parsed);
  const { severity: tier, related: _related, ...rest } = masked.event;
  const links = parsed.related === undefined ? undefined : redactLinks(parsed.related);
  const futureLimit = Date.parse(now) + 5 * 60 * 1000;
  const firstSeen = Date.parse(parsed.first_seen ?? now) > futureLimit ? now : parsed.first_seen ?? now;
  const lastSeen = Date.parse(parsed.last_seen ?? now) > futureLimit ? now : parsed.last_seen ?? now;
  if (Date.parse(firstSeen) > Date.parse(lastSeen)) {
    throw new z.ZodError([{ code: "custom", path: ["last_seen"], message: "invalid_time_range" }]);
  }
  return {
    ...rest,
    source,
    tier,
    ...(links === undefined ? {} : { related: links.links }),
    redacted: masked.fields.length || links?.changed ? 1 : 0,
    fingerprint: parsed.fingerprint ?? await fingerprint(source, parsed.host, parsed.component, parsed.class),
    first_seen: new Date(firstSeen).toISOString(),
    last_seen: new Date(lastSeen).toISOString(),
    interrupt: parsed.interrupt ?? tier <= 2,
  };
}

export type NormalizedEvent = Awaited<ReturnType<typeof parseEvent>>;

export const sourceSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/),
  budget_per_day: z.number().int().positive().max(100000).default(500),
  scope: z.enum(SOURCE_SCOPES).default("send"),
  owner_only: z.boolean().default(false),
}).strict();

export const ownerOnlySchema = z.object({ owner_only: z.boolean() }).strict();

export const stateSchema = z.object({
  state: z.enum(["open", "acked", "snoozed", "resolved"]),
  snooze_until: z.iso.datetime({ offset: true }).optional(),
  resolution: text(1000).optional(),
  by: text(64).optional(),
}).strict();

export const claimSchema = z.object({
  agent: text(64),
  model: text(64).optional(),
}).strict();

export const reportSchema = z.object({
  state: z.enum(["working", "fixed", "needs_human", "failed"]),
  summary: text(1000).optional(),
}).strict();

export const decisionSchema = z.object({
  project: text(80),
  title: text(120),
  description: text(1000).optional(),
  source_url: z.string().regex(/^https?:\/\/\S+$/).max(500).optional(),
  options: z.array(z.object({ id: optionId, label: text(60), emoji: z.string().min(1).max(16).optional() }).strict()).min(2).max(8),
  decider: text(64).default("owner"),
  external_ref: text(200).optional(),
  expires_at: z.iso.datetime({ offset: true }).optional(),
  default_option: optionId.optional(),
  default_at: z.iso.datetime({ offset: true }).optional(),
  allow_text: z.boolean().default(true),
  urgent: z.boolean().default(false),
  escalate_min: z.number().int().min(0).max(1440).optional(),
  callback_url: z.url({ protocol: /^https$/ }).max(500).optional(),
  /** Sends the question to this channel and no other, as a short message, at once. */
  only: z.enum(["imessage"]).optional(),
}).strict().superRefine((value, context) => {
  const ids = value.options.map((option) => option.id);
  if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", path: ["options"], message: "duplicate_option" });
  if (value.default_option !== undefined && !ids.includes(value.default_option)) context.addIssue({ code: "custom", path: ["default_option"], message: "unknown_option" });
  if (value.default_at !== undefined && value.default_option === undefined) context.addIssue({ code: "custom", path: ["default_at"], message: "default_option_required" });
  if (value.callback_url !== undefined) {
    const url = new URL(value.callback_url);
    if (url.username !== "" || url.password !== "" || url.hostname === "localhost" || /^[\d.]+$/.test(url.hostname) || url.hostname.includes(":")) context.addIssue({ code: "custom", path: ["callback_url"], message: "invalid_callback_url" });
  }
});

export { discordAnswerSchema } from "./adapter-wire.mjs";

export const answerSchema = z.object({
  option: optionId.optional(),
  text: text(1000).optional(),
  dismiss: z.boolean().optional(),
  by: text(64).optional(),
}).strict().refine((value) => value.dismiss === true ? value.option === undefined : value.option !== undefined || value.text !== undefined, { message: "answer_required" });
