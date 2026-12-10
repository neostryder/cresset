// Runs the optional collectors. Both are off until the owner has configured them in config.json AND switched them on, either with
// `install.ps1 -Action Collector` on the machine or with the toggle in the Cresset console. The on/off state lives in collectors.json in the config folder.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createEventLog, parseEventLogConfig } from "./eventlog.mjs";
import { createNotifications, parseNotificationsConfig } from "./notifications.mjs";

export const COLLECTOR_NAMES = ["eventlog", "notifications"];

/** Checks the `collectors` section of config.json. Returns { eventlog, notifications }, each null when absent. */
export function parseCollectors(raw) {
  if (raw === undefined) return { eventlog: null, notifications: null };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("collectors must be an object");
  for (const name of Object.keys(raw)) if (!COLLECTOR_NAMES.includes(name)) throw new Error(`collectors.${name} is not a known collector`);
  return { eventlog: parseEventLogConfig(raw.eventlog), notifications: parseNotificationsConfig(raw.notifications) };
}

export function readSwitches(dir) {
  try {
    const raw = JSON.parse(readFileSync(join(dir, "collectors.json"), "utf8"));
    return Object.fromEntries(COLLECTOR_NAMES.map((name) => [name, raw?.[name] === true]));
  } catch {
    return Object.fromEntries(COLLECTOR_NAMES.map((name) => [name, false]));
  }
}

/**
 * `submit(identity, event, key)` queues for the spool. `tokenCheck(identity)` throws when that source has no usable token.
 * `read` and `run` replace the Windows readers in the tests. Timers are injectable.
 */
export function createCollectors({ collectors, dir, machine, os, submit, tokenCheck, log = () => {}, run, read, now = () => Date.now(), timers = { setTimeout, clearTimeout }, random = Math.random }) {
  const switches = readSwitches(dir);
  const instances = {};
  const handles = {};
  const problems = {};
  const running = {};
  let stopped = false;

  const make = (name) => {
    if (instances[name] !== undefined) return instances[name];
    const config = collectors[name];
    const send = (event, key) => submit(name, event, key);
    instances[name] =
      name === "eventlog"
        ? createEventLog({ config, machine, dir, submit: send, log, now, ...(run === undefined ? {} : { run }) })
        : createNotifications({ config, machine, dir, submit: send, now, ...(read === undefined ? {} : { read }) });
    return instances[name];
  };

  const supported = () => os === "win32";
  const configured = (name) => collectors[name] !== null && (name === "eventlog" ? collectors[name].rules.length > 0 : collectors[name].apps.length > 0);

  function state(name) {
    const base = { last_event_at: instances[name]?.lastEventAt ?? null };
    if (!supported()) return { state: "unsupported", detail: "windows_only", ...base };
    if (!configured(name)) return { state: "unconfigured", detail: name === "notifications" && collectors[name]?.refused > 0 ? "entries_refused" : "", ...base };
    try {
      tokenCheck(name);
    } catch {
      return { state: "no_token", detail: "", ...base };
    }
    if (!switches[name]) return { state: "off", detail: "", ...base };
    if (problems[name] !== undefined) return { state: "error", detail: problems[name], ...base };
    return { state: "on", detail: "", ...base };
  }

  async function pass(name) {
    handles[name] = undefined;
    if (stopped || !switches[name]) return;
    running[name] = true;
    try {
      const result = await make(name).poll();
      if (result.error) problems[name] = String(result.access && result.access !== "Allowed" ? `access_${result.access}` : result.error).slice(0, 60);
      else delete problems[name];
    } catch (error) {
      problems[name] = String(error?.code ?? "poll_failed").slice(0, 60);
    }
    running[name] = false;
    if (problems[name] !== undefined) log(`collector ${name}: ${problems[name]}`);
    if (!stopped && switches[name]) handles[name] = timers.setTimeout(() => void pass(name), Math.round(collectors[name].poll_s * 1000 * (0.9 + random() * 0.2)));
  }

  const begin = (name) => {
    if (handles[name] !== undefined || running[name] || !supported() || !configured(name)) return;
    handles[name] = timers.setTimeout(() => void pass(name), 1_000);
  };
  const halt = (name) => {
    if (handles[name] !== undefined) timers.clearTimeout(handles[name]);
    handles[name] = undefined;
  };

  return {
    status() {
      return Object.fromEntries(COLLECTOR_NAMES.map((name) => [name, state(name)]));
    },
    /** The owner's switch. Returns { ok, reason }. A collector that is not configured on this machine cannot be switched on from anywhere. */
    set(name, on) {
      if (!COLLECTOR_NAMES.includes(name)) return { ok: false, reason: "unknown" };
      if (on && (!supported() || !configured(name))) return { ok: false, reason: supported() ? "unconfigured" : "unsupported" };
      if (on) {
        try {
          tokenCheck(name);
        } catch {
          return { ok: false, reason: "no_token" };
        }
      }
      if (switches[name] === on) return { ok: true, reason: "unchanged" };
      switches[name] = on;
      try {
        writeFileSync(join(dir, "collectors.json"), JSON.stringify(switches));
      } catch {
        switches[name] = !on;
        return { ok: false, reason: "not_saved" };
      }
      if (on) {
        make(name).rearm();
        delete problems[name];
        begin(name);
      } else {
        halt(name);
        delete problems[name];
      }
      log(`collector ${name} switched ${on ? "on" : "off"}`);
      return { ok: true, reason: "changed" };
    },
    start() {
      for (const name of COLLECTOR_NAMES) if (switches[name]) begin(name);
    },
    stop() {
      stopped = true;
      for (const name of COLLECTOR_NAMES) halt(name);
    },
    /** One pass on demand, whether or not the collector is on. Used by the dry-run command and the tests. */
    pollNow: (name) => make(name).poll(),
  };
}
