// The agent's loopback intake: an HTTP listener on 127.0.0.1 only, for local scripts that cannot reach the internet cleanly.
// A caller must present the local secret from a file only the owner can read, and a browser can never post here.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";

export const DEFAULT_PORT = 47311;
export const MAX_BODY = 65_536;
export const SECRET_FILE = "intake.secret";
const CLASS = /^[A-Za-z0-9_-]{1,40}$/;
const SEVERITIES = new Set(["critical", "error", "warning", "info", "transactional", "actionable", "informational"]);
const ALLOWED = new Set(["host", "component", "class", "severity", "title", "description", "assessment", "owner", "next_step", "fingerprint", "evidence_tail", "origin", "reproduce", "runbook", "related", "first_seen", "last_seen", "count", "kind", "category", "project", "repo", "body", "thread_key", "link", "interrupt"]);
const KINDS = new Set(["alert", "triage", "moderation", "digest", "status", "notice"]);
const MAX = { host: 255, component: 120, title: 120, description: 1000, owner: 128, next_step: 500, fingerprint: 256, evidence_tail: 2000, origin: 300, reproduce: 500, runbook: 300, project: 80, repo: 120, body: 8000, thread_key: 120 };
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const digest = (text) => createHash("sha256").update(text).digest();

/** Compares two strings in constant time by comparing their digests. */
export function sameSecret(given, expected) {
  return timingSafeEqual(digest(String(given)), digest(String(expected)));
}

/** Turns a loopback post into an event the Worker accepts, or lists what is wrong. Strings longer than the Worker's limit are cut, not refused. */
export function normalizeIntakeEvent(input, machine) {
  const errors = [];
  if (input === null || typeof input !== "object" || Array.isArray(input)) return { errors: ["body must be a JSON object"] };
  const out = {};
  let key = null;
  for (const [name, value] of Object.entries(input)) {
    if (name === "idempotency_key") {
      if (typeof value !== "string" || value === "" || value.length > 200 || CONTROL.test(value)) errors.push("idempotency_key must be a short string");
      else key = value;
    } else if (name === "scope") {
      // Local posts are always owner scope; the field is accepted and ignored so older scripts keep working.
    } else if (!ALLOWED.has(name)) errors.push(`unknown field ${name}`);
    else out[name] = value;
  }
  const clip = (name) => {
    if (out[name] === undefined) return;
    if (typeof out[name] !== "string" || out[name] === "" || CONTROL.test(out[name])) errors.push(`${name} must be a non-empty string without control characters`);
    else if (MAX[name] !== undefined) out[name] = out[name].slice(0, MAX[name]);
  };
  for (const name of Object.keys(MAX)) clip(name);
  if (typeof out.title !== "string") errors.push("title is required");
  out.host ??= machine;
  out.component ??= "local-intake";
  out.class ??= "local";
  out.description ??= out.title;
  out.severity ??= "warning";
  out.origin ??= `loopback intake on ${machine}`;
  if (typeof out.class !== "string" || !CLASS.test(out.class)) errors.push("class must be 1 to 40 letters, digits, underscores, or hyphens");
  if (!(Number.isInteger(out.severity) && out.severity >= 1 && out.severity <= 5) && !SEVERITIES.has(out.severity)) errors.push("severity must be 1 to 5 or a severity name");
  if (out.kind !== undefined && !KINDS.has(out.kind)) errors.push("kind is not one of the event kinds");
  if (out.count !== undefined && !(Number.isInteger(out.count) && out.count > 0)) errors.push("count must be a positive integer");
  if (out.interrupt !== undefined && typeof out.interrupt !== "boolean") errors.push("interrupt must be true or false");
  for (const name of ["first_seen", "last_seen"]) if (out[name] !== undefined && (typeof out[name] !== "string" || Number.isNaN(Date.parse(out[name])))) errors.push(`${name} must be an ISO date and time`);
  if (out.link !== undefined && (typeof out.link !== "string" || !/^https?:\/\/\S+$/.test(out.link) || out.link.length > 500)) errors.push("link must be an http or https address");
  return errors.length ? { errors } : { event: out, key };
}

/** True when `icacls` output shows a group other than the owner, administrators, and the system on a Windows file. */
export function windowsAclOpen(listing) {
  return /(^|\s)(Everyone|BUILTIN\\Users|NT AUTHORITY\\Authenticated Users|BUILTIN\\Guests)(:|\s)/m.test(listing);
}

/** Reads the shared secret, and refuses it when other local users could read the file. Returns { secret } or { problem }. */
export function loadSecret(dir, os = platform(), runner = (file, args) => spawnSync(file, args, { encoding: "utf8", windowsHide: true, timeout: 10_000 })) {
  const path = join(dir, SECRET_FILE);
  let secret;
  try {
    secret = readFileSync(path, "utf8").trim();
  } catch {
    return { problem: "no_secret" };
  }
  if (secret.length < 32 || /\s/.test(secret)) return { problem: "weak_secret" };
  if (os === "win32") {
    const result = runner("icacls.exe", [path]);
    if (result.status === 0 && windowsAclOpen(String(result.stdout))) return { problem: "secret_readable_by_others" };
  } else if ((statSync(path).mode & 0o077) !== 0) return { problem: "secret_readable_by_others" };
  return { secret };
}

/**
 * Builds the listener. `submit(event, key)` queues an event and returns { status } as the spool does.
 * `start()` resolves with the port it bound, or rejects when the port is taken.
 */
export function createIntake({ secret, port = DEFAULT_PORT, machine, submit, stats, log = () => {}, now = () => Date.now() }) {
  let failures = [];
  const throttled = () => {
    failures = failures.filter((at) => now() - at < 60_000);
    return failures.length >= 20;
  };
  const server = createServer({ keepAlive: false, requestTimeout: 10_000, headersTimeout: 5_000, maxHeaderSize: 8_192 }, (request, response) => {
    const reply = (status, body) => {
      const text = JSON.stringify(body);
      response.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store", Connection: "close" });
      response.end(text);
    };
    const hostHeader = String(request.headers.host ?? "").toLowerCase();
    const bound = server.address();
    const here = typeof bound === "object" && bound !== null ? bound.port : port;
    // A page on the web cannot name 127.0.0.1 by DNS rebinding and then post here: the Host header would not match.
    if (hostHeader !== `127.0.0.1:${here}` && hostHeader !== `localhost:${here}`) return reply(421, { error: "wrong_host" });
    // Browsers send Origin or Sec-Fetch-Site on cross-site requests; a script does not.
    if (request.headers.origin !== undefined || request.headers["sec-fetch-site"] !== undefined) return reply(403, { error: "forbidden" });
    if (throttled()) return reply(429, { error: "too_many_failures" });
    const match = /^Bearer (\S{1,512})$/.exec(String(request.headers.authorization ?? ""));
    if (match === null || !sameSecret(match[1], secret)) {
      failures.push(now());
      return reply(401, { error: "unauthorized" });
    }
    const path = (request.url ?? "").split("?")[0];
    if (request.method === "GET" && path === "/v1/health") return reply(200, { ok: true, machine, ...stats() });
    if (request.method !== "POST" || path !== "/v1/events") return reply(404, { error: "not_found" });
    if (!/^application\/json(?:;|$)/i.test(String(request.headers["content-type"] ?? ""))) return reply(415, { error: "json_required" });
    const length = Number(request.headers["content-length"] ?? Number.NaN);
    if (Number.isFinite(length) && length > MAX_BODY) return reply(413, { error: "too_large" });
    const chunks = [];
    let size = 0;
    let over = false;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        over = true;
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("error", () => {});
    request.on("end", () => {
      if (over) return;
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return reply(400, { error: "invalid", problems: ["body is not valid JSON"] });
      }
      const normal = normalizeIntakeEvent(parsed, machine);
      if (normal.errors) return reply(400, { error: "invalid", problems: normal.errors });
      let result;
      try {
        result = submit(normal.event, normal.key);
      } catch (error) {
        log(`intake could not write the spool (${error?.code ?? "error"})`);
        return reply(503, { error: "spool_unavailable" });
      }
      if (result.status === "full") return reply(503, { error: "spool_full" });
      if (result.status === "too_large") return reply(413, { error: "too_large" });
      reply(202, { ok: true, status: result.status });
    });
  });
  server.maxConnections = 32;
  server.on("clientError", (_error, socket) => {
    try {
      socket.destroy();
    } catch {
      // already gone
    }
  });
  return {
    start: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        // The host is fixed in code, never taken from the config: the intake can only ever listen on the loopback address.
        server.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
          server.off("error", reject);
          server.on("error", (error) => log(`intake error (${error?.code ?? "error"})`));
          resolve(server.address().port);
        });
      }),
    stop: () => new Promise((resolve) => server.close(() => resolve())),
    server,
  };
}
