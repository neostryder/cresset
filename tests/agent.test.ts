import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BACKOFF_MS, CLICK_WAIT_S, DEAD_MS, HEARTBEAT_MS, PING_MS, clearCommand, clearToast, createAgent, loadConfig, notifyCommand, offSwitch, resolveToken, showToast } from "../agent/cresset-agent.mjs";
import type { AgentConfig, Listener, SocketConstructor, ToastMessage } from "../agent/cresset-agent.mjs";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cresset-agent-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const writeConfig = (value: unknown) => writeFileSync(join(dir, "config.json"), typeof value === "string" ? value : JSON.stringify(value));
const noExtras = { intake: { enabled: false, port: 47311 }, investigations: { handler: null, timeout_s: 300, poll_s: 60, cwd: null, env: {} }, collectors: { eventlog: null, notifications: null } } satisfies Pick<AgentConfig, "intake" | "investigations" | "collectors">;
const good = { url: "https://cresset.example.com", machine: "alpha", token_key: "CRESSET_AGENT_ALPHA_TOKEN", secret_command: ["python", "~/get.py", "{key}"] };

describe("config", () => {
  it("reads a valid file and lowercases nothing it should not", () => {
    writeConfig(good);
    expect(loadConfig(dir)).toMatchObject({ url: "https://cresset.example.com/", machine: "alpha", token_key: "CRESSET_AGENT_ALPHA_TOKEN", secret_command: good.secret_command });
  });

  it("rejects a missing file, bad json, a bad machine, a plain-http remote address, and a missing token key", () => {
    expect(() => loadConfig(dir)).toThrow(/could not be read/);
    writeConfig("{nope");
    expect(() => loadConfig(dir)).toThrow(/could not be read/);
    writeConfig({ ...good, machine: "Bad Name" });
    expect(() => loadConfig(dir)).toThrow(/machine/);
    writeConfig({ ...good, url: "http://cresset.example.com" });
    expect(() => loadConfig(dir)).toThrow(/https/);
    writeConfig({ ...good, url: "not a url" });
    expect(() => loadConfig(dir)).toThrow(/url/);
    writeConfig({ ...good, token_key: "" });
    expect(() => loadConfig(dir)).toThrow(/token_key/);
    writeConfig({ ...good, secret_command: "python" });
    expect(() => loadConfig(dir)).toThrow(/secret_command/);
  });

  it("allows plain http only for a local address", () => {
    writeConfig({ ...good, url: "http://127.0.0.1:8787" });
    expect(loadConfig(dir).url).toBe("http://127.0.0.1:8787/");
  });

  it("reads the token from the environment without a helper command", () => {
    writeConfig({ url: good.url, machine: good.machine, token_key: "TOKEN_NAME" });
    const config = loadConfig(dir);
    expect(config.secret_command).toBeNull();
    expect(resolveToken(config, { TOKEN_NAME: "test-token" })).toBe("test-token");
  });

  it("finds the Windows, macOS, and Linux folders", async () => {
    const { configDir } = await import("../agent/cresset-agent.mjs");
    expect(configDir({ APPDATA: "D:\\cresset-data\\AppData\\Roaming" }, "win32", "D:\\cresset-data")).toMatch(/cresset-agent$/);
    expect(configDir({}, "darwin", "/var/agent")).toBe(join("/var/agent", "Library", "Application Support", "cresset-agent"));
    expect(configDir({ CRESSET_AGENT_HOME: "/x" }, "linux", "/var/agent")).toBe("/x");
  });
});

describe("token", () => {
  const config: AgentConfig = { url: "https://x/", machine: "alpha", token_key: "KEY_NAME", secret_command: ["get", "{key}"], dir, ...noExtras };

  it("prefers the environment, then runs the secret command with the key substituted", () => {
    expect(resolveToken(config, { KEY_NAME: " from-env " }, () => ({ status: 1 }))).toBe("from-env");
    const seen: string[][] = [];
    expect(resolveToken(config, {}, (argv) => (seen.push(argv), { status: 0, stdout: "from-command\n" }))).toBe("from-command");
    expect(seen).toEqual([["get", "KEY_NAME"]]);
  });

  it("explains a failure without echoing a value", () => {
    expect(() => resolveToken({ ...config, secret_command: null }, {})).toThrow(/no secret_command/);
    expect(() => resolveToken(config, {}, () => ({ status: 3 }))).toThrow(/exit code 3/);
    expect(() => resolveToken(config, {}, () => ({ status: null, error: Object.assign(new Error("x"), { code: "ENOENT" }) }))).toThrow(/ENOENT/);
    expect(() => resolveToken(config, {}, () => ({ status: 0, stdout: "two words" }))).toThrow(/no usable token/);
    expect(() => resolveToken(config, {}, () => ({ status: 0, stdout: "  " }))).toThrow(/no usable token/);
  });
});

describe("notifier command", () => {
  const message = { title: "Disk full", body: "100 percent", level: "critical", link: "https://example.com/a?b=1&c=2" };

  it("passes Windows text as base64 to the helper, and drops a link that is not https", () => {
    const command = notifyCommand("win32", message, "C:\\agent", { SystemRoot: "C:\\Windows" });
    expect(command?.file).toBe(join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
    const args = command?.args ?? [];
    const value = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
    expect(Buffer.from(value("-Title64"), "base64").toString()).toBe("Disk full");
    expect(Buffer.from(value("-Link64"), "base64").toString()).toBe("https://example.com/a?b=1&c=2");
    expect(value("-Level")).toBe("critical");
    expect(args).toContain("Hidden");
    const unsafe = notifyCommand("win32", { ...message, link: "javascript:alert(1)" }, "C:\\agent", {});
    expect(unsafe?.args[unsafe.args.indexOf("-Link64") + 1]).toBe("");
  });

  it("tags a Windows toast with its event id so it can be closed later, and ignores an id that is not one", () => {
    const id = "0e3b8c1a-1111-4222-8333-444455556666";
    const tagged = notifyCommand("win32", { ...message, event: id }, "C:\agent", {});
    expect(tagged?.args.slice(-2)).toEqual(["-Tag", id]);
    expect(notifyCommand("win32", { ...message, event: "x; calc" }, "C:\agent", {})?.args).not.toContain("-Tag");
    expect(notifyCommand("win32", message, "C:\agent", {})?.args).not.toContain("-Tag");
  });

  it("builds the close command only on Windows and only for a real event id", async () => {
    const id = "0e3b8c1a-1111-4222-8333-444455556666";
    const command = clearCommand("win32", id, "C:\agent", { SystemRoot: "C:\Windows" });
    expect(command?.args).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", join("C:\agent", "toast-clear.ps1"), "-Tag", id]);
    expect(clearCommand("darwin", id)).toBeUndefined();
    expect(clearCommand("win32", "../../x")).toBeUndefined();
    expect(await clearToast(id, { os: "linux" })).toEqual({ ok: false, detail: "clear_unsupported" });
  });

  it("passes macOS text as arguments, never inside the script", () => {
    const command = notifyCommand("darwin", { title: 'a"b', body: "$(rm -rf /)", level: "info" });
    expect(command?.file).toBe("osascript");
    expect(command?.args.slice(-3)).toEqual(['a"b', "$(rm -rf /)", ""]);
    expect(command?.args.join(" ")).not.toContain("rm -rf /)\"");
  });

  it("has no notifier on other systems, and bounds the text", () => {
    expect(notifyCommand("linux", message)).toBeUndefined();
    const long = notifyCommand("darwin", { title: "t".repeat(500), body: "b".repeat(5000) });
    expect(long?.args[long.args.length - 3]?.length).toBe(120);
    expect(long?.args[long.args.length - 2]?.length).toBe(600);
  });
});

type Child = { kill(): void; on(event: string, listener: (code?: number) => void): void };
const childThat = (script: (emit: (event: string, code?: number) => void) => void): Child => {
  const listeners = new Map<string, (code?: number) => void>();
  queueMicrotask(() => script((event, code) => listeners.get(event)?.(code)));
  return { kill() {}, on(event, listener) { listeners.set(event, listener); } };
};

describe("showToast", () => {
  const toast: ToastMessage = { title: "t", body: "b", level: "info" };
  const EVENT = "0e3b8c1a-1111-4222-8333-444455556666";
  /** A helper that prints lines on stdout the way toast.ps1 does while it waits for a click. */
  const listener = () => {
    const out: ((chunk: string) => void)[] = [];
    const exits: ((code?: number) => void)[] = [];
    let killed = false;
    const child = { kill() { killed = true; }, on(event: string, fn: (code?: number) => void) { if (event === "exit") exits.push(fn); }, stdout: { setEncoding() {}, on(_event: "data", fn: (chunk: string) => void) { out.push(fn); } } };
    return { child, say: (text: string) => out.forEach((fn) => fn(text)), exit: (code = 0) => exits.forEach((fn) => fn(code)), killed: () => killed };
  };
  it("waits for a click on Windows when asked, answers ok as soon as the helper says shown, and reports the click", async () => {
    const helper = listener();
    const clicks: string[] = [];
    let args: string[] = [];
    const shown = showToast({ ...toast, event: EVENT }, { os: "win32", launch: (_file, a) => ((args = a), helper.child), onClick: (event) => clicks.push(event) });
    helper.say("sho");
    helper.say("wn\nclicked\n");
    expect(await shown).toEqual({ ok: true, detail: "" });
    expect(clicks).toEqual([EVENT]);
    expect(args).toContain("-WaitS");
    expect(args[args.indexOf("-WaitS") + 1]).toBe(String(CLICK_WAIT_S));
    expect(helper.killed()).toBe(false);
    helper.exit();
  });
  it("does not wait without a click handler, an event id, or Windows", async () => {
    const a: string[][] = [];
    await showToast({ ...toast, event: EVENT }, { os: "win32", launch: (_f, args) => (a.push(args), childThat((emit) => emit("exit", 0))) });
    await showToast(toast, { os: "win32", onClick: () => {}, launch: (_f, args) => (a.push(args), childThat((emit) => emit("exit", 0))) });
    expect(a.flat()).not.toContain("-WaitS");
    expect(await showToast({ ...toast, event: EVENT }, { os: "darwin", onClick: () => {}, launch: () => childThat((emit) => emit("exit", 0)) })).toEqual({ ok: true, detail: "" });
  });
  it("stops the helper that was waiting on an event when its toast is closed elsewhere, and when the same event shows again", async () => {
    const first = listener();
    void showToast({ ...toast, event: EVENT }, { os: "win32", launch: () => first.child, onClick: () => {} });
    first.say("shown\n");
    await clearToast(EVENT, { os: "win32", launch: () => childThat((emit) => emit("exit", 0)) });
    expect(first.killed()).toBe(true);
    const older = listener();
    const newer = listener();
    void showToast({ ...toast, event: EVENT }, { os: "win32", launch: () => older.child, onClick: () => {} });
    void showToast({ ...toast, event: EVENT }, { os: "win32", launch: () => newer.child, onClick: () => {} });
    expect(older.killed()).toBe(true);
    expect(newer.killed()).toBe(false);
    newer.say("shown\n");
    await clearToast(EVENT, { os: "win32", launch: () => childThat((emit) => emit("exit", 0)) });
  });
  it("keeps at most two helpers waiting, stopping the oldest", async () => {
    const helpers = Array.from({ length: 3 }, () => listener());
    helpers.forEach((helper, index) => void showToast({ ...toast, event: `0e3b8c1a-1111-4222-8333-44445555${String(index).padStart(4, "0")}` }, { os: "win32", launch: () => helper.child, onClick: () => {} }));
    expect(helpers.map((helper) => helper.killed())).toEqual([true, false, false]);
    for (const [index] of helpers.entries()) await clearToast(`0e3b8c1a-1111-4222-8333-44445555${String(index).padStart(4, "0")}`, { os: "win32", launch: () => childThat((emit) => emit("exit", 0)) });
  });
  it("is ok when the helper exits 0, failed on a nonzero exit or a start error", async () => {
    expect(await showToast(toast, { os: "win32", launch: () => childThat((emit) => emit("exit", 0)) })).toEqual({ ok: true, detail: "" });
    expect(await showToast(toast, { os: "win32", launch: () => childThat((emit) => emit("exit", 1)) })).toEqual({ ok: false, detail: "toast_failed" });
    expect(await showToast(toast, { os: "win32", launch: () => childThat((emit) => emit("error")) })).toEqual({ ok: false, detail: "toast_failed" });
    expect(await showToast(toast, { os: "win32", launch: () => { throw new Error("spawn"); } })).toEqual({ ok: false, detail: "toast_failed" });
  });
  it("kills a helper that does not finish and reports no notifier elsewhere", async () => {
    let killed = false;
    const hung = (): Child => ({ kill() { killed = true; }, on() {} });
    expect(await showToast(toast, { os: "win32", launch: hung, limitMs: 20 })).toEqual({ ok: false, detail: "toast_timeout" });
    expect(killed).toBe(true);
    expect(await showToast(toast, { os: "linux" })).toEqual({ ok: false, detail: "toast_unsupported" });
  });
});

class FakeSocket {
  static instances: FakeSocket[] = [];
  readonly sent: string[] = [];
  closed: number | null = null;
  private readonly listeners = new Map<string, Listener[]>();
  constructor(readonly url: string, readonly options?: { headers?: Record<string, string> }) {
    FakeSocket.instances.push(this);
  }
  send(data: string) { this.sent.push(data); }
  close(code = 1000) {
    if (this.closed === null) {
      this.closed = code;
      this.emit("close", {});
    }
  }
  addEventListener(type: string, listener: Listener) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  emit(type: string, event: { data?: unknown }) { for (const listener of this.listeners.get(type) ?? []) listener(event); }
  json() { return this.sent.filter((text) => text !== "ping").map((text) => JSON.parse(text) as Record<string, unknown>); }
}

describe("connection loop", () => {
  let now: number;
  let queue: { at: number; fn: () => void; id: number }[];
  let nextId: number;
  let logs: string[];
  let offFlag: boolean;
  let tokenCalls: number;
  const secret = "agent-token-secret-placeholder";
  const config: AgentConfig = { url: "https://cresset.example.com/", machine: "alpha", token_key: "K", secret_command: null, dir: "", ...noExtras };

  const flush = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const advance = async (ms: number) => {
    const target = now + ms;
    for (;;) {
      queue.sort((a, b) => a.at - b.at);
      const next = queue[0];
      if (next === undefined || next.at > target) break;
      queue.shift();
      now = next.at;
      next.fn();
      await flush();
    }
    now = target;
    await flush();
  };
  const make = (toast: (message: ToastMessage, onClick?: (event: string) => void) => Promise<{ ok: boolean; detail: string }> = async () => ({ ok: true, detail: "" }), clearToast: (event: string) => Promise<{ ok: boolean; detail: string }> = async () => ({ ok: true, detail: "" })) =>
    createAgent(config, {
      clearToast,
      WebSocketImpl: FakeSocket as unknown as SocketConstructor,
      token: () => (tokenCalls += 1, secret),
      toast,
      log: (text) => logs.push(text),
      off: () => offFlag,
      setTimeout: (fn, ms) => { const id = nextId++; queue.push({ at: now + ms, fn, id }); return id; },
      clearTimeout: (id) => { queue = queue.filter((entry) => entry.id !== id); },
      now: () => now,
      random: () => 0.5,
      os: "windows",
    });
  const open = async () => {
    const socket = FakeSocket.instances.at(-1)!;
    socket.emit("open", {});
    await flush();
    return socket;
  };

  beforeEach(() => {
    now = 1_000_000;
    queue = [];
    nextId = 1;
    logs = [];
    offFlag = false;
    tokenCalls = 0;
    FakeSocket.instances = [];
  });

  it("connects with the bearer token to the agent path and says hello", async () => {
    const agent = make();
    void agent.run();
    await flush();
    const socket = await open();
    expect(socket.url).toBe("wss://cresset.example.com/v1/agent/ws");
    expect(socket.options?.headers?.Authorization).toBe(`Bearer ${secret}`);
    expect(socket.json()[0]).toMatchObject({ t: "hello", os: "windows", toast: true });
    agent.stop();
  });

  it("pings every 30 seconds and sends a full heartbeat every 5 minutes", async () => {
    const agent = make();
    void agent.run();
    await flush();
    const socket = await open();
    for (let i = 0; i < 10; i += 1) {
      await advance(PING_MS);
      socket.emit("message", { data: "pong" });
    }
    expect(socket.sent.filter((text) => text === "ping").length).toBe(10);
    const beats = socket.json().filter((message) => message.t === "hb");
    expect(beats.length).toBe(1);
    expect(beats[0]).toMatchObject({ os: "windows", uptime_s: HEARTBEAT_MS / 1000 });
    agent.stop();
  });

  it("shows a toast and acknowledges it, with the failure detail when it did not show", async () => {
    let result = { ok: true, detail: "" };
    const shown: string[] = [];
    const agent = make(async (message) => (shown.push(String(message.title)), result));
    void agent.run();
    await flush();
    const socket = await open();
    socket.emit("message", { data: JSON.stringify({ t: "toast", id: "a1", title: "Hello", body: "", level: "info" }) });
    await flush();
    result = { ok: false, detail: "toast_failed" };
    socket.emit("message", { data: JSON.stringify({ t: "toast", id: "a2", title: "Again", body: "", level: "info" }) });
    await flush();
    socket.emit("message", { data: "garbage" });
    socket.emit("message", { data: JSON.stringify({ t: "toast" }) });
    socket.emit("message", { data: JSON.stringify({ t: "other", id: "x" }) });
    await flush();
    expect(shown).toEqual(["Hello", "Again"]);
    expect(socket.json().filter((message) => message.t === "ack")).toEqual([{ t: "ack", id: "a1", ok: true, detail: "" }, { t: "ack", id: "a2", ok: false, detail: "toast_failed" }]);
    agent.stop();
  });

  it("sends a toast_click to the Hub when the owner clicks a toast, and not while off", async () => {
    let click: ((event: string) => void) | undefined;
    const agent = make(async (_message, onClick) => ((click = onClick), { ok: true, detail: "" }));
    void agent.run();
    await flush();
    const socket = await open();
    socket.emit("message", { data: JSON.stringify({ t: "toast", id: "a1", title: "Hello", body: "", level: "info", event: "0e3b8c1a-1111-4222-8333-444455556666" }) });
    await flush();
    click?.("0e3b8c1a-1111-4222-8333-444455556666");
    expect(socket.json().filter((message) => message.t === "toast_click")).toEqual([{ t: "toast_click", event: "0e3b8c1a-1111-4222-8333-444455556666" }]);
    offFlag = true;
    click?.("0e3b8c1a-1111-4222-8333-444455556666");
    expect(socket.json().filter((message) => message.t === "toast_click")).toHaveLength(1);
    agent.stop();
  });

  it("closes the toast for an event when told one was handled elsewhere, never answers, and does nothing while off", async () => {
    const closed: string[] = [];
    const agent = make(undefined, async (event) => (closed.push(event), { ok: true, detail: "" }));
    void agent.run();
    await flush();
    const socket = await open();
    const sent = socket.sent.length;
    socket.emit("message", { data: JSON.stringify({ t: "toast_clear", event: "0e3b8c1a-1111-4222-8333-444455556666" }) });
    await flush();
    expect(closed).toEqual(["0e3b8c1a-1111-4222-8333-444455556666"]);
    expect(socket.sent.length).toBe(sent);
    offFlag = true;
    socket.emit("message", { data: JSON.stringify({ t: "toast_clear", event: "0e3b8c1a-1111-4222-8333-444455556666" }) });
    await flush();
    expect(closed).toHaveLength(1);
    agent.stop();
  });

  it("answers a toast with agent_off and shows nothing while the off switch is set, then disconnects", async () => {
    const shown: string[] = [];
    const agent = make(async (message) => (shown.push(String(message.title)), { ok: true, detail: "" }));
    void agent.run();
    await flush();
    const socket = await open();
    offFlag = true;
    socket.emit("message", { data: JSON.stringify({ t: "toast", id: "z", title: "No", body: "", level: "info" }) });
    await flush();
    expect(shown).toEqual([]);
    expect(socket.json().at(-1)).toEqual({ t: "ack", id: "z", ok: false, detail: "agent_off" });
    await advance(PING_MS);
    expect(socket.closed).toBe(1000);
    const count = FakeSocket.instances.length;
    await advance(5 * 60_000);
    expect(FakeSocket.instances.length).toBe(count);
    offFlag = false;
    await advance(PING_MS);
    await advance(PING_MS);
    expect(FakeSocket.instances.length).toBeGreaterThan(count);
    agent.stop();
  });

  it("closes a connection that stops answering pings and reconnects", async () => {
    const agent = make();
    void agent.run();
    await flush();
    const first = await open();
    await advance(DEAD_MS + PING_MS);
    expect(first.closed).toBe(4000);
    await advance(2_000);
    expect(FakeSocket.instances.length).toBe(2);
    agent.stop();
  });

  it("backs off between failed attempts, resets after a stable connection, and refetches the token after a refused upgrade", async () => {
    const agent = make();
    void agent.run();
    await flush();
    expect(tokenCalls).toBe(1);
    const waits: number[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const socket = FakeSocket.instances.at(-1)!;
      const before = FakeSocket.instances.length;
      socket.emit("error", {});
      socket.close(1006);
      await flush();
      const wait = BACKOFF_MS[attempt]!;
      waits.push(wait);
      await advance(wait - 1);
      expect(FakeSocket.instances.length).toBe(before);
      await advance(2);
      expect(FakeSocket.instances.length).toBe(before + 1);
    }
    expect(tokenCalls).toBe(4);
    const stable = await open();
    await advance(61_000);
    stable.emit("message", { data: "pong" });
    stable.close(1006);
    await flush();
    await advance(BACKOFF_MS[0]! + 2);
    expect(FakeSocket.instances.length).toBe(5);
    agent.stop();
  });

  it("never writes the token to the log", async () => {
    const agent = make();
    void agent.run();
    await flush();
    const socket = await open();
    socket.close(1006);
    await flush();
    agent.stop();
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join("\n")).not.toContain(secret);
  });

  it("stops when asked, even while waiting to reconnect", async () => {
    const agent = make();
    const done = agent.run();
    await flush();
    FakeSocket.instances.at(-1)!.close(1006);
    await flush();
    agent.stop();
    await expect(done).resolves.toBeUndefined();
  });
});

describe("off switch file", () => {
  it("is on while a file named off exists", () => {
    expect(offSwitch(dir)).toBe(false);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "off"), "");
    expect(offSwitch(dir)).toBe(true);
  });
});
