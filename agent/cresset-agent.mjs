#!/usr/bin/env node
// The Cresset local agent. It keeps one WebSocket open to the Worker, shows each toast the Worker sends (a Windows toast or a macOS notification),
// and reports a heartbeat so the console can show the machine's health. Beyond that it runs the loopback intake and its durable spool, the investigation
// runner, and the optional collectors, all from runtime.mjs. Everything it writes goes to its own config folder.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync } from "node:fs";
import { homedir, hostname, platform, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseCollectors } from "./collectors.mjs";
import { BACKOFF_MS } from "./constants.mjs";
import { DEFAULT_PORT } from "./intake.mjs";
import { parseInvestigations } from "./runner.mjs";

export { BACKOFF_MS };
export const VERSION = "1.1.0";
export const PING_MS = 30_000;
export const DEAD_MS = 100_000;
export const HEARTBEAT_MS = 300_000;
export const TOAST_LIMIT_MS = 8_000;
/** How long a Windows toast's helper stays alive to hear a click on it, in seconds. A click after that closes the toast and does nothing else. */
export const CLICK_WAIT_S = 1800;
/** The most click-waiting helpers kept at once; the oldest is stopped when a new toast needs the room. */
const MAX_WAITING = 2;
const STATUS_CHECK_MS = 10_000;
const STATUS_MIN_GAP_MS = 60_000;
const STABLE_MS = 60_000;
const LOG_LIMIT = 262_144;

/** The folder holding config.json, the off switch, and the log. */
export function configDir(env = process.env, os = platform(), home = homedir()) {
  if (env.CRESSET_AGENT_HOME) return env.CRESSET_AGENT_HOME;
  if (os === "win32") return join(env.APPDATA || join(home, "AppData", "Roaming"), "cresset-agent");
  if (os === "darwin") return join(home, "Library", "Application Support", "cresset-agent");
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "cresset-agent");
}

const MACHINE = /^[a-z0-9][a-z0-9-]{0,30}$/;

/** Reads and checks config.json. Throws an Error whose message names the problem and never quotes a value that could be a secret. */
export function loadConfig(dir = configDir()) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  } catch (error) {
    throw new Error(`config.json could not be read (${error?.code ?? "invalid json"})`);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("config.json must hold an object");
  const machine = String(raw.machine ?? hostname()).toLowerCase();
  if (!MACHINE.test(machine)) throw new Error("machine must be lowercase letters, digits, and hyphens");
  let url;
  try {
    url = new URL(String(raw.url ?? ""));
  } catch {
    throw new Error("url is not a valid address");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) throw new Error("url must use https");
  if (typeof raw.token_key !== "string" || raw.token_key === "") throw new Error("token_key is required");
  const command = raw.secret_command;
  if (command !== undefined && (!Array.isArray(command) || command.some((part) => typeof part !== "string"))) throw new Error("secret_command must be a list of strings");
  const intake = raw.intake ?? {};
  if (intake === null || typeof intake !== "object" || Array.isArray(intake)) throw new Error("intake must be an object");
  const port = intake.port ?? DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("intake.port must be a whole number from 1024 to 65535");
  if (intake.enabled !== undefined && typeof intake.enabled !== "boolean") throw new Error("intake.enabled must be true or false");
  return {
    url: url.toString(),
    machine,
    token_key: raw.token_key,
    secret_command: command ?? null,
    dir,
    intake: { enabled: intake.enabled ?? true, port },
    investigations: parseInvestigations(raw.investigations),
    collectors: parseCollectors(raw.collectors),
  };
}

function expand(text, home = homedir()) {
  return text === "~" || text.startsWith("~/") || text.startsWith("~\\") ? join(home, text.slice(1)) : text;
}

/** The token comes from the environment variable named by token_key, else from the secret command. It lives only in memory. */
export function resolveToken(config, env = process.env, runner = defaultRunner) {
  let value = env[config.token_key];
  if (!value) {
    if (config.secret_command === null) throw new Error(`no secret_command is configured and ${config.token_key} is not set`);
    const argv = config.secret_command.map((part) => expand(part.replaceAll("{key}", config.token_key)));
    const result = runner(argv, 20_000);
    if (result.error) throw new Error(`the secret command could not run (${result.error.code ?? result.error.name})`);
    if (result.status !== 0) throw new Error(`the secret command failed with exit code ${result.status}`);
    value = result.stdout;
  }
  value = String(value ?? "").trim();
  if (value === "" || /\s/.test(value)) throw new Error(`the secret store returned no usable token for ${config.token_key}`);
  return value;
}

function defaultRunner(argv, timeoutMs) {
  const [file, ...args] = argv;
  return spawnSync(file, args, { encoding: "utf8", timeout: timeoutMs, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
}

/** The program and arguments that show one notification, or undefined where the platform has no notifier. The text travels as base64 so no quoting can change it. */
export function notifyCommand(os, message, helperDir = dirname(fileURLToPath(import.meta.url)), env = process.env, waitS = 0) {
  const title = String(message.title ?? "").slice(0, 120);
  const body = String(message.body ?? "").slice(0, 600);
  const link = typeof message.link === "string" && /^https:\/\//.test(message.link) ? message.link : "";
  if (os === "win32") {
    const root = env.SystemRoot || "C:\\Windows";
    const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
    return {
      file: join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", join(helperDir, "toast.ps1"), "-Title64", b64(title), "-Body64", b64(body), "-Link64", b64(link), "-Level", String(message.level ?? "info"), ...(EVENT_ID.test(String(message.event ?? "")) ? ["-Tag", String(message.event), ...(waitS > 0 ? ["-WaitS", String(waitS)] : [])] : [])],
    };
  }
  if (os === "darwin") {
    return { file: "osascript", args: ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv) subtitle (item 3 of argv)", "-e", "end run", title, body, message.level === "critical" ? "Critical" : ""] };
  }
  return undefined;
}

const EVENT_ID = /^[a-f0-9-]{36}$/;

/** The program and arguments that close the toast shown for one event, or undefined where the platform cannot close a toast it showed. */
export function clearCommand(os, event, helperDir = dirname(fileURLToPath(import.meta.url)), env = process.env) {
  if (os !== "win32" || !EVENT_ID.test(String(event ?? ""))) return undefined;
  const root = env.SystemRoot || "C:\\Windows";
  return { file: join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", join(helperDir, "toast-clear.ps1"), "-Tag", String(event)] };
}

/** Closes the toast shown for an event, if it is still on screen or in the action center. Resolves { ok, detail }. Never rejects. */
export function clearToast(event, { os = platform(), launch = spawn, limitMs = TOAST_LIMIT_MS } = {}) {
  stopWaiting(event);
  const command = clearCommand(os, event);
  if (command === undefined) return Promise.resolve({ ok: false, detail: "clear_unsupported" });
  return new Promise((settle) => {
    let child;
    try {
      child = launch(command.file, command.args, { windowsHide: true, stdio: "ignore" });
    } catch {
      return settle({ ok: false, detail: "clear_failed" });
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // already gone
      }
      settle({ ok: false, detail: "clear_timeout" });
    }, limitMs);
    child.on("error", () => {
      clearTimeout(timer);
      settle({ ok: false, detail: "clear_failed" });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      settle(code === 0 ? { ok: true, detail: "" } : { ok: false, detail: "clear_failed" });
    });
  });
}

/** Reads how long the owner has been away from the keyboard from the idle probe's output: whole seconds on Windows, an ioreg listing on macOS. Anything else is unknown (null). */
export function parseIdle(os, text) {
  const out = String(text ?? "");
  if (os === "win32") {
    const seconds = Number.parseInt(out.trim(), 10);
    return Number.isInteger(seconds) && seconds >= 0 && seconds < 31_536_000 ? seconds : null;
  }
  if (os === "darwin") {
    const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(out);
    return match === null ? null : Math.floor(Number(match[1]) / 1e9);
  }
  return null;
}

/** Seconds since the last keyboard or mouse input, or null when this machine cannot tell. Never rejects. */
export function idleSeconds({ os = platform(), run = defaultRunner, helperDir = dirname(fileURLToPath(import.meta.url)), env = process.env } = {}) {
  try {
    if (os === "win32") {
      const root = env.SystemRoot || "C:\Windows";
      const result = run([join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", join(helperDir, "idle.ps1")], 5000);
      return result.status === 0 ? parseIdle(os, result.stdout) : null;
    }
    if (os === "darwin") {
      const result = run(["ioreg", "-c", "IOHIDSystem"], 5000);
      return result.status === 0 ? parseIdle(os, result.stdout) : null;
    }
  } catch {
    // an unreadable idle time is reported as unknown
  }
  return null;
}

/** The helpers still listening for a click, by event id. The map keeps the order they started in. */
const waiting = new Map();

function stopWaiting(event) {
  const child = waiting.get(event);
  if (child === undefined) return;
  waiting.delete(event);
  try {
    child.kill();
  } catch {
    // already gone
  }
}

/**
 * Shows one toast and resolves { ok, detail }. Never rejects. On Windows, with `onClick`, the helper stays alive after the toast shows and prints "clicked" if the owner clicks
 * the toast, and `onClick(event)` runs then. A helper that prints "shown" has shown the toast; one that only exits 0 has too.
 */
export function showToast(message, { os = platform(), launch = spawn, limitMs = TOAST_LIMIT_MS, onClick } = {}) {
  const tag = EVENT_ID.test(String(message.event ?? "")) ? String(message.event) : undefined;
  const listen = os === "win32" && typeof onClick === "function" && tag !== undefined;
  const command = notifyCommand(os, message, undefined, process.env, listen ? CLICK_WAIT_S : 0);
  if (command === undefined) return Promise.resolve({ ok: false, detail: "toast_unsupported" });
  return new Promise((settle) => {
    let done = false;
    let timer;
    const finish = (result) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        settle(result);
      }
    };
    let child;
    try {
      child = launch(command.file, command.args, { windowsHide: true, stdio: listen ? ["ignore", "pipe", "ignore"] : "ignore" });
    } catch {
      return finish({ ok: false, detail: "toast_failed" });
    }
    if (listen) {
      stopWaiting(tag);
      waiting.set(tag, child);
      while (waiting.size > MAX_WAITING) stopWaiting(waiting.keys().next().value);
      let buffer = "";
      child.stdout?.setEncoding?.("utf8");
      child.stdout?.on("data", (chunk) => {
        buffer += chunk;
        for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
          const line = buffer.slice(0, end).trim();
          buffer = buffer.slice(end + 1);
          if (line === "shown") finish({ ok: true, detail: "" });
          else if (line === "clicked") onClick(tag);
        }
      });
    }
    timer = setTimeout(() => {
      stopWaiting(tag ?? "");
      try {
        child.kill();
      } catch {
        // already gone
      }
      finish({ ok: false, detail: "toast_timeout" });
    }, limitMs);
    child.on("error", () => finish({ ok: false, detail: "toast_failed" }));
    child.on("exit", (code) => {
      if (listen && waiting.get(tag) === child) waiting.delete(tag);
      finish(code === 0 ? { ok: true, detail: "" } : { ok: false, detail: "toast_failed" });
    });
  });
}

export function osLabel(os = platform()) {
  return os === "win32" ? "windows" : os === "darwin" ? "macos" : os;
}

/** One log line, with the file kept under a size limit. The log never holds a token. */
export function makeLogger(dir, write = appendFileSync) {
  const path = join(dir, "agent.log");
  return (text) => {
    try {
      mkdirSync(dir, { recursive: true });
      if (existsSync(path) && statSync(path).size > LOG_LIMIT) renameSync(path, `${path}.1`);
      write(path, `${new Date().toISOString()} ${text}\n`);
    } catch {
      // logging must never stop the agent
    }
  };
}

export function offSwitch(dir) {
  return existsSync(join(dir, "off"));
}

/** While a file named `hold` exists the agent keeps accepting events into its spool but sends none of them to Cresset. */
export function holdSwitch(dir) {
  return existsSync(join(dir, "hold"));
}

/** While a file named `no-investigations` exists the agent claims no investigation, even with a handler configured. */
export function investigationsOff(dir) {
  return existsSync(join(dir, "no-investigations"));
}

/**
 * The connection loop. It resolves when `stop()` is called. Everything outside the loop (clock, WebSocket, timers, token, toast) is a dependency
 * so the tests can drive it without a network.
 */
export function createAgent(config, deps = {}) {
  const d = {
    WebSocketImpl: globalThis.WebSocket,
    token: () => resolveToken(config),
    toast: (message, onClick) => showToast(message, { onClick }),
    clearToast: (event) => clearToast(event),
    idle: () => idleSeconds(),
    log: makeLogger(config.dir),
    off: () => offSwitch(config.dir),
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    now: () => Date.now(),
    random: Math.random,
    os: osLabel(),
    status: () => undefined,
    collector: () => ({ ok: false, reason: "unsupported" }),
    ...deps,
  };
  const wsUrl = new URL("/v1/agent/ws", config.url);
  wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
  const started = d.now();
  let socket = null;
  let stopped = false;
  let failures = 0;
  let token = null;
  let timers = [];
  let opened = 0;
  let wake = null;

  const clearAll = () => {
    for (const timer of timers) d.clearTimeout(timer);
    timers = [];
  };
  const every = (fn, ms) => {
    const tick = () => {
      if (stopped) return;
      fn();
      timers.push(d.setTimeout(tick, ms));
    };
    timers.push(d.setTimeout(tick, ms));
  };
  const send = (value) => {
    try {
      socket?.send(typeof value === "string" ? value : JSON.stringify(value));
    } catch {
      // a dead socket is noticed by the missing pong
    }
  };

  async function onMessage(raw) {
    if (typeof raw !== "string") return;
    if (raw === "pong") {
      lastHeard = d.now();
      return;
    }
    lastHeard = d.now();
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message !== null && typeof message === "object" && message.t === "collector" && typeof message.name === "string" && typeof message.on === "boolean") {
      const result = d.collector(message.name, message.on);
      d.log(`console switched collector ${message.name} ${message.on ? "on" : "off"}: ${result.ok ? "applied" : result.reason}`);
      return sendHeartbeat(true);
    }
    if (message !== null && typeof message === "object" && message.t === "presence" && typeof message.id === "string") {
      // The Hub asks before it decides whether the phone needs to buzz; an off agent says it does not know, so the phone stays the default.
      return send({ t: "presence", id: message.id, idle_s: d.off() ? null : d.idle() });
    }
    if (message !== null && typeof message === "object" && message.t === "toast_clear" && typeof message.event === "string") {
      if (d.off()) return;
      const result = await d.clearToast(message.event);
      d.log(`closed the toast for an event handled elsewhere: ${result.ok ? "done" : result.detail}`);
      return;
    }
    if (message === null || typeof message !== "object" || message.t !== "toast" || typeof message.id !== "string") return;
    if (d.off()) return send({ t: "ack", id: message.id, ok: false, detail: "agent_off" });
    const result = await d.toast(message, (event) => {
      if (!d.off()) send({ t: "toast_click", event });
    });
    send({ t: "ack", id: message.id, ok: result.ok, detail: result.detail });
    d.log(`toast ${message.level ?? "info"} ${result.ok ? "shown" : result.detail}`);
  }
  let lastHeard = 0;
  let lastSig = "";
  let lastHbAt = 0;
  // The age of the oldest queued event grows every second, so only its size band counts as a change.
  const sigOf = (status) => JSON.stringify(status ?? null, (key, value) => (key === "oldest_s" && typeof value === "number" ? (value < 60 ? 0 : value < 600 ? 1 : value < 3600 ? 2 : 3) : value));

  /** A heartbeat with the spool, intake, handler, and collector status. `force` asks the Hub to save it at once instead of waiting for its write interval. */
  function sendHeartbeat(force = false) {
    const status = d.status();
    lastSig = sigOf(status);
    lastHbAt = d.now();
    send({ t: "hb", os: d.os, version: VERSION, uptime_s: Math.floor((d.now() - started) / 1000), ...(status === undefined ? {} : { status }), ...(force ? { force: true } : {}) });
  }

  /** One connection. Resolves when it closes, with whether it was healthy for long enough to reset the backoff. */
  function connect() {
    return new Promise((resolveConnection) => {
      let ws;
      try {
        ws = new d.WebSocketImpl(wsUrl.toString(), { headers: { Authorization: `Bearer ${token}` } });
      } catch {
        return resolveConnection({ stable: false, auth: false });
      }
      socket = ws;
      let auth = false;
      ws.addEventListener("open", () => {
        opened = d.now();
        lastHeard = opened;
        const status = d.status();
        lastSig = sigOf(status);
        lastHbAt = opened;
        send({ t: "hello", os: d.os, version: VERSION, toast: d.os === "windows" || d.os === "macos", ...(status === undefined ? {} : { status }) });
        every(() => {
          if (d.off()) return ws.close(1000, "off");
          if (d.now() - lastHeard > DEAD_MS) return ws.close(4000, "no pong");
          send("ping");
        }, PING_MS);
        every(() => sendHeartbeat(), HEARTBEAT_MS);
        // A change in the spool or a collector reaches the console within about a minute, not at the next five-minute heartbeat.
        every(() => {
          if (sigOf(d.status()) !== lastSig && d.now() - lastHbAt >= STATUS_MIN_GAP_MS) sendHeartbeat();
        }, STATUS_CHECK_MS);
      });
      ws.addEventListener("message", (event) => void onMessage(event.data));
      ws.addEventListener("error", () => {
        auth = opened === 0;
      });
      ws.addEventListener("close", () => {
        clearAll();
        const stable = opened > 0 && d.now() - opened >= STABLE_MS;
        socket = null;
        resolveConnection({ stable, auth: auth && opened === 0 });
      });
    });
  }

  const sleep = (ms) =>
    new Promise((resolveSleep) => {
      wake = resolveSleep;
      const timer = d.setTimeout(resolveSleep, ms);
      timers.push(timer);
    });

  async function run() {
    d.log(`agent ${VERSION} starting for machine ${config.machine}`);
    while (!stopped) {
      if (d.off()) {
        await sleep(PING_MS);
        continue;
      }
      try {
        token = token ?? d.token();
      } catch (error) {
        d.log(`no token: ${error.message}`);
        failures += 1;
        await sleep(backoff(failures));
        continue;
      }
      opened = 0;
      const outcome = await connect();
      if (stopped) break;
      if (outcome.auth) token = null;
      failures = outcome.stable ? 0 : failures + 1;
      d.log(`connection closed; retry in ${Math.round(backoff(failures) / 1000)}s`);
      await sleep(backoff(failures));
    }
  }

  function backoff(count) {
    const base = BACKOFF_MS[Math.min(Math.max(count, 1), BACKOFF_MS.length) - 1];
    return Math.round(base * (0.75 + d.random() * 0.5));
  }

  return {
    run,
    stop() {
      stopped = true;
      clearAll();
      wake?.();
      try {
        socket?.close(1000, "stop");
      } catch {
        // already closed
      }
    },
  };
}

/** The commands that do one thing and exit. Each returns the exit code. */
async function command(argv, config, out, err) {
  const [name, ...rest] = argv;
  if (name === "spool") {
    const { createSpool } = await import("./spool.mjs");
    const spool = createSpool(join(config.dir, "spool"));
    if (rest[0] === "retry-dead") {
      out(`${spool.retryDead()} quarantined events were queued again.\n`);
      return 0;
    }
    const stats = spool.stats();
    out(`spool: ${stats.depth} waiting, ${stats.dead} quarantined${stats.oldest_s === null ? "" : `, oldest ${stats.oldest_s} seconds`}\n`);
    return 0;
  }
  if (name === "post") {
    // Sends one event from standard input to the loopback intake of the agent running on this machine, with the local secret.
    const { loadSecret } = await import("./intake.mjs");
    const loaded = loadSecret(config.dir);
    if (loaded.secret === undefined) {
      err(`cresset-agent: the intake secret is unusable (${loaded.problem})\n`);
      return 3;
    }
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    try {
      const response = await fetch(`http://127.0.0.1:${config.intake.port}/v1/events`, { method: "POST", headers: { Authorization: `Bearer ${loaded.secret}`, "Content-Type": "application/json" }, body: Buffer.concat(chunks), signal: AbortSignal.timeout(10_000) });
      out(`${response.status} ${await response.text()}\n`);
      return response.status === 202 ? 0 : 1;
    } catch {
      err("cresset-agent: the agent is not listening on the loopback port\n");
      return 1;
    }
  }
  if (name === "collect") {
    const which = rest[0];
    if (!["eventlog", "notifications"].includes(which ?? "") || !rest.includes("--dry-run")) {
      err("usage: cresset-agent collect <eventlog|notifications> --dry-run\n");
      return 2;
    }
    if (platform() !== "win32") {
      err("cresset-agent: collectors run on Windows only\n");
      return 2;
    }
    const section = config.collectors[which];
    if (section === null) {
      err(`cresset-agent: collectors.${which} is not configured\n`);
      return 2;
    }
    // A dry run reads and filters but queues and sends nothing. It prints counts, never notification text.
    if (which === "notifications") {
      const { readNotifications } = await import("./notifications.mjs");
      const result = await readNotifications(section.apps);
      const byApp = {};
      for (const item of result.items) byApp[item.app] = (byApp[item.app] ?? 0) + 1;
      out(`access: ${result.status}; listed apps matched: ${result.items.length}; other notifications ignored: ${result.ignored}; refused allowlist entries: ${section.refused}\n`);
      for (const [app, count] of Object.entries(byApp)) out(`  ${app}: ${count}\n`);
      return result.status === "Allowed" ? 0 : 1;
    }
    const { createEventLog } = await import("./eventlog.mjs");
    const found = [];
    const probe = createEventLog({ config: { ...section, backfill_minutes: section.backfill_minutes || 60 }, machine: config.machine, dir: mkdtempSync(join(tmpdir(), "cresset-dry-")), submit: (event) => (found.push(event), { status: "queued" }) });
    const result = await probe.poll();
    out(`event log dry run: ${found.length} matching events in the last ${section.backfill_minutes || 60} minutes${result.error ? ` (stopped: ${result.error})` : ""}\n`);
    for (const event of found) out(`  tier ${event.severity} ${event.title}\n`);
    return result.error ? 1 : 0;
  }
  return undefined;
}

/** `--check` reads the config and the token and exits 0 without connecting, which is how the installer verifies a setup. */
export async function main(argv = process.argv.slice(2)) {
  const dir = configDir();
  let config;
  try {
    config = loadConfig(dir);
  } catch (error) {
    makeLogger(dir)(`config error: ${error.message}`);
    process.stderr.write(`cresset-agent: ${error.message}\n`);
    return 2;
  }
  if (argv.includes("--check")) {
    try {
      resolveToken(config);
    } catch (error) {
      process.stderr.write(`cresset-agent: ${error.message}\n`);
      return 3;
    }
    const { loadSecret } = await import("./intake.mjs");
    const secret = config.intake.enabled ? loadSecret(dir) : { problem: "disabled" };
    const handler = config.investigations.handler === null ? "no handler" : "handler configured";
    process.stdout.write(`cresset-agent ${VERSION}: config and token are usable for machine ${config.machine}; intake ${secret.secret ? `ready on 127.0.0.1:${config.intake.port}` : `off (${secret.problem})`}; investigations: ${handler}\n`);
    return 0;
  }
  const done = await command(argv, config, (text) => process.stdout.write(text), (text) => process.stderr.write(text));
  if (done !== undefined) return done;
  const { runAgent } = await import("./runtime.mjs");
  await runAgent(config);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => process.exit(code));
}
