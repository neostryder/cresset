import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BACKOFF_MS } from "../agent/constants.mjs";
import { createForwarder } from "../agent/forwarder.mjs";
import { BODY_WINDOW_MS, KEY_WINDOW_MS, bodyHash, canonical, createSpool } from "../agent/spool.mjs";

let dir: string;
let clock: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cresset-spool-"));
  clock = 1_000_000;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const now = () => clock;
const open = (options: { maxItems?: number } = {}) => createSpool(dir, { now, ...options });
const event = (n: number, extra: Record<string, unknown> = {}) => ({ host: "alpha", component: `c${n}`, class: "test", severity: 3, title: `event ${n}`, description: `event ${n}`, ...extra });

describe("spool order", () => {
  it("hands events back oldest first and keeps each identity in strict order", () => {
    const spool = open();
    spool.add("agent", event(1));
    spool.add("eventlog", event(2));
    spool.add("agent", event(3));
    expect(spool.pending().map((item) => item.event.component)).toEqual(["c1", "c2", "c3"]);
    expect(spool.head()?.event.component).toBe("c1");
    // An identity that is backing off is skipped, but nothing from that identity jumps its own head.
    expect(spool.head(new Set(["agent"]))?.event.component).toBe("c2");
    const first = spool.head();
    spool.done(first!.seq);
    expect(spool.head()?.event.component).toBe("c2");
  });

  it("keeps sequence numbers rising across a restart even when the queue was emptied", () => {
    const first = open();
    const a = first.add("agent", event(1));
    first.done(a.seq!);
    const second = open();
    const b = second.add("agent", event(2));
    expect(b.seq!).toBeGreaterThan(a.seq!);
  });
});

describe("spool dedupe", () => {
  it("drops a repeat of the same idempotency key, also after it was delivered and after a restart", () => {
    const spool = open();
    const added = spool.add("agent", event(1), { key: "k1" });
    expect(added.status).toBe("queued");
    expect(spool.add("agent", event(9), { key: "k1" }).status).toBe("duplicate");
    spool.done(added.seq!);
    expect(spool.add("agent", event(9), { key: "k1" }).status).toBe("duplicate");
    expect(open().add("agent", event(9), { key: "k1" }).status).toBe("duplicate");
  });

  it("forgets a key after its window, so a real later event with the same key is accepted", () => {
    const spool = open();
    const first = spool.add("agent", event(1), { key: "k1" });
    spool.done(first.seq!);
    clock += KEY_WINDOW_MS + 1;
    expect(spool.add("agent", event(1), { key: "k1" }).status).toBe("queued");
  });

  it("treats an identical body with no key as a retry only for a short window", () => {
    const spool = open();
    const first = spool.add("agent", event(1), { key: null });
    spool.done(first.seq!);
    expect(spool.add("agent", event(1), { key: null }).status).toBe("duplicate");
    clock += BODY_WINDOW_MS + 1;
    expect(spool.add("agent", event(1), { key: null }).status).toBe("queued");
  });

  it("hashes two events that differ only in key order the same", () => {
    expect(canonical({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe(canonical({ a: [2, { c: 2, d: 1 }], b: 1 }));
    expect(bodyHash({ x: 1, y: 2 })).toBe(bodyHash({ y: 2, x: 1 }));
  });

  it("merges a second event for the same subject into the waiting one and adds up the counts", () => {
    const spool = open();
    spool.add("agent", event(1, { fingerprint: "f", count: 1 }));
    const merged = spool.add("agent", event(2, { fingerprint: "f", count: 2 }));
    expect(merged.status).toBe("coalesced");
    expect(spool.pending()).toHaveLength(1);
    expect(spool.pending()[0]!.event.count).toBe(3);
  });

  it("never merges into an event that is being sent right now, and never merges keyed events", () => {
    const spool = open();
    const first = spool.add("agent", event(1, { fingerprint: "f" }));
    spool.begin(first.seq!);
    expect(spool.add("agent", event(2, { fingerprint: "f" })).status).toBe("queued");
    expect(spool.add("agent", event(3, { fingerprint: "f" }), { key: "own" }).status).toBe("queued");
    expect(spool.pending()).toHaveLength(3);
  });
});

describe("spool restart recovery", () => {
  it("brings back every accepted event, in order, from a fresh process", () => {
    const first = open();
    for (let n = 1; n <= 25; n += 1) first.add(n % 2 ? "agent" : "eventlog", event(n), { key: `k${n}` });
    first.done(first.head()!.seq);
    const second = open();
    expect(second.pending().map((item) => item.event.component)).toEqual(Array.from({ length: 24 }, (_, i) => `c${i + 2}`));
    expect(second.pending()[0]!.identity).toBe("eventlog");
    expect(second.stats().depth).toBe(24);
  });

  it("removes a half-written temp file from an interrupted write and keeps everything else", () => {
    const first = open();
    first.add("agent", event(1));
    writeFileSync(join(dir, "queue", `${"9".padStart(16, "0")}.json.tmp`), '{"v":1,"event":{"ho');
    const second = open();
    expect(second.pending()).toHaveLength(1);
    expect(readdirSync(join(dir, "queue")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("quarantines a damaged file instead of deleting it, and still loads the rest", () => {
    const first = open();
    first.add("agent", event(1));
    first.add("agent", event(2));
    const name = readdirSync(join(dir, "queue")).sort()[0]!;
    writeFileSync(join(dir, "queue", name), "not json");
    const second = open();
    expect(second.pending().map((item) => item.event.component)).toEqual(["c2"]);
    expect(readdirSync(join(dir, "dead")).some((file) => file.endsWith(".unreadable"))).toBe(true);
  });

  it("moves a rejected event to dead/, counts it, keeps the data, and can queue it again", () => {
    const spool = open();
    const added = spool.add("agent", event(1));
    spool.dead(added.seq!, "http_400");
    expect(spool.stats()).toMatchObject({ depth: 0, dead: 1 });
    const files = readdirSync(join(dir, "dead"));
    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, "dead", files[0]!), "utf8"))).toMatchObject({ rejected: "http_400", event: { title: "event 1" } });
    expect(open().stats().dead).toBe(1);
    expect(spool.retryDead()).toBe(1);
    expect(spool.stats()).toMatchObject({ depth: 1, dead: 0 });
    expect(existsSync(join(dir, "dead", files[0]!))).toBe(false);
  });

  it("never drops: a full spool refuses the new event and keeps all the old ones", () => {
    const spool = open({ maxItems: 3 });
    for (let n = 1; n <= 3; n += 1) spool.add("agent", event(n));
    expect(spool.add("agent", event(4)).status).toBe("full");
    expect(spool.pending()).toHaveLength(3);
  });

  it("reports depth and the age of the oldest event", () => {
    const spool = open();
    expect(spool.stats()).toEqual({ depth: 0, oldest_s: null, dead: 0 });
    spool.add("agent", event(1));
    clock += 90_000;
    expect(spool.stats()).toMatchObject({ depth: 1, oldest_s: 90 });
  });
});

type FetchInit = { body: string; headers: Record<string, string> };
const responder = (statuses: (number | "network")[], seen: { auth: string; body: Record<string, unknown> }[] = []) => {
  let index = 0;
  const fetchImpl = async (_url: string, init: FetchInit) => {
    const next = statuses[Math.min(index, statuses.length - 1)]!;
    index += 1;
    if (next === "network") throw new Error("offline");
    seen.push({ auth: init.headers.Authorization!, body: JSON.parse(init.body) as Record<string, unknown> });
    return { status: next, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  return { fetchImpl, seen };
};

describe("forwarder", () => {
  const make = (statuses: (number | "network")[], extra: { held?: () => boolean; token?: (identity: string) => string } = {}) => {
    const spool = open();
    const { fetchImpl, seen } = responder(statuses);
    const tokens: string[] = [];
    const resets: string[] = [];
    const forwarder = createForwarder({ spool, url: "https://cresset.example.com/", token: extra.token ?? ((identity) => (tokens.push(identity), `tok-${identity}`)), resetToken: (identity) => resets.push(identity), fetchImpl, now, random: () => 0.5, held: extra.held ?? (() => false), version: "1" });
    return { spool, forwarder, seen, resets };
  };

  it("sends the oldest first, one at a time, and removes each after the Worker accepts it", async () => {
    const { spool, forwarder, seen } = make([201]);
    spool.add("agent", event(1));
    spool.add("agent", event(2));
    expect(await forwarder.step()).toBe("sent");
    expect(await forwarder.step()).toBe("sent");
    expect(await forwarder.step()).toBe("idle");
    expect(seen.map((entry) => entry.body.title)).toEqual(["event 1", "event 2"]);
    expect(spool.stats().depth).toBe(0);
  });

  it("posts each collector's events with that collector's own token", async () => {
    const { spool, forwarder, seen } = make([201]);
    spool.add("eventlog", event(1));
    await forwarder.step();
    expect(seen[0]!.auth).toBe("Bearer tok-eventlog");
  });

  it("keeps the event on a network failure or a server error and backs that identity off", async () => {
    const { spool, forwarder } = make(["network", 500, 201]);
    spool.add("agent", event(1));
    expect(await forwarder.step()).toBe("failed");
    expect(spool.stats().depth).toBe(1);
    // Backing off: the same identity is skipped until its wait is over.
    expect(await forwarder.step()).toBe("idle");
    clock += BACKOFF_MS[1]! * 2;
    expect(await forwarder.step()).toBe("failed");
    expect(spool.stats().depth).toBe(1);
    clock += BACKOFF_MS[2]! * 2;
    expect(await forwarder.step()).toBe("sent");
    expect(spool.stats().depth).toBe(0);
  });

  it("moves an event the Worker rejects for good to dead/ and carries on with the next one", async () => {
    const { spool, forwarder } = make([400, 201]);
    spool.add("agent", event(1));
    spool.add("agent", event(2));
    expect(await forwarder.step()).toBe("dead");
    expect(await forwarder.step()).toBe("sent");
    expect(spool.stats()).toMatchObject({ depth: 0, dead: 1 });
  });

  it("forgets a token the Worker refused, backs off, and keeps the event", async () => {
    const { spool, forwarder, resets } = make([401]);
    spool.add("agent", event(1));
    expect(await forwarder.step()).toBe("failed");
    expect(resets).toEqual(["agent"]);
    expect(spool.stats().depth).toBe(1);
  });

  it("keeps the event and does not send while the hold switch is set", async () => {
    let held = true;
    const { spool, forwarder, seen } = make([201], { held: () => held });
    spool.add("agent", event(1));
    expect(await forwarder.step()).toBe("held");
    expect(seen).toHaveLength(0);
    held = false;
    expect(await forwarder.step()).toBe("sent");
    expect(seen).toHaveLength(1);
  });

  it("does not let one identity's failure hold up another identity", async () => {
    const spool = open();
    const calls: string[] = [];
    const fetchImpl = async (_url: string, init: FetchInit) => {
      calls.push(init.headers.Authorization!);
      return { status: init.headers.Authorization === "Bearer tok-agent" ? 503 : 201, arrayBuffer: async () => new ArrayBuffer(0) };
    };
    const forwarder = createForwarder({ spool, url: "https://cresset.example.com/", token: (identity) => `tok-${identity}`, resetToken: () => {}, fetchImpl, now, random: () => 0.5, version: "1" });
    spool.add("agent", event(1));
    spool.add("eventlog", event(2));
    expect(await forwarder.step()).toBe("failed");
    expect(await forwarder.step()).toBe("sent");
    expect(spool.pending().map((item) => item.identity)).toEqual(["agent"]);
  });
});
