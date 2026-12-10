// The Windows notification collector. It reads the owner's own toast history through the supported UserNotificationListener API,
// and forwards only what an explicit allowlist of app ids permits. The rules here run in the agent as well as in the reader script, so a
// mistake in one cannot let text through. No body from a messaging, banking, or mail app is ever forwarded, even if the owner lists it.
import { spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_POLL_S = 30;
/** The identity the agent's own toasts show under. Reading it back would turn every Cresset toast into a new event. */
export const OWN_APP_ID = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";
const SEEN_LIMIT = 500;

/**
 * App ids and display names that match any of these never have text forwarded, and cannot be put on the allowlist.
 * They cover messaging, mail, banking, payments, and calendar or phone mirroring apps. The match is on the lowercased id or name.
 */
export const NEVER_FORWARD = [
  /outlook|olk|olkmail|\bmail\b|windowscommunicationsapps|thunderbird|gmail|proton ?mail|spark|fastmail|yahoo/,
  /teams|msteams|slack|discord|telegram|whatsapp|signal|messenger|messaging|sms|imessage|\bmessages\b|viber|wechat|\bline\b|skype|zoom|element|matrix|threema|snapchat|instagram|facebook|twitter|\bx\b|mastodon|reddit/,
  /phone ?link|yourphone|crossdevice|your phone/,
  /bank|chase|wellsfargo|wells ?fargo|citi|capitalone|capital ?one|amex|americanexpress|discover|usaa|schwab|fidelity|vanguard|robinhood|coinbase|paypal|venmo|cash ?app|zelle|stripe|wise|revolut|mint|ynab|creditkarma|credit ?karma|1password|bitwarden|lastpass|authenticator|authy/,
];

export const neverForward = (idOrName) => NEVER_FORWARD.some((pattern) => pattern.test(String(idOrName).toLowerCase()));

/** Text that looks like a code, a secret, or an account number is dropped even from an app the owner allowed. */
const SENSITIVE_TEXT = /\b\d{6,}\b|\b(?:verification|security|one[- ]?time|login|sign[- ]?in|auth(?:entication)?)\s+code\b|\botp\b|\bpasscode\b|\bpassword\b|\bpin\b|\bcvv\b/i;
export const looksSensitive = (text) => SENSITIVE_TEXT.test(String(text));

/** Checks collectors.notifications. Entries that match the never-forward list are refused and counted, not silently kept. Returns null when the section is absent. */
export function parseNotificationsConfig(raw) {
  if (raw === undefined) return null;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("collectors.notifications must be an object");
  if (typeof raw.token_key !== "string" || raw.token_key === "") throw new Error("collectors.notifications.token_key is required");
  const poll = raw.poll_s ?? DEFAULT_POLL_S;
  if (!Number.isInteger(poll) || poll < 10 || poll > 3600) throw new Error("collectors.notifications.poll_s must be 10 to 3600");
  if (!Array.isArray(raw.apps)) throw new Error("collectors.notifications.apps must be a list");
  const unlisted = raw.unlisted ?? "drop";
  if (unlisted !== "drop") throw new Error("collectors.notifications.unlisted must be drop");
  const apps = [];
  let refused = 0;
  raw.apps.forEach((app, index) => {
    const at = `collectors.notifications.apps[${index}]`;
    if (app === null || typeof app !== "object" || Array.isArray(app)) throw new Error(`${at} must be an object`);
    if (typeof app.id !== "string" || app.id === "" || app.id.length > 300) throw new Error(`${at}.id is required`);
    const name = typeof app.name === "string" && app.name !== "" ? app.name.slice(0, 80) : app.id.slice(0, 80);
    if (app.forward_text !== undefined && typeof app.forward_text !== "boolean") throw new Error(`${at}.forward_text must be true or false`);
    const tier = app.tier ?? 5;
    if (!Number.isInteger(tier) || tier < 3 || tier > 5) throw new Error(`${at}.tier must be 3 to 5`);
    if (app.id === OWN_APP_ID || neverForward(app.id) || neverForward(name)) {
      refused += 1;
      return;
    }
    apps.push({ id: app.id, name, forward_text: app.forward_text === true, tier });
  });
  return { token_key: raw.token_key, poll_s: poll, apps, refused, unlisted };
}

/**
 * Decides what one notification becomes. Returns null (drop), or { event, key }.
 * The order is fixed: the agent's own toasts and never-forward apps drop first, then anything not on the allowlist drops,
 * then text is kept only when the owner turned forward_text on for that app and the text does not look sensitive.
 */
export function redactNotification(item, config, machine) {
  const appId = String(item.app ?? "");
  if (appId === OWN_APP_ID || neverForward(appId)) return null;
  const entry = config.apps.find((app) => app.id === appId);
  if (entry === undefined) return null;
  if (neverForward(entry.name)) return null;
  const rawTitle = String(item.title ?? "");
  const rawBody = String(item.body ?? "");
  const text = entry.forward_text && !looksSensitive(rawTitle) && !looksSensitive(rawBody);
  const clean = (value, max) =>
    value
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max);
  const created = item.time !== undefined && !Number.isNaN(Date.parse(item.time)) ? new Date(item.time).toISOString() : undefined;
  const title = text && clean(rawTitle, 90) !== "" ? clean(rawTitle, 90) : "notification";
  const event = {
    host: machine,
    component: entry.name.slice(0, 120),
    class: "toast",
    severity: entry.tier,
    title: `${entry.name}: ${title}`.slice(0, 120),
    description: text && clean(rawBody, 900) !== "" ? clean(rawBody, 900) : `A notification arrived from ${entry.name}. Its text is not forwarded.`,
    fingerprint: `toast|${machine}|${appId}|${item.id}`,
    kind: "notice",
    category: "local",
    origin: `Windows notification history: ${entry.name}`,
    interrupt: false,
    ...(created === undefined ? {} : { first_seen: created, last_seen: created }),
  };
  return { event, key: `toast:${machine}:${appId}:${item.id}:${item.time ?? ""}` };
}

/**
 * Runs the reader script under Windows PowerShell 5.1 (the only shell that loads the notification types) and resolves { status, items, ignored, error }.
 * It is not launched detached: a detached 5.1 has no console and prints nothing. `windowsHide` keeps the window closed.
 */
export function readNotifications(apps, { helperDir = dirname(fileURLToPath(import.meta.url)), env = process.env, launch = spawn, limitMs = 20_000 } = {}) {
  return new Promise((settle) => {
    const root = env.SystemRoot || "C:\\Windows";
    // Only the allowlisted ids cross into the script, and it sends text back only for the ones marked forward_text.
    const payload = Buffer.from(JSON.stringify(apps.map((app) => ({ id: app.id, text: app.forward_text }))), "utf8").toString("base64");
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
      finish({ status: "error", items: [], ignored: 0, error: "timeout" });
    }, limitMs);
    try {
      child = launch(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", join(helperDir, "notifications.ps1"), "-Apps64", payload], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch (error) {
      return finish({ status: "error", items: [], ignored: 0, error: error?.code ?? "spawn_failed" });
    }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out = (out + chunk).slice(0, 2_000_000);
    });
    child.on("error", (error) => finish({ status: "error", items: [], ignored: 0, error: error?.code ?? "spawn_failed" }));
    child.on("close", () => {
      try {
        const parsed = JSON.parse(out.trim().split("\n").at(-1) ?? "");
        finish({ status: String(parsed.status), items: Array.isArray(parsed.items) ? parsed.items : [], ignored: Number(parsed.ignored) || 0, error: null });
      } catch {
        finish({ status: "error", items: [], ignored: 0, error: "bad_output" });
      }
    });
  });
}

/**
 * Creates the collector. `read(apps)` is the reader script, `submit(event, key)` queues an event for the source this collector posts as.
 * The first pass only records what is already in the history, so old notifications are never replayed. `poll()` resolves { forwarded, ignored, access, error }.
 */
export function createNotifications({ config, machine, dir, read = readNotifications, submit, now = () => Date.now() }) {
  const seenPath = join(dir, "notifications-seen.json");
  let seen = null;
  try {
    seen = JSON.parse(readFileSync(seenPath, "utf8"));
    if (!Array.isArray(seen)) seen = null;
  } catch {
    seen = null;
  }
  let lastEventAt = null;
  return {
    get lastEventAt() {
      return lastEventAt;
    },
    /** Forgets what was seen, so the next pass only records the history. Called when the owner switches the collector on. */
    rearm() {
      seen = null;
      rmSync(seenPath, { force: true });
    },
    async poll() {
      if (config.apps.length === 0) return { forwarded: 0, ignored: 0, access: "unconfigured", error: null };
      const result = await read(config.apps);
      if (result.status !== "Allowed") return { forwarded: 0, ignored: 0, access: result.status, error: result.error ?? "no_access" };
      const first = seen === null;
      const known = new Set(seen ?? []);
      let forwarded = 0;
      for (const item of result.items) {
        const id = `${item.app}|${item.id}|${item.time}`;
        if (known.has(id)) continue;
        if (!first) {
          const mapped = redactNotification(item, config, machine);
          if (mapped !== null) {
            const queued = submit(mapped.event, mapped.key);
            if (queued.status !== "queued" && queued.status !== "coalesced" && queued.status !== "duplicate") return { forwarded, ignored: result.ignored, access: result.status, error: "spool_unavailable" };
            forwarded += 1;
            lastEventAt = new Date(now()).toISOString();
          }
        }
        known.add(id);
      }
      seen = [...known].slice(-SEEN_LIMIT);
      try {
        writeFileSync(seenPath, JSON.stringify(seen));
      } catch {
        // the next pass writes it again
      }
      return { forwarded, ignored: result.ignored, access: result.status, error: null };
    },
  };
}
