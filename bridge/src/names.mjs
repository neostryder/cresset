import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { addressKey, DISPLAY_NAME_PREFIX, mentionAddress } from "./format.mjs";

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const PHONE = /^\+?[\d\s().-]{7,24}$/;
const CLEAR = new Set(["-", "clear", "remove", "delete", "none", "reset"]);

/**
 * What the first argument of `/name` points at. A phone number or an email names an iMessage sender; a Discord user id (17 to 20 digits), a `<@id>` mention, or a
 * username names a Discord member. Returns `{ kind, key }`, where `key` is the form the file stores, or undefined when the text is empty.
 */
export function classifyKey(input) {
  const text = String(input ?? "").trim().replace(/^[`'"]+|[`'"]+$/g, "").trim();
  if (text === "") return undefined;
  const mention = /^<@!?(\d{15,25})>$/.exec(text);
  if (mention) return { kind: "discord", key: mention[1] };
  if (/^\d{17,20}$/.test(text)) return { kind: "discord", key: text };
  if (EMAIL.test(text)) return { kind: "email", key: text.toLowerCase() };
  if (PHONE.test(text) && !/[A-Za-z]/.test(text)) {
    const digits = text.replace(/\D/g, "");
    if (digits.length >= 7 && digits.length <= 15) {
      // Ten digits is a US number; anything longer already carries its country code.
      return { kind: "phone", key: digits.length === 10 && !text.startsWith("+") ? `+1${digits}` : `+${digits}` };
    }
  }
  return { kind: "discord", key: text.replace(/^@/, "").toLowerCase().slice(0, 64) };
}

/** A short name made safe to show: one line, no control characters, at most 32 characters. Returns undefined for an empty name, and `null` when the text asks to clear the entry. */
export function cleanName(input) {
  const text = String(input ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (text === "") return undefined;
  if (CLEAR.has(text.toLowerCase())) return null;
  return text.slice(0, 32);
}

/** The short name for a Discord member from the saved map, matched by user id, username, global name, or server nickname, in that order. */
export function discordNameFor(map, { id, username, globalName, nickname } = {}) {
  const table = map ?? {};
  const display = table[`${DISPLAY_NAME_PREFIX}${id}`];
  if (display) return display;
  for (const candidate of [id, username, globalName, nickname]) {
    const key = String(candidate ?? "").trim().toLowerCase();
    if (key !== "" && Object.hasOwn(table, key)) return table[key];
  }
  return undefined;
}

async function readJson(path) {
  try {
    const value = JSON.parse(await readFile(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o666 });
  await rename(temporary, path);
}

/**
 * The two name files behind `/name`. `members.json` maps an iMessage address to a name and is what the iMessage side already reads each poll. `discord-names.json` maps a
 * Discord id or username (lowercased) to the name iMessage readers see in front of that person's messages. Writes go one at a time and replace the file whole.
 */
export class Names {
  constructor({ membersFile, discordFile, linksFile }) {
    this.membersFile = membersFile;
    this.discordFile = discordFile;
    this.linksFile = linksFile;
    this.discord = {};
    this.links = {};
    this.chain = Promise.resolve();
  }

  async load() {
    this.discord = await readJson(this.discordFile);
    this.links = this.linksFile ? await readJson(this.linksFile) : {};
    return this.discord;
  }

  /** Both name files and the link file as they are on disk, for building the people directory. */
  async snapshot() {
    return { members: await readJson(this.membersFile), discordNames: await readJson(this.discordFile), links: this.linksFile ? await readJson(this.linksFile) : {} };
  }

  /** Links one Discord member (by id) to an iMessage address, or with a null address removes the link, and returns the address it had before. */
  setLink(discordId, address) {
    const run = async () => {
      const table = await readJson(this.linksFile);
      const previous = table[discordId];
      if (address === null) delete table[discordId];
      else table[discordId] = address;
      await writeJson(this.linksFile, table);
      this.links = table;
      return { previous };
    };
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => {});
    return result;
  }

  /** Looks up a Discord member in the cached map; call `load` to pick up edits made by hand. */
  discordName(user) {
    return discordNameFor(this.discord, user);
  }

  /** The name stored for whatever the text points at, or undefined. */
  async find(input, { ownId } = {}) {
    const target = classifyKey(input);
    if (!target) return undefined;
    if (target.kind === "discord") {
      const table = await readJson(this.discordFile);
      const key = ownId ?? target.key;
      return { ...target, name: table[`${DISPLAY_NAME_PREFIX}${key}`] ?? (Object.hasOwn(table, key) ? table[key] : undefined) ?? (Object.hasOwn(table, target.key) ? table[target.key] : undefined) };
    }
    const members = await readJson(this.membersFile);
    const wanted = addressKey(target.key);
    const entry = Object.entries(members).find(([address]) => !address.startsWith(DISPLAY_NAME_PREFIX) && addressKey(address) === wanted);
    return { ...target, name: members[`${DISPLAY_NAME_PREFIX}${mentionAddress(target.key)}`] ?? entry?.[1] };
  }

  /** Sets, changes, or (with a null name) clears one entry, and returns what it was before. */
  set(input, name, { displayOnly = false } = {}) {
    const run = async () => {
      const target = classifyKey(input);
      if (!target) throw new Error("who is empty");
      const file = target.kind === "discord" ? this.discordFile : this.membersFile;
      const table = await readJson(file);
      const displayKey = `${DISPLAY_NAME_PREFIX}${target.kind === "discord" ? target.key : mentionAddress(target.key)}`;
      let previous;
      if (displayOnly) {
        previous = table[displayKey];
        if (name === null) delete table[displayKey];
        else table[displayKey] = name;
      } else if (target.kind === "discord") {
        delete table[displayKey];
        previous = Object.hasOwn(table, target.key) ? table[target.key] : undefined;
        if (name === null) delete table[target.key];
        else Object.defineProperty(table, target.key, { value: name, enumerable: true, configurable: true, writable: true });
      } else {
        delete table[displayKey];
        const wanted = addressKey(target.key);
        for (const address of Object.keys(table)) {
          if (address.startsWith(DISPLAY_NAME_PREFIX) || addressKey(address) !== wanted) continue;
          previous ??= table[address];
          delete table[address];
        }
        if (name !== null) table[target.key] = name;
      }
      await writeJson(file, table);
      if (target.kind === "discord") this.discord = table;
      return { ...target, previous };
    };
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => {});
    return result;
  }
}
