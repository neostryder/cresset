import { z } from "zod";

export const ADAPTER_ANSWER_PATH = "/v1/in/discord";
export const ADAPTER_TIMESTAMP_HEADER = "x-cresset-timestamp";
export const ADAPTER_SIGNATURE_HEADER = "x-cresset-signature";
export const ADAPTER_MAX_SKEW_SECONDS = 300;
export const ADAPTER_TIMESTAMP_FORMAT = /^\d{9,12}$/;
export const ADAPTER_SIGNATURE_FORMAT = /^sha256=[0-9a-f]{64}$/;
export const ADAPTER_REFUSAL_REASON = /^[a-z_]{1,40}$/;

export const EVENT_KINDS = /** @type {const} */ (["alert", "triage", "moderation", "digest", "status", "notice"]);
export const EVENT_SCOPES = /** @type {const} */ (["owner", "admins", "community"]);

const text = z.string();
const nullableText = text.nullable();
const decisionOption = z.object({ id: text, label: text, emoji: text.optional() }).strict();
export const decisionOptionId = text.regex(/^[A-Za-z0-9_-]{1,32}$/);

export const adapterActions = {
  post: z.object({
    action: z.literal("post"),
    event_id: nullableText,
    kind: z.enum(EVENT_KINDS),
    scope: z.enum(EVENT_SCOPES),
    severity: text,
    tier: z.number().int(),
    project: nullableText,
    repo: nullableText,
    title: text,
    body: text,
    link: nullableText,
    thread_key: nullableText,
    tags: z.array(text),
    destinations: z.array(text),
  }).strict(),
  dm: z.object({
    action: z.literal("dm"),
    event_id: nullableText,
    recipient: text,
    source: text,
    level: z.enum(["error", "warn", "info"]),
    buzz: z.boolean(),
    tier: z.number().int(),
    severity: text,
    project: nullableText,
    title: text,
    body: text,
    link: nullableText,
  }).strict(),
  decision: z.object({
    action: z.literal("decision"),
    decision_id: text,
    recipient: text,
    source: text,
    project: text,
    title: text,
    description: nullableText,
    source_url: nullableText,
    options: z.array(decisionOption),
    allow_text: z.boolean(),
    urgent: z.boolean(),
    expires_at: text,
  }).strict(),
  decision_update: z.object({
    action: z.literal("decision_update"),
    decision_id: text,
    recipient: text,
    title: text,
    state: text,
    option_id: nullableText,
    option_label: nullableText,
    answer_text: nullableText,
    answered_by: nullableText,
  }).strict(),
};

export const discordAnswerSchema = z.object({
  decision_id: text.uuid(),
  option_id: decisionOptionId.optional(),
  emoji: text.min(1).max(32).optional(),
  text: text.min(1).max(1000).refine((value) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)).optional(),
  dismiss: z.boolean().optional(),
  user_id: text.max(32).optional(),
}).strict();
