import { execFile, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NetworkError, Rejected, Spool, adaptHook, askDecision, buildAsk, buildEvent, deliver, drainSpool, eventKey, getToken, loadConfig, main, sendEvent, senderConfig, type Sender, type Transport } from "../clients/cresset-notify.mjs";

const secret = "fake-token-placeholder-0123456789ABCDEFGHIJKL";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cresset-kit-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const sender = (mode: "direct" | "both" | "cresset", extra: Record<string, unknown> = {}): Sender =>
  senderConfig({ _path: join(dir, "cresset.json"), url: "https://cresset.test", token_key: "KIT_TEST_TOKEN", remote_config: false, timeout_seconds: 1, senders: { s: { mode, ...extra } } }, "s");
const ok: Transport = async () => ({ status: 201, body: { id: "e1", deduped: false, delivered: true } });
const down: Transport = async () => {
  throw new NetworkError("could not reach Cresset (TypeError)");
};
const event = (title: string, extra: Record<string, unknown> = {}) => buildEvent({ title, host: "h", component: "c", class: "k", ...extra }, sender("cresset"));
// The test server lives in this process, so child runs must not block the event loop.
const runAsync = (cmd: string, args: string[], env: NodeJS.ProcessEnv) =>
  new Promise<{ status: number; stdout: string }>((done) => execFile(cmd, args, { env, encoding: "utf8", windowsHide: true }, (error, stdout) => done({ status: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout })));
const python = () => ["python3", "python"].find((name) => spawnSync(name, ["-c", "pass"], { windowsHide: true }).status === 0);

describe("event building", () => {
  it("fills defaults, clamps lengths, and keeps a caller fingerprint", () => {
    const built = buildEvent({ title: "x".repeat(200), tier: "warning", fingerprint: "fp1", description: "d".repeat(2000) }, sender("direct"));
    expect(built.title).toHaveLength(120);
    expect(built.description).toHaveLength(1000);
    expect(built).toMatchObject({ severity: 3, fingerprint: "fp1", component: "s", class: "notice" });
    expect(() => buildEvent({ title: "  " }, sender("direct"))).toThrow();
    expect(() => buildEvent({ title: "t", severity: 9 }, sender("direct"))).toThrow();
  });
  it("carries recovery links as lists, capped at ten", () => {
    expect(event("back", { recovers: "fp-down" }).recovers).toEqual(["fp-down"]);
    expect(event("back", { recovers: ["a", "b"], recovers_class: ["down"] })).toMatchObject({ recovers: ["a", "b"], recovers_class: ["down"] });
    expect(event("back", { recovers: Array.from({ length: 14 }, (_, index) => `fp-${index}`) }).recovers).toHaveLength(10);
    expect(event("plain")).not.toHaveProperty("recovers");
  });
  it("keys events by fingerprint, else by content", () => {
    expect(eventKey(event("a", { fingerprint: "fp" }), "s")).toBe("fp:fp");
    expect(eventKey(event("a"), "s")).toBe(eventKey(event("a"), "s"));
    expect(eventKey(event("a"), "s")).not.toBe(eventKey(event("b"), "s"));
  });
  it("builds a decision with an idempotency ref", () => {
    const ask = buildAsk({ title: "Q", options: [{ id: "y", label: "Yes" }, { id: "n", label: "No" }] }, sender("direct"));
    expect(ask.external_ref).toMatch(/^ask-/);
    expect(() => buildAsk({ title: "Q", options: [{ id: "y", label: "Yes" }] }, sender("direct"))).toThrow();
  });
});

describe("mode switching", () => {
  it("direct runs only the old path", async () => {
    const transport = vi.fn(ok);
    const fallback = vi.fn(() => true);
    const result = await deliver(sender("direct"), "event", event("a"), { transport, fallback, token: secret });
    expect(transport).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ mode: "direct", delivered: true, spooled: false });
  });

  it("cresset sends to Cresset and leaves the old path alone when it works", async () => {
    const transport = vi.fn(ok);
    const fallback = vi.fn(() => true);
    const result = await deliver(sender("cresset"), "event", event("a"), { transport, fallback, token: secret });
    expect(transport).toHaveBeenCalledOnce();
    expect(fallback).not.toHaveBeenCalled();
    expect(result).toMatchObject({ delivered: true, spooled: false, cresset: { ok: true, id: "e1" } });
  });

  it("both runs both paths and writes one comparison line", async () => {
    const transport = vi.fn(ok);
    const fallback = vi.fn(() => true);
    const result = await deliver(sender("both"), "event", event("a"), { transport, fallback, token: secret });
    expect(transport).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledOnce();
    expect(result.delivered).toBe(true);
    const lines = readFileSync(join(dir, "compare.log"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ sender: "s", title: "a", mode: "both", mode_source: "local", direct: { ok: true }, cresset: { ok: true, id: "e1" }, spooled: false });
    expect(lines[0]).not.toContain(secret);
  });

  it("both spools a Cresset failure and still delivers through the old path", async () => {
    const result = await deliver(sender("both"), "event", event("a"), { transport: down, fallback: () => true, token: secret });
    expect(result).toMatchObject({ delivered: true, spooled: true });
    expect(new Spool(join(dir, "spool")).count()).toEqual([1, 0]);
    expect(JSON.parse(readFileSync(join(dir, "compare.log"), "utf8"))).toMatchObject({ spooled: true, cresset: { ok: false } });
  });

  it("a mode is validated and read from one config line", () => {
    expect(() => sender("sideways" as never)).toThrow(/mode for s/);
    const cfg = { _path: join(dir, "cresset.json"), default_mode: "both", senders: { a: { mode: "cresset" } } };
    expect(senderConfig(cfg, "a").mode).toBe("cresset");
    expect(senderConfig(cfg, "other").mode).toBe("both");
  });

  it("uses the configured relay first when no mode overrides it", async () => {
    const configured = senderConfig({ _path: join(dir, "client.json"), url: "https://relay.example.com", token_key: "KIT_TEST_TOKEN", remote_config: false }, "s");
    const fallback = vi.fn(() => true);
    expect(await deliver(configured, "event", event("a"), { fallback, transport: ok, token: secret })).toMatchObject({ mode: "cresset", delivered: true });
    expect(fallback).not.toHaveBeenCalled();
  });

  it("uses the supplied sender for events and decisions when the relay config is absent", async () => {
    vi.stubEnv("CRESSET_CONFIG", join(dir, "missing.json"));
    const fallback = vi.fn(() => true);
    const transport = vi.fn(down);
    expect(await sendEvent({ title: "Notice" }, "s", { fallback, transport })).toMatchObject({ mode: "direct", delivered: true, spooled: false });
    expect(await askDecision({ title: "Pick", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }, "s", { fallback, transport })).toMatchObject({ mode: "direct", delivered: true });
    expect(fallback).toHaveBeenCalledTimes(2);
    expect(transport).not.toHaveBeenCalled();
  });
});

describe("fallback and spool", () => {
  it("cresset mode runs the old path and spools when Cresset is down", async () => {
    const fallback = vi.fn(() => true);
    const result = await deliver(sender("cresset"), "event", event("a"), { transport: down, fallback, token: secret });
    expect(fallback).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ delivered: true, spooled: true, cresset: { ok: false } });
    expect(new Spool(join(dir, "spool")).entries()[0]?.[1]).toMatchObject({ kind: "event", sender: "s", fallback_delivered: true });
  });

  it("a missing token counts as Cresset being unreachable and loses nothing", async () => {
    const result = await deliver(sender("cresset"), "event", event("a"), { fallback: () => true });
    expect(result).toMatchObject({ delivered: true, spooled: true });
  });

  it("an event nobody delivered is still spooled and reports not delivered", async () => {
    const result = await deliver(sender("cresset"), "event", event("a"), { transport: down, token: secret });
    expect(result).toMatchObject({ delivered: false, spooled: true });
  });

  it("a payload Cresset refuses is parked for inspection, never retried or dropped", async () => {
    const refuse: Transport = async () => {
      throw new Rejected(422, { error: "invalid" });
    };
    const result = await deliver(sender("cresset"), "event", event("a"), { transport: refuse, fallback: () => true, token: secret });
    expect(result).toMatchObject({ delivered: true, spooled: false });
    const spool = new Spool(join(dir, "spool"));
    expect(spool.count()).toEqual([0, 1]);
    expect(readdirSync(spool.rejected).some((name) => name.endsWith(".why"))).toBe(true);
  });

  it("retries the spool oldest first before a new event", async () => {
    for (const title of ["one", "two", "three"]) await deliver(sender("cresset"), "event", event(title), { transport: down, token: secret });
    const seen: string[] = [];
    const record: Transport = async (_u, _p, _t, payload) => {
      seen.push(String(payload.title));
      return { status: 201, body: {} };
    };
    const result = await deliver(sender("cresset"), "event", event("four"), { transport: record, token: secret });
    expect(seen).toEqual(["one", "two", "three", "four"]);
    expect(result.delivered).toBe(true);
    expect(new Spool(join(dir, "spool")).count()).toEqual([0, 0]);
  });

  it("stops at the first failure so order is kept and nothing is removed", async () => {
    for (const title of ["one", "two", "three"]) await deliver(sender("cresset"), "event", event(title), { transport: down, token: secret });
    let calls = 0;
    const flaky: Transport = async (_u, _p, _t, payload) => {
      calls += 1;
      if (payload.title === "two") throw new NetworkError("timeout");
      return { status: 201, body: {} };
    };
    const drained = await drainSpool(sender("cresset"), flaky, secret);
    expect(drained).toMatchObject({ sent: 1, remaining: 2, blocked: true });
    expect(calls).toBe(2);
    expect(new Spool(join(dir, "spool")).entries().map(([, entry]) => entry.payload.title)).toEqual(["two", "three"]);
  });

  it("de-duplicates by fingerprint and folds counts, so a repeat never double-sends", async () => {
    for (let index = 0; index < 3; index++) await deliver(sender("cresset"), "event", event(`attempt ${index}`, { fingerprint: "same" }), { transport: down, token: secret });
    const entries = new Spool(join(dir, "spool")).entries();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.[1].payload.count).toBe(3);
    const sent: unknown[] = [];
    await drainSpool(sender("cresset"), async (_u, _p, _t, payload) => (sent.push(payload), { status: 201, body: {} }), secret);
    expect(sent).toHaveLength(1);
  });

  it("de-duplicates identical content without a fingerprint", async () => {
    for (let index = 0; index < 4; index++) await deliver(sender("cresset"), "event", event("same text"), { transport: down, token: secret });
    expect(new Spool(join(dir, "spool")).count()).toEqual([1, 0]);
  });

  it("spools a decision under its external_ref", async () => {
    const ask = buildAsk({ title: "Q", external_ref: "r1", options: [{ id: "y", label: "Yes" }, { id: "n", label: "No" }] }, sender("cresset"));
    await deliver(sender("cresset"), "ask", ask, { transport: down, token: secret });
    await deliver(sender("cresset"), "ask", ask, { transport: down, token: secret });
    const entries = new Spool(join(dir, "spool")).entries();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.[1]).toMatchObject({ kind: "ask", key: "ref:r1" });
  });

  it("runs a configured fallback command with the event on stdin and in the environment", async () => {
    const out = join(dir, "fallback.json");
    const script = `const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({arg:process.argv[2],stdin:fs.readFileSync(0,"utf8"),env:process.env.CRESSET_EVENT_JSON}))`;
    const s = sender("direct", { fallback: [process.execPath, "-e", script, out, "{title}|{severity_name}"] });
    await deliver(s, "event", event("hello", { severity: 2 }));
    const seen = JSON.parse(readFileSync(out, "utf8"));
    expect(seen.arg).toBe("hello|error");
    expect(JSON.parse(seen.stdin).title).toBe("hello");
    expect(seen.env).toBe(seen.stdin);
  });

  it("posts a queued item as the sender that queued it", async () => {
    const path = join(dir, "shared.json");
    const entry = { mode: "cresset", url: "https://relay.example.com" };
    writeFileSync(path, JSON.stringify({ remote_config: false, senders: { one: { ...entry, token_key: "KIT_ONE" }, two: { ...entry, token_key: "KIT_TWO" } } }));
    const cfg = loadConfig(path);
    const [one, two] = [senderConfig(cfg, "one"), senderConfig(cfg, "two")];
    await deliver(one, "event", event("from one"), { transport: down, token: "token-one" });
    new Spool(join(dir, "spool")).add("event", "gone", "fp:x", { title: "from a removed sender" }, false);
    vi.stubEnv("KIT_ONE", "token-one");
    const seen: [string, unknown][] = [];
    const drained = await drainSpool(two, async (_u, _p, token, payload) => (seen.push([token, payload.title]), { status: 201, body: {} }), "token-two");
    vi.unstubAllEnvs();
    expect(seen).toEqual([["token-one", "from one"]]);
    expect(drained).toMatchObject({ sent: 1, remaining: 1 });
  });
});

describe("the token", () => {
  it("is read at send time from the environment or the secret command, and never stored", () => {
    const calls: string[][] = [];
    const runner = (argv: string[]) => (calls.push(argv), { status: 0, stdout: `${secret}\n` });
    const s = sender("cresset", { secret_command: ["store", "get", "{key}"] });
    expect(getToken(s, runner)).toBe(secret);
    expect(getToken(s, runner)).toBe(secret);
    expect(calls).toEqual([["store", "get", "KIT_TEST_TOKEN"], ["store", "get", "KIT_TEST_TOKEN"]]);
    vi.stubEnv("KIT_TEST_TOKEN", "from-env");
    expect(getToken(s, runner)).toBe("from-env");
    expect(calls).toHaveLength(2);
  });

  it("fails as a network error when the store is empty or broken", () => {
    expect(() => getToken(sender("cresset", { secret_command: ["x"] }), () => ({ status: 1 }))).toThrow(NetworkError);
    expect(() => getToken(sender("cresset", { secret_command: ["x"] }), () => ({ status: 0, stdout: "  " }))).toThrow(NetworkError);
    expect(() => getToken(sender("cresset"))).toThrow(NetworkError);
  });

  it("never appears in the result, the spool, or the compare log", async () => {
    vi.stubEnv("KIT_TEST_TOKEN", secret);
    const result = await deliver(sender("both"), "event", event("a"), { transport: down, fallback: () => true });
    expect(JSON.stringify(result)).not.toContain(secret);
    const files = readdirSync(join(dir, "spool")).filter((name) => name.endsWith(".json")).map((name) => join(dir, "spool", name));
    const everything = [join(dir, "compare.log"), ...files].map((path) => readFileSync(path, "utf8")).join("");
    expect(everything).not.toContain(secret);
  });
});

describe("hook adapters", () => {
  it("maps a Claude Notification to a needs-input event and drops Stop unless it is turned on", () => {
    const s = sender("both");
    expect(adaptHook("claude", JSON.stringify({ hook_event_name: "Notification", message: "Approve the edit?", notification_type: "permission_prompt", cwd: "/work/app" }), s)).toMatchObject({ class: "needs-input", severity: 3, description: "Approve the edit?", project: "app" });
    expect(adaptHook("claude", JSON.stringify({ notification_type: "idle_prompt" }), s)).toMatchObject({ severity: 4 });
    expect(adaptHook("claude", JSON.stringify({ hook_event_name: "Stop" }), s)).toBeUndefined();
    expect(adaptHook("claude", JSON.stringify({ hook_event_name: "Stop" }), sender("both", { stop_notice: true }))).toMatchObject({ class: "turn-ended" });
    expect(adaptHook("codex", JSON.stringify({ type: "agent-turn-complete", "last-assistant-message": "Done.", cwd: "/w/x" }), s)).toMatchObject({ component: "codex", description: "Done.", project: "x" });
  });
});

describe("command line", () => {
  it("reports a usage error and exits 2", async () => {
    vi.stubEnv("CRESSET_CONFIG", join(dir, "missing.json"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await main(["send", "--sender", "s", "--title", "t"])).toBe(2);
    expect(await main(["bogus"])).toBe(2);
    expect(errors.mock.calls.flat().join("\n")).not.toMatch(/cresset/i);
    errors.mockRestore();
  });
});

// A real HTTP server that can answer, return 503, hang, or be shut down, to prove no event is lost.
type Mode = "up" | "error" | "hang";
type Seen = Array<{ title: string; auth: string }>;
async function startServer(received: Seen, port = 0) {
  let mode: Mode = "up";
  const server: Server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      const url = new URL(request.url!, "http://localhost");
      if (url.pathname === "/v1/sender-config") {
        response.writeHead(200).end(JSON.stringify({
          sender: url.searchParams.get("sender"), mode: "cresset", known: true, integration_id: "test",
          default_mode: "cresset", updated_at: "2026-01-01T00:00:00Z",
        }));
        return;
      }
      if (mode === "hang") return;
      if (mode === "error") return void response.writeHead(503).end("{}");
      received.push({ title: JSON.parse(text).title, auth: String(request.headers.authorization) });
      response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id: "e", deduped: false, delivered: true }));
    });
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  return { server, port: (server.address() as AddressInfo).port, set: (value: Mode) => void (mode = value) };
}
const closeServer = (server: Server) => new Promise<void>((done) => (server.closeAllConnections(), server.close(() => done())));

async function startModeServer() {
  const requests: Array<{ method: string; path: string; sender: string | null; auth: string | undefined }> = [];
  const state = { mode: "both", config: "up", postStatus: 503 };
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    const sender = url.searchParams.get("sender");
    const path = url.pathname;
    requests.push({ method: request.method!, path, sender, auth: request.headers.authorization });
    if (path !== "/v1/sender-config") {
      request.resume();
      response.writeHead(state.postStatus).end(JSON.stringify({ id: secret }));
      return;
    }
    if (state.config === "hang") {
      response.writeHead(200, { "content-type": "application/json" }).write("{");
      return;
    }
    if (state.config === "down") return void response.writeHead(503).end("{}");
    if (state.config === "bad JSON") return void response.writeHead(200).end("{");
    const known = sender === "registered & ready";
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      sender, known, mode: known ? state.mode : "cresset", integration_id: known ? "test" : null,
      default_mode: "cresset", updated_at: "2026-01-01T00:00:00Z", ignored: secret,
    }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, state };
}

describe.each([
  { edition: "Node", command: process.execPath, file: "cresset-notify.mjs" },
  { edition: "Python", command: python(), file: "cresset_notify.py" },
])("$edition remote modes", ({ command, file }) => {
  const registered = "registered & ready";
  const config = () => join(dir, "remote-client.json");
  const cache = () => join(dir, "remote-config.json");
  const invoke = async (args: string[], envExtra: NodeJS.ProcessEnv = {}) => {
    const result = await runAsync(command!, [join(__dirname, "..", "clients", file), ...args], {
      ...process.env, CRESSET_CONFIG: config(), CRESSET_REMOTE_CONFIG: "1", KIT_MODE_TOKEN: secret, ...envExtra,
    });
    expect(result.stdout).not.toContain(secret);
    expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    return { status: result.status, body: JSON.parse(result.stdout) };
  };
  const configGets = (hub: Awaited<ReturnType<typeof startModeServer>>) => hub.requests.filter((request) => request.path === "/v1/sender-config");

  it.skipIf(!command)("shares the mode cache across commands and applies the owner's mode", async () => {
    const hub = await startModeServer();
    try {
      writeFileSync(config(), JSON.stringify({ url: hub.url, token_key: "KIT_MODE_TOKEN", senders: {
        [registered]: { mode: "direct" }, explicit: { mode: "direct" },
      } }));
      expect(await invoke(["send", "--sender", registered, "--title", "queued"])).toMatchObject({ status: 1, body: { mode: "both", spooled: true } });
      expect(await invoke(["status", "--sender", registered])).toMatchObject({ body: { mode: "direct", local_mode: "direct", effective_mode: "both", remote: "cached" } });
      expect(configGets(hub)).toEqual([{ method: "GET", path: "/v1/sender-config", sender: registered, auth: `Bearer ${secret}` }]);
      const compare = readFileSync(join(dir, "compare.log"), "utf8");
      expect(JSON.parse(compare)).toMatchObject({ mode: "both", mode_source: "remote" });
      const spool = new Spool(join(dir, "spool"));
      const cacheText = readFileSync(cache(), "utf8");
      expect(JSON.parse(cacheText)).toEqual({ [registered]: { mode: "both", known: true, fetched_at: expect.any(String) } });
      expect(compare + cacheText + readFileSync(spool.entries()[0]![0], "utf8")).not.toContain(secret);

      hub.state.mode = "direct";
      expect(await invoke(["status", "--sender", registered, "--refresh"])).toMatchObject({ body: { effective_mode: "direct", remote: "fetched" } });
      hub.state.postStatus = 201;
      expect(await invoke(["drain", "--sender", registered])).toMatchObject({ body: { sent: 0, remaining: 1 } });
      hub.state.mode = "both";
      await invoke(["status", "--sender", registered, "--refresh"]);
      expect(await invoke(["drain", "--sender", registered])).toMatchObject({ body: { sent: 1, remaining: 0 } });
      expect(await invoke(["status", "--sender", "explicit"])).toMatchObject({ body: { local_mode: "direct", effective_mode: "direct", remote: "fetched" } });
      expect(await invoke(["ask", "--sender", "new", "--title", "Decide", "--option", "y=Yes", "--option", "n=No"])).toMatchObject({
        status: 0, body: { mode: "cresset", delivered: true },
      });
      expect(hub.requests.at(-1)).toMatchObject({ method: "POST", path: "/v1/decisions" });
    } finally {
      await closeServer(hub.server);
    }
  });

  it.skipIf(!command)("falls back after failures and honors all opt-outs", async () => {
    const hub = await startModeServer();
    try {
      const settings = { url: hub.url, token_key: "KIT_MODE_TOKEN", default_mode: "direct", remote_timeout_seconds: 0.4, senders: {
        pinned: { mode: "direct", remote_config: false }, [registered]: { mode: "direct", remote_config: true },
      } };
      writeFileSync(config(), JSON.stringify(settings));
      expect(await invoke(["status", "--sender", "pinned", "--refresh"])).toMatchObject({ body: { effective_mode: "direct", remote: "off" } });
      expect(await invoke(["status", "--sender", registered], { CRESSET_REMOTE_CONFIG: "0" })).toMatchObject({ body: { effective_mode: "direct", remote: "off" } });
      writeFileSync(config(), JSON.stringify({ ...settings, remote_config: false }));
      expect(await invoke(["status", "--sender", registered, "--refresh"])).toMatchObject({ body: { effective_mode: "direct", remote: "off" } });
      writeFileSync(config(), JSON.stringify({ ...settings, token_key: null }));
      expect(await invoke(["status", "--sender", "new", "--refresh"])).toMatchObject({ body: { effective_mode: "direct", remote: "none" } });
      expect(configGets(hub)).toHaveLength(0);

      writeFileSync(config(), JSON.stringify(settings));
      expect(await invoke(["status", "--sender", registered])).toMatchObject({ body: { effective_mode: "both", remote: "fetched" } });
      const stale = JSON.parse(readFileSync(cache(), "utf8"));
      stale[registered].fetched_at = "2000-01-01T00:00:00.000Z";
      const staleText = JSON.stringify(stale);
      writeFileSync(cache(), staleText);
      hub.state.config = "down";
      expect(await invoke(["status", "--sender", registered])).toMatchObject({ body: { effective_mode: "both", remote: "failed" } });
      expect(await invoke(["status", "--sender", registered])).toMatchObject({ body: { effective_mode: "both", remote: "failed" } });
      expect(configGets(hub)).toHaveLength(2);
      expect(await invoke(["send", "--sender", "offline", "--title", "Local only"])).toMatchObject({ body: { mode: "direct", spooled: false } });
      expect(configGets(hub)).toHaveLength(3);
      expect(await invoke(["status", "--sender", registered, "--refresh"], { KIT_MODE_TOKEN: undefined })).toMatchObject({ body: { effective_mode: "both", remote: "failed" } });
      expect(configGets(hub)).toHaveLength(3);
      hub.state.config = "bad JSON";
      expect(await invoke(["status", "--sender", registered, "--refresh"])).toMatchObject({ body: { effective_mode: "both", remote: "failed" } });
      hub.state.config = "up";
      hub.state.mode = secret;
      expect(await invoke(["status", "--sender", registered, "--refresh"])).toMatchObject({ body: { effective_mode: "both", remote: "failed" } });
      expect(readFileSync(cache(), "utf8")).toBe(staleText);
    } finally {
      await closeServer(hub.server);
    }
  });

  it.skipIf(!command)("times out a stalled response body", async () => {
    const hub = await startModeServer();
    try {
      hub.state.config = "hang";
      writeFileSync(config(), JSON.stringify({ url: hub.url, token_key: "KIT_MODE_TOKEN", default_mode: "direct", remote_timeout_seconds: 0.15 }));
      const started = performance.now();
      expect(await invoke(["send", "--sender", "new", "--title", "Timed out"])).toMatchObject({
        status: 1, body: { mode: "direct", spooled: false },
      });
      expect(performance.now() - started).toBeLessThan(1_250);
      expect(configGets(hub)).toHaveLength(1);
    } finally {
      await closeServer(hub.server);
    }
  });
});

describe("Cresset-down chaos test", () => {
  it("loses no event through refused connections, 503s, and hangs, and retries in order", async () => {
    const received: Seen = [];
    const live = await startServer(received);
    const url = `http://127.0.0.1:${live.port}`;
    const target = () => senderConfig({ _path: join(dir, "cresset.json"), url, token_key: "KIT_CHAOS_TOKEN", remote_config: false, timeout_seconds: 0.4, senders: { s: { mode: "cresset" } } }, "s");
    vi.stubEnv("KIT_CHAOS_TOKEN", secret);
    const oldPath: string[] = [];
    const fallback = (e: Record<string, unknown>) => (oldPath.push(String(e.title)), true);
    const titles = Array.from({ length: 12 }, (_, index) => `event ${index}`);
    const phases = ["up", "up", "error", "error", "hang", "hang", "down", "down", "error", "up", "up", "up"] as const;
    let closed = false;
    for (const [index, title] of titles.entries()) {
      const phase = phases[index]!;
      if (phase === "down") {
        if (!closed) await closeServer(live.server);
        closed = true;
      } else if (!closed) live.set(phase);
      const result = await deliver(target(), "event", event(title), { fallback });
      expect(result.delivered || result.spooled, `event ${index} must be delivered or spooled`).toBe(true);
    }
    // Bring Cresset back on the same port and let a later run drain the spool.
    const revived = await startServer(received, live.port);
    const final = await drainSpool(target());
    expect(final).toMatchObject({ remaining: 0, blocked: false });
    // Every event reached Cresset, either live or by the retry, and every spooled one also went through the old path.
    expect(new Set(received.map((r) => r.title))).toEqual(new Set(titles));
    expect(oldPath.length).toBeGreaterThan(0);
    const retried = received.map((r) => r.title).filter((t) => oldPath.includes(t));
    expect(retried).toEqual([...retried].sort((a, b) => titles.indexOf(a) - titles.indexOf(b)));
    expect(received.every((r) => r.auth === `Bearer ${secret}`)).toBe(true);
    await closeServer(revived.server);
  }, 60_000);

  it("a Python run and a Node run share one mode cache, spool, and dedupe", async () => {
    const py = python();
    if (!py) return;
    const received: Seen = [];
    const live = await startServer(received);
    live.set("error");
    const config = join(dir, "cresset.json");
    writeFileSync(config, JSON.stringify({ url: `http://127.0.0.1:${live.port}`, token_key: "KIT_CHAOS_TOKEN", timeout_seconds: 2, senders: { s: { mode: "direct" } } }));
    const env = { ...process.env, CRESSET_CONFIG: config, CRESSET_REMOTE_CONFIG: "1", KIT_CHAOS_TOKEN: secret, PYTHONIOENCODING: "utf-8" };
    const run = (cmd: string, args: string[]) => runAsync(cmd, args, env);
    const pyClient = join(__dirname, "..", "clients", "cresset_notify.py");
    const nodeClient = join(__dirname, "..", "clients", "cresset-notify.mjs");
    expect((await run(py, [pyClient, "send", "--sender", "s", "--title", "from python", "--fingerprint", "shared", "--host", "h"])).status).toBe(1);
    expect(JSON.parse((await run(process.execPath, [nodeClient, "status", "--sender", "s"])).stdout)).toMatchObject({ effective_mode: "cresset", remote: "cached" });
    expect((await run(process.execPath, [nodeClient, "send", "--sender", "s", "--title", "from node", "--fingerprint", "shared", "--host", "h"])).status).toBe(1);
    expect((await run(py, [pyClient, "send", "--sender", "s", "--title", "second", "--host", "h"])).status).toBe(1);
    expect(new Spool(join(dir, "spool")).entries()).toHaveLength(2);
    live.set("up");
    const drained = await run(process.execPath, [nodeClient, "drain", "--sender", "s"]);
    expect(JSON.parse(drained.stdout)).toMatchObject({ sent: 2, remaining: 0 });
    expect(received.map((r) => r.title)).toEqual(["from python", "second"]);
    await closeServer(live.server);
  }, 60_000);

  it("the Python edition passes its own unit tests", () => {
    const py = python();
    if (!py) return;
    const result = spawnSync(py, ["-IB", join(__dirname, "..", "clients", "test_cresset_notify.py")], { encoding: "utf8", windowsHide: true });
    expect(result.stderr + result.stdout).toMatch(/OK/);
    expect(result.status).toBe(0);
  }, 60_000);

  it("leaves nothing but the queue behind after a clean drain", async () => {
    await deliver(sender("cresset"), "event", event("a"), { transport: down, token: secret });
    await drainSpool(sender("cresset"), ok, secret);
    const spool = join(dir, "spool");
    expect(existsSync(spool) ? readdirSync(spool).filter((n) => n.endsWith(".json") || n.endsWith(".tmp") || n === ".drain.lock") : []).toEqual([]);
  });
});
