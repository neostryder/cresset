import { z } from "zod";
import { LifecycleError } from "./lifecycle";
import { redactText } from "./redact";
import type { decisionSchema } from "./schema";
import type { Decision, DecisionOption } from "./types";

export const DECISION_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
export const DECISION_DIGEST_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
export const DECISION_FLOOD_LIMIT = 5;
export const DECISION_FLOOD_WINDOW_MS = 60 * 60 * 1000;
export const CALLBACK_BACKOFF_MS = [60 * 1000, 5 * 60 * 1000, 30 * 60 * 1000] as const;
export const CALLBACK_MAX_ATTEMPTS = CALLBACK_BACKOFF_MS.length + 1;

export type DecisionInput = z.infer<typeof decisionSchema>;

export function decisionOptions(decision: Pick<Decision, "options">): DecisionOption[] {
  return JSON.parse(decision.options) as DecisionOption[];
}

export function prepareDecision(input: DecisionInput, source: string, id: string, now: string): Decision {
  const expires = input.expires_at ?? new Date(Date.parse(now) + DECISION_DEFAULT_TTL_MS).toISOString();
  if (!(Date.parse(expires) > Date.parse(now))) throw new z.ZodError([{ code: "custom", path: ["expires_at"], message: "invalid_time_range", input: expires }]);
  if (input.default_at !== undefined && !(Date.parse(input.default_at) > Date.parse(expires))) throw new z.ZodError([{ code: "custom", path: ["default_at"], message: "invalid_time_range", input: input.default_at }]);
  const project = redactText(input.project);
  const title = redactText(input.title);
  const description = input.description === undefined ? null : redactText(input.description);
  const options = input.options.map((option) => ({ id: option.id, label: redactText(option.label), ...(option.emoji === undefined ? {} : { emoji: option.emoji }) }));
  const redacted = project !== input.project || title !== input.title || description !== (input.description ?? null) || options.some((option, index) => option.label !== input.options[index]?.label);
  return {
    id, source, external_ref: input.external_ref ?? null, project, title, description,
    source_url: input.source_url ?? null, options: JSON.stringify(options), decider: input.decider,
    allow_text: input.allow_text ? 1 : 0, state: "open", option_id: null, answer_text: null,
    answered_by: null, answered_at: null, expires_at: new Date(expires).toISOString(),
    default_option: input.default_option ?? null, default_at: input.default_at === undefined ? null : new Date(input.default_at).toISOString(),
    escalated_at: null, escalation_count: 0, callback_url: input.callback_url ?? null,
    callback_state: input.callback_url === undefined ? "none" : "pending", callback_attempts: 0, callback_next_at: null,
    telegram_message_id: null, last_alert_at: now, created_at: now, redacted: redacted ? 1 : 0,
    urgent: input.urgent ? 1 : 0, escalate_min: input.escalate_min ?? null, ladder_at: null, ladder_rung: 0,
    only_channel: input.only ?? null,
  };
}

const normalize = (value: string): string => value.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

export function matchOption(options: DecisionOption[], reply: string): DecisionOption | undefined {
  const text = normalize(reply);
  if (text === "") return undefined;
  if (/^\d+$/.test(text)) return options[Number(text) - 1];
  const exact = options.filter((option) => normalize(option.id) === text || normalize(option.label) === text);
  if (exact.length === 1) return exact[0];
  const words = new Set(text.split(" "));
  const mentioned = options.filter((option) => words.has(normalize(option.id)));
  if (mentioned.length === 1 && words.size <= 3) return mentioned[0];
  if (words.size <= 3) {
    const prefixed = options.filter((option) => normalize(option.label).startsWith(text));
    if (prefixed.length === 1) return prefixed[0];
  }
  return undefined;
}

const THUMBS_UP = "\u{1F44D}";
const THUMBS_DOWN = "\u{1F44E}";

/** Drops skin tones, variation selectors, and joiners so a thumbs up with a skin tone and a heart with a selector match their plain forms. */
const plainEmoji = (emoji: string): string => emoji.normalize("NFKC").replace(/[\u{1F3FB}-\u{1F3FF}\u{FE0E}\u{FE0F}\u{200D}]/gu, "").trim();

/**
 * The option a reaction or tapback chooses. An option that names the emoji wins. Otherwise thumbs up or a heart chooses the first option and thumbs down the second,
 * and any other emoji chooses nothing, so a stray reaction never answers a question.
 */
export function optionForEmoji(options: DecisionOption[], emoji: string | undefined): DecisionOption | undefined {
  if (emoji === undefined) return undefined;
  const plain = plainEmoji(emoji);
  if (plain === "") return undefined;
  const named = options.filter((option) => option.emoji !== undefined && plainEmoji(option.emoji) === plain);
  if (named.length > 1) return undefined;
  if (named.length === 1) return named[0];
  if (plain === THUMBS_UP || plain === "\u2764" || plain === "\u2665") return options[0];
  if (plain === THUMBS_DOWN) return options[1];
  return undefined;
}

/** The emoji for each iMessage tapback type BlueBubbles reports, by number or name. Removals (3000 and up) are not here, so taking a tapback back answers nothing. */
const TAPBACK_EMOJI: Record<string, string> = {
  "2000": "\u2764\uFE0F", love: "\u2764\uFE0F", "2001": THUMBS_UP, like: THUMBS_UP, "2002": THUMBS_DOWN, dislike: THUMBS_DOWN,
  "2003": "\u{1F602}", laugh: "\u{1F602}", "2004": "\u203C\uFE0F", emphasize: "\u203C\uFE0F", "2005": "\u2753", question: "\u2753",
};

export function tapbackEmoji(type: string | number | null | undefined): string | undefined {
  return type === null || type === undefined ? undefined : TAPBACK_EMOJI[String(type).toLowerCase()];
}

export type ReactionType = { type: string; emoji?: string | undefined };

export function reactionOption(options: DecisionOption[], previous: ReactionType[], current: ReactionType[]): DecisionOption | undefined {
  const emojis = (list: ReactionType[]) => new Set(list.flatMap((reaction) => (reaction.type === "emoji" && reaction.emoji !== undefined ? [reaction.emoji] : [])));
  const before = emojis(previous);
  const chosen = [...emojis(current)].filter((emoji) => !before.has(emoji)).flatMap((emoji) => optionForEmoji(options, emoji) ?? []);
  return new Set(chosen.map((option) => option.id)).size === 1 ? chosen[0] : undefined;
}

export type AnswerRequest = { option?: string | undefined; text?: string | undefined; dismiss?: boolean | undefined; by?: string | undefined };

export function answerDecision(decision: Decision, request: AnswerRequest, now: string, how: "answered" | "defaulted" = "answered"): Decision {
  if (decision.state !== "open") throw new LifecycleError("already_decided");
  const options = decisionOptions(decision);
  const done = { ...decision, answered_at: now, answered_by: request.by ?? "owner", callback_next_at: decision.callback_state === "pending" ? now : null };
  if (request.dismiss === true) return { ...done, state: "dismissed" };
  if (request.option !== undefined && !options.some((option) => option.id === request.option)) throw new LifecycleError("unknown_option", 400);
  if (request.option === undefined && decision.allow_text === 0) throw new LifecycleError("text_not_allowed", 400);
  return { ...done, state: how, option_id: request.option ?? null, answer_text: request.text === undefined ? null : redactText(request.text) };
}

export function optionLabel(decision: Decision): string | undefined {
  return decisionOptions(decision).find((option) => option.id === decision.option_id)?.label;
}

/** A decision is escalated once, at its deadline. After that it is only listed in the weekly digest. */
export function escalationDue(decision: Decision, now: string): boolean {
  return decision.state === "open" && decision.escalated_at === null && decision.expires_at <= now;
}

export function defaultDue(decision: Decision, now: string): boolean {
  return decision.state === "open" && decision.default_option !== null && decision.default_at !== null && decision.default_at <= now;
}

export function nextDue(decisions: Decision[]): string | undefined {
  const times: string[] = [];
  for (const decision of decisions) {
    if (decision.state === "open") {
      if (decision.ladder_at !== null && decision.ladder_rung === 0) times.push(decision.ladder_at);
      if (decision.escalated_at === null) times.push(decision.expires_at);
      if (decision.default_option !== null && decision.default_at !== null) times.push(decision.default_at);
    }
    if (decision.callback_state === "pending" && decision.state !== "open" && decision.callback_next_at !== null) times.push(decision.callback_next_at);
  }
  return times.sort()[0];
}

export function callbackBody(decision: Decision) {
  return {
    decision_id: decision.id,
    external_ref: decision.external_ref,
    project: decision.project,
    title: decision.title,
    outcome: decision.state,
    option_id: decision.option_id,
    option_label: optionLabel(decision) ?? null,
    text: decision.answer_text,
    answered_by: decision.answered_by,
    answered_at: decision.answered_at,
  };
}

const encoder = new TextEncoder();

export async function signCallback(secret: string, timestamp: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${body}`));
  return `sha256=${Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function publicDecision(decision: Decision) {
  const { options, telegram_message_id: _message, redacted, allow_text, ...rest } = decision;
  return { ...rest, options: JSON.parse(options) as DecisionOption[], allow_text: Boolean(allow_text), redacted: Boolean(redacted) };
}

export function replyTarget(text: string | undefined): string | undefined {
  return text === undefined ? undefined : /ID: ([a-f0-9-]{36})/.exec(text)?.[1];
}

/** The words of the weekly open-decisions summary, kept together so they can be reviewed as one piece. */
export const DIGEST_TEXT = {
  title: "Weekly summary of open decisions: {count}",
  intro: "This is your weekly list of questions from your apps and agents that are still waiting for an answer, sent without a sound.",
  line: "- {title} ({project}, sent by {source}): open for {span}{flags}",
  overdue: ", past its deadline",
  quiet: ", not sent to Telegram",
  more: "- and {count} more, listed in the console",
  footer: "To answer, open the Cresset console or reply to the original message if it is still in this chat.",
} as const;

const fill = (template: string, values: Record<string, string | number>): string => template.replace(/\{(\w+)\}/g, (_match, key: string) => String(values[key] ?? ""));

function openSpan(createdAt: string, now: string): string {
  const minutes = Math.max(0, Math.floor((Date.parse(now) - Date.parse(createdAt)) / 60000));
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 2880) return `${Math.floor(minutes / 60)} h`;
  return `${Math.floor(minutes / 1440)} days`;
}

/** The silent weekly summary of every open decision, oldest first, cut to fit one Telegram message. */
export function decisionDigestText(decisions: Decision[], now: string): string {
  const open = decisions.filter((decision) => decision.state === "open").sort((a, b) => a.created_at.localeCompare(b.created_at));
  const head = [fill(DIGEST_TEXT.title, { count: open.length }), DIGEST_TEXT.intro];
  const foot = DIGEST_TEXT.footer;
  const lines: string[] = [];
  let used = head.join("\n").length + foot.length + 80;
  for (const decision of open) {
    const flags = `${decision.escalated_at === null ? "" : DIGEST_TEXT.overdue}${decision.telegram_message_id === null ? DIGEST_TEXT.quiet : ""}`;
    const line = fill(DIGEST_TEXT.line, { title: decision.title.slice(0, 120), project: decision.project.slice(0, 60), source: decision.source, span: openSpan(decision.created_at, now), flags });
    if (used + line.length + 1 > 4000) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length < open.length) lines.push(fill(DIGEST_TEXT.more, { count: open.length - lines.length }));
  return [...head, "", ...lines, "", foot].join("\n");
}
