#!/usr/bin/env node
// The cresset command line: one dependency-free file that calls the same MCP tools any agent uses.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { diffReport, formatDiff, parseCompareLog, parseSince } from "./diff.mjs";

export { diffReport, formatDiff, parseCompareLog, parseSince };
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const OPTIONS = {
  severity: { type: "string" },
  host: { type: "string" },
  component: { type: "string" },
  class: { type: "string" },
  kind: { type: "string" },
  scope: { type: "string" },
  project: { type: "string" },
  link: { type: "string" },
  option: { type: "string", multiple: true },
  ref: { type: "string" },
  default: { type: "string" },
  "default-at": { type: "string" },
  state: { type: "string" },
  "max-tier": { type: "string" },
  limit: { type: "string" },
  packet: { type: "boolean" },
  minutes: { type: "string" },
  "event-id": { type: "string" },
  source: { type: "string" },
  tier: { type: "string" },
  at: { type: "string" },
  "changes-file": { type: "string" },
  label: { type: "string" },
  rationale: { type: "string" },
  json: { type: "string" },
  "token-env": { type: "string" },
  url: { type: "string" },
  since: { type: "string" },
  log: { type: "string", multiple: true },
  "ssh-log": { type: "string", multiple: true },
  sender: { type: "string", multiple: true },
  "exclude-title": { type: "string", multiple: true },
  format: { type: "string" },
  help: { type: "boolean", short: "h" },
};

export const USAGE = `usage: cresset <command> [arguments] [options]

commands:
  notify <title> [description]   post an event
  ask <title>                    post a decision (needs two or more --option id=Label)
  events                         list events
  event <id>                     read one event or decision
  ack <id>                       acknowledge an event
  snooze <id>                    snooze an event
  resolve <id> <resolution>      resolve an event
  investigate <id>               queue an investigation
  status                         show identity, health, and routing
  channels                       list channels
  routes                         show routing rules and routes
  preview                        preview where an event would go
  propose                        propose a routing change
  integrations                   list registered senders, their modes, and last event times
  automation                     show what Cresset does on its own and the status of each
  diff-report                    compare both-mode direct deliveries with what Cresset received
  docs                           print the integration guide
  tools                          list the tools this token may call
  call <tool>                    call any tool with --json '{...}'

diff-report options: --since 24h|7d|<ISO time> (default 24h), --log <compare.log> (repeatable, default ~/.cresset/compare.log),
  --ssh-log <host>:<path> (repeatable), --sender <name> (repeatable, limits the report to those senders),
  --exclude-title <text> (repeatable, skips records and events whose title contains the text, for smoke tests), --format json.
  Exits 1 when it finds a missing or extra notice.

environment: CRESSET_URL (base URL), the token variable named by --token-env (default CRESSET_TOKEN)
exit codes: 0 success, 1 the tool returned an error, 2 usage, authentication, or network failure`;

class Fail extends Error {
  constructor(message, code = 2) {
    super(message);
    this.code = code;
  }
}

const number = (value, name) => {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) throw new Fail(`--${name} needs a whole number`);
  return parsed;
};

const defined = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

function readChanges(file, readText) {
  if (file === undefined) throw new Fail("--changes-file is required (a JSON array of edits, or - for stdin)");
  let parsed;
  try {
    parsed = JSON.parse(readText(file));
  } catch (error) {
    throw new Fail(`could not read a JSON array from ${file === "-" ? "stdin" : file}: ${error instanceof Error ? error.message : "invalid"}`);
  }
  if (!Array.isArray(parsed)) throw new Fail("the changes file must hold a JSON array");
  return parsed;
}

/** Maps a command line to one tool call: { tool, args } or a local action. */
export function plan(argv, readText = (file) => readFileSync(file === "-" ? 0 : file, "utf8")) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new Fail(error instanceof Error ? error.message : "bad arguments");
  }
  const { values, positionals } = parsed;
  const [command, first, second] = positionals;
  if (values.help || command === undefined) return { local: "help", values };
  const need = (value, what) => {
    if (value === undefined) throw new Fail(`${command} needs ${what}`);
    return value;
  };
  const eventFields = () => ({ host: values.host, component: values.component, class: values.class, kind: values.kind, scope: values.scope, project: values.project });
  let tool;
  let args;
  switch (command) {
    case "notify": {
      const title = need(first, "a title");
      tool = "cresset_notify";
      args = defined({ title, description: second ?? title, severity: values.severity === undefined ? undefined : /^\d+$/.test(values.severity) ? Number(values.severity) : values.severity, ...eventFields(), link: values.link });
      break;
    }
    case "ask": {
      const title = need(first, "a title");
      const options = (values.option ?? []).map((entry) => {
        const at = entry.indexOf("=");
        if (at < 1 || at === entry.length - 1) throw new Fail(`--option "${entry}" must look like id=Label`);
        return { id: entry.slice(0, at), label: entry.slice(at + 1) };
      });
      if (options.length < 2) throw new Fail("ask needs two or more --option id=Label");
      tool = "cresset_ask";
      args = defined({ project: values.project ?? "cli", title, options, external_ref: values.ref, default_option: values.default, default_at: values["default-at"] });
      break;
    }
    case "events":
      tool = "cresset_list_events";
      args = defined({ state: values.state, max_tier: values["max-tier"] === undefined ? undefined : number(values["max-tier"], "max-tier"), limit: values.limit === undefined ? undefined : number(values.limit, "limit") });
      break;
    case "event":
      tool = "cresset_get_event";
      args = defined({ id: need(first, "an id"), packet: values.packet ? true : undefined });
      break;
    case "ack":
      tool = "cresset_ack";
      args = { id: need(first, "an id") };
      break;
    case "snooze":
      tool = "cresset_snooze";
      args = defined({ id: need(first, "an id"), minutes: values.minutes === undefined ? undefined : number(values.minutes, "minutes") });
      break;
    case "resolve":
      tool = "cresset_resolve";
      args = { id: need(first, "an id"), resolution: need(second, "a resolution") };
      break;
    case "investigate":
      tool = "cresset_investigate";
      args = { id: need(first, "an id") };
      break;
    case "status":
      tool = "cresset_status";
      args = {};
      break;
    case "channels":
      tool = "cresset_channels";
      args = {};
      break;
    case "routes":
      tool = "cresset_routes";
      args = {};
      break;
    case "preview":
      tool = "cresset_route_preview";
      args = defined({
        event_id: values["event-id"],
        source: values.source,
        host: values.host,
        component: values.component,
        class: values.class,
        kind: values.kind,
        scope: values.scope,
        project: values.project,
        tier: values.tier === undefined ? undefined : number(values.tier, "tier"),
        at: values.at,
        changes: values["changes-file"] === undefined ? undefined : readChanges(values["changes-file"], readText),
      });
      break;
    case "propose":
      tool = "cresset_route_propose";
      args = defined({ label: need(values.label, "--label"), rationale: values.rationale, changes: readChanges(values["changes-file"], readText) });
      break;
    case "integrations":
      tool = "cresset_integrations";
      args = {};
      break;
    case "automation":
      tool = "cresset_automation";
      args = {};
      break;
    case "diff-report":
      return { local: "diff", values };
    case "docs":
      tool = "cresset_docs";
      args = {};
      break;
    case "tools":
      return { local: "tools", values };
    case "call": {
      tool = need(first, "a tool name");
      try {
        args = values.json === undefined ? {} : JSON.parse(values.json);
      } catch {
        throw new Fail("--json must be valid JSON");
      }
      if (typeof args !== "object" || args === null || Array.isArray(args)) throw new Fail("--json must be a JSON object");
      break;
    }
    default:
      throw new Fail(`unknown command "${command}"\n${USAGE}`);
  }
  return { tool, args, values };
}

function readLogs(values, readFile, sshRead) {
  const records = [];
  const remote = values["ssh-log"] ?? [];
  const local = values.log ?? [];
  const paths = local.length || remote.length ? local : [join(homedir(), ".cresset", "compare.log")];
  for (const path of paths) {
    try {
      records.push(...parseCompareLog(readFile(path)));
    } catch (error) {
      throw new Fail(`could not read the compare log ${path}: ${error instanceof Error ? error.message : "unreadable"}`);
    }
  }
  for (const entry of remote) {
    const at = entry.indexOf(":");
    if (at < 1 || at === entry.length - 1) throw new Fail(`--ssh-log "${entry}" must look like host:path`);
    try {
      records.push(...parseCompareLog(sshRead(entry.slice(0, at), entry.slice(at + 1))));
    } catch (error) {
      throw new Fail(`could not read ${entry} over ssh: ${error instanceof Error ? error.message : "failed"}`);
    }
  }
  return records;
}

const sshCat = (host, path) => execFileSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, "cat", path], { encoding: "utf8", windowsHide: true, timeout: 30_000 });

async function runDiff(values, base, token, io, fetchImpl) {
  const now = io.now ?? new Date();
  let since;
  try {
    since = parseSince(values.since, now);
  } catch (error) {
    throw new Fail(error instanceof Error ? error.message : "bad --since");
  }
  const records = readLogs(values, io.readFile ?? ((path) => readFileSync(path, "utf8")), io.sshRead ?? sshCat);
  const onlySenders = values.sender ?? [];
  const excludeTitles = values["exclude-title"] ?? [];
  const excluded = (title) => excludeTitles.some((marker) => String(title ?? "").toLowerCase().includes(marker.toLowerCase()));
  const inWindow = records.filter((record) => record.kind !== "ask" && new Date(record.ts) >= since && (onlySenders.length === 0 || onlySenders.includes(record.sender)) && !excluded(record.title));
  const senders = [...new Set([...inWindow.map((record) => record.sender), ...onlySenders])];
  const callTool = async (name, args) => {
    const result = await rpc(base, token, "tools/call", { name, arguments: args }, fetchImpl);
    const text = (result.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
    return { isError: Boolean(result.isError), data: JSON.parse(text) };
  };
  const eventsBySender = {};
  for (const sender of senders) {
    // The client kit can post under a source that differs from the sender name (claude-hooks posts as claude-alpha-hooks),
    // so the events a record names tell which sources to list. The sender name stays in the list for records that never got an id.
    const named = new Map();
    const ids = new Set(inWindow.filter((record) => record.sender === sender && record.cresset?.ok && record.cresset.id).map((record) => record.cresset.id));
    for (const id of ids) {
      const found = await callTool("cresset_get_event", { id });
      if (found.isError) {
        if (found.data.status === 404) continue;
        throw new Fail(`Cresset refused the event lookup for ${sender} (${found.data.error ?? found.data.status})`);
      }
      named.set(found.data.id, found.data);
    }
    const sources = [...new Set([sender, ...[...named.values()].map((event) => event.source).filter(Boolean)])];
    const events = new Map(named);
    for (const source of sources) {
      const listed = await callTool("cresset_list_events", { source, since: since.toISOString(), limit: 200 });
      if (listed.isError) throw new Fail(`Cresset refused the event listing for ${source}`);
      for (const event of listed.data.events ?? []) events.set(event.id, event);
    }
    eventsBySender[sender] = [...events.values()];
  }
  return diffReport({ records, eventsBySender, since, now, excludeTitles, onlySenders });
}

async function rpc(base, token, method, params, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}`, "User-Agent": "cresset-cli/1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  } catch (error) {
    throw new Fail(`could not reach ${base}: ${error instanceof Error ? error.message : "network error"}`);
  }
  if (response.status === 401) throw new Fail("the server rejected the token (HTTP 401)");
  const raw = await response.text();
  let message;
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const events = raw.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).filter(Boolean);
    for (const event of events) {
      try {
        const candidate = JSON.parse(event);
        if (candidate && candidate.id === 1) message = candidate;
      } catch {
        // skip a malformed frame
      }
    }
  } else {
    try {
      message = JSON.parse(raw);
    } catch {
      message = undefined;
    }
  }
  if (message === undefined) throw new Fail(`unexpected response (HTTP ${response.status})`);
  if (message.error) throw new Fail(`${message.error.message ?? "request failed"} (HTTP ${response.status})`);
  return message.result;
}

/** Runs the CLI. Returns the exit code; all output goes through io so tests can read it. */
export async function main(argv, env = process.env, io = {}, fetchImpl = globalThis.fetch) {
  const out = io.out ?? ((text) => process.stdout.write(`${text}\n`));
  const err = io.err ?? ((text) => process.stderr.write(`${text}\n`));
  try {
    const step = plan(argv, io.readText);
    if (step.local === "help") {
      out(USAGE);
      return 0;
    }
    const base = (step.values.url ?? env.CRESSET_URL ?? "").replace(/\/+$/, "");
    if (!/^https?:\/\//.test(base)) throw new Fail("set CRESSET_URL to the base URL of the instance, or pass --url");
    const tokenEnv = step.values["token-env"] ?? "CRESSET_TOKEN";
    const token = env[tokenEnv];
    if (!token) throw new Fail(`the environment variable ${tokenEnv} is empty or unset`);
    if (step.local === "diff") {
      const result = await runDiff(step.values, base, token, io, fetchImpl);
      out(step.values.format === "json" ? JSON.stringify(result, null, 2) : formatDiff(result));
      return result.clean ? 0 : 1;
    }
    if (step.local === "tools") {
      const result = await rpc(base, token, "tools/list", {}, fetchImpl);
      out(JSON.stringify((result.tools ?? []).map((tool) => ({ name: tool.name, description: tool.description })), null, 2));
      return 0;
    }
    const result = await rpc(base, token, "tools/call", { name: step.tool, arguments: step.args }, fetchImpl);
    const text = (result.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
    if (step.tool === "cresset_docs" && !result.isError) {
      out(text);
      return 0;
    }
    let body = text;
    try {
      body = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // not JSON: print as given
    }
    out(body);
    return result.isError ? 1 : 0;
  } catch (error) {
    err(error instanceof Fail ? error.message : `unexpected failure: ${error instanceof Error ? error.message : "unknown"}`);
    return error instanceof Fail ? error.code : 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
