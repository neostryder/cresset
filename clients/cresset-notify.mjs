#!/usr/bin/env node
// Cresset client kit, Node edition: one file, no dependencies (Node 22 or newer).
// Same command line, config file, and spool format as cresset_notify.py.
import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const VERSION = "1.0.0";
export const MODES = ["direct", "both", "cresset"];
const SEVERITIES = { critical: 1, error: 2, warning: 3, info: 4, transactional: 5 };
const SEVERITY_NAMES = Object.fromEntries(Object.entries(SEVERITIES).map(([name, number]) => [number, name]));
const USER_AGENT = `cresset-client-kit/${VERSION}`;
const LOCK_STALE_MS = 120_000;

export class NetworkError extends Error {}
export class Rejected extends Error {
  constructor(status, detail) {
    super(`rejected with HTTP ${status}`);
    this.status = status;
    this.detail = detail;
  }
}

class Usage extends Error {}

const nowIso = () => new Date().toISOString();
const expand = (path) => (typeof path === "string" && (path === "~" || path.startsWith("~/") || path.startsWith("~\\")) ? join(homedir(), path.slice(1)) : path);
export const homeDir = () => process.env.CRESSET_HOME || join(homedir(), ".cresset");
export const configPath = () => process.env.CRESSET_CONFIG || join(homeDir(), "cresset.json");

export function loadConfig(path = configPath(), { optional = false } = {}) {
  let text;
  try {
    text = readFileSync(path, "utf8").replace(/^﻿/, "");
  } catch (error) {
    if (optional && error.code === "ENOENT") return { _path: path };
    throw new Usage("The notification config could not be read.");
  }
  let cfg;
  try {
    cfg = JSON.parse(text);
  } catch {
    throw new Usage("The notification config is not valid JSON.");
  }
  if (cfg === null || typeof cfg !== "object" || Array.isArray(cfg)) throw new Usage("The notification config must hold a JSON object.");
  return { ...cfg, _path: path };
}

export function senderConfig(cfg, name) {
  const senders = cfg.senders ?? {};
  const hasEntry = Object.hasOwn(senders, name);
  const entry = hasEntry ? (senders[name] ?? {}) : {};
  const merged = { ...Object.fromEntries(Object.entries(cfg).filter(([key]) => key !== "senders" && key !== "_path")), ...entry, name };
  merged.mode = entry.mode || cfg.default_mode || (merged.url && merged.token_key ? "cresset" : "direct");
  if (!MODES.includes(merged.mode)) throw new Usage(`The mode for ${name} is invalid.`);
  if (cfg.remote_config === false) merged.remote_config = false;
  merged._hasEntry = hasEntry;
  merged._config = resolve(cfg._path ?? configPath());
  merged._dir = dirname(merged._config);
  return merged;
}

const spoolDir = (sender) => expand(sender.spool_dir) || join(sender._dir, "spool");
const compareLogPath = (sender) => expand(sender.compare_log) || join(sender._dir, "compare.log");

export function severityNumber(value) {
  if (value === undefined || value === null) return undefined;
  let number;
  if (typeof value === "number" && Number.isInteger(value)) number = value;
  else if (typeof value === "string" && /^\d+$/.test(value.trim())) number = Number(value);
  else if (typeof value === "string" && value.trim().toLowerCase() in SEVERITIES) number = SEVERITIES[value.trim().toLowerCase()];
  else throw new Usage(`severity must be 1 to 5 or one of: ${Object.keys(SEVERITIES).join(", ")}`);
  if (number < 1 || number > 5) throw new Usage("severity must be 1 to 5");
  return number;
}

function clip(text, limit) {
  let out = text === undefined || text === null ? "" : String(text);
  out = [...out].filter((ch) => ch === "\n" || ch === "\t" || (ch.codePointAt(0) >= 32 && ch.codePointAt(0) !== 127)).join("");
  return out.length <= limit ? out : `${out.slice(0, limit - 3)}...`;
}

const present = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== null));

/** Fill defaults, clamp lengths, and return the REST payload for POST /v1/events. */
export function buildEvent(fields, sender) {
  const base = { ...(sender.defaults ?? {}), ...present(fields) };
  const title = clip(base.title, 120).trim();
  if (!title) throw new Usage("an event needs a title");
  const event = {
    host: clip(base.host || hostname(), 120),
    component: clip(base.component || sender.name, 120),
    class: clip(base.class || "notice", 120),
    severity: severityNumber(base.severity ?? base.tier) ?? 4,
    title,
    description: clip(base.description || title, 1000),
  };
  for (const key of ["kind", "scope", "category", "project", "repo", "next_step", "link", "fingerprint", "thread_key"]) {
    if (base[key] !== undefined && base[key] !== null && base[key] !== "") event[key] = clip(base[key], key === "link" ? 500 : 256);
  }
  if (base.body) event.body = clip(base.body, 8000);
  if (base.interrupt !== undefined && base.interrupt !== null) event.interrupt = Boolean(base.interrupt);
  if (base.count) event.count = Number(base.count);
  // A recovery: this event ends earlier open events of the same sender, so Cresset resolves them instead of opening a new warning.
  for (const key of ["recovers", "recovers_class"]) {
    const list = [base[key]].flat().filter((item) => item !== undefined && item !== null && item !== "").map((item) => clip(item, 256));
    if (list.length) event[key] = list.slice(0, 10);
  }
  return event;
}

/** The key that de-duplicates spooled events: the caller's fingerprint, else a hash of the content. */
export function eventKey(event, senderName) {
  if (event.fingerprint) return `fp:${event.fingerprint}`;
  const text = ["host", "component", "class", "title", "description"].map((key) => String(event[key] ?? "")).join("\x1f");
  return `id:${createHash("sha256").update(`${senderName}\x1f${text}`).digest("hex").slice(0, 32)}`;
}

function runCommand(argv, timeoutSeconds, input, env) {
  const [program, ...rest] = argv;
  return spawnSync(program, rest, { input, encoding: "utf8", timeout: timeoutSeconds * 1000, windowsHide: true, env });
}

function tokenSource(sender) {
  const key = sender.token_key;
  if (!key) throw new NetworkError("no token_key is configured");
  const value = process.env[key];
  if (value) return { key, value };
  const command = sender.secret_command;
  if (!Array.isArray(command) || command.length === 0) throw new NetworkError(`no secret_command is configured and ${key} is not set`);
  return { key, argv: command.map((part) => expand(part.replaceAll("{key}", key))) };
}

function usableToken(key, value) {
  const token = (value ?? "").trim();
  if (!token || /\s/.test(token)) throw new NetworkError(`the secret store returned no usable token for ${key}`);
  return token;
}

/** Read the token at send time from the environment variable named by the key, else the secret command. Never stored or logged. */
export function getToken(sender, runner = runCommand) {
  const { key, value, argv } = tokenSource(sender);
  if (argv) {
    const result = runner(argv, Number(sender.secret_timeout_seconds ?? 20));
    if (result.error) throw new NetworkError(`the secret command could not run: ${result.error.code ?? result.error.name}`);
    if (result.status !== 0) throw new NetworkError(`the secret command failed with exit code ${result.status}`);
    return usableToken(key, result.stdout);
  }
  return usableToken(key, value);
}

const jsonOrEmpty = (text) => {
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const validRemote = (entry) => MODES.includes(entry?.mode) && typeof entry.known === "boolean";
const remoteSeconds = (value, fallback) => (Number.isFinite(value) && value >= 0 ? value : fallback);

function readRemoteCache(path) {
  try {
    return jsonOrEmpty(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

function lockFile(path) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = openSync(path, "wx");
      writeSync(handle, String(process.pid));
      closeSync(handle);
      return () => rmSync(path, { force: true });
    } catch (error) {
      if (error?.code !== "EEXIST") return undefined;
      try {
        if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) {
          rmSync(path, { force: true });
          continue;
        }
      } catch {}
      return undefined;
    }
  }
  return undefined;
}

async function saveRemoteEntry(path, name, entry, deadline) {
  const lock = `${path}.lock`;
  let release = lockFile(lock);
  while (!release && existsSync(lock) && performance.now() + 5 < deadline) {
    await delay(5);
    release = lockFile(lock);
  }
  if (!release) return;
  const temporary = `${path}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ ...readRemoteCache(path), [name]: entry }));
    renameSync(temporary, path);
  } finally {
    try {
      rmSync(temporary, { force: true });
    } finally {
      release();
    }
  }
}

async function resolveMode(sender, token, refresh = false) {
  const result = (remote, entry) => {
    const useRemote = entry && (entry.known || sender._hasEntry === false);
    return { mode: useRemote ? entry.mode : sender.mode, modeSource: useRemote ? "remote" : "local", remote, token };
  };
  if (sender.remote_config === false || process.env.CRESSET_REMOTE_CONFIG === "0") return result("off");
  if (!sender.url || (!token && !sender.token_key)) return result("none");

  let cached;
  let release;
  try {
    const ttl = remoteSeconds(sender.remote_ttl_seconds, 600) * 1000;
    const path = join(sender._dir, "remote-config.json");
    const attempt = join(sender._dir, `.remote-config-${createHash("sha256").update(sender.name).digest("hex")}`);
    const readCached = () => {
      const cache = readRemoteCache(path);
      const entry = Object.hasOwn(cache, sender.name) ? cache[sender.name] : undefined;
      return validRemote(entry) && typeof entry.fetched_at === "string" && Number.isFinite(Date.parse(entry.fetched_at)) ? entry : undefined;
    };
    const fresh = () => !refresh && cached && Date.now() - Date.parse(cached.fetched_at) < ttl;
    cached = readCached();
    if (fresh()) return result("cached", cached);
    const deadline = performance.now() + Math.min(remoteSeconds(sender.remote_timeout_seconds, 1.5) * 1000, 2_147_483_647);
    const lock = `${attempt}.lock`;
    try {
      mkdirSync(sender._dir, { recursive: true });
    } catch {}
    release = lockFile(lock);
    while (!release && existsSync(lock) && performance.now() + 5 < deadline) {
      await delay(5);
      release = lockFile(lock);
    }
    cached = readCached();
    if (fresh()) return result("cached", cached);
    if (!release && existsSync(lock)) return result("failed", cached);
    // Failed lookups get their own cooldown so the last good answer keeps its timestamp.
    if (!refresh && existsSync(attempt) && Date.now() - statSync(attempt).mtimeMs < ttl) return result("failed", cached);

    try {
      const remaining = () => {
        const ms = Math.floor(deadline - performance.now());
        if (ms <= 0) throw new NetworkError("sender config lookup timed out");
        return ms;
      };
      if (!token) {
        const { key, value, argv } = tokenSource(sender);
        const raw = argv ? await new Promise((resolve, reject) => {
          const timeout = Math.max(1, Math.min(remaining(), Number(sender.secret_timeout_seconds ?? 20) * 1000));
          execFile(argv[0], argv.slice(1), { encoding: "utf8", timeout, killSignal: "SIGKILL", windowsHide: true },
            (error, stdout) => error ? reject(error) : resolve(stdout));
        }) : value;
        token = usableToken(key, raw);
      }
      const url = new URL(`${sender.url.replace(/\/+$/, "")}/v1/sender-config`);
      url.searchParams.set("sender", sender.name);
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, "User-Agent": USER_AGENT },
        redirect: "error",
        signal: AbortSignal.timeout(remaining()),
      });
      if (response.status !== 200) {
        response.body?.cancel().catch(() => {});
        throw new NetworkError("sender config request failed");
      }
      const answer = await response.json();
      if (!validRemote(answer)) throw new NetworkError("invalid sender config");
      const entry = { mode: answer.mode, known: answer.known, fetched_at: nowIso() };
      try {
        await saveRemoteEntry(path, sender.name, entry, deadline);
        rmSync(attempt, { force: true });
      } catch {}
      return result("fetched", entry);
    } catch {
      writeFileSync(attempt, "");
      return result("failed", cached);
    }
  } catch {
    return result("failed", cached);
  } finally {
    try {
      release?.();
    } catch {}
  }
}

/** POST JSON. Returns { status, body }. Throws NetworkError for anything worth retrying and Rejected for a refused payload. */
export async function httpPost(baseUrl, path, token, payload, timeoutSeconds) {
  let response;
  let text;
  try {
    response = await fetch(new URL(path, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`), {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": USER_AGENT },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
    text = await response.text();
  } catch (error) {
    throw new NetworkError(`could not reach the notification relay (${error?.name ?? "error"})`);
  }
  const parsed = jsonOrEmpty(text);
  const body = JSON.stringify(parsed).includes(JSON.stringify(token).slice(1, -1)) ? {} : parsed;
  if ([400, 404, 409, 413, 422].includes(response.status)) throw new Rejected(response.status, body);
  if (response.status >= 300) throw new NetworkError(`The notification relay answered HTTP ${response.status}`);
  return { status: response.status, body };
}

/** PUT raw bytes. Returns { status, body }. Throws NetworkError for anything worth retrying and Rejected for a refused file. */
export async function httpPutFile(baseUrl, path, token, data, timeoutSeconds) {
  let response;
  let text;
  try {
    response = await fetch(new URL(path, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`), {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream", "User-Agent": USER_AGENT },
      body: data,
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
    text = await response.text();
  } catch (error) {
    throw new NetworkError(`could not reach the notification relay (${error?.name ?? "error"})`);
  }
  const parsed = jsonOrEmpty(text);
  const body = JSON.stringify(parsed).includes(JSON.stringify(token).slice(1, -1)) ? {} : parsed;
  if ([400, 404, 409, 413, 415, 422, 429].includes(response.status)) throw new Rejected(response.status, body);
  if (response.status >= 300) throw new NetworkError(`The notification relay answered HTTP ${response.status}`);
  return { status: response.status, body };
}

/** Hands a local file (a PDF or an image, up to 5 MiB) to Cresset and returns its public link: { url, bytes, expires_at, ... }. */
export async function uploadFile(sender, path, { transport = httpPutFile, token } = {}) {
  const name = basename(path).replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[._-]+/, "") || "file";
  const data = readFileSync(path);
  const { body } = await transport(sender.url, `/v1/files/${name}`, token ?? getToken(sender), data, Number(sender.upload_timeout_seconds ?? 60));
  if (typeof body?.url !== "string") throw new NetworkError("The notification relay returned no link for the file");
  return body;
}

export class Spool {
  constructor(directory) {
    this.dir = directory;
    this.rejected = join(directory, "rejected");
  }

  ensure() {
    mkdirSync(this.rejected, { recursive: true });
  }

  entries() {
    let names;
    try {
      names = readdirSync(this.dir).filter((name) => name.endsWith(".json")).sort();
    } catch {
      return [];
    }
    const out = [];
    for (const name of names) {
      const path = join(this.dir, name);
      try {
        out.push([path, JSON.parse(readFileSync(path, "utf8"))]);
      } catch {
        this.reject(path, { error: "unreadable spool file" });
      }
    }
    return out;
  }

  add(kind, senderName, key, payload, fallbackDelivered) {
    this.ensure();
    for (const [path, entry] of this.entries()) {
      if (entry.key === key && entry.sender === senderName && entry.kind === kind) {
        if (kind === "event") {
          entry.payload.count = Number(entry.payload.count ?? 1) + Number(payload.count ?? 1);
          entry.fallback_delivered = Boolean(entry.fallback_delivered) || fallbackDelivered;
          this.write(path, entry);
        }
        return path;
      }
    }
    const path = join(this.dir, this.name());
    this.write(path, { v: 1, kind, sender: senderName, key, created: nowIso(), attempts: 0, fallback_delivered: fallbackDelivered, payload });
    return path;
  }

  name() {
    return `${process.hrtime.bigint().toString().padStart(20, "0")}-${randomUUID().slice(0, 8)}.json`;
  }

  write(path, entry) {
    writeFileSync(`${path}.tmp`, JSON.stringify(entry));
    renameSync(`${path}.tmp`, path);
  }

  reject(path, detail) {
    this.ensure();
    const target = join(this.rejected, basename(path));
    writeFileSync(`${target}.why`, JSON.stringify(detail));
    try {
      renameSync(path, target);
    } catch {}
  }

  park(kind, senderName, key, payload, detail) {
    this.ensure();
    const target = join(this.rejected, this.name());
    this.write(target, { v: 1, kind, sender: senderName, key, created: nowIso(), payload });
    writeFileSync(`${target}.why`, JSON.stringify(detail));
  }

  complete(path) {
    rmSync(path);
  }

  bump(path, entry) {
    entry.attempts = Number(entry.attempts ?? 0) + 1;
    this.write(path, entry);
  }

  count() {
    const rejected = existsSync(this.rejected) ? readdirSync(this.rejected).filter((name) => name.endsWith(".json")).length : 0;
    return [this.entries().length, rejected];
  }

  /** Take the drain lock without waiting. Returns a release function, or undefined when another run holds it. */
  lock() {
    this.ensure();
    return lockFile(join(this.dir, ".drain.lock"));
  }
}

const endpointFor = (kind) => (kind === "event" ? "/v1/events" : "/v1/decisions");

export async function drainSpool(sender, transport = httpPost, token) {
  const resolved = await resolveMode(sender, token);
  if (resolved.mode === "direct") {
    return { sent: 0, rejected: 0, remaining: new Spool(spoolDir(sender)).entries().length, blocked: false };
  }
  return retrySpool(sender, transport, resolved.token);
}

/** The other sender that queued an item in a shared spool, with its token, or undefined when this run cannot post as it. */
function peerSender(sender, name) {
  try {
    const cfg = loadConfig(sender._config);
    if (!Object.hasOwn(cfg.senders ?? {}, name)) return undefined;
    const peer = senderConfig(cfg, name);
    if (peer.mode === "direct" || !peer.url || spoolDir(peer) !== spoolDir(sender)) return undefined;
    return { peer, secret: getToken(peer) };
  } catch (error) {
    if (error instanceof NetworkError || error instanceof Usage) return undefined;
    throw error;
  }
}

/**
 * Send spooled items oldest first. Stops at the first retryable failure so order is kept.
 * Senders share a spool folder, and Cresset names an event's source after the token that posts it, so each item goes out as the
 * sender that queued it. An item whose sender cannot be loaded here stays queued for that sender's own run.
 */
async function retrySpool(sender, transport = httpPost, token) {
  const spool = new Spool(spoolDir(sender));
  const release = spool.lock();
  if (!release) return { sent: 0, rejected: 0, remaining: spool.entries().length, blocked: false, busy: true };
  let sent = 0;
  let rejected = 0;
  let blocked = false;
  try {
    const entries = spool.entries();
    const own = sender.name;
    if (entries.some(([, entry]) => (entry.sender ?? own) === own)) {
      try {
        token = token ?? getToken(sender);
      } catch (error) {
        if (error instanceof NetworkError) return { sent: 0, rejected: 0, remaining: entries.length, blocked: true };
        throw error;
      }
    }
    const peers = new Map();
    for (const [path, entry] of entries) {
      const owner = entry.sender ?? own;
      let poster = sender;
      let secret = token;
      if (owner !== own) {
        if (!peers.has(owner)) peers.set(owner, peerSender(sender, owner));
        const found = peers.get(owner);
        if (!found) continue;
        ({ peer: poster, secret } = found);
      }
      try {
        await transport(poster.url, endpointFor(entry.kind), secret, entry.payload, Number(poster.timeout_seconds ?? 4));
        spool.complete(path);
        sent += 1;
      } catch (error) {
        if (error instanceof Rejected) {
          spool.reject(path, { status: error.status, detail: error.detail });
          rejected += 1;
        } else if (error instanceof NetworkError) {
          spool.bump(path, entry);
          blocked = true;
          break;
        } else throw error;
      }
    }
    return { sent, rejected, remaining: spool.entries().length, blocked };
  } finally {
    release();
  }
}

function expandPlaceholders(argv, event) {
  const values = Object.fromEntries(Object.entries(event).map(([key, value]) => [key, String(value)]));
  values.severity_name = SEVERITY_NAMES[event.severity] ?? "info";
  return argv.map((part) => {
    let out = part;
    for (const [key, value] of Object.entries(values)) out = out.replaceAll(`{${key}}`, value);
    return expand(out);
  });
}

/** Run the sender's old path. A callback wins over a configured command. Returns { ok, ms, exit? }. */
export async function runFallback(sender, event, callback) {
  const started = Date.now();
  if (callback) {
    try {
      return { ok: (await callback(event)) !== false, ms: Date.now() - started };
    } catch (error) {
      return { ok: false, ms: Date.now() - started, error: error?.name ?? "Error" };
    }
  }
  if (!Array.isArray(sender.fallback) || sender.fallback.length === 0) return { ok: false, ms: 0, configured: false };
  const json = JSON.stringify(event);
  const result = runCommand(expandPlaceholders(sender.fallback, event), Number(sender.fallback_timeout_seconds ?? 60), json, { ...process.env, CRESSET_EVENT_JSON: json });
  if (result.error) return { ok: false, ms: Date.now() - started, error: result.error.code ?? result.error.name };
  return { ok: result.status === 0, ms: Date.now() - started, exit: result.status };
}

async function tryCresset(sender, kind, payload, transport = httpPost, token) {
  const started = Date.now();
  const out = { ok: false, ms: 0 };
  try {
    const { status, body } = await transport(sender.url, endpointFor(kind), token ?? getToken(sender), payload, Number(sender.timeout_seconds ?? 4));
    out.ok = true;
    out.status = status;
    for (const key of ["id", "deduped", "delivered"]) if (key in body) out[key] = body[key];
  } catch (error) {
    if (error instanceof Rejected) Object.assign(out, { rejected: true, status: error.status, error: "rejected" });
    else if (error instanceof NetworkError) out.error = error.message;
    else throw error;
  }
  out.ms = Date.now() - started;
  return out;
}

function appendCompare(sender, record) {
  const path = compareLogPath(sender);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(record)}\n`);
}

/**
 * The one place the three modes are implemented. kind is "event" or "ask".
 * cresset: drain the spool, then try Cresset. On failure run the old path and spool the item.
 * both: run the old path and Cresset, spool a Cresset failure, and log one comparison line.
 * direct: run the old path only.
 */
export async function deliver(sender, kind, payload, { fallback, transport, token } = {}) {
  const { mode, modeSource, token: resolvedToken } = await resolveMode(sender, token);
  const name = sender.name;
  const key = kind === "event" ? eventKey(payload, name) : `ref:${payload.external_ref}`;
  const spool = new Spool(spoolDir(sender));
  const result = { mode, sender: name, delivered: false, spooled: false };
  const forFallback = kind === "event" ? payload : { ...payload, severity: 4 };
  const down = { ok: false, ms: 0, error: "The spool is blocked because the notification relay is unreachable" };

  if (mode === "direct") {
    const direct = await runFallback(sender, forFallback, fallback);
    return { ...result, direct, delivered: direct.ok };
  }

  if (mode === "both") {
    const direct = await runFallback(sender, forFallback, fallback);
    const drained = await retrySpool(sender, transport, resolvedToken);
    const cresset = drained.blocked ? down : await tryCresset(sender, kind, payload, transport, resolvedToken);
    if (cresset.rejected) spool.park(kind, name, key, payload, { status: cresset.status });
    else if (!cresset.ok) {
      spool.add(kind, name, key, payload, direct.ok);
      result.spooled = true;
    }
    Object.assign(result, { direct, cresset, delivered: direct.ok || cresset.ok });
    appendCompare(sender, { ts: nowIso(), sender: name, mode, mode_source: modeSource, kind, key, title: payload.title, direct, cresset, spooled: result.spooled });
    return result;
  }

  const drained = await retrySpool(sender, transport, resolvedToken);
  const cresset = drained.blocked ? down : await tryCresset(sender, kind, payload, transport, resolvedToken);
  result.cresset = cresset;
  if (cresset.ok) return { ...result, delivered: true };
  const direct = await runFallback(sender, forFallback, fallback);
  result.direct = direct;
  result.delivered = direct.ok;
  if (cresset.rejected) spool.park(kind, name, key, payload, { status: cresset.status });
  else {
    spool.add(kind, name, key, payload, direct.ok);
    result.spooled = true;
  }
  return result;
}

export function sendEvent(fields, senderName, { cfg, ...rest } = {}) {
  const sender = senderConfig(cfg ?? loadConfig(undefined, { optional: typeof rest.fallback === "function" }), senderName);
  return deliver(sender, "event", buildEvent(fields, sender), rest);
}

export function buildAsk(fields, sender) {
  const base = { ...(sender.defaults ?? {}), ...present(fields) };
  const options = base.options ?? [];
  if (options.length < 2 || options.length > 8) throw new Usage("a decision needs two to eight options");
  const ask = {
    project: clip(base.project || sender.name, 120),
    title: clip(base.title, 120).trim(),
    options: options.map((option) => ({ id: clip(option.id, 40), label: clip(option.label, 60), ...(option.emoji ? { emoji: clip(option.emoji, 16) } : {}) })),
    external_ref: clip(base.external_ref || `ask-${randomUUID().replaceAll("-", "")}`, 200),
  };
  if (!ask.title) throw new Usage("a decision needs a title");
  for (const key of ["description", "expires_at", "default_option", "default_at"]) if (base[key]) ask[key] = clip(base[key], 1000);
  if (base.allow_text !== undefined && base.allow_text !== null) ask.allow_text = Boolean(base.allow_text);
  if (base.urgent) ask.urgent = true;
  if (base.only) ask.only = clip(base.only, 20);
  if (base.escalate_min !== undefined && base.escalate_min !== null && base.escalate_min !== "") {
    const minutes = Number(base.escalate_min);
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) throw new Usage("escalate_min must be a whole number of minutes from 0 to 1440");
    ask.escalate_min = minutes;
  }
  return ask;
}

export function askDecision(fields, senderName, { cfg, ...rest } = {}) {
  const sender = senderConfig(cfg ?? loadConfig(undefined, { optional: typeof rest.fallback === "function" }), senderName);
  return deliver(sender, "ask", buildAsk(fields, sender), rest);
}

/** Turn a Claude Code or Codex hook payload into event fields. Returns undefined when the sender turns that hook off. */
export function adaptHook(kind, text, sender) {
  let data = {};
  try {
    data = text && text.trim() ? JSON.parse(text) : {};
  } catch {}
  if (data === null || typeof data !== "object" || Array.isArray(data)) data = {};
  const project = basename(String(data.cwd ?? "").replace(/[\\/]+$/, "")) || undefined;
  if (kind === "claude") {
    if ((data.hook_event_name ?? "Notification") === "Stop") {
      if (!sender.stop_notice) return undefined;
      return { component: "claude-code", class: "turn-ended", category: "workitem", severity: 4, title: "Claude finished a turn", description: "A Claude Code session ended its turn." };
    }
    return { component: "claude-code", class: "needs-input", category: "workitem", severity: (data.notification_type ?? "notification") === "idle_prompt" ? 4 : 3, title: "Claude needs your input", description: data.message || "A Claude Code session is waiting for you.", project };
  }
  if (kind === "codex") {
    return { component: "codex", class: "turn-ended", category: "workitem", severity: 4, title: "Codex finished a turn", description: String(data["last-assistant-message"] ?? "A Codex turn ended.").slice(0, 300), project };
  }
  throw new Usage(`unknown hook kind ${kind}`);
}

const OPTIONS = {
  sender: { type: "string" },
  title: { type: "string" },
  description: { type: "string" },
  project: { type: "string" },
  "from-hook": { type: "string" },
  host: { type: "string" },
  component: { type: "string" },
  class: { type: "string" },
  kind: { type: "string" },
  scope: { type: "string" },
  category: { type: "string" },
  link: { type: "string" },
  fingerprint: { type: "string" },
  recovers: { type: "string", multiple: true },
  "recovers-class": { type: "string", multiple: true },
  repo: { type: "string" },
  "next-step": { type: "string" },
  "thread-key": { type: "string" },
  body: { type: "string" },
  attach: { type: "string" },
  severity: { type: "string" },
  tier: { type: "string" },
  option: { type: "string", multiple: true },
  ref: { type: "string" },
  default: { type: "string" },
  "default-at": { type: "string" },
  urgent: { type: "boolean" },
  only: { type: "string" },
  "escalate-min": { type: "string" },
  refresh: { type: "boolean" },
};

const USAGE = `usage: notification-client <send|ask|drain|status> --sender NAME [options]
  send   --title T [--attach FILE] [--description D] [--severity N|name] [--host] [--component] [--class] [--kind] [--scope] [--category] [--project] [--link] [--fingerprint] [--recovers FINGERPRINT] [--recovers-class CLASS]
  ask    --title T --option id=Label --option id=Label [--project P] [--ref REF] [--default ID --default-at ISO] [--urgent] [--escalate-min MINUTES] [--only imessage]
  send|ask --from-hook claude|codex [payload]   build the event from a hook payload (stdin, or the last argument for Codex)
  drain  retry the spool now
  status [--refresh] show the mode, spool counts, and the token length
The client exits with 0 after delivery, 1 if delivery fails, or 2 for a usage or config error.`;

export async function main(argv, readStdin = () => readFileSync(0, "utf8")) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, payloadText] = positionals;
  try {
    if (!["send", "ask", "drain", "status"].includes(command ?? "")) throw new Usage(USAGE);
    if (values.refresh && command !== "status") throw new Usage("--refresh is only available for status");
    if (!values.sender) throw new Usage("--sender is required");
    const cfg = loadConfig();
    const sender = senderConfig(cfg, values.sender);
    if (command === "drain") {
      console.log(JSON.stringify(await drainSpool(sender)));
      return 0;
    }
    if (command === "status") {
      const { mode, remote, token } = await resolveMode(sender, undefined, values.refresh);
      const [pending, rejected] = new Spool(spoolDir(sender)).count();
      let tokenLength;
      try {
        tokenLength = (token ?? getToken(sender)).length;
      } catch (error) {
        tokenLength = `unavailable: ${error.message}`;
      }
      console.log(JSON.stringify({ sender: values.sender, mode: sender.mode, local_mode: sender.mode, effective_mode: mode, remote, url: sender.url ?? null, token_key: sender.token_key ?? null, token_length: tokenLength, pending, rejected, config: cfg._path, fallback_configured: Array.isArray(sender.fallback) && sender.fallback.length > 0 }));
      return 0;
    }
    let fields = present({
      title: values.title, description: values.description, project: values.project, host: values.host, component: values.component, class: values.class,
      kind: values.kind, scope: values.scope, category: values.category, link: values.link, fingerprint: values.fingerprint, repo: values.repo, recovers: values.recovers, recovers_class: values["recovers-class"],
      next_step: values["next-step"], thread_key: values["thread-key"], body: values.body, severity: values.severity ?? values.tier,
      external_ref: values.ref, default_option: values.default, default_at: values["default-at"],
      urgent: values.urgent, only: values.only, escalate_min: values["escalate-min"],
    });
    if (values["from-hook"]) {
      const text = payloadText ?? (process.stdin.isTTY ? "" : readStdin());
      const adapted = adaptHook(values["from-hook"], text, sender);
      if (adapted === undefined) return 0;
      fields = { ...adapted, ...fields };
    }
    let result;
    if (command === "send") {
      const event = buildEvent(fields, sender);
      let attached;
      let attachToken;
      if (values.attach) {
        const resolved = await resolveMode(sender);
        attachToken = resolved.token;
        if (resolved.mode !== "direct") {
          try {
            attached = await uploadFile(sender, values.attach, { token: attachToken });
          } catch (error) {
            if (!(error instanceof NetworkError || error instanceof Rejected || error?.code === "ENOENT" || error?.code === "EACCES")) throw error;
            // Nothing is sent or spooled, so a retry cannot post the event twice.
            console.log(JSON.stringify({ mode: resolved.mode, sender: sender.name, delivered: false, spooled: false, attach: { ok: false, error: error.message } }));
            return 1;
          }
          if (!event.link) event.link = attached.url;
        }
      }
      result = await deliver(sender, "event", event, { token: attachToken });
      if (attached) result.attach = { ok: true, url: attached.url, bytes: attached.bytes };
    }
    else {
      fields.options = (values.option ?? []).map((entry) => {
        const at = entry.indexOf("=");
        if (at < 1 || at === entry.length - 1) throw new Usage("--option must look like id=Label");
        return { id: entry.slice(0, at), label: entry.slice(at + 1) };
      });
      result = await deliver(sender, "ask", buildAsk(fields, sender));
    }
    console.log(JSON.stringify(result));
    return result.delivered ? 0 : 1;
  } catch (error) {
    if (error instanceof Usage) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
