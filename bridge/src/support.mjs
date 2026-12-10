import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export async function findWebhook(channel, botId, name, avatarFile) {
  const existing = [...(await channel.fetchWebhooks()).values()].find((item) => item.owner?.id === botId && item.name === name);
  if (existing) return existing;
  const avatar = avatarFile ? await readFile(avatarFile) : undefined;
  return channel.createWebhook({ name, avatar, reason: "Posts iMessage messages from the group chat" });
}

/** Bridge state that must survive a restart: where each direction stopped, and the keys already crossed. */
export class State {
  constructor(path) {
    this.path = path;
    this.data = {};
  }

  async load() {
    try {
      this.data = JSON.parse(await readFile(this.path, "utf8"));
    } catch {
      this.data = {};
    }
    return this.data;
  }

  async save() {
    await mkdir(dirname(this.path), { recursive: true });
    const temp = `${this.path}.tmp`;
    await writeFile(temp, JSON.stringify(this.data), "utf8");
    await rename(temp, this.path);
  }
}

/**
 * A repeated problem shares one fingerprint so it stays one open event. Local logs cover outages even when no relay is configured.
 */
export class Reporter {
  constructor({ url, token, fetcher = fetch, host = "bridge", component = "chat-bridge" }) {
    this.url = url;
    this.token = token;
    this.fetcher = fetcher;
    this.host = host;
    this.component = component;
  }

  async post(fields) {
    if (!this.url || !this.token) return;
    try {
      const response = await this.fetcher(new URL("/v1/events", this.url), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.token}`, "user-agent": "cresset-chat-bridge/1.0" },
        body: JSON.stringify({ host: this.host, component: this.component, ...fields }),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) console.error(`notification relay answered ${response.status}`);
    } catch {
      console.error("notification relay request failed");
    }
  }

  problem(key, title, description) {
    return this.post({ class: key, severity: "warning", title, description, fingerprint: `${this.component}:${key}` });
  }

  fixed(key, title) {
    return this.post({ class: `${key}-recovered`, severity: "info", title, description: title, fingerprint: `${this.component}:${key}:recovered:${Date.now()}` });
  }
}

const PERMANENT = new Set([400, 404, 413, 422]);

/**
 * Runs async jobs one at a time in order, each retried with growing waits, so the group never sees messages out of order. A job that fails because the other end is
 * unreachable is retried for as long as it takes, because dropping it would lose a message; `onStuck` fires once after a quarter hour so someone hears about it. A job
 * the other end rejects outright (a 4xx that a retry cannot change) is dropped after a few tries so one bad message cannot block the rest.
 */
export class Queue {
  constructor({ waits = [2000, 5000, 15_000, 60_000], reportAfterMs = 15 * 60_000, permanentAttempts = 3, onStuck = () => {}, onGiveUp = () => {}, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
    this.waits = waits;
    this.reportAfterMs = reportAfterMs;
    this.permanentAttempts = permanentAttempts;
    this.onStuck = onStuck;
    this.onGiveUp = onGiveUp;
    this.sleep = sleep;
    this.tail = Promise.resolve();
  }

  push(label, job) {
    this.tail = this.tail.then(() => this.run(label, job));
    return this.tail;
  }

  async run(label, job) {
    const started = Date.now();
    let reported = false;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await job();
        return true;
      } catch (error) {
        console.error(`${label} failed (attempt ${attempt + 1}): ${error.message}`);
        if (PERMANENT.has(error.status) && attempt + 1 >= this.permanentAttempts) {
          await this.onGiveUp(label, error);
          return false;
        }
        if (!reported && Date.now() - started >= this.reportAfterMs) {
          reported = true;
          await this.onStuck(label, error);
        }
        await this.sleep(this.waits[Math.min(attempt, this.waits.length - 1)]);
      }
    }
  }
}
