const OBJECT_REPLACEMENT = /￼/g;
const CUSTOM_EMOJI = /<a?:([A-Za-z0-9_]{2,32}):\d{5,25}>/g;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** A phone number or email reduced to one comparable key: the last ten digits of a number, or the lowercased email. */
export function addressKey(address) {
  const text = String(address ?? "").trim();
  if (text === "") return "";
  if (text.includes("@")) return text.toLowerCase();
  const digits = text.replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

/** An exact address for a mention or a verified identity. */
export function mentionAddress(address) {
  const text = String(address ?? "").trim();
  if (text.includes("@")) return text.toLowerCase();
  const digits = text.replace(/\D/g, "");
  if (digits.length === 10 && !text.startsWith("+")) return `+1${digits}`;
  return digits === "" ? "" : `+${digits}`;
}

export const DISPLAY_NAME_PREFIX = "display:";

/** The display name for an iMessage address, from the members file; an unknown number shows its last four digits so nobody is anonymous. */
export function memberName(address, members) {
  const key = addressKey(address);
  if (key === "") return "Someone";
  const display = members?.[`${DISPLAY_NAME_PREFIX}${mentionAddress(address)}`];
  if (display) return display;
  for (const [candidate, name] of Object.entries(members ?? {})) {
    if (!candidate.startsWith(DISPLAY_NAME_PREFIX) && addressKey(candidate) === key) return name;
  }
  return key.includes("@") ? key.split("@")[0] : `iMessage ...${key.slice(-4)}`;
}

export function cleanText(value) {
  return String(value ?? "").replace(OBJECT_REPLACEMENT, "").replace(CONTROL, " ").replace(/[ \t]+\n/g, "\n").trim();
}

const DIRECT_MEDIA_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

export function directMediaLinks(content) {
  const files = [];
  const text = String(content ?? "").replace(/<(https?:\/\/[^\s<>]+)>|\[([^\]\n]+)\]\((https?:\/\/[^\s<>)]+)\)|\b(https?:\/\/[^\s<>"]+)/gi, (whole, wrapped, label, masked, bare) => {
    const url = wrapped ?? masked ?? bare.replace(/[.,!?;:)\]}'`]+$/, "");
    if (!URL.canParse(url)) return whole;
    const { hostname, pathname } = new URL(url);
    if (hostname !== "cdn.discordapp.com" && hostname !== "media.discordapp.net") return whole;
    const name = pathname.split("/").pop();
    const mime = DIRECT_MEDIA_TYPES[/\.[a-z0-9]+$/i.exec(name)?.[0].toLowerCase()];
    if (!mime) return whole;
    files.push({ url, name, mime, bytes: 0 });
    return label ?? bare?.slice(url.length) ?? "";
  });
  return { text: files.length > 0 ? text.replace(/[ \t]{2,}/g, " ").trim() : text, files };
}

/**
 * Discord's markdown as the plain text iMessage can show, so nobody sees stray asterisks: **bold**, *italic*, __underline__, ~~strike~~ and `code` lose their marks, a code
 * block keeps its lines, a ||spoiler|| is labeled, headings and quotes lose their symbols, and [a link](url) reads "a link (url)". An asterisk or underscore inside a word
 * (snake_case, 2*3) is left alone.
 */
export function plainMarkdown(text, mark = false) {
  const edge = "(^|[\\s(\\[{\"'-])";
  const after = "(?=$|[\\s)\\]}.,!?:;\"'-])";
  // With `mark`, a styled span keeps its place as invisible private-use characters instead of losing its marks, so discordStyled can read where each style begins and ends.
  const keep = (...styles) => (mark ? (_, before, inner) => `${before}${styles.map((style) => STYLE_OPEN[style]).join("")}${inner}${[...styles].reverse().map((style) => STYLE_CLOSE[style]).join("")}` : "$1$2");
  return String(text ?? "")
    .replace(/```[A-Za-z0-9_+-]*\n?([\s\S]*?)```/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\|\|([\s\S]+?)\|\|/g, "(spoiler) $1")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 ($2)")
    .replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
    .replace(new RegExp(`${edge}\\*\\*\\*(?!\\s)([^\\n]+?)(?<!\\s)\\*\\*\\*${after}`, "g"), keep("bold", "italic"))
    .replace(new RegExp(`${edge}\\*\\*(?!\\s)([^\\n]+?)(?<!\\s)\\*\\*${after}`, "g"), keep("bold"))
    .replace(new RegExp(`${edge}__(?!\\s)([^\\n]+?)(?<!\\s)__${after}`, "g"), keep("underline"))
    .replace(new RegExp(`${edge}~~(?!\\s)([^\\n]+?)(?<!\\s)~~${after}`, "g"), keep("strikethrough"))
    .replace(new RegExp(`${edge}\\*(?![\\s*])([^*\\n]+?)(?<![\\s*])\\*${after}`, "g"), keep("italic"))
    .replace(new RegExp(`${edge}_(?![\\s_])([^_\\n]+?)(?<![\\s_])_${after}`, "g"), keep("italic"))
    .replace(/^(?:#{1,3}|-#)\s+/gm, "")
    .replace(/^>>?>?\s?/gm, "");
}

const STYLES = ["bold", "italic", "underline", "strikethrough"];
const STYLE_OPEN = Object.fromEntries(STYLES.map((style, index) => [style, String.fromCharCode(0xe000 + index)]));
const STYLE_CLOSE = Object.fromEntries(STYLES.map((style, index) => [style, String.fromCharCode(0xe010 + index)]));
// A mention keeps its place the same way, between two private-use marks that discordStyled strips from the source first so a message cannot forge them.
const MENTION_OPEN = String.fromCharCode(0xe004);
const MENTION_CLOSE = String.fromCharCode(0xe014);
/** Stands in for `<@id>` in text handed to discordStyled when that member is a known iMessage person; any other mention stays `<@id>` for Discord's own cleanContent to name. */
export const MENTION_SENTINEL = /⟦@(\d{15,25})⟧/g;
export const mentionSentinel = (id) => `⟦@${id}⟧`;

/**
 * Discord text as plain text plus where its bold, italic, underline and strikethrough spans fall, as `{ start, length, styles }` ranges in UTF-16 units, the form
 * BlueBubbles' `textFormatting` takes. Mentions resolved by the caller (cleanContent), custom emoji as :name:.
 *
 * Two options turn Discord names into iMessage mentions, and each mention comes back in `mentions` as `{ start, length, address }`. `known` maps a Discord id to
 * `{ name, address }` for each `mentionSentinel(id)` in the text (the caller put it there for a member who is also on iMessage), and `typed` is `People.typedMentions()`, which
 * finds a plain `@alice` and treats it as a mention of that person. A mention reads as the bare name, the way Messages shows one.
 */
export function discordStyled(content, { known, typed } = {}) {
  const queue = [];
  const mark = (name, address) => {
    queue.push(address);
    return `${MENTION_OPEN}${name}${MENTION_CLOSE}`;
  };
  let source = String(content ?? "").replace(CUSTOM_EMOJI, ":$1:").replace(/[-]/g, "");
  if (known) source = source.replace(MENTION_SENTINEL, (whole, id) => (known.has(id) ? mark(known.get(id).name, known.get(id).address) : whole));
  if (typed) source = source.replace(typed.regex, (whole, name) => {
    const person = typed.lookup(name);
    return person ? mark(person.name, person.address) : whole;
  });
  const marked = cleanText(plainMarkdown(source, true));
  let text = "";
  const begun = {};
  const spans = new Map();
  const mentions = [];
  let mentionStart;
  for (const char of marked) {
    const code = char.charCodeAt(0);
    if (code === MENTION_OPEN.charCodeAt(0)) mentionStart = text.length;
    else if (code === MENTION_CLOSE.charCodeAt(0)) {
      const address = queue.shift();
      if (mentionStart !== undefined && text.length > mentionStart) mentions.push({ start: mentionStart, length: text.length - mentionStart, address });
      mentionStart = undefined;
    } else if (code >= 0xe000 && code < 0xe000 + STYLES.length) begun[STYLES[code - 0xe000]] = text.length;
    else if (code >= 0xe010 && code < 0xe010 + STYLES.length) {
      const style = STYLES[code - 0xe010];
      const start = begun[style];
      delete begun[style];
      if (start === undefined || text.length <= start) continue;
      const key = `${start}:${text.length - start}`;
      spans.set(key, [...(spans.get(key) ?? []), style]);
    } else text += char;
  }
  const ranges = [...spans].map(([key, styles]) => {
    const [start, length] = key.split(":").map(Number);
    return { start, length, styles: STYLES.filter((style) => styles.includes(style)) };
  }).sort((a, b) => a.start - b.start || a.length - b.length);
  return { text, ranges, mentions };
}

/** Discord text as plain text: mentions resolved by the caller (cleanContent), markdown made plain, custom emoji as :name:. */
export function discordText(content) {
  return discordStyled(content).text;
}

function snippet(text, max) {
  const flat = cleanText(text).replace(/\s+/g, " ");
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

const BUBBLE_EFFECTS = { slam: ["com.apple.MobileSMS.expressivesend.impact", "Slam"], loud: ["com.apple.MobileSMS.expressivesend.loud", "Loud"], gentle: ["com.apple.MobileSMS.expressivesend.gentle", "Gentle"] };
const SCREEN_EFFECTS = { echo: "Echo", spotlight: "Spotlight", balloons: "Balloons", confetti: "Confetti", love: "Love", lasers: "Lasers", fireworks: "Fireworks", shootingstar: "Shooting Star", celebration: "Celebration" };
const SCREEN_IDS = { echo: "CKEchoEffect", spotlight: "CKSpotlightEffect", balloons: "CKHappyBirthdayEffect", confetti: "CKConfettiEffect", love: "CKHeartEffect", lasers: "CKLasersEffect", fireworks: "CKFireworksEffect", shootingstar: "CKShootingStarEffect", celebration: "CKSparklesEffect" };
const INVISIBLE_INK = "com.apple.MobileSMS.expressivesend.invisibleink";

/**
 * The iMessage send effect a Discord message asks for, and the words once the request is taken out. A message that is entirely one ||spoiler|| goes as invisible ink; a leading
 * tag such as `[slam]` or `[confetti]` picks a bubble or screen effect (slam, loud, gentle, echo, spotlight, balloons, confetti, love, lasers, fireworks, shootingstar, celebration).
 */
export function effectFromContent(content) {
  const text = String(content ?? "");
  const spoiler = /^\s*\|\|((?:(?!\|\|)[\s\S])+)\|\|\s*$/.exec(text);
  if (spoiler) return { effect: INVISIBLE_INK, content: spoiler[1] };
  const tag = /^\s*\[(slam|loud|gentle|echo|spotlight|balloons|confetti|love|lasers|fireworks|shooting ?star|celebration)\]\s*([\s\S]*)$/i.exec(text);
  if (!tag || tag[2].trim() === "") return { effect: undefined, content: text };
  const name = tag[1].toLowerCase().replace(/\s/g, "");
  const effect = BUBBLE_EFFECTS[name]?.[0] ?? `com.apple.messages.effect.${SCREEN_IDS[name]}`;
  return { effect, content: tag[2] };
}

/** What an iMessage send effect is called in Discord, or undefined for none. */
export function effectLabel(effectId) {
  const id = String(effectId ?? "");
  if (id === "") return undefined;
  for (const [, [known, label]] of Object.entries(BUBBLE_EFFECTS)) if (id === known) return label;
  const screen = /^com\.apple\.messages\.effect\.CK(\w+)Effect$/.exec(id);
  if (screen) {
    const found = Object.entries(SCREEN_IDS).find(([, value]) => value === `CK${screen[1]}Effect`);
    return found ? SCREEN_EFFECTS[found[0]] : screen[1];
  }
  return id.split(".").pop();
}

/**
 * What a Discord message becomes in the iMessage group. The author comes first because iMessage has one sender (the bridge's Apple ID), so the name is the only
 * way the group knows who spoke. A reply notes who and what it answers, unless it goes out as a native iMessage reply, which shows that itself.
 */
export function discordToImessage({ author, content, replyTo, nativeReply = false, attachments = [], stickers = [], notes = [], known, typed }) {
  const parts = [];
  const asked = effectFromContent(content);
  const { text: body, ranges, mentions } = discordStyled(asked.content, { known, typed });
  if (body !== "") parts.push(body);
  for (const sticker of stickers) parts.push(`[sticker: ${cleanText(sticker)}]`);
  for (const note of notes) parts.push(note);
  const head = replyTo && !nativeReply ? `${author} (replying to ${replyTo.author}: "${snippet(replyTo.content, 60)}")` : author;
  const text = parts.length > 0 ? `${head}: ${parts.join("\n")}` : attachments.length > 0 ? `${head}:` : "";
  // The body comes first after the sender line, so its styled spans keep their place once shifted past "Name: ".
  const shift = head.length + 2;
  const bodyRanges = body === "" ? [] : ranges.map((range) => ({ ...range, start: range.start + shift }));
  // The sender's name is bold, so the group reads it like a chat header.
  const nameRange = text !== "" && author ? [{ start: 0, length: String(author).length, styles: ["bold"] }] : [];
  const bodyMentions = body === "" ? [] : mentions.map((mention) => ({ ...mention, start: mention.start + shift }));
  return { text, files: attachments, head, formatting: [...nameRange, ...bodyRanges], mentions: bodyMentions, effect: asked.effect };
}

/** What an edited Discord message reads as in iMessage: the same sender line as the original, then the new words. Empty when nothing is left to say. */
export function editedText(head, content) {
  const body = discordText(content);
  return body === "" ? "" : `${head}: ${body}`;
}

/**
 * What stands in for files the bridge is not carrying in this instance: one plain bracketed line that says what was sent and where to see it, so a text-only chat is told
 * a picture exists instead of silently missing it. `where` names the other side ("Discord" or "iMessage"); `items` are `{ name, mime }`.
 */
export function mediaNote(items, where) {
  const label = (item) => {
    const mime = String(item?.mime ?? "").toLowerCase();
    const name = String(item?.name ?? "").toLowerCase();
    if (mime.startsWith("image/") || /\.(jpe?g|png|gif|webp|heic|avif)$/.test(name)) return "picture";
    if (mime.startsWith("video/") || /\.(mov|mp4|m4v|webm)$/.test(name)) return "video";
    if (mime.startsWith("audio/") || /\.(caf|m4a|mp3|ogg|opus|wav)$/.test(name)) return "voice message";
    return "file";
  };
  if (!items || items.length === 0) return "";
  const kinds = [...new Set(items.map(label))];
  const what = items.length === 1 ? `a ${kinds[0]}` : kinds.length === 1 ? `${items.length} ${kinds[0]}s` : `${items.length} attachments`;
  return `[sent ${what} - view it in ${where}]`;
}

const SYSTEM_ITEM = 0;

/** Whether an iMessage record is a person's message: not a tapback, a group event, or a message the bridge sent itself. */
export function isPlainMessage(message) {
  if (!message || message.isFromMe === true) return false;
  const reaction = message.associatedMessageType;
  if (reaction !== null && reaction !== undefined && reaction !== 0 && reaction !== "0" && reaction !== "") return false;
  if (message.itemType !== undefined && message.itemType !== null && message.itemType !== SYSTEM_ITEM) return false;
  if (message.groupActionType !== undefined && message.groupActionType !== null && message.groupActionType !== 0) return false;
  return true;
}

/** Whether a person took an iMessage back (Unsend). BlueBubbles then shows the message with no text, no parts left, and an edit date, or with a retraction date. */
export function isRetracted(message) {
  if (!message || message.isFromMe === true) return false;
  if (message.dateRetracted) return true;
  return Boolean(message.dateEdited) && Number(message.partCount) === 0 && String(message.text ?? "").trim() === "";
}

/** Whether a person changed the words of an iMessage after sending it (Edit), as the edit date BlueBubbles records. An unsent message is not an edit. */
export function isEdited(message) {
  return Boolean(message) && message.isFromMe !== true && Boolean(message.dateEdited) && !isRetracted(message);
}

const TAPBACK_EMOJI ={ love: "❤️", like: "👍", dislike: "👎", laugh: "😂", emphasize: "‼️", question: "❓" };
const TAPBACK_ORDER = ["love", "like", "dislike", "laugh", "emphasize", "question"];

/**
 * A tapback or emoji reaction on an iMessage record: `{ emoji, removed }`, else undefined. BlueBubbles reports the type as a word ("like", "-like" when taken back) or as
 * Apple's number (2000 to 2006 added, 3000 to 3006 removed, 2006 being a free-choice emoji). A tapback the bridge's own account sent is never relayed.
 */
export function parseTapback(message) {
  if (!message || message.isFromMe === true) return undefined;
  const type = message.associatedMessageType;
  if (type === null || type === undefined || type === "" || type === 0 || type === "0") return undefined;
  let name;
  let removed = false;
  if (typeof type === "number" || /^\d+$/.test(String(type))) {
    const code = Number(type);
    if (code < 2000 || code >= 4000 || code % 1000 > 6) return undefined;
    removed = code >= 3000;
    name = code % 1000 === 6 ? "emoji" : TAPBACK_ORDER[code % 1000];
  } else {
    removed = String(type).startsWith("-");
    name = String(type).replace(/^-/, "").toLowerCase();
  }
  const emoji = name === "emoji" ? cleanText(message.associatedMessageEmoji) || emojiFromReactionText(message.text) || "🙂" : TAPBACK_EMOJI[name];
  return emoji ? { emoji, removed } : undefined;
}

/** The emoji in the plain-text form of a free-choice tapback, "Reacted 😈 to ..." or "Removed 😈 from ...", for a BlueBubbles server that does not report the emoji field. */
function emojiFromReactionText(text) {
  const match = /^(?:Reacted|Removed)\s+(\S+)\s+(?:to|from)\b/u.exec(String(text ?? ""));
  return match && isSingleEmoji(match[1]) ? match[1] : undefined;
}

/** Whether the text is exactly one emoji (one grapheme with a pictograph, flag, or keycap in it), the shape Messages accepts for a free-choice tapback. */
export function isSingleEmoji(text) {
  const value = String(text ?? "");
  if (value === "" || value.length > 32 || !/\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u.test(value)) return false;
  return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)].length === 1;
}

/** Every emoji that stands for one of the six tapbacks, so a pink or blue heart still reads as a heart. Skin tones and variation selectors are stripped before the lookup. */
const DISCORD_TAPBACKS = new Map(
  Object.entries({
    love: "❤ ♥ ❣ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 🩷 🩵 🩶 💕 💞 💓 💗 💖 💘 💝 💟 😍 🥰 😘 😻 🫶",
    like: "👍 👌 🙌 👏 💪 🔥 💯 ✅ ✔ 🆗 🤝 🙏 🫡 🤘 🤙 ✌ 😎 🥳",
    dislike: "👎 ❌ ✖ 🚫 ⛔ 🙅 😒",
    laugh: "😂 🤣 😆 😄 😁 😹 😅 😀 😃 😝 🤭 😜 💀 🫠",
    emphasize: "‼ ❗ ❕ ⚠ 🚨 😱 😮 🤯",
    question: "❓ ❔ 🤔 🧐 😕 🤷",
  }).flatMap(([tapback, list]) => list.split(" ").map((emoji) => [emoji, tapback])),
);

/** A custom emoji has no Unicode value, so its name is the only clue: `glaugh`, `heart_eyes_cat` and `thumbsup` all land on a tapback. */
const NAME_TAPBACKS = [
  ["love", /heart|love|luv|kiss|adore|hug/],
  ["dislike", /thumbs?_?down|dislike|downvote|^(?:no|nope|nah|boo|x)$|cross|ban/],
  ["like", /thumbs?_?up|upvote|^(?:like|yes|yep|ok|okay|nice|cool|gg|pog|poggers?|fire|clap|hype|win|based|good|great|bravo)$|pog|clap|applau/],
  ["laugh", /laugh|lol|lmao|rofl|haha|kek|joy|giggle|cackle|chuckle|funny|hilarious/],
  ["emphasize", /exclam|emphasi|bang|alert|siren|warning/],
  ["question", /question|confus|huh|hmm|puzzl|wonder/],
];

/** The iMessage tapback a Discord emoji stands for, or undefined when none of the six fits. Pass a custom emoji's name and `{ custom: true }` to match by its name. */
export function discordEmojiToTapback(name, { custom = false } = {}) {
  const text = String(name ?? "");
  if (custom) {
    const lowered = text.toLowerCase();
    return NAME_TAPBACKS.find(([, pattern]) => pattern.test(lowered))?.[0];
  }
  return DISCORD_TAPBACKS.get(text.replace(/[️\u{1F3FB}-\u{1F3FF}]/gu, ""));
}

/** The exact emoji Messages itself offers for its six tapbacks, with the variation selector stripped (a skin-toned thumb is its own emoji). */
const SIX_EXACT = new Set(["❤", "👍", "👎", "😂", "‼", "❓"]);

/**
 * How a Discord reaction crosses to iMessage: `{ key, send, fallback }`, or undefined when nothing fits. The six tapback emoji go as the classic tapback of that type. Any other
 * Unicode emoji goes as a free-choice emoji tapback, with the nearest of the six as the fallback when the BlueBubbles server refuses emoji. A custom Discord emoji has no
 * Unicode value, so it crosses only as the nearest of the six by its name. `key` groups reactions that become the same tapback.
 */
export function discordReaction(name, { custom = false } = {}) {
  const classic = discordEmojiToTapback(name, { custom });
  if (custom) return classic ? { key: classic, send: classic } : undefined;
  const text = String(name ?? "");
  const bare = text.replace(/️/g, "");
  if (classic && SIX_EXACT.has(bare)) return { key: classic, send: classic };
  if (isSingleEmoji(text)) return { key: text, send: text, ...(classic ? { fallback: classic } : {}) };
  return classic ? { key: classic, send: classic } : undefined;
}

/** The guid of the message a tapback is about: BlueBubbles writes it as `p:0/GUID`, or `bp:GUID` for a balloon. */
export function tapbackTarget(message) {
  const target = String(message?.associatedMessageGuid ?? "").replace(/^(?:p:\d+\/|bp:)/, "");
  return target === "" ? undefined : target;
}

export const BALLOON_SIBLING_WINDOW_MS = 120_000;

export function balloonSibling(target, candidates, links) {
  if (target?.isFromMe !== true || !target.balloonBundleId || !Number.isFinite(target.dateCreated)) return undefined;
  let sibling;
  for (const candidate of candidates) {
    if (candidate.isFromMe !== true || candidate.balloonBundleId || candidate.guid === target.guid || !Number.isFinite(candidate.dateCreated)) continue;
    const age = target.dateCreated - candidate.dateCreated;
    if (age <= 0 || age > BALLOON_SIBLING_WINDOW_MS) continue;
    if ((!sibling || candidate.dateCreated > sibling.dateCreated) && links.discordFor(candidate.guid)) sibling = candidate;
  }
  return sibling?.guid;
}

const MENTION_ATTRIBUTE = "__kIMMentionConfirmedMention";
/** The address a mention run in an iMessage points at, or undefined when the run is not a mention. */
function mentionAddressOf(run) {
  const value = run?.attributes?.[MENTION_ATTRIBUTE];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

const IMESSAGE_STYLE = { __kIMTextBoldAttributeName: "bold", __kIMTextItalicAttributeName: "italic", __kIMTextUnderlineAttributeName: "underline", __kIMTextStrikethroughAttributeName: "strikethrough" };
const DISCORD_MARK = { underline: "__", strikethrough: "~~", bold: "**", italic: "*" };

/**
 * The words of an iMessage message with its bold, italic, underline and strikethrough runs as Discord markdown, or undefined when the message carries no such runs (or
 * BlueBubbles did not send them) and the plain words are right. Spaces at the edge of a run stay outside the marks, because Discord ignores marks that touch a space.
 */
export function imessageMarkdown(message, { mentionText } = {}) {
  const body = Array.isArray(message.attributedBody) ? message.attributedBody[0] : undefined;
  if (!body || typeof body.string !== "string" || !Array.isArray(body.runs) || body.string !== message.text) return undefined;
  const pieces = [];
  let styled = false;
  for (const run of body.runs) {
    const [start, length] = run.range ?? [];
    if (!Number.isInteger(start) || !Number.isInteger(length)) return undefined;
    const styles = Object.entries(IMESSAGE_STYLE).filter(([attribute]) => run.attributes?.[attribute]).map(([, style]) => style);
    const text = body.string.slice(start, start + length).replace(OBJECT_REPLACEMENT, "");
    // A mention names the person it points at by address; mentionText says how Discord should show them, and a mention with no answer reads as the plain words.
    const address = mentionText ? mentionAddressOf(run) : undefined;
    const replaced = address && text.trim() !== "" ? mentionText(address, text.trim()) : undefined;
    if (replaced !== undefined) {
      pieces.push({ styles, text: replaced, mention: true });
      styled = true;
      continue;
    }
    const last = pieces[pieces.length - 1];
    if (last && !last.mention && last.styles.join() === styles.join()) last.text += text;
    else pieces.push({ styles, text });
    if (styles.length > 0 && text.trim() !== "") styled = true;
  }
  if (!styled) return undefined;
  const order = Object.keys(DISCORD_MARK);
  const marked = pieces.map(({ styles, text }) => {
    if (styles.length === 0 || text.trim() === "") return text;
    const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
    const marks = order.filter((style) => styles.includes(style)).map((style) => DISCORD_MARK[style]);
    return `${lead}${marks.join("")}${core}${[...marks].reverse().join("")}${trail}`;
  }).join("");
  return cleanText(marked);
}

/** What an iMessage message becomes in Discord: the sender goes in the webhook's username, so the content is only what they wrote. */
export function imessageToDiscord(message, members, { people } = {}) {
  // A real iMessage mention of someone who is also in Discord becomes a Discord mention, and `pings` lists the ids the post is allowed to notify. A mention of anyone else reads
  // as their name after an @.
  const pings = [];
  const mentionText = people ? (address, shown) => {
    const found = people.discordFor(address);
    if (found?.id) {
      if (!pings.includes(found.id)) pings.push(found.id);
      return `<@${found.id}>`;
    }
    return `@${people.label(address, shown)}`;
  } : undefined;
  const styled = imessageMarkdown(message, { mentionText });
  let body = styled ?? cleanText(message.text);
  // Invisible ink hides the words behind a spoiler; any other send effect is named in a small line, since Discord cannot play it.
  const label = effectLabel(message.expressiveSendStyleId);
  let note = "";
  if (label && body !== "") {
    if (message.expressiveSendStyleId === INVISIBLE_INK) body = `||${body}||`;
    else note = `-# sent with ${label} effect`;
  }
  const text = [cleanText(message.subject), body, note].filter(Boolean).join("\n");
  const attachments = (message.attachments ?? []).filter((item) => item && item.guid).map((item) => ({ guid: item.guid, name: cleanText(item.transferName) || "attachment", mime: item.mimeType ?? "application/octet-stream", bytes: Number(item.totalBytes) || 0, sticker: Boolean(item.isSticker), voice: Boolean(message.isAudioMessage) }));
  return { username: `${memberName(message.handle?.address, members)} (iMessage)`.slice(0, 80), text: text.slice(0, 2000), attachments, pings };
}

/** Remembers recent keys so a message that comes back (a poll overlap or a restart catch-up) crosses only once. */
export class Recent {
  constructor(limit = 500, keys = []) {
    this.limit = limit;
    this.keys = keys.slice(-limit);
    this.set = new Set(this.keys);
  }
  has(key) {
    return this.set.has(key);
  }
  add(key) {
    if (this.set.has(key)) return;
    this.set.add(key);
    this.keys.push(key);
    while (this.keys.length > this.limit) this.set.delete(this.keys.shift());
  }
  toJSON() {
    return this.keys;
  }
}

/** Which Discord message is which iMessage message, so a reaction on one lands on the other. Bounded, oldest forgotten first. */
export class Links {
  constructor(limit = 2000, pairs = []) {
    this.limit = limit;
    this.pairs = [];
    this.byDiscord = new Map();
    this.byGuid = new Map();
    for (const [discordId, guid, primary] of pairs.slice(-limit)) this.add(discordId, guid, primary === 1);
  }
  /**
   * One Discord message can become several iMessages (a label and then each file), and a tapback on any of them belongs to that one Discord message. The first guid is the one a
   * Discord reaction lands on, unless a later one is marked primary (the file, when the message was only a picture).
   */
  add(discordId, guid, primary = false) {
    if (!discordId || !guid || this.byGuid.has(guid)) return;
    const id = String(discordId);
    this.pairs.push(primary ? [id, guid, 1] : [id, guid]);
    this.byGuid.set(guid, id);
    if (primary || !this.byDiscord.has(id)) this.byDiscord.set(id, guid);
    while (this.pairs.length > this.limit) {
      const [oldDiscord, oldGuid] = this.pairs.shift();
      this.byGuid.delete(oldGuid);
      if (this.byDiscord.get(oldDiscord) === oldGuid) this.byDiscord.delete(oldDiscord);
    }
  }
  guidFor(discordId) {
    return this.byDiscord.get(String(discordId));
  }
  /** Every iMessage one Discord message became (its text line and each file), so a delete can take back all of them. */
  guidsFor(discordId) {
    const id = String(discordId);
    return this.pairs.filter(([found]) => found === id).map(([, guid]) => guid);
  }
  discordFor(guid) {
    return this.byGuid.get(guid);
  }
  toJSON() {
    return this.pairs;
  }
}

/**
 * What the bridge sent for each Discord message's words: the iMessage that carries them, the sender line in front, the Discord text it was made from, when it went out, and
 * how many times it has been edited. An edit or a delete in Discord finds its iMessage here. Bounded, oldest forgotten first.
 */
export class Texts {
  constructor(limit = 2000, entries = []) {
    this.limit = limit;
    this.map = new Map(entries.slice(-limit));
  }
  set(discordId, entry) {
    const id = String(discordId);
    this.map.delete(id);
    this.map.set(id, entry);
    while (this.map.size > this.limit) this.map.delete(this.map.keys().next().value);
  }
  get(discordId) {
    return this.map.get(String(discordId));
  }
  delete(discordId) {
    this.map.delete(String(discordId));
  }
  toJSON() {
    return [...this.map.entries()];
  }
}

/** Who on the iMessage side currently holds each reaction, so the bridge's one Discord reaction stays until the last of them takes theirs back. */
export class Reactors {
  constructor(limit = 1000, entries = []) {
    this.limit = limit;
    this.map = new Map(entries.slice(-limit));
  }
  add(key, who) {
    const holders = new Set(this.map.get(key) ?? []);
    holders.add(who);
    this.map.delete(key);
    this.map.set(key, [...holders]);
    while (this.map.size > this.limit) this.map.delete(this.map.keys().next().value);
    return holders.size;
  }
  remove(key, who) {
    const holders = new Set(this.map.get(key) ?? []);
    holders.delete(who);
    if (holders.size === 0) this.map.delete(key);
    else this.map.set(key, [...holders]);
    return holders.size;
  }
  toJSON() {
    return [...this.map.entries()];
  }
}

/** Discord cannot show an iMessage reply as a native reply (a webhook cannot point at a message), so the reply opens with a small gray line naming who and what it answers, linked to the original when the bridge carried it. */
export function replyQuote({ author, text, url }) {
  const about = snippet(discordText(text), 80);
  const what = about !== "" ? ` “${about}”` : "";
  const who = url ? `[${author}](<${url}>)` : author;
  return `-# ↩ Replying to ${who}:${what}`;
}

/** The picture file for one custom Discord emoji (`{ id, name, animated }`), a GIF when it moves, with its first frame as the fallback. */
export function customEmojiFile({ id, name, animated }) {
  const kind = animated ? "gif" : "png";
  const still = { url: `https://cdn.discordapp.com/emojis/${id}.png?size=128`, name: `${name}.png`, mime: "image/png" };
  return { url: `https://cdn.discordapp.com/emojis/${id}.${kind}?size=128`, name: `${name}.${kind}`, mime: `image/${kind}`, bytes: 0, ...(animated ? { still } : {}) };
}

/** A custom Discord emoji sent alone is a picture, so it crosses as the picture; with other words around it, it stays :name: in the text. */
export function loneCustomEmoji(content) {
  const text = String(content ?? "");
  const found = [...text.matchAll(/<(a?):([A-Za-z0-9_]{2,32}):(\d{5,25})>/g)];
  if (found.length === 0 || found.length > 3 || text.replace(/<a?:[A-Za-z0-9_]{2,32}:\d{5,25}>/g, "").trim() !== "") return [];
  return found.map(([, animated, name, id]) => ({
    url: `https://cdn.discordapp.com/emojis/${id}.${animated ? "gif" : "png"}?size=128`,
    name: `${name}.${animated ? "gif" : "png"}`,
    mime: animated ? "image/gif" : "image/png",
    bytes: 0,
    // An animated emoji falls back to its first frame when the moving version cannot be carried.
    ...(animated ? { still: { url: `https://cdn.discordapp.com/emojis/${id}.png?size=128`, name: `${name}.png`, mime: "image/png" } } : {}),
  }));
}
