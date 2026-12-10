import { z } from "zod";
import { tapbackEmoji } from "./decision";
import { replyIntent, tapbackIntent } from "./replies";
import type { ReplyIntent } from "./replies";

export const BLUEBUBBLES_SOURCE = "bluebubbles";

const payloadSchema = z.object({
  type: z.string().max(64),
  data: z.object({
    guid: z.string().min(1).max(200),
    text: z.string().nullish(),
    subject: z.string().nullish(),
    isFromMe: z.boolean().nullish(),
    dateCreated: z.number().int().nonnegative().nullish(),
    associatedMessageType: z.union([z.string(), z.number()]).nullish(),
    /** On a tapback, the message it lands on, written "p:0/GUID" (or "bp:GUID" for a sticker). */
    associatedMessageGuid: z.string().max(300).nullish(),
    /** On a typed reply made with the Reply action, the message it answers. */
    threadOriginatorGuid: z.string().max(300).nullish(),
    handle: z.object({ address: z.string().nullish() }).nullish(),
    chats: z.array(z.object({ guid: z.string().nullish(), displayName: z.string().nullish(), chatIdentifier: z.string().nullish() })).nullish(),
    attachments: z.array(z.unknown()).nullish(),
  }),
});

function clean(value: string | null | undefined, max: number): string {
  const text = (value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/** Chat guids from a comma-separated setting. Chats on this list belong to a bridge and are never alerts or replies. */
export function ignoredChats(setting: string | undefined): ReadonlySet<string> {
  return new Set((setting ?? "").split(",").map((guid) => guid.trim()).filter((guid) => guid !== ""));
}

function inIgnoredChat(message: { chats?: ReadonlyArray<{ guid?: string | null | undefined }> | null | undefined }, ignored: ReadonlySet<string>): boolean {
  return ignored.size > 0 && (message.chats ?? []).some((chat) => chat.guid !== null && chat.guid !== undefined && ignored.has(chat.guid));
}

export function bluebubblesEvent(payload: unknown, ignored: ReadonlySet<string> = new Set()): Record<string, unknown> | undefined {
  const parsed = payloadSchema.safeParse(payload);
  if (!parsed.success || parsed.data.type !== "new-message") return undefined;
  const message = parsed.data.data;
  if (inIgnoredChat(message, ignored)) return undefined;
  if (message.isFromMe === true) return undefined;
  const reaction = message.associatedMessageType;
  if (reaction !== null && reaction !== undefined && reaction !== 0 && reaction !== "0" && reaction !== "") return undefined;
  const sender = clean(message.handle?.address, 80) || "unknown sender";
  const chat = message.chats?.[0];
  const body = [clean(message.subject, 200), clean(message.text, 800)].filter(Boolean).join("\n");
  const attachments = message.attachments?.length ?? 0;
  const note = attachments > 0 ? `[${attachments} attachment${attachments === 1 ? "" : "s"}]` : "";
  const created = message.dateCreated === null || message.dateCreated === undefined ? undefined : new Date(message.dateCreated);
  const seen = created !== undefined && !Number.isNaN(created.getTime()) ? created.toISOString() : undefined;
  return {
    host: "imessage",
    component: clean(chat?.displayName, 120) || clean(chat?.chatIdentifier, 120) || "direct",
    class: "message",
    severity: "info",
    title: `Message from ${sender}`.slice(0, 120),
    description: clean([body, note].filter(Boolean).join("\n"), 1000) || "(empty message)",
    fingerprint: `bluebubbles:${message.guid}`,
    ...(seen === undefined ? {} : { first_seen: seen, last_seen: seen }),
  };
}

/**
 * A message from the owner that might be a short reply to an alert: a tapback (love, like, or the question mark) or a typed reply. It carries who sent it, so the Hub can
 * confirm it is the owner's own address before acting. Messages sent by the Mac itself, tapback removals, and everything else return undefined.
 */
export function bluebubblesReply(payload: unknown, ignored: ReadonlySet<string> = new Set()): { intent: ReplyIntent; address: string; guid: string; target?: string } | undefined {
  const parsed = payloadSchema.safeParse(payload);
  if (!parsed.success || parsed.data.type !== "new-message") return undefined;
  const message = parsed.data.data;
  if (inIgnoredChat(message, ignored)) return undefined;
  const address = clean(message.handle?.address, 80);
  if (message.isFromMe === true || address === "") return undefined;
  const reaction = message.associatedMessageType;
  const reacting = reaction !== null && reaction !== undefined && reaction !== 0 && reaction !== "0" && reaction !== "";
  const intent = reacting ? tapbackIntent(reaction) : (message.attachments?.length ?? 0) > 0 ? undefined : replyIntent(message.text);
  if (intent === undefined) return undefined;
  const target = messageTarget(message);
  return { intent, address, guid: message.guid, ...(target === undefined ? {} : { target }) };
}

/**
 * A message from the owner that may answer a question: a tapback added to it (the emoji it stands for), or typed text. It carries who sent it and the message it landed
 * on or was threaded to, so the Hub can find the question. Tapback removals, the Mac's own messages, and messages with attachments return undefined.
 */
export function bluebubblesAnswer(payload: unknown, ignored: ReadonlySet<string> = new Set()): { emoji?: string; text?: string; address: string; guid: string; target?: string } | undefined {
  const parsed = payloadSchema.safeParse(payload);
  if (!parsed.success || parsed.data.type !== "new-message") return undefined;
  const message = parsed.data.data;
  if (inIgnoredChat(message, ignored)) return undefined;
  const address = clean(message.handle?.address, 80);
  if (message.isFromMe === true || address === "") return undefined;
  const reaction = message.associatedMessageType;
  const reacting = reaction !== null && reaction !== undefined && reaction !== 0 && reaction !== "0" && reaction !== "";
  const target = messageTarget(message);
  if (reacting) {
    const emoji = tapbackEmoji(reaction);
    return emoji === undefined ? undefined : { emoji, address, guid: message.guid, ...(target === undefined ? {} : { target }) };
  }
  if ((message.attachments?.length ?? 0) > 0) return undefined;
  const text = clean(message.text, FREE_REPLY_MAX + 1);
  if (text === "" || text.length > FREE_REPLY_MAX) return undefined;
  return { text, address, guid: message.guid, ...(target === undefined ? {} : { target }) };
}

/** The guid of the message a tapback or a threaded reply points at, without BlueBubbles' "p:0/" or "bp:" prefix. Undefined for a message that answers nothing in particular. */
function messageTarget(message: { associatedMessageGuid?: string | null | undefined; threadOriginatorGuid?: string | null | undefined }): string | undefined {
  const raw = (message.associatedMessageGuid ?? "").trim() || (message.threadOriginatorGuid ?? "").trim();
  const guid = raw.replace(/^(?:p:\d+\/|bp:)/, "");
  return /^[A-Za-z0-9:;+._-]{8,200}$/.test(guid) ? guid : undefined;
}

/** The longest typed reply a model is asked to read. A longer message is a conversation, not an answer to an alert. */
export const FREE_REPLY_MAX = 300;

/**
 * A typed message from the owner that the fixed table does not know: a plain text of up to 300 characters with no attachment and no tapback. The Hub reads it with a model,
 * and only when the sender is the owner and an alert is open for it to answer. It carries the message the reply was threaded to, when the owner used Reply.
 */
export function bluebubblesFreeReply(payload: unknown, ignored: ReadonlySet<string> = new Set()): { text: string; address: string; guid: string; target?: string } | undefined {
  const parsed = payloadSchema.safeParse(payload);
  if (!parsed.success || parsed.data.type !== "new-message") return undefined;
  const message = parsed.data.data;
  if (inIgnoredChat(message, ignored)) return undefined;
  const address = clean(message.handle?.address, 80);
  if (message.isFromMe === true || address === "" || (message.attachments?.length ?? 0) > 0) return undefined;
  const reaction = message.associatedMessageType;
  if (reaction !== null && reaction !== undefined && reaction !== 0 && reaction !== "0" && reaction !== "") return undefined;
  const text = clean(message.text, FREE_REPLY_MAX + 1);
  if (text === "" || text.length > FREE_REPLY_MAX) return undefined;
  const target = messageTarget(message);
  return { text, address, guid: message.guid, ...(target === undefined ? {} : { target }) };
}
