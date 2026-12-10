// The Windows Event Log collector. It reads only the providers, levels, and event ids the owner listed in config.json, through wevtutil
// (no shell, hidden window), and turns each match into a low-tier event for the source named in collectors.eventlog.token_key.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_POLL_S = 60;
export const MAX_PER_QUERY = 50;
const CHANNEL = /^[A-Za-z0-9 ._\/-]{1,200}$/;
const PROVIDER = /^[A-Za-z0-9 ._\/-]{1,120}$/;
const DATA_NAME = /^[A-Za-z0-9_]{1,60}$/;
/** Event Log levels to tiers. Everything starts low: a critical entry is a 3, an error a 4, and the rest a 5. */
const TIER_BY_LEVEL = { 0: 5, 1: 3, 2: 4, 3: 5, 4: 5, 5: 5 };

/** Checks collectors.eventlog. Throws an Error that names the field and never a value. Returns null when the section is absent. */
export function parseEventLogConfig(raw) {
  if (raw === undefined) return null;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("collectors.eventlog must be an object");
  const tokenKey = raw.token_key;
  if (typeof tokenKey !== "string" || tokenKey === "") throw new Error("collectors.eventlog.token_key is required");
  const poll = raw.poll_s ?? DEFAULT_POLL_S;
  if (!Number.isInteger(poll) || poll < 15 || poll > 3600) throw new Error("collectors.eventlog.poll_s must be 15 to 3600");
  const backfill = raw.backfill_minutes ?? 0;
  if (!Number.isInteger(backfill) || backfill < 0 || backfill > 1440) throw new Error("collectors.eventlog.backfill_minutes must be 0 to 1440");
  if (!Array.isArray(raw.rules)) throw new Error("collectors.eventlog.rules must be a list");
  const rules = raw.rules.map((rule, index) => {
    const at = `collectors.eventlog.rules[${index}]`;
    if (rule === null || typeof rule !== "object" || Array.isArray(rule)) throw new Error(`${at} must be an object`);
    if (typeof rule.channel !== "string" || !CHANNEL.test(rule.channel)) throw new Error(`${at}.channel is missing or has characters that are not allowed`);
    if (typeof rule.provider !== "string" || !PROVIDER.test(rule.provider)) throw new Error(`${at}.provider is missing or has characters that are not allowed`);
    const levels = rule.levels ?? [1, 2];
    if (!Array.isArray(levels) || levels.length === 0 || levels.some((level) => !Number.isInteger(level) || level < 1 || level > 5)) throw new Error(`${at}.levels must list levels 1 to 5`);
    const ids = rule.event_ids ?? null;
    if (ids !== null && (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 || ids.some((id) => !Number.isInteger(id) || id < 0 || id > 65535))) throw new Error(`${at}.event_ids must list up to 100 event ids`);
    const match = rule.match ?? null;
    if (match !== null) {
      if (typeof match !== "object" || Array.isArray(match) || Object.keys(match).length === 0) throw new Error(`${at}.match must map event data names to lists of values`);
      for (const [name, values] of Object.entries(match)) if (!DATA_NAME.test(name) || !Array.isArray(values) || values.length === 0 || values.some((value) => typeof value !== "string" || value === "")) throw new Error(`${at}.match has an entry that is not a name with a list of values`);
    }
    const tier = rule.tier ?? null;
    if (tier !== null && (!Number.isInteger(tier) || tier < 2 || tier > 5)) throw new Error(`${at}.tier must be 2 to 5`);
    if (rule.category !== undefined && typeof rule.category !== "string") throw new Error(`${at}.category must be a string`);
    return { channel: rule.channel, provider: rule.provider, levels, event_ids: ids, match, tier, category: rule.category ?? "health" };
  });
  return { token_key: tokenKey, poll_s: poll, backfill_minutes: backfill, rules };
}

/** The XPath filter for one rule: after a record id (or within a time window), one provider, the listed levels, and the listed event ids. */
export function buildXPath(rule, { afterRecord = null, windowMs = null } = {}) {
  const parts = [];
  if (afterRecord !== null) parts.push(`EventRecordID > ${Number(afterRecord)}`);
  else if (windowMs !== null) parts.push(`TimeCreated[timediff(@SystemTime) <= ${Number(windowMs)}]`);
  parts.push(`Provider[@Name='${rule.provider}']`);
  parts.push(`(${rule.levels.map((level) => `Level=${level}`).join(" or ")})`);
  if (rule.event_ids !== null) parts.push(`(${rule.event_ids.map((id) => `EventID=${id}`).join(" or ")})`);
  return `*[System[${parts.join(" and ")}]]`;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (text) => text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_all, name) => (name[0] === "#" ? String.fromCodePoint(name[1] === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1))) : ENTITIES[name]));

/** Reads the events out of `wevtutil ... /f:RenderedXml` output with plain pattern matching, so no XML library is needed. */
export function parseRenderedXml(text) {
  const records = [];
  for (const chunk of text.split("</Event>")) {
    const start = chunk.indexOf("<Event");
    if (start < 0) continue;
    const xml = chunk.slice(start);
    const pick = (pattern) => pattern.exec(xml)?.[1];
    const recordId = Number(pick(/<EventRecordID>(\d+)<\/EventRecordID>/));
    if (!Number.isFinite(recordId)) continue;
    const data = {};
    const values = [];
    for (const match of xml.matchAll(/<Data(?: Name=['"]([^'"]*)['"])?(?:\/>|>([\s\S]*?)<\/Data>)/g)) {
      const value = decode(match[2] ?? "");
      if (match[1]) data[match[1]] = value;
      if (value !== "") values.push(value);
    }
    records.push({
      record_id: recordId,
      provider: decode(pick(/<Provider Name=['"]([^'"]*)['"]/) ?? ""),
      event_id: Number(pick(/<EventID(?: [^>]*)?>(\d+)<\/EventID>/) ?? 0),
      level: Number(pick(/<Level>(\d+)<\/Level>/) ?? 0),
      time: pick(/<TimeCreated SystemTime=['"]([^'"]+)['"]/) ?? null,
      message: decode(pick(/<Message>([\s\S]*?)<\/Message>/) ?? ""),
      data,
      values,
    });
  }
  return records;
}

const tidy = (text, max) =>
  String(text)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

/** True when a record's event data satisfies a rule's `match` (each named value must be one of the listed ones; a trailing * allows any ending). */
export function dataMatches(record, rule) {
  if (rule.match === null) return true;
  return Object.entries(rule.match).every(([name, allowed]) => {
    const value = record.data[name];
    return value !== undefined && allowed.some((pattern) => (pattern.endsWith("*") ? value.toLowerCase().startsWith(pattern.slice(0, -1).toLowerCase()) : value.toLowerCase() === pattern.toLowerCase()));
  });
}

/** One matching record as an event body, plus its idempotency key. */
export function eventFor(record, rule, machine) {
  const tier = rule.tier ?? TIER_BY_LEVEL[record.level] ?? 5;
  const text = tidy(record.message !== "" ? record.message : record.values.join(" "), 800);
  const time = record.time !== null && !Number.isNaN(Date.parse(record.time)) ? new Date(record.time).toISOString() : undefined;
  const event = {
    host: machine,
    component: tidy(record.provider || rule.provider, 120),
    class: `evt${record.event_id}`,
    severity: tier,
    title: tidy(`${record.provider || rule.provider}: event ${record.event_id}`, 120),
    description: `${text === "" ? "The event has no message text." : text} (${rule.channel}, record ${record.record_id})`.slice(0, 1000),
    fingerprint: `eventlog|${machine}|${record.provider || rule.provider}|${record.event_id}`,
    kind: "alert",
    category: rule.category,
    origin: `Windows Event Log: ${rule.channel}`,
    interrupt: false,
    ...(time === undefined ? {} : { first_seen: time, last_seen: time }),
  };
  return { event, key: `eventlog:${machine}:${rule.channel}:${record.record_id}` };
}

/** Runs wevtutil with an argument list (no shell) and resolves { code, stdout }. Never rejects. */
export function runWevtutil(args, { launch = spawn, limitMs = 30_000, os = process.platform } = {}) {
  return new Promise((settle) => {
    let out = "";
    let done = false;
    let child;
    const finish = (result) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        settle(result);
      }
    };
    const timer = setTimeout(() => {
      try {
        child?.kill();
      } catch {
        // already gone
      }
      finish({ code: null, stdout: out, error: "timeout" });
    }, limitMs);
    try {
      child = launch(os === "win32" ? "wevtutil.exe" : "wevtutil", args, { windowsHide: true, detached: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch (error) {
      return finish({ code: null, stdout: "", error: error?.code ?? "spawn_failed" });
    }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out = (out + chunk).slice(0, 4_000_000);
    });
    child.on("error", (error) => finish({ code: null, stdout: out, error: error?.code ?? "spawn_failed" }));
    child.on("close", (code) => finish({ code, stdout: out, error: null }));
  });
}

/**
 * Creates the collector. `run(args)` is wevtutil, `submit(event, key)` queues an event for the source this collector posts as.
 * `poll()` does one pass and resolves { forwarded, error }. The cursor file keeps the last record id per channel, so a restart neither repeats nor skips.
 */
export function createEventLog({ config, machine, dir, run = runWevtutil, submit, log = () => {}, now = () => Date.now() }) {
  const cursorPath = join(dir, "eventlog-cursor.json");
  let cursors = {};
  try {
    cursors = JSON.parse(readFileSync(cursorPath, "utf8"));
  } catch {
    cursors = {};
  }
  let lastEventAt = null;
  const save = () => {
    try {
      writeFileSync(cursorPath, JSON.stringify(cursors));
    } catch {
      // the next poll writes it again
    }
  };

  return {
    get lastEventAt() {
      return lastEventAt;
    },
    /** Forgets the cursor, so the next pass starts at the newest record. Called when the owner switches the collector on, so events from the time it was off are not replayed. */
    rearm() {
      cursors = {};
      save();
    },
    async poll() {
      let forwarded = 0;
      const channels = [...new Set(config.rules.map((rule) => rule.channel))];
      const before = { ...cursors };
      for (const channel of channels) {
        if (before[channel] === undefined) {
          const newest = await run(["qe", channel, "/c:1", "/rd:true", "/f:xml"]);
          if (newest.code !== 0) return { forwarded, error: "channel_unreadable" };
          const top = parseRenderedXml(newest.stdout)[0]?.record_id ?? 0;
          // The cursor starts at the newest record, so history is never replayed; with backfill_minutes the first pass also reads that time window.
          cursors[channel] = top;
          save();
          if (config.backfill_minutes === 0) continue;
          before[channel] = null;
        }
        let highest = cursors[channel] ?? 0;
        for (const rule of config.rules.filter((entry) => entry.channel === channel)) {
          const xpath = buildXPath(rule, before[channel] === null ? { windowMs: config.backfill_minutes * 60_000 } : { afterRecord: before[channel] });
          const result = await run(["qe", channel, `/q:${xpath}`, `/c:${MAX_PER_QUERY}`, "/f:RenderedXml"]);
          if (result.code !== 0) return { forwarded, error: result.error ?? "query_failed" };
          for (const record of parseRenderedXml(result.stdout)) {
            highest = Math.max(highest, record.record_id);
            if (!dataMatches(record, rule)) continue;
            const { event, key } = eventFor(record, rule, machine);
            const queued = submit(event, key);
            if (queued.status === "queued" || queued.status === "coalesced") {
              forwarded += 1;
              lastEventAt = new Date(now()).toISOString();
            } else if (queued.status !== "duplicate") return { forwarded, error: "spool_unavailable" };
          }
        }
        cursors[channel] = highest;
        save();
      }
      return { forwarded, error: null };
    },
  };
}
