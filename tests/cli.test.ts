import { describe, expect, it, vi } from "vitest";
import { main, plan } from "../cli/cresset.mjs";

const secret = "cra_test-token-placeholder-0123456789ABCDEFGHIJKL";
const uuid = "11111111-2222-3333-4444-555555555555";
type Env = Record<string, string | undefined>;

function run(argv: string[], reply: () => Response, env: Env = { CRESSET_URL: "https://cresset.test/", CRESSET_TOKEN: secret }) {
  const out: string[] = [];
  const err: string[] = [];
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => reply());
  const done = main(argv, env, { out: (text) => out.push(text), err: (text) => err.push(text) }, fetchMock);
  return { done, out, err, fetchMock };
}

const toolReply = (payload: unknown, isError = false): Response => Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) }], ...(isError ? { isError: true } : {}) } });

describe("cresset CLI planning", () => {
  it("maps every command to its tool", () => {
    expect(plan(["notify", "Disk full", "Only 2 GB left", "--severity", "2", "--project", "ops"])).toMatchObject({ tool: "cresset_notify", args: { title: "Disk full", description: "Only 2 GB left", severity: 2, project: "ops" } });
    expect(plan(["notify", "Hello", "--severity", "warning"]).args).toEqual({ title: "Hello", description: "Hello", severity: "warning" });
    expect(plan(["ask", "Drop it?", "--option", "yes=Yes, drop", "--option", "no=No", "--ref", "r1", "--default", "no", "--default-at", "2030-01-01T00:00:00Z"]).args).toEqual({ project: "cli", title: "Drop it?", options: [{ id: "yes", label: "Yes, drop" }, { id: "no", label: "No" }], external_ref: "r1", default_option: "no", default_at: "2030-01-01T00:00:00Z" });
    expect(plan(["events", "--state", "open", "--max-tier", "2", "--limit", "5"]).args).toEqual({ state: "open", max_tier: 2, limit: 5 });
    expect(plan(["event", uuid, "--packet"]).args).toEqual({ id: uuid, packet: true });
    expect(plan(["ack", uuid])).toMatchObject({ tool: "cresset_ack", args: { id: uuid } });
    expect(plan(["snooze", uuid, "--minutes", "30"]).args).toEqual({ id: uuid, minutes: 30 });
    expect(plan(["resolve", uuid, "Fixed it"]).args).toEqual({ id: uuid, resolution: "Fixed it" });
    expect(plan(["investigate", uuid]).tool).toBe("cresset_investigate");
    expect(plan(["status"]).tool).toBe("cresset_status");
    expect(plan(["channels"]).tool).toBe("cresset_channels");
    expect(plan(["routes"]).tool).toBe("cresset_routes");
    expect(plan(["docs"]).tool).toBe("cresset_docs");
    expect(plan(["call", "cresset_status", "--json", "{}"])).toMatchObject({ tool: "cresset_status", args: {} });
    expect(plan(["tools"]).local).toBe("tools");
  });

  it("reads changes from a file or stdin for preview and propose", () => {
    const changes = [{ op: "remove_rule", id: "x" }];
    const readText = vi.fn((file: string) => (file === "-" || file === "c.json" ? JSON.stringify(changes) : ""));
    expect(plan(["preview", "--source", "bot", "--tier", "4", "--changes-file", "c.json"], readText).args).toEqual({ source: "bot", tier: 4, changes });
    expect(plan(["propose", "--label", "Drop x", "--rationale", "Noisy", "--changes-file", "-"], readText).args).toEqual({ label: "Drop x", rationale: "Noisy", changes });
    expect(() => plan(["propose", "--label", "x"], readText)).toThrow(/changes-file/);
    expect(() => plan(["propose", "--label", "x", "--changes-file", "bad.json"], () => "{}")).toThrow(/JSON array/);
  });

  it("rejects bad usage", () => {
    expect(() => plan(["ask", "Q", "--option", "only=One"])).toThrow(/two or more/);
    expect(() => plan(["ask", "Q", "--option", "nolabel"])).toThrow(/id=Label/);
    expect(() => plan(["events", "--limit", "many"])).toThrow(/whole number/);
    expect(() => plan(["bogus"])).toThrow(/unknown command/);
    expect(() => plan(["ack"])).toThrow(/needs an id/);
    expect(() => plan(["call", "x", "--json", "[]"])).toThrow(/object/);
    expect(() => plan(["notify", "x", "--nope"])).toThrow();
  });
});

describe("cresset CLI run", () => {
  it("posts the tool call with the bearer token and prints the JSON result", async () => {
    const { done, out, err, fetchMock } = run(["status"], () => toolReply({ scope: "agent", name: "bot" }));
    expect(await done).toBe(0);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://cresset.test/mcp");
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${secret}`);
    expect(JSON.parse(String(init?.body))).toMatchObject({ method: "tools/call", params: { name: "cresset_status", arguments: {} } });
    expect(JSON.parse(out.join(""))).toEqual({ scope: "agent", name: "bot" });
    expect(err).toEqual([]);
  });

  it("reads a server-sent-events reply", async () => {
    const message = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } };
    const frame = `event: message\ndata: ${JSON.stringify(message)}\n\n`;
    const { done, out } = run(["status"], () => new Response(frame, { headers: { "Content-Type": "text/event-stream" } }));
    expect(await done).toBe(0);
    expect(JSON.parse(out.join(""))).toEqual({ ok: true });
  });

  it("prints the guide as plain Markdown", async () => {
    const { done, out } = run(["docs"], () => toolReply("# Cresset integration guide"));
    expect(await done).toBe(0);
    expect(out).toEqual(["# Cresset integration guide"]);
  });

  it("lists tools", async () => {
    const { done, out } = run(["tools"], () => Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "cresset_status", description: "d", inputSchema: {} }] } }));
    expect(await done).toBe(0);
    expect(JSON.parse(out.join(""))).toEqual([{ name: "cresset_status", description: "d" }]);
  });

  it("exits 1 when the tool returns an error", async () => {
    const { done, out } = run(["ack", uuid], () => toolReply({ error: "not_found", status: 404 }, true));
    expect(await done).toBe(1);
    expect(JSON.parse(out.join("")).error).toBe("not_found");
  });

  it("exits 2 on authentication, protocol, and configuration failures without printing the token", async () => {
    const cases: [string, () => Response, Env | undefined][] = [
      ["401", () => new Response("{}", { status: 401 }), undefined],
      ["403", () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "scope does not allow this tool" } }, { status: 403 }), undefined],
      ["garbage", () => new Response("<html>", { status: 502 }), undefined],
      ["no url", () => toolReply({}), { CRESSET_TOKEN: secret }],
      ["no token", () => toolReply({}), { CRESSET_URL: "https://cresset.test" }],
    ];
    for (const [name, reply, env] of cases) {
      const { done, out, err } = run(["status"], reply, env);
      expect(await done, name).toBe(2);
      expect(err.join("\n") + out.join("\n"), name).not.toContain(secret);
      expect(err.length, name).toBeGreaterThan(0);
    }
  });

  it("exits 2 on a network failure without printing the token", async () => {
    const down = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
    const err: string[] = [];
    expect(await main(["status"], { CRESSET_URL: "https://cresset.test", CRESSET_TOKEN: secret }, { out: () => undefined, err: (text) => err.push(text) }, down)).toBe(2);
    expect(err.join("")).toContain("offline");
    expect(err.join("")).not.toContain(secret);
  });

  it("reads the token from the variable named by --token-env", async () => {
    const { done, fetchMock } = run(["status", "--token-env", "CRESSET_CODEX_TOKEN"], () => toolReply({}), { CRESSET_URL: "https://cresset.test", CRESSET_CODEX_TOKEN: "other-token-value" });
    expect(await done).toBe(0);
    expect((fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>).Authorization).toBe("Bearer other-token-value");
  });

  it("prints usage for help and no command", async () => {
    for (const argv of [[], ["--help"]]) {
      const { done, out } = run(argv, () => toolReply({}), {});
      expect(await done).toBe(0);
      expect(out.join("")).toContain("usage: cresset");
    }
  });
});
