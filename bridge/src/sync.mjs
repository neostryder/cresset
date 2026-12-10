import { isPlainMessage, parseTapback, Recent } from "./format.mjs";

const idNumber = (id) => BigInt(id);

/**
 * Discord to iMessage. Every message passes through one ordered queue, and the saved position moves only after the group has the message, so a restart, a dropped
 * connection, or an iMessage outage can only make a message late, never lost. `catchUp` asks Discord for everything after the saved position, in pages.
 */
export class DiscordSync {
  constructor({ state, queue, send, accept, pageSize = 100 }) {
    this.state = state;
    this.queue = queue;
    this.send = send;
    this.accept = accept;
    this.pageSize = pageSize;
    this.pending = new Set();
  }

  forward(message, describe = () => message.id) {
    const recent = (this.state.data.discordSent ??= new Recent());
    if (this.pending.has(message.id) || recent.has(message.id) || !this.accept(message)) return;
    this.pending.add(message.id);
    let prepared;
    this.queue.push(`Discord message ${message.id}: ${describe(message)}`, async () => {
      prepared ??= await this.send.prepare(message);
      await prepared();
      const saved = this.state.data.lastDiscordId;
      if (!saved || idNumber(message.id) > idNumber(saved)) this.state.data.lastDiscordId = message.id;
      recent.add(message.id);
      this.pending.delete(message.id);
      await this.state.save();
    });
  }

  /** fetchAfter(id, limit) returns Discord messages newer than id, in any order. */
  async catchUp(fetchAfter) {
    let after = this.state.data.lastDiscordId;
    if (!after) return;
    for (;;) {
      const page = [...(await fetchAfter(after, this.pageSize))].sort((a, b) => (idNumber(a.id) < idNumber(b.id) ? -1 : 1));
      for (const message of page) this.forward(message);
      if (page.length < this.pageSize) return;
      after = page[page.length - 1].id;
    }
  }
}

/**
 * iMessage to Discord. The position is the time of the last message the channel has, advanced only after a successful post, and messages inside a page are queued
 * once. Polling in pages means a long outage on either side is caught up in full the next time both ends answer.
 */
export class ImessageSync {
  constructor({ state, queue, bb, chatGuid, post, members, changes, pageSize = 100 }) {
    this.state = state;
    this.queue = queue;
    this.bb = bb;
    this.chatGuid = chatGuid;
    this.post = post;
    this.members = members;
    this.changes = changes;
    this.pageSize = pageSize;
    this.pending = new Set();
    this.changing = new Set();
  }

  /**
   * Looks again at the last few minutes of messages for one a person edited or unsent after the bridge carried it. iMessage allows an edit for 15 minutes and an unsend for two,
   * so a 20 minute window catches both. `changes.needs(message)` says whether a message has an edit the bridge has not yet relayed; `changes.apply(message)` relays it. Each
   * goes through the ordered queue, behind the message it changes.
   */
  async recheck(windowMs = 20 * 60_000) {
    if (!this.changes) return;
    const page = await this.bb.messagesAfter(this.chatGuid, Date.now() - windowMs, this.pageSize);
    const members = await this.members();
    for (const message of page) {
      if (this.changing.has(message.guid) || !this.changes.needs(message)) continue;
      this.changing.add(message.guid);
      this.queue.push(`iMessage change ${message.guid}`, async () => {
        await this.changes.apply(message, members);
        await this.state.save();
        this.changing.delete(message.guid);
      });
    }
  }

  /** One pass: queue every message the channel has not yet received. Throws when BlueBubbles cannot answer, so the caller can report the outage. */
  async poll() {
    const recent = (this.state.data.imessageSeen ??= new Recent());
    let after = this.state.data.lastImessageMs ?? Date.now();
    const members = await this.members();
    for (;;) {
      const page = await this.bb.messagesAfter(this.chatGuid, after, this.pageSize);
      let newest = after;
      for (const message of page) {
        const created = Number(message.dateCreated) || 0;
        if (created > newest) newest = created;
        if (this.pending.has(message.guid) || recent.has(message.guid)) continue;
        this.pending.add(message.guid);
        this.queue.push(`iMessage ${message.guid}`, async () => {
          if (isPlainMessage(message) || parseTapback(message)) await this.post(message, members);
          if (created > (this.state.data.lastImessageMs ?? 0)) this.state.data.lastImessageMs = created;
          recent.add(message.guid);
          this.pending.delete(message.guid);
          await this.state.save();
        });
      }
      if (page.length < this.pageSize || newest <= after) return;
      after = newest;
    }
  }
}
