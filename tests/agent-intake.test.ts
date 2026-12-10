import { request } from "node:http";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_BODY, SECRET_FILE, createIntake, loadSecret, normalizeIntakeEvent, sameSecret, windowsAclOpen } from "../agent/intake.mjs";

const SECRET = "s".repeat(40);
let dir: string;
let stop: (() => Promise<void>) | null = null;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cresset-intake-"));
});
afterEach(async () => {
  if (stop !== null) await stop();
  stop = null;
  rmSync(dir, { recursive: true, force: true });
});

type Reply = { status: number; json: Record<string, unknown> };
const call = (port: number, options: { method?: string; path?: string; headers?: Record<string, string>; body?: string | Buffer; auth?: string | null } = {}): Promise<Reply> =>
  new Promise((resolve, reject) => {
    const headers: Record<string, string> = { "Content-Type": "application/json", ...options.headers };
    if (options.auth !== null) headers.Authorization = `Bearer ${options.auth ?? SECRET}`;
    const req = request({ host: "127.0.0.1", port, method: options.method ?? "POST", path: options.path ?? "/v1/events", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown> }));
    });
    req.on("error", reject);
    req.end(options.body);
  });

const start = async (submit?: (event: Record<string, unknown>, key: string | null) => { status: string }) => {
  const submitted: { event: Record<string, unknown>; key: string | null }[] = [];
  const intake = createIntake({
    secret: SECRET,
    port: 0,
    machine: "alpha",
    submit: submit ?? ((event, key) => (submitted.push({ event, key }), { status: "queued" })),
    stats: () => ({ depth: 2, oldest_s: 5, dead: 0 }),
  });
  const port = await intake.start();
  stop = intake.stop;
  return { port, submitted, intake };
};
const body = (extra: Record<string, unknown> = {}) => JSON.stringify({ title: "backup failed", ...extra });

describe("loopback intake auth and routing", () => {
  it("listens on the loopback address only", async () => {
    const { intake } = await start();
    const address = intake.server.address() as { address: string };
    expect(address.address).toBe("127.0.0.1");
  });

  it("accepts a post with the right secret and gives the event the machine identity", async () => {
    const { port, submitted } = await start();
    const reply = await call(port, { body: body({ idempotency_key: "run-1", severity: "error" }) });
    expect(reply.status).toBe(202);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.key).toBe("run-1");
    expect(submitted[0]!.event).toMatchObject({ host: "alpha", component: "local-intake", class: "local", title: "backup failed", description: "backup failed", severity: "error" });
    expect(submitted[0]!.event).not.toHaveProperty("idempotency_key");
  });

  it("rejects a missing, wrong, or malformed secret with 401 and does not submit", async () => {
    const { port, submitted } = await start();
    expect((await call(port, { auth: null, body: body() })).status).toBe(401);
    expect((await call(port, { auth: "wrong", body: body() })).status).toBe(401);
    expect((await call(port, { auth: SECRET.slice(0, -1), body: body() })).status).toBe(401);
    expect((await call(port, { headers: { Authorization: `Basic ${SECRET}` }, auth: null, body: body() })).status).toBe(401);
    expect(submitted).toHaveLength(0);
  });

  it("throttles after repeated bad secrets, even for the right one afterward", async () => {
    const { port, submitted } = await start();
    for (let n = 0; n < 20; n += 1) await call(port, { auth: "wrong", body: body() });
    expect((await call(port, { body: body() })).status).toBe(429);
    expect(submitted).toHaveLength(0);
  });

  it("refuses a request whose Host header is not the loopback address, which stops DNS rebinding", async () => {
    const { port, submitted } = await start();
    expect((await call(port, { headers: { Host: "evil.example.com" }, body: body() })).status).toBe(421);
    expect((await call(port, { headers: { Host: `evil.example.com:${port}` }, body: body() })).status).toBe(421);
    expect(submitted).toHaveLength(0);
  });

  it("refuses a request that carries browser cross-site headers", async () => {
    const { port, submitted } = await start();
    expect((await call(port, { headers: { Origin: "https://evil.example.com" }, body: body() })).status).toBe(403);
    expect((await call(port, { headers: { "Sec-Fetch-Site": "cross-site" }, body: body() })).status).toBe(403);
    expect(submitted).toHaveLength(0);
  });

  it("requires a JSON content type and a body under the size limit", async () => {
    const { port, submitted } = await start();
    expect((await call(port, { headers: { "Content-Type": "text/plain" }, body: body() })).status).toBe(415);
    expect((await call(port, { body: JSON.stringify({ title: "x", description: "y".repeat(MAX_BODY) }) })).status).toBe(413);
    expect(submitted).toHaveLength(0);
  });

  it("answers 400 with the problems for an invalid event, and 404 for other paths", async () => {
    const { port } = await start();
    const bad = await call(port, { body: JSON.stringify({ title: "x", severity: 9, mystery: 1 }) });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.json.problems)).toMatch(/severity/);
    expect(JSON.stringify(bad.json.problems)).toMatch(/mystery/);
    expect((await call(port, { body: "{nope" })).status).toBe(400);
    expect((await call(port, { path: "/v1/other", body: body() })).status).toBe(404);
    expect((await call(port, { method: "PUT", body: body() })).status).toBe(404);
  });

  it("answers 503 when the spool cannot take the event, so the caller knows to retry", async () => {
    const { port } = await start(() => ({ status: "full" }));
    expect((await call(port, { body: body() })).status).toBe(503);
  });

  it("answers 503 when writing the spool throws", async () => {
    const { port } = await start(() => {
      throw Object.assign(new Error("disk"), { code: "ENOSPC" });
    });
    expect((await call(port, { body: body() })).status).toBe(503);
  });

  it("reports health, with the spool depth, only to a caller with the secret", async () => {
    const { port } = await start();
    expect((await call(port, { method: "GET", path: "/v1/health", auth: null })).status).toBe(401);
    const health = await call(port, { method: "GET", path: "/v1/health" });
    expect(health.status).toBe(200);
    expect(health.json).toMatchObject({ ok: true, machine: "alpha", depth: 2, oldest_s: 5, dead: 0 });
  });

  it("compares secrets without a length shortcut that matters", () => {
    expect(sameSecret(SECRET, SECRET)).toBe(true);
    expect(sameSecret(SECRET, `${SECRET}x`)).toBe(false);
    expect(sameSecret("", SECRET)).toBe(false);
  });
});

describe("intake event rules", () => {
  it("ignores a scope field, rejects unknown fields, and trims over-long text instead of failing", () => {
    const ok = normalizeIntakeEvent({ title: "t".repeat(500), description: "d".repeat(5000), scope: "shared" }, "alpha");
    expect(ok.errors).toBeUndefined();
    if (ok.errors === undefined) {
      expect(ok.event).not.toHaveProperty("scope");
      expect((ok.event.title as string).length).toBe(120);
      expect((ok.event.description as string).length).toBe(1000);
    }
    expect(normalizeIntakeEvent({ title: "t", owner_only: false }, "alpha").errors).toEqual(["unknown field owner_only"]);
  });

  it("rejects control characters, a bad class, and a bad link", () => {
    expect(normalizeIntakeEvent({ title: "a\u0000b" }, "alpha").errors?.length).toBeGreaterThan(0);
    expect(normalizeIntakeEvent({ title: "t", class: "has space" }, "alpha").errors?.[0]).toMatch(/class/);
    expect(normalizeIntakeEvent({ title: "t", link: "javascript:alert(1)" }, "alpha").errors?.[0]).toMatch(/link/);
  });
});

describe("intake secret file", () => {
  const write = (text: string) => writeFileSync(join(dir, SECRET_FILE), text);

  it("reports a missing or weak secret by name and never returns the value in a problem", () => {
    expect(loadSecret(dir, "linux")).toEqual({ problem: "no_secret" });
    write("short");
    expect(loadSecret(dir, "linux")).toEqual({ problem: "weak_secret" });
  });

  it.runIf(process.platform !== "win32")("refuses a secret file that other users can read on macOS and Linux", () => {
    write(SECRET);
    chmodSync(join(dir, SECRET_FILE), 0o644);
    expect(loadSecret(dir, "linux")).toEqual({ problem: "secret_readable_by_others" });
    chmodSync(join(dir, SECRET_FILE), 0o600);
    expect(loadSecret(dir, "linux")).toEqual({ secret: SECRET });
  });

  it("refuses a Windows secret file whose ACL names Everyone or Users, and accepts an owner-only one", () => {
    write(SECRET);
    const open = () => ({ status: 0, stdout: `${join(dir, SECRET_FILE)} BUILTIN\\Users:(I)(RX)\n NT AUTHORITY\\SYSTEM:(I)(F)\n` });
    const closed = () => ({ status: 0, stdout: `${join(dir, SECRET_FILE)} DESKTOP\\owner:(F)\n NT AUTHORITY\\SYSTEM:(F)\n BUILTIN\\Administrators:(F)\n` });
    expect(loadSecret(dir, "win32", open)).toEqual({ problem: "secret_readable_by_others" });
    expect(loadSecret(dir, "win32", closed)).toEqual({ secret: SECRET });
    expect(windowsAclOpen("x Everyone:(R)")).toBe(true);
    expect(windowsAclOpen("x DESKTOP\\owner:(F)")).toBe(false);
  });
});
