import { readFile } from "node:fs/promises";
import { AttachmentBuilder, Client, cleanContent, GatewayIntentBits, MessageFlags, MessageType, Partials, PermissionFlagsBits, StickerFormatType } from "discord.js";
import { io } from "socket.io-client";
import { BlueBubbles } from "./bluebubbles.mjs";
import { addressKey, balloonSibling, BALLOON_SIBLING_WINDOW_MS, customEmojiFile, directMediaLinks, discordReaction, discordToImessage, DISPLAY_NAME_PREFIX, editedText, imessageToDiscord, isEdited, isRetracted, Links, loneCustomEmoji, mediaNote, memberName, mentionSentinel, parseTapback, Reactors, Recent, replyQuote, tapbackTarget, Texts } from "./format.mjs";
import { Identity } from "./identity.mjs";
import { discordUploadLimit, downloadDiscordMedia, forDiscord, forImessage, heicToPng, IMESSAGE_LIMIT, nameFromBytes, voiceForDiscord } from "./media.mjs";
import { Names } from "./names.mjs";
import { People } from "./people.mjs";
import { DiscordSync, ImessageSync } from "./sync.mjs";
import { findWebhook, Queue, Reporter, State } from "./support.mjs";
import { SocketHealth } from "./socketwatch.mjs";

const env = process.env;
const need = (name) => {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const channelId = need("DISCORD_CHANNEL_ID");
const chatGuid = need("IMESSAGE_CHAT_GUID");
const pollMs = Number(env.POLL_MS ?? 3000);
/**
 * What this instance carries beyond plain text, from FEATURES (comma-separated: reactions, replies, typing, media, edits, mentions). Text and standard emoji always cross. A live chat
 * runs with none of them until each has been proven in a test channel; the test instance runs with all of them.
 */
const features = new Set(String(env.FEATURES ?? "").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean));
const has = (name) => features.has(name);
const instance = env.INSTANCE_NAME ?? "bridge";
const safetyCatchUpMs = 5 * 60_000;
const bb = new BlueBubbles({ url: need("BLUEBUBBLES_URL"), password: need("BLUEBUBBLES_PASSWORD"), accessId: env.BLUEBUBBLES_ACCESS_ID, accessSecret: env.BLUEBUBBLES_ACCESS_SECRET });
const state = new State(env.STATE_FILE ?? "/data/state.json");
const reporter = new Reporter({ url: env.CRESSET_URL, token: env.CRESSET_TOKEN, host: env.CRESSET_HOST || "bridge", component: env.CRESSET_COMPONENT || "chat-bridge" });
const webhookName = env.WEBHOOK_NAME || "Chat Bridge";

async function loadMembers() {
  try {
    return JSON.parse(await readFile(env.MEMBERS_FILE ?? "/data/members.json", "utf8"));
  } catch {
    return {};
  }
}

const toImessage = new Queue({
  onStuck: (label) => reporter.problem("discord-to-imessage", "Discord messages are not reaching the group chat", `The bridge has retried ${label} for 15 minutes. It keeps retrying and delivers everything in order once iMessage answers.`),
  onGiveUp: (label, error) => reporter.problem("discord-to-imessage-skipped", "A Discord message could not be sent to iMessage", `iMessage refused ${label} (${error.message}), so the bridge skipped it.`),
});
const toDiscord = new Queue({
  onStuck: (label) => reporter.problem("imessage-to-discord", "iMessages are not reaching the Discord channel", `The bridge has retried ${label} for 15 minutes. It keeps retrying and delivers everything in order once Discord answers.`),
  onGiveUp: (label, error) => reporter.problem("imessage-to-discord-skipped", "An iMessage could not be posted to Discord", `Discord refused ${label} (${error.message}), so the bridge skipped it.`),
});

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.GuildMessageReactions, GatewayIntentBits.GuildMessageTyping, GatewayIntentBits.MessageContent],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User],
});
let webhook;
let channel;

/** The short names set with `/name` for iMessage senders (members.json) and Discord members (discord-names.json). */
const names = new Names({ membersFile: env.MEMBERS_FILE ?? "/data/members.json", discordFile: env.DISCORD_NAMES_FILE ?? "/data/discord-names.json", linksFile: env.LINKS_FILE ?? "/data/links.json" });
const identity = new Identity(names);

/** Who is the same person on both sides, from the name files and the links `/link` writes, read fresh so edits by hand apply at once. */
async function currentPeople() {
  return new People({ ...(await names.snapshot()), present: await groupAddresses() });
}

let groupCache = { at: 0, keys: undefined };
/** The address keys of everyone in the iMessage group, remembered for ten minutes, so a mention only points at a person who is in it. Unknown (BlueBubbles slow or down) means no filter. */
async function groupAddresses() {
  if (Date.now() - groupCache.at < 600_000) return groupCache.keys;
  try {
    const chat = await bb.chat(chatGuid);
    const keys = new Set((chat?.participants ?? []).map((participant) => addressKey(participant.address)).filter(Boolean));
    groupCache = { at: Date.now(), keys: keys.size > 0 ? keys : undefined };
  } catch (error) {
    console.error(`group members not read for mentions: ${error.message}`);
    groupCache = { at: Date.now() - 540_000, keys: groupCache.keys };
  }
  return groupCache.keys;
}

/**
 * The members of a Discord message's mentions who are also on iMessage, as `{ name, address }` by Discord id, so their mention can cross as a real iMessage mention. A mention
 * of anyone else stays as Discord's own name for them.
 */
function iMessageMentions(message, people) {
  const known = new Map();
  for (const user of message.mentions?.users?.values() ?? []) {
    const member = message.mentions.members?.get(user.id);
    const found = people.imessageFor({ id: user.id, username: user.username, globalName: user.globalName, nickname: member?.nickname }, member?.displayName ?? user.displayName);
    if (found?.address) known.set(user.id, found);
  }
  return known;
}

/** The text of a Discord message the way `cleanContent` gives it, except that each mention of a member who is on iMessage is held back as a marker for discordStyled. */
function contentWithMentions(message, known) {
  const held = known.size === 0 ? message.content : message.content.replace(/<@!?(\d{15,25})>/g, (whole, id) => (known.has(id) ? mentionSentinel(id) : whole));
  return cleanContent(held, message.channel);
}

/** The name iMessage readers see for a Discord author: the `/name` short name when one is set, else their server nickname or display name. */
function displayName(message) {
  const user = message.author;
  const mapped = names.discordName({ id: user.id, username: user.username, globalName: user.globalName, nickname: message.member?.nickname });
  return mapped ?? message.member?.displayName ?? user.displayName ?? user.username;
}

/** A Discord message is the bridge's to forward when a person wrote it in the bridged channel; bots and webhooks, including the bridge's own posts, are never forwarded. */
function forwardable(message) {
  if (message.channelId !== channelId) return false;
  // NQN deletes a member's ":emoji:" message and reposts it through a webhook under their name with the real emoji, so that repost is the message to carry.
  const viaTrustedApp = message.webhookId && trustedWebhookApps.has(message.applicationId ?? "");
  if (!viaTrustedApp && (message.author.bot || message.webhookId)) return false;
  return message.type === MessageType.Default || message.type === MessageType.Reply;
}

/** Discord apps whose webhook reposts count as people's own messages: NQN by default, or a comma list in TRUSTED_WEBHOOK_APPS. */
const trustedWebhookApps = new Set((env.TRUSTED_WEBHOOK_APPS ?? "").split(",").map((item) => item.trim()).filter(Boolean));
const COLON_EMOJI = /(?<![<\w]):[A-Za-z0-9_~]{2,32}:(?!\d)/;

/**
 * A message that spells out `:name:` may be about to be deleted and reposted by NQN. The bridge waits a moment and carries the original only if it is still there, so the
 * iMessage side gets one copy with the real emoji instead of the raw `:name:` text.
 */
async function replacedByNqn(message) {
  if (message.webhookId || message.author.bot || trustedWebhookApps.size === 0 || !COLON_EMOJI.test(message.content ?? "")) return false;
  await new Promise((resolve) => setTimeout(resolve, 2500));
  try {
    await message.channel.messages.fetch(message.id);
    return false;
  } catch (error) {
    return error.code === 10008;
  }
}

async function describe(message) {
  let replyTo;
  let replyGuid;
  if (message.type === MessageType.Reply && message.reference?.messageId) {
    const referenced = await message.fetchReference().catch(() => undefined);
    if (referenced) replyTo = { author: displayName(referenced), content: referenced.cleanContent };
    // When the bridge carried the original, the reply goes out as a native iMessage reply to it.
    if (has("replies")) replyGuid = state.data.links.guidFor(message.reference.messageId);
  }
  // A forwarded message arrives with no text of its own; its words and files sit in a snapshot.
  const snapshots = [...(message.messageSnapshots?.values() ?? [])];
  const forwarded = snapshots.map((item) => item.content).filter(Boolean).join("\n");
  const voiceMessage = message.flags?.has(MessageFlags.IsVoiceMessage) ?? false;
  const files = [...message.attachments.values(), ...snapshots.flatMap((item) => [...(item.attachments?.values() ?? [])])].map((item) => ({ url: item.url, name: item.name ?? "attachment", mime: item.contentType ?? "application/octet-stream", bytes: item.size ?? 0, voice: voiceMessage || Boolean(item.waveform) }));
  // A sticker that is a picture crosses as the picture. A Discord Lottie sticker has no image file, only the vector animation, which the bridge draws as a GIF; when it cannot
  // be drawn (or media is off) it crosses as its name.
  const pictureStickers = [...message.stickers.values()].filter((item) => item.format !== StickerFormatType.Lottie && item.url);
  const lottieStickers = has("media") ? [...message.stickers.values()].filter((item) => item.format === StickerFormatType.Lottie && item.url) : [];
  const wordStickers = [...message.stickers.values()].filter((item) => !pictureStickers.includes(item) && !lottieStickers.includes(item));
  const stickerFiles = [
    ...pictureStickers.map((item) => ({ url: item.url, name: `${item.name}.${item.format === StickerFormatType.GIF ? "gif" : "png"}`, mime: item.format === StickerFormatType.GIF ? "image/gif" : "image/png", bytes: 0 })),
    ...lottieStickers.map((item) => ({ url: item.url, name: `${item.name}.json`, mime: "application/json", bytes: 0, lottie: true, fallbackText: `[sticker: ${item.name}]` })),
  ];
  const people = await currentPeople();
  const known = has("mentions") ? iMessageMentions(message, people) : new Map();
  const cleaned = contentWithMentions(message, known);
  let text = cleaned;
  let clips = [];
  let emojiPictures = [];
  if (has("media")) {
    emojiPictures = loneCustomEmoji(message.content);
    ({ text, clips } = await gifLinks(message, cleaned));
    const linked = directMediaLinks(text);
    text = linked.text;
    files.push(...linked.files);
  }
  const content = emojiPictures.length > 0 ? "" : [text, forwarded && `[forwarded] ${forwarded}`].filter(Boolean).join("\n");
  const carried = has("media") ? [...emojiPictures, ...clips, ...files, ...stickerFiles] : [];
  // An instance that carries no media says plainly that something was sent and where to see it.
  const notes = has("media") ? [] : [mediaNote([...files, ...stickerFiles], "Discord")].filter(Boolean);
  const result = discordToImessage({ author: displayName(message), content, replyTo, nativeReply: Boolean(replyGuid), attachments: carried, stickers: wordStickers.map((item) => item.name), notes, known, typed: has("mentions") ? people.typedMentions() : undefined });
  return { ...result, replyGuid, author: displayName(message) };
}

const GIF_HOSTS = /(?:tenor|giphy|klipy|gfycat|imgur)\./i;
/**
 * A link to a GIF site shows in Discord as a moving picture, but an iMessage reader would get only the address. Discord unfurls the link into an embed a moment after the
 * message arrives, so the bridge waits briefly for it, takes the embed's clip, and sends that as the picture in place of the address. When no clip appears, the link crosses
 * as it was.
 */
async function gifLinks(message, cleaned = message.cleanContent) {
  const plain = { text: cleaned, clips: [] };
  if (!GIF_HOSTS.test(message.content ?? "")) return plain;
  let current = message;
  for (let attempt = 0; attempt < 3 && current.embeds.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    current = await message.fetch().catch(() => current);
  }
  const clips = [];
  let text = cleaned;
  for (const embed of current.embeds) {
    const clip = embed.video?.url ?? (/\.gif(?:$|\?)/i.test(embed.image?.url ?? "") ? embed.image.url : undefined);
    if (!clip || !(embed.data?.type === "gifv" || GIF_HOSTS.test(embed.url ?? ""))) continue;
    clips.push({ url: clip, name: `${(embed.provider?.name ?? "clip").toLowerCase().replace(/[^a-z0-9]+/g, "-")}.${/\.gif(?:$|\?)/i.test(clip) ? "gif" : "mp4"}`, mime: /\.gif(?:$|\?)/i.test(clip) ? "image/gif" : "video/mp4", bytes: 0, asGif: true });
    if (embed.url) text = text.split(embed.url).join("").replace(/[ \t]{2,}/g, " ");
  }
  return clips.length > 0 ? { text: text.trim(), clips } : plain;
}

/** Prepares one Discord message for the group once, then returns a sender that remembers how far it got, so a retry never repeats a part the group already has. */
async function prepare(message) {
  if (await replacedByNqn(message)) return async () => console.log(`discord message ${message.id} was replaced by NQN; its reposted copy crosses instead`);
  // A message fetched after a restart carries no member, which would label the sender by account name instead of server nickname.
  if (!message.member && message.guild) await message.guild.members.fetch(message.author.id).catch(() => undefined);
  const { text, files, replyGuid, head, author, formatting, effect, mentions } = await describe(message);
  const links = [];
  const uploads = [];
  let remaining = IMESSAGE_LIMIT;
  for (const file of files) {
    if (!remaining || file.bytes > remaining) {
      links.push(file.fallbackText ?? file.url);
      continue;
    }
    // An animated emoji that cannot be fetched or converted as a GIF crosses as its first frame instead.
    const sources = [{ url: file.url, name: file.name, mime: file.mime }, ...(file.still ? [file.still] : [])];
    let carried = false;
    for (const source of sources) {
      try {
        const data = await downloadDiscordMedia(source.url, { limit: remaining });
        const ready = await forImessage({ name: source.name, mime: source.mime, asGif: file.asGif, lottie: file.lottie, voice: file.voice, data });
        if (ready.data.length > remaining) throw new Error("converted media exceeds the message byte limit");
        uploads.push({ name: ready.name, mime: ready.mime, bytes: ready.data, voice: ready.voice });
        remaining -= ready.data.length;
        carried = true;
        break;
      } catch (error) {
        console.error(`could not carry ${source.name}: ${error.message}`);
      }
    }
    if (carried) continue;
    // A sticker that cannot be drawn is named; its raw animation file is no use to a reader.
    if (file.fallbackText) links.push(file.fallbackText);
    else links.push(file.url);
  }
  const full = [text, ...links].filter(Boolean).join("\n");
  let textSent = full === "";
  let uploadsSent = 0;
  /** Remembers which iMessage this Discord message became, so a tapback on it can find its way back. */
  const remember = (answer, primary = false) => {
    const guid = answer?.data?.guid;
    if (guid) state.data.links.add(message.id, guid, primary);
  };
  return async () => {
    if (!textSent) {
      const answer = await bb.sendText(chatGuid, full, { replyGuid, formatting, effect, mentions });
      remember(answer);
      // An edit or delete in Discord finds this iMessage through the entry.
      if (answer?.data?.guid) state.data.texts.set(message.id, { guid: answer.data.guid, head, author, raw: message.content ?? "", at: Date.now(), edits: 0 });
      textSent = true;
    }
    while (uploadsSent < uploads.length) {
      // A Discord reaction on a message that is a picture belongs on the picture, not on the label line before it.
      remember(await bb.sendAttachment(chatGuid, uploads[uploadsSent]), uploadsSent === 0);
      uploadsSent += 1;
    }
    console.log(`discord -> imessage: ${displayName(message)}, ${message.content.length} characters, ${uploads.length} attachments`);
  };
}

/** An iMessage attachment as bytes. A HEIC sticker is taken untouched and drawn as a transparent PNG; if that fails, BlueBubbles' flat JPEG copy still crosses. */
async function downloadForDiscord(item) {
  const heic = /\.hei[cf]$/i.test(item.name) || /image\/hei[cf]/i.test(item.mime);
  if (heic && item.sticker) {
    try {
      const png = await heicToPng(await bb.downloadAttachment(item.guid, { original: true }));
      return { name: `${item.name.replace(/\.hei[cf]$/i, "").replace(/\.png$/i, "")}.png`, mime: "image/png", data: png };
    } catch (error) {
      console.error(`sticker ${item.name} not drawn with transparency, sending BlueBubbles' copy: ${error.message}`);
    }
  }
  return nameFromBytes({ name: item.name, mime: item.mime, data: await bb.downloadAttachment(item.guid) });
}

async function postToDiscord(message, members) {
  if (has("mentions") && await identity.confirm(message)) return;
  if (parseTapback(message)) {
    if (has("reactions")) return relayTapback(message);
    console.log("imessage tapback not relayed: reactions are off in this instance");
    return;
  }
  const parsed = imessageToDiscord(message, members, has("mentions") ? { people: await currentPeople() } : {});
  const { username, attachments } = parsed;
  // A plain "@Alice" in the words, for someone who is in Discord and so cannot be mentioned in the iMessage group, still pings her.
  const typed = has("mentions") ? await typedDiscordMentions(parsed.text) : { text: parsed.text, pings: [] };
  const text = typed.text;
  const allowedMentions = pingsOnly([...parsed.pings, ...typed.pings]);
  const files = [];
  const voices = [];
  const missing = [];
  const withheld = has("media") ? [] : attachments;
  for (const item of has("media") ? attachments : []) {
    // A voice note becomes a native Discord voice message, which cannot share a message with text or files. If it cannot be converted it crosses as an ordinary audio file.
    if (item.voice) {
      try {
        const voice = await voiceForDiscord({ name: item.name, mime: item.mime, data: await bb.downloadAttachment(item.guid, { original: true }) });
        if (voice.data.length <= discordUploadLimit(channel.guild?.premiumTier)) {
          voices.push(voice);
          continue;
        }
      } catch (error) {
        console.error(`voice message ${item.name} not sent as a voice message, sending it as audio: ${error.message}`);
      }
    }
    try {
      const downloaded = await downloadForDiscord(item);
      const ready = await forDiscord(downloaded, discordUploadLimit(channel.guild?.premiumTier));
      files.push({ attachment: ready.data, name: ready.name });
    } catch (error) {
      console.error(`attachment ${item.name} not copied: ${error.message}`);
      missing.push(item.name);
    }
  }
  const note = missing.length > 0 ? `[attachment could not be copied: ${missing.join(", ")}]` : mediaNote(withheld, "iMessage");
  const quote = has("replies") && message.threadOriginatorGuid ? await quoteFor(message.threadOriginatorGuid, members).catch((error) => (console.error(`reply context not found: ${error.message}`), "")) : "";
  const content = [quote, text, note].filter(Boolean).join("\n");
  if (content === "" && files.length === 0 && voices.length === 0) return;
  if (content !== "" || files.length > 0) {
    let sent;
    try {
      sent = await webhook.send({ content: content || undefined, username, files, allowedMentions });
    } catch (error) {
      // Discord caps uploads by server level; a refused upload must not cost the whole message, so it crosses with a note instead.
      if (files.length === 0 || (error.status !== 413 && error.code !== 40005)) throw error;
      const names = files.map((file) => file.name).join(", ");
      sent = await webhook.send({ content: [text, `[too large for Discord: ${names}]`].filter(Boolean).join("\n"), username, allowedMentions });
    }
    if (message.guid) state.data.links.add(sent?.id, message.guid);
  }
  for (const voice of voices) {
    const attachment = new AttachmentBuilder(voice.data, { name: voice.name }).setDuration(voice.duration).setWaveform(voice.waveform);
    const posted = await webhook.send({ username, files: [attachment], flags: MessageFlags.IsVoiceMessage, allowedMentions: { parse: [] } });
    if (message.guid) state.data.links.add(posted?.id, message.guid);
  }
  console.log(`imessage -> discord: ${username}, ${text.length} characters, ${files.length} attachments, ${voices.length} voice messages`);
}

/** What a Discord post may notify: only the members the bridge itself resolved from a mention, never a role, `@everyone`, or an id someone typed. */
function pingsOnly(ids) {
  const users = [...new Set(ids)];
  return users.length > 0 ? { users } : { parse: [] };
}

const TYPED_MENTION = /(?<![\p{L}\p{N}_@<.])@([\p{L}\p{N}_][\p{L}\p{N}_'.-]*(?: [\p{L}\p{N}_][\p{L}\p{N}_'.-]*)?)/gu;
const memberLookups = new Map();

function sameName(a, b) {
  const left = String(a ?? "").normalize("NFKC").trim().toLowerCase();
  return left !== "" && left === String(b ?? "").normalize("NFKC").trim().toLowerCase();
}

/** Whether a name is how a Discord member goes by: their server name, display name, or username, or the first word of a longer display name. */
function memberAnswersTo(member, name) {
  if (!member || member.user?.bot) return false;
  const shown = [member.displayName, member.nickname, member.user?.globalName, member.user?.username];
  if (shown.some((candidate) => sameName(candidate, name))) return true;
  return [member.displayName, member.user?.globalName].some((candidate) => String(candidate ?? "").includes(" ") && sameName(String(candidate).split(/\s+/)[0], name));
}

/**
 * The Discord member a name points at, or undefined. A short name from `discord-names.json` counts first, then the server's members by name; a name that fits more than one
 * person points at nobody, so a mention never lands on the wrong one. Answers are remembered for ten minutes (a miss for one).
 */
async function findDiscordMember(name) {
  const key = name.normalize("NFKC").toLowerCase();
  const held = memberLookups.get(key);
  if (held && Date.now() - held.at < (held.id ? 600_000 : 60_000)) return held.id;
  const guild = channel?.guild;
  const found = new Set();
  const curated = Object.entries(names.discord).filter(([id, shown]) => !id.startsWith(DISPLAY_NAME_PREFIX) && sameName(shown, name)).map(([id]) => id);
  for (const id of curated) {
    if (/^\d{15,25}$/.test(id)) found.add(id);
    else for (const member of (await guild?.members.search({ query: id, limit: 5 }).catch(() => undefined))?.values() ?? []) if (sameName(member.user.username, id)) found.add(member.id);
  }
  if (found.size === 0 && guild) {
    const cached = [...guild.members.cache.values()].filter((member) => memberAnswersTo(member, name));
    for (const member of cached) found.add(member.id);
    if (found.size === 0) {
      const searched = await guild.members.search({ query: name.split(/\s+/)[0], limit: 10 }).catch((error) => (console.error(`member search for a mention failed: ${error.message}`), undefined));
      for (const member of searched?.values() ?? []) if (memberAnswersTo(member, name)) found.add(member.id);
    }
  }
  const id = found.size === 1 ? [...found][0] : undefined;
  memberLookups.set(key, { id, at: Date.now() });
  return id;
}

/** Turns each plain `@Name` in an iMessage's words into a Discord mention when exactly one member goes by that name, and says which ids it mentioned. */
async function typedDiscordMentions(text) {
  const pings = [];
  if (!text.includes("@")) return { text, pings };
  let result = "";
  let last = 0;
  for (const match of text.matchAll(TYPED_MENTION)) {
    const words = match[1].split(" ").map((word) => word.replace(/[.'-]+$/, ""));
    let id;
    let used = "";
    for (const count of words.length > 1 ? [2, 1] : [1]) {
      const candidate = words.slice(0, count).join(" ");
      if (candidate.length < 2) continue;
      id = await findDiscordMember(candidate);
      if (id) {
        used = candidate;
        break;
      }
    }
    if (!id) continue;
    result += `${text.slice(last, match.index)}<@${id}>`;
    last = match.index + 1 + used.length;
    if (!pings.includes(id)) pings.push(id);
  }
  return { text: result + text.slice(last), pings };
}

async function discordIdFor(guid, getMessage = () => bb.message(guid)) {
  if (!guid) return undefined;
  try {
    const links = state.data.links;
    const known = links.discordFor(guid);
    if (known) return known;
    const target = await getMessage();
    if (target?.isFromMe !== true || !target.balloonBundleId || !Number.isFinite(target.dateCreated)) return undefined;
    // The extra millisecond includes a sibling exactly two minutes earlier if the query excludes its lower bound.
    const after = target.dateCreated - BALLOON_SIBLING_WINDOW_MS - 1;
    const candidates = await bb.messagesBetween(chatGuid, after, target.dateCreated);
    const sibling = balloonSibling(target, candidates, links);
    const discordId = sibling ? links.discordFor(sibling) : undefined;
    if (discordId) links.add(discordId, guid);
    return discordId;
  } catch {
    return undefined;
  }
}

/** The gray line that tells Discord readers which message an iMessage reply answers: from the Discord copy when the bridge carried it, else from BlueBubbles. */
async function quoteFor(guid, members) {
  let target;
  const getMessage = () => (target ??= bb.message(guid));
  const discordId = await discordIdFor(guid, getMessage);
  const url = discordId ? `https://discord.com/channels/${channel.guildId}/${channelId}/${discordId}` : undefined;
  let author;
  let body = "";
  const original = discordId ? await channel.messages.fetch(discordId).catch(() => undefined) : undefined;
  if (original) {
    author = original.webhookId ? original.author.username.replace(/ \(iMessage\)$/, "") : displayName(original);
    body = original.cleanContent;
  } else {
    const found = await getMessage();
    if (found.isFromMe) {
      const split = /^([^:\n]{1,40}):\s*([\s\S]*)$/.exec(found.text ?? "");
      author = split?.[1] ?? "the bridge";
      body = split?.[2] ?? found.text ?? "";
    } else {
      author = memberName(found.handle?.address, members);
      body = found.text ?? "";
    }
  }
  return replyQuote({ author, text: body, url });
}

/** An iMessage tapback becomes the same emoji reaction, made by the bridge's bot, on the Discord message it was about. A tapback on a message the bridge never carried is skipped. */
async function relayTapback(message) {
  const found = parseTapback(message);
  const target = tapbackTarget(message);
  const discordId = await discordIdFor(target);
  if (!discordId) {
    console.log(`imessage tapback skipped: no Discord message for ${target ?? "an unknown target"}`);
    return;
  }
  try {
    const original = await channel.messages.fetch(discordId);
    const key = `${discordId}|${found.emoji}`;
    const who = addressKey(message.handle?.address) || "someone";
    if (!found.removed) {
      state.data.reactors.add(key, who);
      await original.react(found.emoji);
    } else if (state.data.reactors.remove(key, who) === 0) {
      await original.reactions.resolve(found.emoji)?.users.remove(client.user.id);
    }
    console.log(`imessage tapback -> discord: ${found.removed ? "removed" : "added"} ${found.emoji}`);
  } catch (error) {
    // A message Discord no longer has or an emoji it refuses will not change on a retry; a dropped connection will.
    if (error.status && error.status < 500 && error.status !== 429) {
      console.error(`imessage tapback not relayed: ${error.message}`);
      return;
    }
    throw error;
  }
}

/** A Discord error that will not change on a retry (a message already gone, a refused edit), as opposed to a dropped connection or a rate limit. */
const finalDiscordError = (error) => Boolean(error.status) && error.status < 500 && error.status !== 429;

/**
 * Edits and unsends made in iMessage, carried to the Discord copy. The bridge posts each iMessage through a webhook, so the same webhook can edit or delete that post. An
 * unsent iMessage deletes the post; an edited one rewrites its words. Each is applied once, remembered by the message and its edit date.
 */
const changes = {
  needs(message) {
    if (!has("edits") || message.isFromMe) return false;
    const discordId = state.data.links.discordFor(message.guid);
    if (!discordId) return false;
    if (isRetracted(message)) return !state.data.retracted.has(discordId);
    return isEdited(message) && !state.data.edited.has(`${message.guid}|${message.dateEdited}`);
  },
  async apply(message, members) {
    const discordId = state.data.links.discordFor(message.guid);
    if (!discordId) return;
    try {
      if (isRetracted(message)) {
        await webhook.deleteMessage(discordId);
        state.data.retracted.add(discordId);
        console.log(`imessage unsend -> discord: deleted ${discordId}`);
        return;
      }
      const { text } = imessageToDiscord(message, members, has("mentions") ? { people: await currentPeople() } : {});
      const quote = has("replies") && message.threadOriginatorGuid ? await quoteFor(message.threadOriginatorGuid, members).catch(() => "") : "";
      const content = [quote, text].filter(Boolean).join("\n");
      if (content !== "") {
        await webhook.editMessage(discordId, { content, allowedMentions: { parse: [] } });
        console.log(`imessage edit -> discord: rewrote ${discordId}`);
      }
      state.data.edited.add(`${message.guid}|${message.dateEdited}`);
    } catch (error) {
      // A post someone already deleted in Discord cannot be edited or deleted again, so a refusal is final and the change is marked done.
      if (!finalDiscordError(error)) throw error;
      if (isRetracted(message)) state.data.retracted.add(discordId);
      else state.data.edited.add(`${message.guid}|${message.dateEdited}`);
      console.error(`imessage change not relayed: ${error.message}`);
    }
  },
};

/**
 * A Discord edit, carried to iMessage as a native edit of the message the bridge sent, while Messages still allows it (15 minutes, five edits). Past that, or when Messages
 * leaves the words unchanged, the new words go as a fresh message marked "(edited)" so nobody is left reading the old ones.
 */
async function sendEdit(message) {
  const entry = state.data.texts.get(message.id);
  if (!entry || message.content === entry.raw) return;
  const text = editedText(entry.head, message.cleanContent);
  if (text === "") return;
  let native = false;
  if (Date.now() - entry.at < 14 * 60_000 && entry.edits < 5) {
    const started = Date.now();
    try {
      await bb.edit(entry.guid, text);
      const after = await bb.message(entry.guid);
      native = Number(after?.dateEdited) >= started - 2000 && String(after?.text ?? "").trim() === text.trim();
      if (!native) console.error(`native edit of ${entry.guid} did not change the message; sending the edit as a new message`);
    } catch (error) {
      if (!error.status) throw error;
      console.error(`native edit refused (${error.message}); sending the edit as a new message`);
    }
  }
  if (!native) await bb.sendText(chatGuid, editedText(`${entry.head} (edited)`, message.cleanContent));
  state.data.texts.set(message.id, { ...entry, raw: message.content ?? "", edits: entry.edits + (native ? 1 : 0) });
  await state.save();
  console.log(`discord edit -> imessage: ${native ? "edited" : "resent"} ${message.id}`);
}

async function relayEdit(message) {
  try {
    if (!started || !has("edits")) return;
    if (message.partial) message = await message.fetch();
    if (!forwardable(message)) return;
    const entry = state.data.texts.get(message.id);
    // An update with the same words is Discord adding a link preview; one for a message still waiting to be sent queues behind it.
    if (entry ? message.content === entry.raw : !discordSync.pending.has(message.id)) return;
    toImessage.push(`Discord edit ${message.id}`, () => sendEdit(message));
  } catch (error) {
    console.error(`discord edit not relayed: ${error.message}`);
  }
}

/** A Discord delete, carried to iMessage as an unsend of every message the bridge sent for it (the text and each file). Messages allows an unsend for two minutes; after that, a short note says the message was deleted. */
function relayDelete(ids) {
  if (!started || !has("edits")) return;
  for (const id of ids) {
    // Only messages a Discord person wrote have iMessages of the bridge's own to take back; a bridge post of an iMessage is somebody else's message.
    if (!state.data.discordSent.has(id) && !discordSync.pending.has(id)) continue;
    if (state.data.links.guidsFor(id).length === 0 && !discordSync.pending.has(id)) continue;
    const done = new Set();
    toImessage.push(`Discord delete ${id}`, async () => {
      const guids = state.data.links.guidsFor(id);
      if (guids.length === 0) return;
      const entry = state.data.texts.get(id);
      const tooLate = entry && Date.now() - entry.at > 110_000;
      let missed = 0;
      for (const guid of guids) {
        if (done.has(guid)) continue;
        if (tooLate) {
          missed += 1;
          continue;
        }
        try {
          await bb.unsend(guid);
          done.add(guid);
        } catch (error) {
          if (!error.status) throw error;
          missed += 1;
        }
      }
      if (missed > 0) await bb.sendText(chatGuid, `${entry?.author ?? "Someone"} deleted a message in Discord`);
      state.data.texts.delete(id);
      await state.save();
      console.log(`discord delete -> imessage: ${missed > 0 ? "noted" : "unsent"} ${id}`);
    });
  }
}

const discordSync = new DiscordSync({ state, queue: toImessage, send: { prepare }, accept: forwardable });
const imessageSync = new ImessageSync({ state, queue: toDiscord, bb, chatGuid, post: postToDiscord, members: loadMembers, changes });

let catching = false;
/** Asks Discord for anything after the saved position. Runs at startup, whenever the gateway reconnects, and on a timer, so a missed event is found within minutes. */
async function catchUpDiscord(reason) {
  if (!channel || catching) return;
  catching = true;
  try {
    await discordSync.catchUp((after, limit) => channel.messages.fetch({ after, limit }).then((found) => [...found.values()]));
    console.log(`discord catch-up (${reason}) done`);
  } catch (error) {
    console.error(`discord catch-up (${reason}) failed: ${error.message}`);
  } finally {
    catching = false;
  }
}

let bbDownSince;
let bbReported = false;
let polls = 0;
async function pollImessage() {
  try {
    await imessageSync.poll();
    // Edits and unsends change a message that was already carried, so they are found by looking back over recent messages, every third pass to keep the load light.
    if (has("edits") && ++polls % 3 === 0) await imessageSync.recheck();
    if (bbReported) {
      await reporter.fixed("imessage-unreachable", "The chat bridge reaches BlueBubbles again");
      console.log("BlueBubbles is responding again");
    }
    bbDownSince = undefined;
    bbReported = false;
  } catch (error) {
    console.error(`imessage poll failed: ${error.message}`);
    bbDownSince ??= Date.now();
    if (!bbReported && Date.now() - bbDownSince > 10 * 60_000) {
      bbReported = true;
      await reporter.problem("imessage-unreachable", "The chat bridge cannot reach BlueBubbles", `BlueBubbles has not answered for ${Math.round((Date.now() - bbDownSince) / 60_000)} minutes. Messages queue up and cross in order once it answers.`);
    }
  }
}

/** Messages allows an unsend for two minutes; the bridge stops ten seconds short so the request never lands late. */
const UNSEND_WINDOW_MS = 110_000;

let started = false;
client.once("clientReady", async () => {
  await state.load();
  state.data.discordSent = new Recent(500, state.data.discordSent ?? []);
  state.data.imessageSeen = new Recent(500, state.data.imessageSeen ?? []);
  state.data.links = new Links(2000, state.data.links ?? []);
  state.data.reactors = new Reactors(1000, state.data.reactors ?? []);
  state.data.tapbacks = new Reactors(1000, state.data.tapbacks ?? []);
  state.data.texts = new Texts(2000, state.data.texts ?? []);
  state.data.edited = new Recent(500, state.data.edited ?? []);
  state.data.retracted = new Recent(500, state.data.retracted ?? []);
  state.data.pictures = state.data.pictures ?? {};
  await names.load();
  if (!state.data.lastImessageMs) state.data.lastImessageMs = Date.now();
  channel = await client.channels.fetch(channelId);
  webhook = await findWebhook(channel, client.user.id, webhookName, env.WEBHOOK_AVATAR_FILE);
  if (!state.data.lastDiscordId) {
    const [latest] = [...(await channel.messages.fetch({ limit: 1 })).values()];
    state.data.lastDiscordId = latest?.id ?? "0";
  }
  await state.save();
  started = true;
  await registerCommands();
  await catchUpDiscord("startup");
  console.log(`bridge ready as ${client.user.tag}; channel ${channel.name}; features: ${[...features].join(", ") || "text only"}`);
  if (has("typing")) watchImessageTyping();
  setInterval(() => catchUpDiscord("timer"), safetyCatchUpMs);
  const loop = async () => {
    await pollImessage();
    setTimeout(loop, pollMs);
  };
  loop();
});

/**
 * A person's reaction in the bridged channel becomes a real tapback on the matching iMessage, queued behind earlier messages so the order holds. The six tapback emoji cross as
 * classic tapbacks and any other Unicode emoji as a free-choice emoji tapback; a custom emoji crosses as the nearest of the six by its name. When the BlueBubbles server refuses an
 * emoji tapback the nearest of the six is sent instead, and with none near, nothing crosses.
 */
async function relayReaction(reaction, user, removed) {
  try {
    if (!started || user.bot || !has("reactions")) return;
    if (reaction.partial) await reaction.fetch();
    const message = reaction.message.partial ? await reaction.message.fetch() : reaction.message;
    if (message.channelId !== channelId) return;
    const emojiName = reaction.emoji.name;
    const crossing = discordReaction(emojiName, { custom: Boolean(reaction.emoji.id) });
    const guid = state.data.links.guidFor(message.id);
    // A tapback can only be a Unicode emoji, so a custom emoji that moves (or that matches none of the six) crosses as its picture, sent as a reply to the message.
    if (reaction.emoji.id && guid && has("media") && (reaction.emoji.animated || !crossing)) {
      const key = `${message.id}|:${reaction.emoji.id}`;
      const holder = `${emojiName}|${user.id}`;
      if (removed) {
        // The picture comes back down when the last person takes their reaction off, while Messages still allows an unsend; after that it stays in the thread.
        if (state.data.tapbacks.remove(key, holder) > 0) return;
        toImessage.push(`Discord reaction :${emojiName}: removed`, async () => {
          const sent = state.data.pictures[key];
          if (!sent) return;
          delete state.data.pictures[key];
          await state.save();
          if (!has("edits") || Date.now() - sent.at > UNSEND_WINDOW_MS) {
            console.log(`discord reaction removed: the picture reply for :${emojiName}: stays in iMessage`);
            return;
          }
          try {
            await bb.unsend(sent.guid);
            console.log(`discord reaction removed -> imessage: unsent the picture reply for :${emojiName}:`);
          } catch (error) {
            if (!error.status) throw error;
            console.log(`discord reaction removed: Messages kept the picture reply for :${emojiName}: (${error.message})`);
          }
        });
        return;
      }
      if (state.data.tapbacks.add(key, holder) > 1) return;
      const file = customEmojiFile({ id: reaction.emoji.id, name: emojiName, animated: Boolean(reaction.emoji.animated) });
      toImessage.push(`Discord reaction :${emojiName}: as a picture`, async () => {
        let ready;
        for (const source of [{ url: file.url, name: file.name, mime: file.mime }, ...(file.still ? [file.still] : [])]) {
          try {
            const data = await downloadDiscordMedia(source.url);
            ready = await forImessage({ name: source.name, mime: source.mime, data });
            break;
          } catch (error) {
            console.error(`could not carry ${source.name}: ${error.message}`);
          }
        }
        if (!ready) return;
        const answer = await bb.sendReplyAttachment(chatGuid, { name: ready.name, mime: ready.mime, bytes: ready.data }, guid);
        if (answer?.data?.guid) {
          state.data.links.add(message.id, answer.data.guid, false);
          state.data.pictures[key] = { guid: answer.data.guid, at: Date.now() };
          for (const old of Object.keys(state.data.pictures).slice(0, -200)) delete state.data.pictures[old];
          await state.save();
        }
        console.log(`discord reaction -> imessage: :${emojiName}: sent as ${ready.name} reply`);
      });
      return;
    }
    if (!crossing || !guid) {
      console.log(`discord reaction skipped: ${crossing ? "no iMessage for that message" : `no tapback matches ${reaction.emoji.id ? `the custom emoji :${emojiName}:` : emojiName}`}`);
      return;
    }
    const { send, fallback } = crossing;
    // Several emoji (a blue heart and a red one) and several people can all mean one tapback; the bridge sends it for the first and takes it back only when the last is gone.
    const key = `${message.id}|${crossing.key}`;
    const holder = `${emojiName}|${user.id}`;
    if (removed ? state.data.tapbacks.remove(key, holder) > 0 : state.data.tapbacks.add(key, holder) > 1) return;
    toImessage.push(`Discord reaction ${removed ? "removed" : "added"} (${send})`, async () => {
      let sent = send;
      try {
        await bb.react(chatGuid, guid, removed ? `-${send}` : send);
      } catch (error) {
        if (error.status !== 400 || !fallback) throw error;
        sent = fallback;
        await bb.react(chatGuid, guid, removed ? `-${fallback}` : fallback);
      }
      console.log(`discord reaction -> imessage: ${removed ? "removed" : "added"} ${sent}${sent === send ? "" : ` (fallback for ${send})`}`);
    });
  } catch (error) {
    console.error(`discord reaction not relayed: ${error.message}`);
  }
}

/**
 * Typing, both ways. Discord shows who is typing but the bridge can only show "someone", so a typing person in the channel puts the typing bubble up in the group from the
 * bridge's Apple ID, and it comes down nine seconds after the last sign of typing or the moment their message arrives. Going the other way, BlueBubbles reports a
 * typing-indicator event on its socket, and the bot types in the channel until iMessage says stop. Typing is never queued or retried: it is only
 * worth showing while it is true.
 */
let imessageTyping = false;
let imessageTypingTimer;
async function setImessageTyping(on) {
  if (imessageTyping === on) return;
  imessageTyping = on;
  try {
    await bb.typing(chatGuid, on);
  } catch (error) {
    imessageTyping = !on;
    console.error(`typing not relayed to iMessage: ${error.message}`);
  }
}

let discordTypingTimer;
function setDiscordTyping(on) {
  clearInterval(discordTypingTimer);
  if (!on || !channel) return;
  const giveUpAt = Date.now() + 60_000;
  const tick = () => {
    if (Date.now() > giveUpAt) clearInterval(discordTypingTimer);
    else channel.sendTyping().catch(() => {});
  };
  tick();
  discordTypingTimer = setInterval(tick, 8000);
}

/** BlueBubbles refuses a webhook to a local address, so typing subscribes to the socket at the configured server URL. */
function watchImessageTyping() {
  const sameChat = (guid) => {
    const mine = chatGuid.split(";").pop();
    const theirs = String(guid ?? "").split(";").pop();
    return theirs !== "" && (theirs === mine || theirs.endsWith(mine) || mine.endsWith(theirs));
  };
  const health = new SocketHealth();
  let socket;
  let complained = false;
  let announced = false;
  // The server closes this socket about once a minute, so a drop is routine: reconnect within a fraction of a second (socket.io's default backs off to 30 s), keep quiet
  // about it, and report a summary instead. A socket down longer than a reconnect should take is rebuilt from scratch.
  const open = () => {
    socket?.removeAllListeners();
    socket?.close();
    socket = io(bb.url, { query: { guid: bb.password, password: bb.password }, extraHeaders: bb.headers, transports: ["websocket"], reconnection: true, reconnectionDelay: 200, reconnectionDelayMax: 2000, randomizationFactor: 0.2, timeout: 10_000 });
    socket.on("connect", () => {
      health.connected();
      complained = false;
      if (announced) return;
      announced = true;
      console.log("listening for iMessage typing");
    });
    socket.on("disconnect", (reason) => health.dropped(reason));
    socket.on("connect_error", (error) => {
      health.dropped(error.message);
      if (complained) return;
      complained = true;
      console.error(`typing socket cannot connect: ${error.message}`);
    });
    socket.on("typing-indicator", (data) => {
      if (sameChat(data?.guid)) setDiscordTyping(Boolean(data?.display));
    });
  };
  open();
  setInterval(() => {
    if (!health.stale()) return;
    console.error("typing socket down too long; opening a new one");
    health.rebuilt();
    open();
  }, 10_000);
  setInterval(() => {
    const summary = health.summary();
    console.log(`typing socket, last 10 minutes: ${summary.drops} drops, up ${summary.upPercent}%, longest gap ${summary.longestGapSeconds} s${summary.drops > 0 ? `, last reason ${summary.lastReason}` : ""}`);
    health.reset();
  }, 10 * 60_000);
}

client.on("typingStart", (typing) => {
  if (!started || !has("typing") || typing.user?.bot || typing.channel?.id !== channelId) return;
  setImessageTyping(true);
  clearTimeout(imessageTypingTimer);
  imessageTypingTimer = setTimeout(() => setImessageTyping(false), 9000);
});

/**
 * `/name who name` sets the short name used for a participant: a phone number or email for someone on iMessage, a Discord id, mention, or username for someone in Discord.
 * The name `?` shows the current one, and the name `clear` removes the entry. Only the instance whose channel the command was used in answers, and the reply is private to
 * the person who ran it because it can contain a phone number.
 */
const nameCommand = {
  name: "name",
  description: "Set the short name shown for a phone number, email, or Discord member",
  options: [
    { name: "who", description: "A phone number, email, Discord ID, or Discord username", type: 3, required: true },
    { name: "name", description: "The short name to show (type ? to see the current one, or clear to remove it)", type: 3, required: true, max_length: 32 },
  ],
};

/**
 * `/link member phone [name]` says that a Discord member and an iMessage phone number or email are one person, so a mention of either side reaches them on the other: a Discord
 * mention of the member becomes a real iMessage mention of that number, and an iMessage mention of that number pings the member. A name also sets the short name on both sides.
 * Typing `clear` as the phone number removes the link. Without a link, a mention still works when the two sides give the person the same short name with `/name`.
 */
const linkCommand = {
  name: "link",
  description: "Link a Discord member to their iMessage number so mentions reach them on both sides",
  options: [
    { name: "member", description: "The Discord member", type: 6, required: true },
    { name: "phone", description: "Their iMessage phone number or email (type clear to remove the link)", type: 3, required: true },
    { name: "name", description: "The short name to show on both sides (optional)", type: 3, required: false, max_length: 32 },
  ],
};

async function registerCommands() {
  for (const command of has("mentions") ? [nameCommand, linkCommand] : [nameCommand]) {
    try {
      await channel.guild.commands.create(command);
      console.log(`registered /${command.name}`);
    } catch (error) {
      console.error(`/${command.name} could not be registered: ${error.message}${error.code === 50001 ? " (re-invite the bot with the applications.commands scope)" : ""}`);
    }
  }
}

async function runLinkCommand(interaction) {
  const say = (content) => (interaction.deferred || interaction.replied ? interaction.editReply({ content, allowedMentions: { parse: [] } }) : interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }));
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const user = interaction.options.getUser("member", true);
    const phone = interaction.options.getString("phone", true);
    const shown = interaction.options.getMember("member")?.displayName ?? user.displayName ?? user.username;
    const manage = interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels) === true;
    return await say(await identity.link({ actor: interaction.user.id, manage, member: user.id, username: user.username, phone, shown, name: interaction.options.getString("name"), reply: say }));
  } catch (error) {
    console.error(`/link failed: ${error.message}`);
    await say("The bridge could not save the link.").catch(() => {});
  }
}

async function runNameCommand(interaction) {
  // Discord wants an answer within three seconds, so the command is acknowledged first and the result edited in, however busy the bridge is.
  const say = (content) => (interaction.deferred || interaction.replied ? interaction.editReply({ content, allowedMentions: { parse: [] } }) : interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }));
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const manage = interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels) === true;
    return await say(await identity.name({ actor: interaction.user.id, username: interaction.user.username, manage, who: interaction.options.getString("who", true), wanted: interaction.options.getString("name") }));
  } catch (error) {
    console.error(`/name failed: ${error.message}`);
    await say("The bridge could not save the name.").catch(() => {});
  }
}

client.on("interactionCreate", (interaction) => {
  if (!interaction.isChatInputCommand() || !["name", "link"].includes(interaction.commandName)) return;
  // Two instances can share one bot, so only the one whose channel the command came from answers.
  if (!started || interaction.channelId !== channelId) {
    console.log(`/${interaction.commandName} ignored: ${started ? "another channel" : "the bridge was still starting"}`);
    return;
  }
  if (interaction.commandName === "link" && !has("mentions")) interaction.reply({ content: "Mentions are not turned on for this channel yet.", flags: MessageFlags.Ephemeral }).catch(() => {});
  else if (interaction.commandName === "link") runLinkCommand(interaction);
  else runNameCommand(interaction);
});
client.on("messageUpdate", (_before, after) => relayEdit(after));
client.on("messageDelete", (message) => relayDelete([message.id]));
client.on("messageDeleteBulk", (messages) => relayDelete([...messages.keys()]));
client.on("messageReactionAdd", (reaction, user) => relayReaction(reaction, user, false));
client.on("messageReactionRemove", (reaction, user) => relayReaction(reaction, user, true));
client.on("messageCreate", (message) => {
  if (!started) return;
  if (message.channelId === channelId && !message.author.bot) {
    clearTimeout(imessageTypingTimer);
    setImessageTyping(false);
  }
  discordSync.forward(message, displayName);
});
client.on("shardResume", () => catchUpDiscord("gateway resumed"));
client.on("shardReady", () => {
  if (started) catchUpDiscord("gateway reconnected");
});
client.on("error", (error) => console.error(`discord error: ${error.message}`));
process.on("unhandledRejection", (error) => console.error(`unhandled rejection: ${error?.message ?? error}`));

await client.login(need("DISCORD_BOT_TOKEN"));
