import { addressKey, DISPLAY_NAME_PREFIX, memberName, mentionAddress } from "./format.mjs";

export { mentionAddress } from "./format.mjs";

const DISCORD_ID = /^\d{15,25}$/;

function same(a, b) {
  const left = String(a ?? "").normalize("NFKC").trim().toLowerCase();
  return left !== "" && left === String(b ?? "").normalize("NFKC").trim().toLowerCase();
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Who is who across the two sides. Discord does not know iMessage addresses and iMessage does not know Discord ids, so the bridge keeps the join itself, from three files it
 * already has or that `/link` writes: `members.json` (address to the name shown in Discord), `discord-names.json` (Discord id or username to the name shown in iMessage), and
 * `links.json` (Discord id to address). A person is the same on both sides when a link says so, or when the two name files give them the same short name.
 */
export class People {
  /** `present`, when given, is the set of address keys (see `addressKey`) of the people in the iMessage group, so a mention only ever points at someone who is in it. */
  constructor({ members = {}, discordNames = {}, links = {}, present } = {}) {
    this.members = members ?? {};
    this.discordNames = discordNames ?? {};
    this.links = links ?? {};
    this.present = present instanceof Set && present.size > 0 ? present : undefined;
  }

  /**
   * Every iMessage person the members file names: `{ address, key, name }`. A person with two addresses (a phone and an iCloud email) is one person, named once; the address
   * used for a mention is one that is in the group, else the first phone number, else the first address.
   */
  imessagePeople() {
    const byName = new Map();
    for (const [address, name] of Object.entries(this.members)) {
      if (address.startsWith(DISPLAY_NAME_PREFIX)) continue;
      const label = String(name ?? "").trim();
      const key = addressKey(address);
      if (key === "" || label === "") continue;
      const id = label.normalize("NFKC").toLowerCase();
      byName.set(id, [...(byName.get(id) ?? []), { address: mentionAddress(address), key, name: label }]);
    }
    const people = [];
    for (const options of byName.values()) {
      const inGroup = this.present ? options.filter((option) => this.present.has(option.key)) : options;
      if (inGroup.length === 0) continue;
      people.push(inGroup.find((option) => !option.address.includes("@")) ?? inGroup[0]);
    }
    return people;
  }

  /**
   * The iMessage person a Discord member is, or undefined. An explicit link wins; otherwise the member's short name from `discord-names.json` must match exactly one name in
   * `members.json`. `name` is what iMessage readers see for the mention.
   */
  imessageFor({ id, username, globalName, nickname } = {}, fallbackName) {
    const linked = this.links[String(id ?? "")];
    if (linked) {
      if (this.present && !this.present.has(addressKey(linked))) return undefined;
      return { address: mentionAddress(linked), name: this.nameFor(linked) ?? String(this.discordNames[`${DISPLAY_NAME_PREFIX}${id}`] ?? this.discordNames[String(id)] ?? fallbackName ?? nickname ?? globalName ?? username ?? "").trim() };
    }
    const people = this.imessagePeople();
    for (const candidate of [id, username]) {
      const key = String(candidate ?? "").trim().toLowerCase();
      if (key === "" || !Object.hasOwn(this.discordNames, key)) continue;
      const matches = people.filter((person) => same(person.name, this.discordNames[key]));
      if (matches.length === 1) return { address: matches[0].address, name: matches[0].name };
      break;
    }
    return undefined;
  }

  /**
   * The Discord member an iMessage address is, as `{ id }` when the id is known or `{ username }` when only a username is (the caller looks that one up), or undefined. An
   * explicit link wins; otherwise the address's name in `members.json` must match exactly one entry in `discord-names.json`.
   */
  discordFor(address) {
    const wanted = addressKey(address);
    if (wanted === "") return undefined;
    for (const [id, linked] of Object.entries(this.links)) if (mentionAddress(linked) === mentionAddress(address) && DISCORD_ID.test(id)) return { id };
    const name = Object.entries(this.members).find(([candidate]) => !candidate.startsWith(DISPLAY_NAME_PREFIX) && addressKey(candidate) === wanted)?.[1];
    if (!name) return undefined;
    const matches = Object.entries(this.discordNames).filter(([key, shown]) => !key.startsWith(DISPLAY_NAME_PREFIX) && same(shown, name));
    if (matches.length !== 1) return undefined;
    const [key] = matches[0];
    return DISCORD_ID.test(key) ? { id: key } : { username: key };
  }

  /** The name an iMessage address goes by in Discord, or undefined when the members file does not know it. */
  nameFor(address) {
    const key = addressKey(address);
    if (key === "") return undefined;
    const display = this.members[`${DISPLAY_NAME_PREFIX}${mentionAddress(address)}`];
    if (display) return display;
    const entry = Object.entries(this.members).find(([candidate]) => !candidate.startsWith(DISPLAY_NAME_PREFIX) && addressKey(candidate) === key);
    return entry ? String(entry[1]).trim() : undefined;
  }

  /**
   * How a Discord message names iMessage people without a real mention: `@alice`, or `@person a` for "Alice Example". Full names always count, and a first name counts when only
   * one person has it. Returns `{ regex, lookup }`, where `lookup(matchedName)` gives `{ name, address }`, or undefined when nobody is named.
   */
  typedMentions() {
    const people = this.imessagePeople();
    const names = new Map();
    const claim = (text, person) => {
      const key = text.normalize("NFKC").toLowerCase();
      if (key.length < 2) return;
      const held = names.get(key);
      if (held && held.key !== person.key) names.set(key, null);
      else if (held === undefined) names.set(key, person);
    };
    for (const person of people) {
      claim(person.name, person);
      const first = person.name.split(/\s+/)[0];
      if (first !== person.name) claim(first, person);
    }
    const usable = [...names].filter(([, person]) => person);
    if (usable.length === 0) return undefined;
    const alternatives = usable.map(([key]) => key).sort((a, b) => b.length - a.length).map(escapeRegex).join("|");
    return {
      regex: new RegExp(`(?<![\\p{L}\\p{N}_@.])@(${alternatives})(?![\\p{L}\\p{N}_])`, "giu"),
      lookup: (matched) => {
        const person = names.get(String(matched).normalize("NFKC").toLowerCase());
        return person ? { name: person.name, address: person.address } : undefined;
      },
    };
  }

  /** The name an address shows under in Discord text, for a mention that has no Discord member to ping. */
  label(address, shown) {
    const name = this.nameFor(address);
    return name ?? (String(shown ?? "").trim() || memberName(address, this.members));
  }
}
