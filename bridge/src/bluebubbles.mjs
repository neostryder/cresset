/**
 * A message as the parts BlueBubbles' multipart route takes, so that a mention can be a real one. The Private API helper marks a whole text part as a mention of one address, so
 * the text is cut at the edges of each mention: plain text, the mention, plain text again. `mentions` are `{ start, length, address }` and `formatting` the same ranges
 * `textFormatting` takes; each range is clipped to the part it lands in and moved to that part's own start. Mentions that overlap or fall outside the text are dropped.
 * Parts all carry part index 0, which keeps them in one bubble.
 */
export function mentionParts(message, mentions = [], formatting = []) {
  const text = String(message ?? "");
  const found = [];
  let edge = 0;
  for (const mention of [...mentions].sort((a, b) => a.start - b.start)) {
    if (!mention?.address || !Number.isInteger(mention.start) || !Number.isInteger(mention.length) || mention.length <= 0) continue;
    if (mention.start < edge || mention.start + mention.length > text.length) continue;
    found.push(mention);
    edge = mention.start + mention.length;
  }
  const cuts = [];
  let from = 0;
  for (const mention of found) {
    if (mention.start > from) cuts.push({ from, to: mention.start });
    cuts.push({ from: mention.start, to: mention.start + mention.length, address: mention.address });
    from = mention.start + mention.length;
  }
  if (from < text.length) cuts.push({ from, to: text.length });
  return cuts.map(({ from: begin, to, address }) => {
    const ranges = (formatting ?? []).map((range) => ({ start: Math.max(range.start, begin), end: Math.min(range.start + range.length, to), styles: range.styles })).filter((range) => range.end > range.start).map((range) => ({ start: range.start - begin, length: range.end - range.start, styles: range.styles }));
    return { partIndex: 0, text: text.slice(begin, to), ...(address ? { mention: address } : {}), ...(ranges.length > 0 ? { textFormatting: ranges } : {}) };
  });
}

/** A BlueBubbles REST client with optional Cloudflare Access headers. */
export class BlueBubbles {
  constructor({ url, password, accessId, accessSecret, fetcher = fetch }) {
    this.url = url;
    this.password = password;
    if (Boolean(accessId) !== Boolean(accessSecret)) throw new Error("Set both BLUEBUBBLES_ACCESS_ID and BLUEBUBBLES_ACCESS_SECRET or leave both empty.");
    this.headers = accessId ? { "CF-Access-Client-Id": accessId, "CF-Access-Client-Secret": accessSecret } : {};
    this.fetcher = fetcher;
  }

  endpoint(path) {
    const url = new URL(path, this.url);
    url.searchParams.set("password", this.password);
    return url.toString();
  }

  async json(path, body, timeoutMs = 40_000, method = body === undefined ? "GET" : "POST") {
    const response = await this.fetcher(this.endpoint(path), {
      method,
      headers: { ...this.headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    if (!response.ok) throw Object.assign(new Error(`BlueBubbles ${path.split("?")[0]} answered ${response.status}`), { status: response.status });
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`BlueBubbles ${path.split("?")[0]} sent a body that is not JSON`);
    }
  }

  /** Messages in one chat newer than the cursor, oldest first. */
  async messagesAfter(chatGuid, afterMs, limit = 100) {
    const answer = await this.json("/api/v1/message/query", { chatGuid, limit, offset: 0, sort: "ASC", after: afterMs, with: ["handle", "attachment", "attributedBody"] });
    return Array.isArray(answer.data) ? answer.data : [];
  }

  async messagesBetween(chatGuid, afterMs, beforeMs, limit = 100) {
    const answer = await this.json("/api/v1/message/query", { chatGuid, limit, offset: 0, sort: "DESC", after: afterMs, before: beforeMs, with: [] });
    return Array.isArray(answer.data) ? answer.data : [];
  }

  async chat(chatGuid) {
    const answer = await this.json("/api/v1/chat/query", { limit: 100, offset: 0, with: ["participants"] });
    return (answer.data ?? []).find((chat) => chat.guid === chatGuid);
  }

  /**
   * The Private API sends reliably into a group; AppleScript is the fallback when the helper is down. A reply guid makes it a native iMessage reply to that message, and
   * `formatting` (`{ start, length, styles }` ranges) makes spans bold, italic, underlined or struck through, and `effect` is an iMessage send effect id. A refusal (a Mac
   * before macOS 15 takes no formatting) drops the formatting and effect first, then the reply, before falling back.
   */
  async sendText(chatGuid, message, { replyGuid, formatting, effect, mentions } = {}) {
    // A message that mentions someone goes through the multipart route, the only one that can mark a real iMessage mention. If BlueBubbles refuses it, the words go the ordinary way.
    if (Array.isArray(mentions) && mentions.length > 0) {
      const parts = mentionParts(message, mentions, formatting);
      if (parts.some((part) => part.mention)) {
        try {
          return await this.json("/api/v1/message/multipart", { chatGuid, tempGuid: `bridge-${crypto.randomUUID()}`, parts, ...(replyGuid ? { selectedMessageGuid: replyGuid, partIndex: 0 } : {}), ...(effect ? { effectId: effect } : {}) }, 90_000);
        } catch (error) {
          if (!error.status) throw error;
          console.error(`mention send refused (${error.message}); sending without the mention`);
        }
      }
    }
    const styled = Array.isArray(formatting) && formatting.length > 0 ? formatting : undefined;
    const body = (method, reply, ranges, effectId) => ({ chatGuid, tempGuid: `bridge-${crypto.randomUUID()}`, message, method, ...(reply ? { selectedMessageGuid: reply, partIndex: 0 } : {}), ...(ranges ? { textFormatting: ranges } : {}), ...(effectId ? { effectId } : {}) });
    const attempts = [[replyGuid, styled, effect], ...(styled || effect ? [[replyGuid, undefined, undefined]] : []), ...(replyGuid ? [[undefined, undefined, undefined]] : [])];
    for (const [reply, ranges, effectId] of attempts) {
      try {
        return await this.json("/api/v1/message/text", body("private-api", reply, ranges, effectId));
      } catch (error) {
        if (error.status !== 400) break;
      }
    }
    return await this.json("/api/v1/message/text", body("apple-script"));
  }

  /** Changes the words of a message the bridge sent, as a native iMessage edit (Messages shows "Edited"). The Private API answers 200 even when Messages ignored it on some macOS builds, so the caller checks the result. */
  async edit(guid, text) {
    return await this.json(`/api/v1/message/${encodeURIComponent(guid)}/edit`, { editedMessage: text, backwardsCompatibilityMessage: `Edited to "${text}"`, partIndex: 0 }, 60_000);
  }

  /** Takes back a message the bridge sent (Messages allows this for two minutes after sending). */
  async unsend(guid) {
    return await this.json(`/api/v1/message/${encodeURIComponent(guid)}/unsend`, { partIndex: 0 }, 60_000);
  }

  /** One message by guid, with its sender, used to say what a reply answers. */
  async message(guid) {
    const answer = await this.json(`/api/v1/message/${encodeURIComponent(guid)}?with=handle`);
    return answer.data;
  }

  /** Shows or clears the typing bubble in the group, from the bridge's Apple ID. The Private API holds it until it is cleared. */
  async typing(chatGuid, on) {
    const path = `/api/v1/chat/${encodeURIComponent(chatGuid)}/typing`;
    return await this.json(path, on ? {} : undefined, 10_000, on ? "POST" : "DELETE");
  }

  /** A native tapback on one message, sent from the bridge's Apple ID. `reaction` is love, like, dislike, laugh, emphasize or question, or one emoji for a free-choice tapback (a patched server accepts it, and an unpatched one answers 400), with a leading minus to take it back. */
  async react(chatGuid, selectedMessageGuid, reaction) {
    return await this.json("/api/v1/message/react", { chatGuid, selectedMessageGuid, reaction, partIndex: 0 });
  }

  /** Sends one file; `voice` sends it as a voice message (Opus in a CAF file). The Private API refuses attachments on some Macs (NSInvalidArgumentException), so a 500 retries through AppleScript and the working method is remembered. */
  async sendAttachment(chatGuid, { name, bytes, mime, voice = false }) {
    const methods = this.attachmentMethod ? [this.attachmentMethod] : ["private-api", "apple-script"];
    let failure;
    for (const method of methods) {
      const started = Date.now();
      const form = new FormData();
      form.set("chatGuid", chatGuid);
      form.set("tempGuid", `bridge-${crypto.randomUUID()}`);
      form.set("name", name);
      form.set("method", method);
      if (voice) form.set("isAudioMessage", "true");
      form.set("attachment", new Blob([bytes], { type: mime }), name);
      const response = await this.fetcher(this.endpoint("/api/v1/message/attachment"), { method: "POST", headers: this.headers, body: form, redirect: "manual", signal: AbortSignal.timeout(120_000) });
      const text = await response.text();
      if (!response.ok) {
        failure = Object.assign(new Error(`BlueBubbles attachment send answered ${response.status}`), { status: response.status });
        continue;
      }
      console.log(`iMessage attachment ${name} sent via ${method} in ${Date.now() - started} ms`);
      if (methods.length > 1) this.attachmentMethod = method;
      try {
        return JSON.parse(text);
      } catch {
        return undefined;
      }
    }
    throw failure;
  }

  /**
   * One file sent as a native iMessage reply to a message. Attachments sent the plain way cannot carry a reply (a reply forces the Private API, whose attachment send fails on
   * some Macs), but the multipart route can: the file is uploaded first, then sent as the one part of a reply.
   */
  async sendReplyAttachment(chatGuid, { name, bytes, mime }, replyGuid) {
    const form = new FormData();
    form.set("name", name);
    form.set("attachment", new Blob([bytes], { type: mime }), name);
    const response = await this.fetcher(this.endpoint("/api/v1/attachment/upload"), { method: "POST", headers: this.headers, body: form, redirect: "manual", signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw Object.assign(new Error(`BlueBubbles attachment upload answered ${response.status}`), { status: response.status });
    const path = (await response.json())?.data?.path;
    if (!path) throw new Error("BlueBubbles attachment upload sent no path");
    return await this.json("/api/v1/message/multipart", { chatGuid, tempGuid: `bridge-${crypto.randomUUID()}`, selectedMessageGuid: replyGuid, partIndex: 0, parts: [{ partIndex: 0, attachment: path, name }] }, 120_000);
  }

  /** `original: true` skips BlueBubbles' own conversion, which turns a HEIC sticker into a JPEG and so drops its transparency. */
  async downloadAttachment(guid, { original = false } = {}) {
    const response = await this.fetcher(this.endpoint(`/api/v1/attachment/${encodeURIComponent(guid)}/download?original=${original}`), { headers: this.headers, redirect: "manual", signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`BlueBubbles attachment download answered ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }
}
