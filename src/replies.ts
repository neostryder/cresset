import type { StoredEvent } from "./types";

/** What a short reply from the owner means. Anything not in the fixed tables below is not a command, and is handled as it always was. */
export type ReplyIntent = "ack" | "detail";

const ACK_WORDS = new Set(["ok", "okay", "k", "kk", "ack", "acked", "got it", "gotcha", "noted", "seen", "done", "thanks", "thank you", "thx", "ty", "\u{1F44D}", "❤", "♥", "\u{1F44C}", "✅", "\u{1F64F}"]);
const DETAIL_WORDS = new Set(["?", "??", "???", "what", "what happened", "more", "details", "detail", "info", "❓", "❔"]);

/** Lowercases, drops skin-tone and variation selectors, trims, collapses spaces, and removes trailing full stops and exclamation marks. */
export function normalizeReply(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u{1F3FB}-\u{1F3FF}️‍]/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!]+$/u, "")
    .trim();
}

/** The fixed table for typed replies and emoji: thumbs up, heart, ok, and similar acknowledge; a question mark asks for more detail. */
export function replyIntent(text: string | null | undefined): ReplyIntent | undefined {
  if (text === null || text === undefined || text.length > 40) return undefined;
  const clean = normalizeReply(text);
  if (clean === "") return undefined;
  if (ACK_WORDS.has(clean)) return "ack";
  if (DETAIL_WORDS.has(clean) || (clean.endsWith("?") && DETAIL_WORDS.has(clean.replace(/[?]+$/u, "").trim()))) return "detail";
  return undefined;
}

const TAPBACKS: Record<string, ReplyIntent> = { "2000": "ack", "2001": "ack", "2005": "detail", love: "ack", like: "ack", question: "detail" };

/** An iMessage tapback by its BlueBubbles type: love and like acknowledge, the question mark asks for detail; the rest, and removals, mean nothing. */
export function tapbackIntent(type: string | number | null | undefined): ReplyIntent | undefined {
  if (type === null || type === undefined) return undefined;
  return TAPBACKS[String(type).toLowerCase()];
}

/** Telegram reactions on an event's message, by emoji: thumbs up, heart, OK hand, and folded hands acknowledge; a thinking face asks for detail. */
export function reactionIntent(emojis: (string | undefined)[]): ReplyIntent | undefined {
  const clean = emojis.filter((emoji): emoji is string => emoji !== undefined).map((emoji) => normalizeReply(emoji));
  if (clean.some((emoji) => ACK_WORDS.has(emoji))) return "ack";
  if (clean.some((emoji) => emoji === "\u{1F914}" || DETAIL_WORDS.has(emoji))) return "detail";
  return undefined;
}

/** Whether two iMessage addresses are the same person's: emails ignoring case, phone numbers by their digits. */
export function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a === null || a === undefined || b === null || b === undefined || a === "" || b === "") return false;
  if (a.includes("@") || b.includes("@")) return a.trim().toLowerCase() === b.trim().toLowerCase();
  const digits = (value: string) => value.replace(/\D/g, "");
  const left = digits(a);
  const right = digits(b);
  return left.length >= 7 && (left === right || (left.length > 10 && right.length >= 10 && left.endsWith(right)) || (right.length > 10 && left.length >= 10 && right.endsWith(left)));
}

/** The "more detail" answer for an event: what it says, how many times, since when, and the link. Plain text, short enough for any channel. */
export function detailText(event: Pick<StoredEvent, "title" | "description" | "tier" | "state" | "count" | "first_seen" | "link">): string {
  const lines = [event.title, event.description.slice(0, 700), `Tier ${event.tier}, ${event.state}. Seen ${event.count} time${event.count === 1 ? "" : "s"} since ${event.first_seen}.`];
  if (event.link !== null) lines.push(event.link);
  return lines.filter((line) => line !== "").join("\n").slice(0, 1500);
}
