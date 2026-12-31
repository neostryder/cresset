import type { z } from "zod";
import type { adapterActions } from "./adapter-wire.mjs";
import { decisionOptions, optionLabel } from "./decision";
import type { OutboundPayload } from "./outbound";
import type { Decision, DecisionOption } from "./types";

/** The default emoji a reaction or tapback uses for the first two options, shown next to them in every message. */
const DEFAULT_EMOJI = ["\u{1F44D}", "\u{1F44E}"] as const;

export const optionEmoji = (option: DecisionOption, index: number): string | undefined => option.emoji ?? DEFAULT_EMOJI[index];

/** A question for the owner's Discord direct messages, with one button per option and the same reactions and replies that work in Telegram. */
export type DecisionDmPayload = z.infer<typeof adapterActions.decision>;

/** The settled state of a question, so the adapter can close its message: the buttons go away and the answer is written in their place. */
export type DecisionUpdatePayload = z.infer<typeof adapterActions.decision_update>;

export function decisionDmPayload(decision: Decision, recipient: string): DecisionDmPayload {
  return {
    action: "decision", decision_id: decision.id, recipient, source: decision.source, project: decision.project, title: decision.title, description: decision.description,
    source_url: decision.source_url, options: decisionOptions(decision), allow_text: decision.allow_text === 1, urgent: decision.urgent === 1, expires_at: decision.expires_at,
  };
}

export function decisionUpdatePayload(decision: Decision, recipient: string): DecisionUpdatePayload {
  return {
    action: "decision_update", decision_id: decision.id, recipient, title: decision.title, state: decision.state, option_id: decision.option_id,
    option_label: optionLabel(decision) ?? null, answer_text: decision.answer_text, answered_by: decision.answered_by,
  };
}

/** The iMessage text for a question: what it asks, each option with its number and tapback, and the line a threaded reply or tapback is matched by. */
export function decisionImessage(decision: Decision): { title: string; body: string } {
  const options = decisionOptions(decision);
  const lines = options.map((option, index) => {
    const emoji = optionEmoji(option, index);
    return `${index + 1}. ${option.label}${emoji === undefined ? "" : ` (${emoji})`}`;
  });
  const title = `${decision.project}: ${decision.title}`.slice(0, 160);
  // An iMessage-only question is kept short: the question once, the options, and the line a tapback is matched by.
  if (decision.only_channel === "imessage") {
    // A title cut from a long description is not printed a second time above it.
    const flatten = (value: string): string => value.replace(/\s+/g, " ");
    const text = decision.description === null ? decision.title
      : flatten(decision.description).startsWith(flatten(decision.title.replace(/\.\.\.$/, ""))) ? decision.description.slice(0, 600)
      : `${decision.title}\n\n${decision.description.slice(0, 600)}`;
    const question = `${decision.project}: ${text}`;
    return { title, body: [question, lines.join("\n"), `ID: ${decision.id}`].join("\n\n") };
  }
  const parts = [
    decision.description === null ? "" : decision.description.slice(0, 600),
    lines.join("\n"),
    decision.allow_text === 1 ? "Reply with a number, tap a reaction, or write your own answer." : "Reply with a number or tap a reaction.",
    decision.source_url ?? "",
    `Decision ID: ${decision.id}`,
  ];
  return { title, body: parts.filter((part) => part !== "").join("\n\n") };
}

/** One iMessage for a question, sent as an urgent notice. The channel and fallback match what an alert of the same tier would use. */
export function decisionOutbound(channel: string, decision: Decision, fallback: string[] = []): OutboundPayload {
  const { title, body } = decisionImessage(decision);
  return {
    action: "imessage", channel, event_id: null, source: decision.source, tier: 1, severity: "critical", project: decision.project, title, body, link: null,
    reminder: 0, fallback, machine: "", test: false, decision_id: decision.id, ...(decision.only_channel === "imessage" ? { plain: true } : {}),
  };
}

/** A short note that a question was answered, so the owner knows the other messages about it no longer need a reply. */
export function decisionHandledNote(decision: Decision): string {
  const label = optionLabel(decision);
  const how = label !== undefined ? label : decision.answer_text !== null ? decision.answer_text.slice(0, 120) : decision.state;
  return `Handled: ${decision.title.slice(0, 100)} (${how})`;
}

export type DecisionLadderSettings = { discord_dm: boolean; escalate: boolean; escalate_after_min: number };

/** When the iMessage step is due: at once for an urgent question, else the question's own minutes or the setting's. A step that would fall after the deadline is skipped. */
export function ladderStart(decision: Decision, settings: DecisionLadderSettings, now: string): { at: string | null; immediate: boolean } {
  if (decision.urgent === 1 || decision.only_channel === "imessage") return { at: now, immediate: true };
  const minutes = decision.escalate_min ?? (settings.escalate ? settings.escalate_after_min : 0);
  if (minutes <= 0) return { at: null, immediate: false };
  const at = new Date(Date.parse(now) + minutes * 60_000).toISOString();
  return at >= decision.expires_at ? { at: null, immediate: false } : { at, immediate: false };
}
