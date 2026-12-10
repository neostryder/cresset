// Runs the real agent process against a local stand-in for the Worker, kills it with no warning while events wait in the spool, and checks that every
// event still arrives, in order, once the Worker is back. The WebSocket side is not served here: the agent just keeps retrying it, as it would offline.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const AGENT = join(process.cwd(), "agent", "cresset-agent.mjs");
const SECRET = "chaos-secret-".padEnd(48, "z");
const TOKEN = "chaos-test-token";

let dir: string;
let worker: Server;
let workerPort: number;
let mode: "down" | "up";
let received: { title: string; count: unknown }[];
let children: ChildProcess[];

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as { port: number }).port;
      probe.close(() => resolve(port));
    });
  });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "cresset-chaos-"));
  mode = "down";
  received = [];
  children = [];
  worker = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (mode === "down" || req.url !== "/v1/events" || req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(503).end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { title: string; count?: unknown };
      received.push({ title: body.title, count: body.count });
      res.writeHead(201, { "Content-Type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => worker.listen(0, "127.0.0.1", resolve));
  workerPort = (worker.address() as { port: number }).port;
});

afterEach(async () => {
  for (const child of children) child.kill("SIGKILL");
  await new Promise<void>((resolve) => worker.close(() => resolve()));
  worker.closeAllConnections();
  // The killed agent may still hold files for a moment on Windows.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
});

const configure = (intakePort: number) => {
  writeFileSync(join(dir, "config.json"), JSON.stringify({ url: `http://127.0.0.1:${workerPort}`, machine: "chaos", token_key: "CHAOS_TEST_TOKEN", intake: { enabled: true, port: intakePort } }));
  writeFileSync(join(dir, "intake.secret"), SECRET);
  // The agent refuses a secret other users can read, so the file gets the same owner-only permissions the installer gives it.
  if (process.platform === "win32") {
    const user = process.env.USERNAME ?? "";
    const result = spawnSync("icacls.exe", [join(dir, "intake.secret"), "/inheritance:r", "/grant:r", `${user}:F`], { windowsHide: true, encoding: "utf8" });
    if (result.status !== 0) throw new Error("could not restrict the test secret file");
  } else chmodSync(join(dir, "intake.secret"), 0o600);
};

const startAgent = () => {
  const child = spawn(process.execPath, [AGENT], { env: { ...process.env, CRESSET_AGENT_HOME: dir, CHAOS_TEST_TOKEN: TOKEN }, windowsHide: true, detached: true, stdio: "ignore" });
  children.push(child);
  return child;
};

const kill = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
  });

type Reply = { status: number; json: Record<string, unknown> };
const call = (port: number, method: string, path: string, body?: unknown): Promise<Reply> =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown> }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });

const until = async (what: string, check: () => Promise<boolean> | boolean, ms = 30_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
};

const ready = (port: number) =>
  until("the intake", async () => {
    try {
      return (await call(port, "GET", "/v1/health")).status === 200;
    } catch {
      return false;
    }
  });

const post = (port: number, n: number) => call(port, "POST", "/v1/events", { title: `chaos ${String(n).padStart(3, "0")}`, fingerprint: `chaos-${n}`, idempotency_key: `chaos-key-${n}` });
const queued = () => readdirSync(join(dir, "spool", "queue")).filter((name) => name.endsWith(".json")).length;

describe("chaos: kill the agent while events wait in the spool", () => {
  it("loses nothing and keeps the order when the agent is killed while the Worker is down", async () => {
    const port = await freePort();
    configure(port);
    const first = startAgent();
    await ready(port);
    for (let n = 1; n <= 40; n += 1) expect((await post(port, n)).status).toBe(202);
    // An exact repeat from a script that retried is recognized and not queued twice.
    expect((await post(port, 7)).json).toMatchObject({ status: "duplicate" });
    expect(queued()).toBe(40);
    expect(received).toHaveLength(0);

    await kill(first);
    // Everything that was accepted is on disk, in files, after the kill.
    expect(queued()).toBe(40);

    mode = "up";
    const second = startAgent();
    await ready(port);
    await until("all 40 events", () => received.length >= 40);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(received.map((entry) => entry.title)).toEqual(Array.from({ length: 40 }, (_, i) => `chaos ${String(i + 1).padStart(3, "0")}`));
    expect(queued()).toBe(0);
    await kill(second);
  }, 90_000);

  it("loses nothing when the agent is killed again and again while the Worker comes and goes", async () => {
    const port = await freePort();
    configure(port);
    let agent = startAgent();
    await ready(port);
    mode = "up";
    let next = 1;
    for (let round = 0; round < 3; round += 1) {
      mode = round % 2 === 0 ? "down" : "up";
      for (let i = 0; i < 20; i += 1) expect((await post(port, next++)).status).toBe(202);
      await kill(agent);
      agent = startAgent();
      await ready(port);
    }
    mode = "up";
    await until("all 60 events", () => new Set(received.map((entry) => entry.title)).size >= 60);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const titles = received.map((entry) => entry.title);
    const expected = Array.from({ length: 60 }, (_, i) => `chaos ${String(i + 1).padStart(3, "0")}`);
    // Nothing is missing. A kill in the instant between the Worker accepting an event and the agent deleting its file can send that one event again:
    // delivery is at least once, so duplicates are allowed, but only a handful and never out of order.
    expect(new Set(titles)).toEqual(new Set(expected));
    expect(titles.length - expected.length).toBeLessThanOrEqual(3);
    const firstSeen = expected.map((title) => titles.indexOf(title));
    expect(firstSeen).toEqual([...firstSeen].sort((a, b) => a - b));
    await kill(agent);
  }, 120_000);

  it("keeps the hold switch across a restart: events are accepted and kept, but none are sent", async () => {
    const port = await freePort();
    configure(port);
    mode = "up";
    writeFileSync(join(dir, "hold"), "");
    const agent = startAgent();
    await ready(port);
    for (let n = 1; n <= 5; n += 1) expect((await post(port, n)).status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(received).toHaveLength(0);
    expect((await call(port, "GET", "/v1/health")).json).toMatchObject({ depth: 5 });
    rmSync(join(dir, "hold"));
    await until("the held events", () => received.length >= 5, 40_000);
    expect(received.map((entry) => entry.title)).toEqual(["chaos 001", "chaos 002", "chaos 003", "chaos 004", "chaos 005"]);
    await kill(agent);
  }, 90_000);
});
