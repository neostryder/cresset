import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handlerEnv, investigateOnce, parseInvestigations, reportFor, runHandler } from "../agent/runner.mjs";
import type { HandlerRun } from "../agent/runner.mjs";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cresset-runner-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const script = (name: string, source: string) => {
  const path = join(dir, name);
  writeFileSync(path, source);
  return path;
};
const node = process.execPath;
const env = { ...process.env } as Record<string, string | undefined>;

describe("investigation config", () => {
  it("defaults to no handler, so nothing is claimed", () => {
    expect(parseInvestigations(undefined).handler).toBeNull();
    expect(parseInvestigations({}).handler).toBeNull();
  });

  it("takes a handler only as a list of program and arguments, and checks the limits", () => {
    expect(parseInvestigations({ handler: ["node", "h.mjs"], timeout_s: 60 })).toMatchObject({ handler: ["node", "h.mjs"], timeout_s: 60 });
    expect(() => parseInvestigations({ handler: "node h.mjs" })).toThrow(/handler/);
    expect(() => parseInvestigations({ handler: [] })).toThrow(/handler/);
    expect(() => parseInvestigations({ handler: ["node", ""] })).toThrow(/handler/);
    expect(() => parseInvestigations({ timeout_s: 1 })).toThrow(/timeout_s/);
    expect(() => parseInvestigations({ poll_s: 5 })).toThrow(/poll_s/);
    expect(() => parseInvestigations({ env: { A: 1 } })).toThrow(/env/);
  });
});

describe("handler environment", () => {
  it("drops anything that looks like a credential and adds the two identifiers", () => {
    const out = handlerEnv({ PATH: "/bin", CRESSET_AGENT_ALPHA_TOKEN: "x", GITHUB_TOKEN: "y", MY_PASSWORD: "z", AWS_SECRET_ACCESS_KEY: "k", HOME: "/h" }, { OWN: "1" }, { investigation: "inv_1", event: "evt_1" });
    expect(Object.keys(out).sort()).toEqual(["CRESSET_EVENT_ID", "CRESSET_INVESTIGATION_ID", "HOME", "OWN", "PATH"]);
    expect(out.CRESSET_INVESTIGATION_ID).toBe("inv_1");
  });
});

describe("running a handler", () => {
  it("passes the event on standard input as JSON and returns its output", async () => {
    const path = script("echo.mjs", 'let t="";process.stdin.on("data",c=>t+=c).on("end",()=>{const j=JSON.parse(t);console.log(JSON.stringify({state:"needs_human",summary:"saw "+j.packet.title}))})');
    const run = await runHandler([node, path], { investigation_id: "i", packet: { title: "disk low" } }, { timeoutMs: 20_000, env });
    expect(run).toMatchObject({ code: 0, timedOut: false, error: null });
    expect(reportFor(run, 20)).toEqual({ state: "needs_human", summary: "saw disk low" });
  });

  it("never lets event text reach a shell or the argument list, whatever it contains", async () => {
    const marker = join(dir, "pwned.txt");
    const hostile = [`$(node -e "require('fs').writeFileSync('${marker.replaceAll("\\", "/")}','x')")`, "`touch pwned`", "; rm -rf /", "&& echo hi", "| cat", '"; process.exit(9); "', "{input}", "\n--eval=1"].join(" ");
    const path = script("check.mjs", 'let t="";process.stdin.on("data",c=>t+=c).on("end",()=>{console.log(JSON.stringify({state:"needs_human",summary:JSON.stringify({args:process.argv.slice(2),len:t.length,has:t.includes("rm -rf")})}))})');
    const run = await runHandler([node, path, "fixed-arg"], { packet: { title: hostile, body: hostile } }, { timeoutMs: 20_000, env });
    expect(run.code).toBe(0);
    const seen = JSON.parse(JSON.parse(run.stdout.trim()).summary) as { args: string[]; has: boolean };
    expect(seen.args).toEqual(["fixed-arg"]);
    expect(seen.has).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it("writes the event to an owner-only temp file for an {input} argument, and removes it afterward", async () => {
    const path = script("file.mjs", 'const fs=require("fs");const p=process.argv[2];const j=JSON.parse(fs.readFileSync(p,"utf8"));console.log(JSON.stringify({state:"fixed",summary:"read "+j.packet.n+" from "+require("path").basename(p)}));console.error(p)');
    const cjs = join(dir, "file.cjs");
    writeFileSync(cjs, readFileSync(path, "utf8"));
    const run = await runHandler([node, cjs, "{input}"], { packet: { n: 7 } }, { timeoutMs: 20_000, env });
    expect(run.code).toBe(0);
    expect(reportFor(run, 20)).toEqual({ state: "fixed", summary: "read 7 from event.json" });
    expect(existsSync(run.stderr.trim())).toBe(false);
  });

  it("stops a handler at the time limit, reports a timeout, and does not hang", async () => {
    const path = script("slow.mjs", "setTimeout(()=>{},60000)");
    const started = Date.now();
    const run = await runHandler([node, path], { packet: {} }, { timeoutMs: 400, env });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(run.timedOut).toBe(true);
    expect(reportFor(run, 1)).toMatchObject({ state: "failed" });
    expect(reportFor(run, 1).summary).toMatch(/stopped/);
  });

  it("reports a program that does not exist as a failure, not a crash", async () => {
    const run = await runHandler([join(dir, "no-such-program")], { packet: {} }, { timeoutMs: 5_000, env });
    expect(run.error).not.toBeNull();
    expect(reportFor(run, 5).state).toBe("failed");
  });

  it("gives the handler the scrubbed environment, so a token in the agent's own environment never reaches it", async () => {
    const path = script("env.mjs", "console.log(JSON.stringify({state:'needs_human',summary:Object.keys(process.env).filter(k=>/TOKEN|^CRESSET_/i.test(k)).sort().join(',')}))");
    const out = handlerEnv({ ...process.env, CRESSET_AGENT_ALPHA_TOKEN: "hidden-value", PATH: process.env.PATH ?? "" }, {}, { investigation: "i1", event: "e1" });
    const run = await runHandler([node, path], { packet: {} }, { timeoutMs: 20_000, env: out });
    expect(reportFor(run, 20).summary).toBe("CRESSET_EVENT_ID,CRESSET_INVESTIGATION_ID");
    expect(run.stdout).not.toMatch(/hidden-value/);
  });
});

describe("turning a run into a report", () => {
  const base: HandlerRun = { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, error: null };
  it("never closes an event unless the handler says fixed, and asks a person when it gives no result", () => {
    expect(reportFor({ ...base, stdout: "all done\n" }, 5)).toEqual({ state: "needs_human", summary: "all done" });
    expect(reportFor({ ...base, stdout: "" }, 5).state).toBe("needs_human");
    expect(reportFor({ ...base, stdout: '{"state":"fixed"}' }, 5).state).toBe("needs_human");
    expect(reportFor({ ...base, stdout: '{"state":"fixed","summary":"restarted it"}' }, 5)).toEqual({ state: "fixed", summary: "restarted it" });
    expect(reportFor({ ...base, stdout: '{"state":"nonsense","summary":"x"}' }, 5).state).toBe("needs_human");
  });

  it("reports a nonzero exit as failed with the last line of the error", () => {
    expect(reportFor({ ...base, code: 3, stderr: "boom\nreal reason\n" }, 5)).toEqual({ state: "failed", summary: "The handler exited with code 3. real reason" });
  });

  it("strips control characters from handler output", () => {
    expect(reportFor({ ...base, stdout: "a\u0007b\u001bc" }, 5).summary).toBe("a b c");
  });
});

describe("the polling step", () => {
  type Call = { method: string; path: string; body?: unknown };
  const fakeApi = (script: Record<string, { status: number; json: unknown }[]>) => {
    const calls: Call[] = [];
    const api = async (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      const key = `${method} ${path.split("?")[0]!.replace(/inv_[a-z0-9]+/, ":id")}`;
      const queue = script[key] ?? [{ status: 404, json: null }];
      return queue.length > 1 ? queue.shift()! : queue[0]!;
    };
    return { api, calls };
  };
  const listed = (...items: { id: string; event_id: string; state: string; requested_at: string }[]) => ({ status: 200, json: { investigations: items } });
  const handlerPath = () => script("ok.mjs", 'let t="";process.stdin.on("data",c=>t+=c).on("end",()=>console.log(JSON.stringify({state:"fixed",summary:"handled "+JSON.parse(t).investigation_id})))');

  it("claims nothing and makes no call when no handler is configured", async () => {
    const { api, calls } = fakeApi({});
    const result = await investigateOnce({ api, handler: null as unknown as string[], timeoutS: 5 });
    expect(result).toEqual({ did: "none", reason: "no_handler" });
    expect(calls).toHaveLength(0);
  });

  it("lists, claims the oldest requested one, runs the handler, and reports", async () => {
    const { api, calls } = fakeApi({
      "GET /v1/investigations": [listed({ id: "inv_b", event_id: "evt_2", state: "requested", requested_at: "2026-11-14T10:00:00Z" }, { id: "inv_a", event_id: "evt_1", state: "requested", requested_at: "2026-11-14T09:00:00Z" }, { id: "inv_c", event_id: "evt_3", state: "claimed", requested_at: "2026-11-14T08:00:00Z" })],
      "POST /v1/investigations/:id/claim": [{ status: 200, json: { packet: { title: "t" } } }],
      "POST /v1/investigations/:id/report": [{ status: 200, json: {} }],
    });
    const result = await investigateOnce({ api, handler: [node, handlerPath()], timeoutS: 20, parentEnv: env });
    expect(result).toMatchObject({ did: "ran", id: "inv_a", state: "fixed", report: 200 });
    expect(calls.map((call) => `${call.method} ${call.path.split("?")[0]}`)).toEqual(["GET /v1/investigations", "POST /v1/investigations/inv_a/claim", "POST /v1/investigations/inv_a/report"]);
    expect(calls[2]!.body).toEqual({ state: "fixed", summary: "handled inv_a" });
  });

  it("skips one another machine already claimed and moves to the next", async () => {
    const { api, calls } = fakeApi({
      "GET /v1/investigations": [listed({ id: "inv_a", event_id: "e1", state: "requested", requested_at: "1" }, { id: "inv_b", event_id: "e2", state: "requested", requested_at: "2" })],
      "POST /v1/investigations/:id/claim": [{ status: 409, json: null }, { status: 200, json: { packet: {} } }],
      "POST /v1/investigations/:id/report": [{ status: 200, json: {} }],
    });
    const result = await investigateOnce({ api, handler: [node, handlerPath()], timeoutS: 20, parentEnv: env });
    expect(result).toMatchObject({ did: "ran", id: "inv_b" });
    expect(calls.filter((call) => call.path.endsWith("/claim"))).toHaveLength(2);
  });

  it("does nothing when the Worker has nothing requested or the list call fails", async () => {
    const empty = fakeApi({ "GET /v1/investigations": [listed()] });
    expect(await investigateOnce({ api: empty.api, handler: [node, handlerPath()], timeoutS: 5 })).toEqual({ did: "none", reason: "nothing_requested" });
    const down = fakeApi({ "GET /v1/investigations": [{ status: 0, json: null }] });
    expect(await investigateOnce({ api: down.api, handler: [node, handlerPath()], timeoutS: 5 })).toEqual({ did: "none", reason: "list_0" });
  });

  it("retries a report that failed on the Worker's side, so an outage does not leave the investigation claimed", async () => {
    const { api, calls } = fakeApi({
      "GET /v1/investigations": [listed({ id: "inv_a", event_id: "e1", state: "requested", requested_at: "1" })],
      "POST /v1/investigations/:id/claim": [{ status: 200, json: { packet: {} } }],
      "POST /v1/investigations/:id/report": [{ status: 503, json: null }, { status: 0, json: null }, { status: 200, json: {} }],
    });
    const pauses: number[] = [];
    const result = await investigateOnce({ api, handler: [node, handlerPath()], timeoutS: 20, parentEnv: env, pause: async (ms) => void pauses.push(ms) });
    expect(result).toMatchObject({ did: "ran", report: 200 });
    expect(calls.filter((call) => call.path.endsWith("/report"))).toHaveLength(3);
    expect(pauses).toEqual([2000, 5000]);
  });

  it("reports a handler timeout as failed through the same path", async () => {
    const slow = script("slow2.mjs", "setTimeout(()=>{},60000)");
    const { api, calls } = fakeApi({
      "GET /v1/investigations": [listed({ id: "inv_a", event_id: "e1", state: "requested", requested_at: "1" })],
      "POST /v1/investigations/:id/claim": [{ status: 200, json: { packet: {} } }],
      "POST /v1/investigations/:id/report": [{ status: 200, json: {} }],
    });
    const runner = investigateOnce({ api, handler: [node, slow], timeoutS: 5, parentEnv: env });
    const result = await Promise.race([runner, new Promise<null>((resolve) => setTimeout(() => resolve(null), 30_000))]);
    expect(result).toMatchObject({ did: "ran", state: "failed" });
    expect((calls.at(-1)!.body as { summary: string }).summary).toMatch(/longer than 5 seconds/);
  }, 40_000);
});
