// The agent's durable spool: one JSON file per queued event, kept in order, written to disk before the caller is told it was accepted.
// Nothing here deletes an event that has not been delivered. An event the Worker will never accept moves to dead/ and stays there for the owner.
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

export const MAX_ITEMS = 20_000;
export const MAX_ITEM_BYTES = 70_000;
/** An explicit idempotency key is remembered this long after its event was delivered. */
export const KEY_WINDOW_MS = 24 * 3_600_000;
/** An identical body with no key is treated as a retry for this long. */
export const BODY_WINDOW_MS = 30_000;
const RECENT_COMPACT_LINES = 5_000;

const NAME = /^(\d{16})\.json$/;

/** A stable text for any JSON value, so two events that differ only in key order hash the same. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export const bodyHash = (event) => createHash("sha256").update(canonical(event)).digest("hex");

/** The key under which two events with the same subject coalesce while both wait in the spool. */
export function coalesceKey(identity, event) {
  const fingerprint = typeof event.fingerprint === "string" && event.fingerprint !== "" ? event.fingerprint : `${event.host}|${event.component}|${event.class}`;
  return `${identity}|${fingerprint}`;
}

function writeDurable(path, text) {
  const temp = `${path}.tmp`;
  const fd = openSync(temp, "w");
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

/**
 * Opens (or recovers) the spool in `dir`. `now` and the file operations are plain Node calls, so the tests run it on a real temporary folder.
 * The index lives in memory and is rebuilt from the folder on every start, so a crash at any point loses nothing that was accepted.
 */
export function createSpool(dir, { now = () => Date.now(), maxItems = MAX_ITEMS } = {}) {
  const queue = join(dir, "queue");
  const deadDir = join(dir, "dead");
  const recentPath = join(dir, "recent.log");
  mkdirSync(queue, { recursive: true });
  mkdirSync(deadDir, { recursive: true });

  /** @type {{ seq: number, name: string, identity: string, event: object, key: string|null, hash: string, coalesce: string, enqueued_at: number, next_at: number, attempts: number }[]} */
  let items = [];
  let nextSeq = 1;
  /** key or body hash -> time it was last accepted, for pending and recently delivered items. */
  const seen = new Map();
  let deadCount = 0;

  function loadItem(name) {
    const match = NAME.exec(name);
    if (match === null) return undefined;
    try {
      const raw = JSON.parse(readFileSync(join(queue, name), "utf8"));
      if (raw === null || typeof raw !== "object" || typeof raw.event !== "object" || raw.event === null) throw new Error("shape");
      const seq = Number(match[1]);
      return { seq, name, identity: String(raw.identity ?? "agent"), event: raw.event, key: raw.key ?? null, hash: raw.hash ?? bodyHash(raw.event), coalesce: raw.coalesce ?? coalesceKey(raw.identity ?? "agent", raw.event), enqueued_at: Number(raw.enqueued_at) || now(), next_at: 0, attempts: 0 };
    } catch {
      // A file that cannot be read is kept for the owner, never deleted.
      try {
        renameSync(join(queue, name), join(deadDir, `${name}.unreadable`));
      } catch {
        // leave it in place; it is skipped from the index
      }
      return undefined;
    }
  }

  function recover() {
    for (const name of readdirSync(queue)) {
      if (name.endsWith(".tmp")) {
        // An interrupted write: the caller was never told it was accepted, so the half file is safe to remove.
        rmSync(join(queue, name), { force: true });
      }
    }
    items = readdirSync(queue)
      .sort()
      .map(loadItem)
      .filter((item) => item !== undefined);
    nextSeq = items.length === 0 ? 1 : Math.max(...items.map((item) => item.seq)) + 1;
    // Sequence numbers must also stay above any seq that was already delivered, so order survives a restart.
    const mark = join(dir, "seq");
    try {
      nextSeq = Math.max(nextSeq, Number(readFileSync(mark, "utf8")) || 1);
    } catch {
      // no mark yet
    }
    deadCount = readdirSync(deadDir).length;
    for (const item of items) {
      if (item.key !== null) seen.set(`k:${item.key}`, item.enqueued_at);
      seen.set(`b:${item.hash}`, item.enqueued_at);
    }
    if (existsSync(recentPath)) {
      const lines = readFileSync(recentPath, "utf8").split("\n").filter(Boolean);
      const kept = [];
      for (const line of lines) {
        const space = line.indexOf(" ");
        const at = Number(line.slice(0, space));
        const id = line.slice(space + 1);
        const limit = id.startsWith("k:") ? KEY_WINDOW_MS : BODY_WINDOW_MS;
        if (space > 0 && now() - at <= limit) {
          seen.set(id, Math.max(seen.get(id) ?? 0, at));
          kept.push(line);
        }
      }
      if (lines.length > RECENT_COMPACT_LINES) writeFileSync(recentPath, kept.length ? `${kept.join("\n")}\n` : "");
    }
  }
  recover();

  const remember = (id) => {
    seen.set(id, now());
    try {
      appendFileSync(recentPath, `${now()} ${id}\n`);
    } catch {
      // the in-memory record still protects this run
    }
  };
  const fresh = (id, window) => {
    const at = seen.get(id);
    if (at === undefined) return false;
    if (now() - at <= window) return true;
    seen.delete(id);
    return false;
  };
  const pad = (seq) => String(seq).padStart(16, "0");

  function persist(item) {
    writeDurable(join(queue, item.name), JSON.stringify({ v: 1, identity: item.identity, key: item.key, hash: item.hash, coalesce: item.coalesce, enqueued_at: item.enqueued_at, event: item.event }));
  }

  return {
    /**
     * Queues one event under an identity (which token will post it). Returns { status, seq? } where status is
     * "queued", "duplicate" (the same key or body was already accepted), "coalesced" (merged into a pending event for the same subject), or "full".
     * "queued" and "coalesced" mean the data is on disk.
     */
    add(identity, event, { key = null } = {}) {
      const hash = bodyHash(event);
      if (key !== null && fresh(`k:${key}`, KEY_WINDOW_MS)) return { status: "duplicate" };
      if (key === null && fresh(`b:${hash}`, BODY_WINDOW_MS)) return { status: "duplicate" };
      const subject = coalesceKey(identity, event);
      if (key === null) {
        // An event being sent right now is left alone, so a repeat is never merged into something about to be removed.
        const pending = items.find((item) => item.coalesce === subject && item.key === null && !item.inflight);
        if (pending !== undefined) {
          const merged = { ...pending.event, ...event, count: (pending.event.count ?? 1) + (event.count ?? 1), first_seen: pending.event.first_seen ?? event.first_seen };
          const before = pending.event;
          pending.event = merged;
          try {
            persist(pending);
          } catch (error) {
            pending.event = before;
            throw error;
          }
          pending.hash = hash;
          seen.set(`b:${hash}`, now());
          return { status: "coalesced", seq: pending.seq };
        }
      }
      if (items.length >= maxItems) return { status: "full" };
      const text = JSON.stringify({ event });
      if (Buffer.byteLength(text) > MAX_ITEM_BYTES) return { status: "too_large" };
      const seq = nextSeq;
      const item = { seq, name: `${pad(seq)}.json`, identity, event, key, hash, coalesce: subject, enqueued_at: now(), next_at: 0, attempts: 0 };
      persist(item);
      nextSeq += 1;
      try {
        writeFileSync(join(dir, "seq"), String(nextSeq));
      } catch {
        // the folder listing still orders new items correctly
      }
      items.push(item);
      if (key !== null) seen.set(`k:${key}`, now());
      seen.set(`b:${hash}`, now());
      return { status: "queued", seq };
    },

    /** The oldest event for any identity not in `skip`. Within one identity the order is strict: nothing jumps its head. */
    head(skip = new Set()) {
      return items.find((item) => !skip.has(item.identity));
    },

    /** Marks an event as being sent, so a repeat cannot merge into it; call release() if the send fails. */
    begin(seq) {
      const item = items.find((entry) => entry.seq === seq);
      if (item !== undefined) item.inflight = true;
    },

    release(seq) {
      const item = items.find((entry) => entry.seq === seq);
      if (item !== undefined) item.inflight = false;
    },

    /** Marks the head delivered and removes it. */
    done(seq) {
      const index = items.findIndex((item) => item.seq === seq);
      if (index < 0) return;
      const [item] = items.splice(index, 1);
      rmSync(join(queue, item.name), { force: true });
      if (item.key !== null) remember(`k:${item.key}`);
      remember(`b:${item.hash}`);
    },

    /** Moves an event the Worker rejected for good into dead/, where it is kept and counted. */
    dead(seq, reason) {
      const index = items.findIndex((item) => item.seq === seq);
      if (index < 0) return;
      const [item] = items.splice(index, 1);
      try {
        writeFileSync(join(queue, item.name), JSON.stringify({ v: 1, identity: item.identity, key: item.key, hash: item.hash, coalesce: item.coalesce, enqueued_at: item.enqueued_at, rejected: String(reason).slice(0, 80), event: item.event }));
      } catch {
        // the file as first written is moved as it is
      }
      renameSync(join(queue, item.name), join(deadDir, item.name));
      deadCount += 1;
    },

    /** Puts every quarantined event back at the end of the queue, for the owner to retry after a fix. Returns how many. */
    retryDead() {
      let count = 0;
      for (const name of readdirSync(deadDir).sort()) {
        if (!NAME.test(name)) continue;
        try {
          const raw = JSON.parse(readFileSync(join(deadDir, name), "utf8"));
          const seq = nextSeq;
          const item = { seq, name: `${pad(seq)}.json`, identity: String(raw.identity ?? "agent"), event: raw.event, key: raw.key ?? null, hash: raw.hash ?? bodyHash(raw.event), coalesce: raw.coalesce ?? coalesceKey("agent", raw.event), enqueued_at: Number(raw.enqueued_at) || now(), next_at: 0, attempts: 0 };
          persist(item);
          nextSeq += 1;
          items.push(item);
          rmSync(join(deadDir, name), { force: true });
          deadCount -= 1;
          count += 1;
        } catch {
          // leave an unreadable file where it is
        }
      }
      try {
        writeFileSync(join(dir, "seq"), String(nextSeq));
      } catch {
        // see add()
      }
      return count;
    },

    stats() {
      const oldest = items[0];
      return { depth: items.length, oldest_s: oldest === undefined ? null : Math.max(0, Math.round((now() - oldest.enqueued_at) / 1000)), dead: Math.max(0, deadCount) };
    },

    /** Test and diagnostics helper: the pending events in order. */
    pending() {
      return items.map((item) => ({ seq: item.seq, identity: item.identity, event: item.event, key: item.key }));
    },
  };
}
