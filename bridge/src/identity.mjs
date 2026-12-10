import { randomBytes } from "node:crypto";
import { DISPLAY_NAME_PREFIX, isPlainMessage, mentionAddress } from "./format.mjs";
import { classifyKey, cleanName } from "./names.mjs";
import { People } from "./people.mjs";

const CONFIRMATION_MS = 10 * 60_000;
const CONFIRMATION = /^bridge link ([a-f0-9]{32})$/;

export class Identity {
  constructor(names, { now = Date.now } = {}) {
    this.names = names;
    this.now = now;
    this.pending = new Map();
    this.chain = Promise.resolve();
  }

  // Permission checks and writes share a queue so two requests cannot claim the same address at once.
  run(job) {
    const result = this.chain.then(job);
    this.chain = result.catch(() => {});
    return result;
  }

  link({ actor, manage, member, username, phone, shown, name, reply }) {
    return this.run(async () => {
      if (!manage && actor !== member) return "Only members with Manage Channels can change another member's link.";
      if (cleanName(phone) === null) {
        this.pending.delete(member);
        const { previous } = await this.names.setLink(member, null);
        return previous ? `Unlinked ${shown} from ${previous}.` : `${shown} had no link.`;
      }
      const target = classifyKey(phone);
      if (!target || target.kind === "discord") return "Give the iMessage phone number or email for that member.";
      const wanted = name == null ? undefined : cleanName(name);
      if (name != null && !wanted) return "Type a name to show, or leave the name out.";
      const request = { member, username, target, shown, wanted, manage: actor !== member && manage };
      if (request.manage) {
        this.pending.delete(member);
        return this.saveLink(request);
      }
      const issued = this.now();
      for (const [id, challenge] of this.pending) if (challenge.expires <= issued) this.pending.delete(id);
      const code = randomBytes(16).toString("hex");
      this.pending.set(member, { ...request, code, issued, expires: issued + CONFIRMATION_MS, reply });
      return `To verify your address, send \`bridge link ${code}\` as a new message from that address in the bridged iMessage group within 10 minutes.`;
    });
  }

  async saveLink({ member, username, target, shown, wanted, manage }) {
    const snapshot = await this.names.snapshot();
    const address = mentionAddress(target.key);
    if (Object.entries(snapshot.links).some(([id, linked]) => id !== member && mentionAddress(linked) === address)) {
      return "That iMessage address already has a link. Ask someone with Manage Channels to remove the old link.";
    }
    const paired = new People(snapshot).discordFor(address);
    if (!manage && paired && paired.id !== member && paired.username !== username.toLowerCase()) {
      return "That iMessage address already matches another member. Ask someone with Manage Channels to review the names.";
    }
    const existing = (await this.names.find(target.key))?.name;
    const discordName = snapshot.discordNames[`${DISPLAY_NAME_PREFIX}${member}`] ?? snapshot.discordNames[member];
    const common = wanted ?? existing ?? discordName ?? shown;
    const options = { displayOnly: !manage };
    await this.names.set(target.key, common, options);
    if (wanted !== undefined || !discordName) await this.names.set(member, common, options);
    await this.names.setLink(member, target.key);
    return `${shown} is linked to ${target.key}, shown as ${common}. A mention of ${shown} in Discord now mentions them in iMessage, and their mentions in iMessage ping them here.`;
  }

  async confirm(message) {
    const match = CONFIRMATION.exec(String(message?.text ?? "").trim());
    if (!match || !isPlainMessage(message)) return false;
    const confirmation = await this.run(async () => {
      const challenge = [...this.pending.values()].find(({ code }) => code === match[1]);
      if (!challenge || challenge.expires <= this.now() || !(Number(message.dateCreated) >= challenge.issued) || !message.guid) return undefined;
      if (mentionAddress(message.handle?.address) !== mentionAddress(challenge.target.key)) return undefined;
      const result = await this.saveLink(challenge);
      this.pending.delete(challenge.member);
      return { reply: challenge.reply, result };
    });
    if (confirmation) await confirmation.reply(confirmation.result).catch(() => {});
    return true;
  }

  name({ actor, username, manage, who, wanted }) {
    return this.run(async () => {
      const target = classifyKey(who);
      if (!target) return "Tell me who to name: a phone number, an email, a Discord ID, or a Discord username.";
      const where = target.kind === "discord" ? "Discord" : "iMessage";
      const ownDiscord = target.kind === "discord" && [actor, username.toLowerCase()].includes(target.key);
      const key = ownDiscord && !manage ? actor : target.key;
      if (wanted === null || ["?", "show", "check", "view"].includes(wanted.trim().toLowerCase())) {
        const found = await this.names.find(who, { ownId: ownDiscord ? actor : undefined });
        return found?.name ? `${target.key} (${where}) is shown as ${found.name}.` : `${target.key} (${where}) has no short name yet. Use /name ${who} <name> to set one.`;
      }
      const ownAddress = target.kind !== "discord" && mentionAddress((await this.names.snapshot()).links[actor]) === mentionAddress(target.key);
      if (!manage && !ownDiscord && !ownAddress) return "Only members with Manage Channels can change another participant's name.";
      const name = cleanName(wanted);
      if (name === undefined) return "That name is empty.";
      const { previous } = await this.names.set(key, name, { displayOnly: !manage });
      if (name === null) return previous ? `Removed ${previous} for ${target.key} (${where}).` : `${target.key} (${where}) had no short name to clear.`;
      return `${target.key} (${where}) is now shown as ${name}${previous && previous !== name ? `, was ${previous}` : ""}.`;
    });
  }
}
