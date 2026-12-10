// The spool pump: sends queued events to the Worker one at a time, oldest first within each identity, and keeps retrying with backoff.
// An event leaves the spool only when the Worker accepts it, or moves to dead/ when the Worker rejects it for good.
import { BACKOFF_MS } from "./constants.mjs";

const REJECTED = new Set([400, 404, 405, 409, 410, 413, 415, 422]);

export function createForwarder({ spool, url, token, resetToken, fetchImpl = globalThis.fetch, log = () => {}, held = () => false, now = () => Date.now(), sleep = (ms, signal) => new Promise((resume) => { const timer = setTimeout(resume, ms); signal?.addEventListener("abort", () => { clearTimeout(timer); resume(); }, { once: true }); }), random = Math.random, version = "0", timeoutMs = 20_000 }) {
  const eventsUrl = new URL("/v1/events", url).toString();
  let stopped = false;
  let wake = new AbortController();
  /** identity -> { failures, until } while that identity is backing off. */
  const blocked = new Map();
  let lastStatus = null;
  let lastOkAt = null;

  const backoff = (failures) => Math.round(BACKOFF_MS[Math.min(Math.max(failures, 1), BACKOFF_MS.length) - 1] * (0.75 + random() * 0.5));
  const fail = (identity, why) => {
    const failures = (blocked.get(identity)?.failures ?? 0) + 1;
    blocked.set(identity, { failures, until: now() + backoff(failures) });
    lastStatus = why;
  };

  /** Sends the oldest eligible event once. Resolves "sent", "dead", "failed", "idle", or "held". */
  async function step() {
    if (held()) return "held";
    const skip = new Set([...blocked].filter(([, entry]) => entry.until > now()).map(([identity]) => identity));
    const item = spool.head(skip);
    if (item === undefined) return "idle";
    let secret;
    try {
      secret = token(item.identity);
    } catch (error) {
      fail(item.identity, "no_token");
      log(`no token for ${item.identity}: ${error.message}`);
      return "failed";
    }
    spool.begin(item.seq);
    let response;
    try {
      response = await fetchImpl(eventsUrl, { method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", "User-Agent": `cresset-agent/${version}` }, body: JSON.stringify(item.event), signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      spool.release(item.seq);
      fail(item.identity, "network");
      return "failed";
    }
    try {
      await response.arrayBuffer();
    } catch {
      // the status is what matters
    }
    if (response.status === 200 || response.status === 201) {
      spool.done(item.seq);
      blocked.delete(item.identity);
      lastStatus = "ok";
      lastOkAt = now();
      return "sent";
    }
    spool.release(item.seq);
    if (REJECTED.has(response.status)) {
      spool.dead(item.seq, `http_${response.status}`);
      log(`event ${item.seq} for ${item.identity} was rejected (${response.status}) and moved to dead/`);
      return "dead";
    }
    if (response.status === 401 || response.status === 403) resetToken(item.identity);
    fail(item.identity, `http_${response.status}`);
    return "failed";
  }

  return {
    step,
    /** Runs until stop(). Sleeps until the next backoff ends, or until wake() is called when the spool is empty. */
    async run() {
      while (!stopped) {
        const outcome = await step();
        if (outcome === "sent" || outcome === "dead") continue;
        wake = new AbortController();
        if (outcome === "idle") await sleep(30_000, wake.signal);
        else if (outcome === "held") await sleep(5_000, wake.signal);
        else {
          const waits = [...blocked.values()].map((entry) => entry.until - now()).filter((ms) => ms > 0);
          await sleep(Math.max(250, Math.min(...(waits.length ? waits : [1_000]))), wake.signal);
        }
      }
    },
    /** Called when something new is queued, so an idle pump does not wait out its sleep. */
    wake() {
      wake.abort();
    },
    stop() {
      stopped = true;
      wake.abort();
    },
    state: () => ({ last: lastStatus, last_ok_at: lastOkAt, blocked: [...blocked.keys()] }),
  };
}
