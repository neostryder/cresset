// The investigation pull runner. It claims a requested investigation and hands the event to a handler command that the owner configured on this machine.
// The command comes only from config.json. The event is data: it reaches the handler on standard input (or as a temporary file named by {input}), never through the command line, the environment, or a shell.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_TIMEOUT_S = 300;
export const DEFAULT_POLL_S = 60;
export const MAX_OUTPUT = 65_536;
const FINAL_STATES = new Set(["fixed", "needs_human", "failed"]);
const SECRETISH = /TOKEN|SECRET|PASSWORD|PASSPHRASE|API_?KEY|CREDENTIAL|AUTH/i;

/** Checks the `investigations` section of config.json. Returns the clean section, or throws an Error that names the field and never a value. */
export function parseInvestigations(raw) {
  if (raw === undefined) return { handler: null, timeout_s: DEFAULT_TIMEOUT_S, poll_s: DEFAULT_POLL_S, cwd: null, env: {} };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("investigations must be an object");
  const handler = raw.handler ?? null;
  if (handler !== null && (!Array.isArray(handler) || handler.length === 0 || handler.some((part) => typeof part !== "string" || part === ""))) throw new Error("investigations.handler must be a non-empty list of strings");
  const timeout = raw.timeout_s ?? DEFAULT_TIMEOUT_S;
  if (!Number.isInteger(timeout) || timeout < 5 || timeout > 3600) throw new Error("investigations.timeout_s must be 5 to 3600");
  const poll = raw.poll_s ?? DEFAULT_POLL_S;
  if (!Number.isInteger(poll) || poll < 30 || poll > 3600) throw new Error("investigations.poll_s must be 30 to 3600");
  const env = raw.env ?? {};
  if (env === null || typeof env !== "object" || Array.isArray(env) || Object.values(env).some((value) => typeof value !== "string")) throw new Error("investigations.env must map names to strings");
  if (raw.cwd !== undefined && raw.cwd !== null && typeof raw.cwd !== "string") throw new Error("investigations.cwd must be a string");
  return { handler, timeout_s: timeout, poll_s: poll, cwd: raw.cwd ?? null, env };
}

/** The environment a handler gets: the parent's, minus anything that looks like a credential, plus the owner's own additions and two identifiers. */
export function handlerEnv(parent, extra, ids) {
  const out = {};
  for (const [name, value] of Object.entries(parent)) if (!SECRETISH.test(name)) out[name] = value;
  return { ...out, ...extra, CRESSET_INVESTIGATION_ID: ids.investigation, CRESSET_EVENT_ID: ids.event };
}

function killTree(child, os) {
  try {
    if (os === "win32") spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 10_000 });
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}

/**
 * Runs the handler once. `argv[0]` is the program; no shell is involved, so nothing in `input` can change what runs.
 * The input is JSON on standard input, and also written to a temporary file when an argument contains {input}.
 * Resolves { code, signal, stdout, stderr, timedOut, error }. Never rejects.
 */
export function runHandler(argv, input, { timeoutMs, cwd, env, os = process.platform, launch = spawn }) {
  return new Promise((settle) => {
    let folder = null;
    let args = argv.slice(1);
    const text = JSON.stringify(input);
    if (args.some((part) => part.includes("{input}"))) {
      folder = mkdtempSync(join(tmpdir(), "cresset-inv-"));
      const file = join(folder, "event.json");
      writeFileSync(file, text, { mode: 0o600 });
      args = args.map((part) => part.replaceAll("{input}", file));
    }
    const cleanup = () => {
      if (folder !== null) rmSync(folder, { recursive: true, force: true });
    };
    let child;
    try {
      child = launch(argv[0], args, { cwd: cwd ?? folder ?? undefined, env, windowsHide: true, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      cleanup();
      return settle({ code: null, signal: null, stdout: "", stderr: "", timedOut: false, error: error?.code ?? "spawn_failed" });
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let finished = false;
    const take = (which) => (chunk) => {
      const piece = String(chunk);
      if (which === "out") stdout = (stdout + piece).slice(0, MAX_OUTPUT);
      else stderr = (stderr + piece).slice(0, MAX_OUTPUT);
    };
    child.stdout?.on("data", take("out"));
    child.stderr?.on("data", take("err"));
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, os);
    }, timeoutMs);
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      cleanup();
      settle({ stdout, stderr, timedOut, error: null, ...result });
    };
    child.on("error", (error) => finish({ code: null, signal: null, error: error?.code ?? "spawn_failed" }));
    child.on("close", (code, signal) => finish({ code, signal }));
    child.stdin?.on("error", () => {});
    try {
      child.stdin?.end(text);
    } catch {
      // the handler closed its input early
    }
  });
}

const clean = (text, max) =>
  String(text)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, max);

/** Turns a handler run into the { state, summary } the Worker's report endpoint takes. The default is needs_human: an automated run never closes an event unless the handler says fixed. */
export function reportFor(run, timeoutS) {
  if (run.timedOut) return { state: "failed", summary: `The handler ran longer than ${timeoutS} seconds and was stopped.` };
  if (run.error) return { state: "failed", summary: `The handler could not start (${clean(run.error, 40)}).` };
  if (run.code !== 0) {
    const reason = clean(run.stderr.split("\n").filter(Boolean).at(-1) ?? "", 200);
    return { state: "failed", summary: `The handler exited with code ${run.code ?? run.signal ?? "unknown"}.${reason === "" ? "" : ` ${reason}`}` };
  }
  const lines = run.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  const last = lines.at(-1);
  if (last !== undefined && last.startsWith("{")) {
    try {
      const parsed = JSON.parse(last);
      if (FINAL_STATES.has(parsed?.state)) {
        const summary = clean(parsed.summary ?? "", 900);
        if (parsed.state === "fixed" && summary === "") return { state: "needs_human", summary: "The handler said fixed but gave no summary, so a person should confirm." };
        return summary === "" ? { state: parsed.state } : { state: parsed.state, summary };
      }
    } catch {
      // not a result line; fall through to the plain-output case
    }
  }
  const summary = clean(run.stdout, 900);
  return { state: "needs_human", summary: summary === "" ? "The handler finished without a result." : summary };
}

/**
 * The polling loop's single step: list requested investigations, claim the oldest one that is still free, run the handler, and report.
 * `api(method, path, body)` resolves { status, json }. Returns what it did, for the log and the tests.
 */
export async function investigateOnce({ api, handler, timeoutS, cwd, parentEnv = process.env, extraEnv = {}, os = process.platform, launch = spawn, log = () => {}, pause = (ms) => new Promise((resume) => setTimeout(resume, ms)) }) {
  if (handler === null) return { did: "none", reason: "no_handler" };
  const listed = await api("GET", "/v1/investigations?limit=5");
  if (listed.status !== 200) return { did: "none", reason: `list_${listed.status}` };
  const open = (listed.json?.investigations ?? []).filter((item) => item.state === "requested").sort((a, b) => String(a.requested_at).localeCompare(String(b.requested_at)));
  for (const item of open) {
    const claim = await api("POST", `/v1/investigations/${encodeURIComponent(item.id)}/claim`, {});
    if (claim.status === 409 || claim.status === 404) continue;
    if (claim.status !== 200) return { did: "none", reason: `claim_${claim.status}` };
    log(`claimed investigation ${item.id}`);
    const run = await runHandler(handler, { investigation_id: item.id, event_id: item.event_id, packet: claim.json?.packet ?? null }, { timeoutMs: timeoutS * 1000, cwd, env: handlerEnv(parentEnv, extraEnv, { investigation: item.id, event: item.event_id }), os, launch });
    const report = reportFor(run, timeoutS);
    let sent = await api("POST", `/v1/investigations/${encodeURIComponent(item.id)}/report`, report);
    // A report the Worker could not take is tried again, so a short outage does not leave the investigation claimed forever.
    for (const wait of [2_000, 5_000, 15_000]) {
      if (sent.status === 200 || (sent.status >= 400 && sent.status < 500)) break;
      await pause(wait);
      sent = await api("POST", `/v1/investigations/${encodeURIComponent(item.id)}/report`, report);
    }
    log(`investigation ${item.id} ${report.state}${sent.status === 200 ? "" : ` (report failed ${sent.status})`}`);
    return { did: "ran", id: item.id, state: report.state, report: sent.status };
  }
  return { did: "none", reason: open.length === 0 ? "nothing_requested" : "all_claimed" };
}
