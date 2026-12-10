import { execFile, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const secret = "fake-token-placeholder-0123456789ABCDEFGHIJKL";
const python = () => ["python3", "python"].find((name) => spawnSync(name, ["-c", "pass"], { windowsHide: true }).status === 0);
const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv) =>
  new Promise<{ status: number; stdout: string }>((done) => execFile(cmd, args, { env, encoding: "utf8", windowsHide: true }, (error, stdout) => done({ status: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout })));

type Hub = { server: Server; url: string; puts: Array<{ path: string; bytes: number; auth: string | undefined }>; events: Array<Record<string, unknown>>; uploadStatus: number };

async function startHub(): Promise<Hub> {
  const hub = { puts: [], events: [], uploadStatus: 201 } as unknown as Hub;
  hub.server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(request.url!, "http://localhost");
      if (url.pathname === "/v1/sender-config") return void response.writeHead(200).end(JSON.stringify({ sender: "s", mode: "cresset", known: true, integration_id: "t", default_mode: "cresset", updated_at: "2026-01-01T00:00:00Z" }));
      if (request.method === "PUT" && url.pathname.startsWith("/v1/files/")) {
        hub.puts.push({ path: url.pathname, bytes: body.length, auth: request.headers.authorization });
        if (hub.uploadStatus !== 201) return void response.writeHead(hub.uploadStatus).end(JSON.stringify({ error: "unsupported_type" }));
        const name = url.pathname.slice("/v1/files/".length);
        return void response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id: "FILEID", url: `https://cresset.example/f/FILEID/${name}`, bytes: body.length, expires_at: "2026-12-29T00:00:00Z" }));
      }
      hub.events.push(JSON.parse(body.toString("utf8")));
      response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id: "e", deduped: false, delivered: false }));
    });
  });
  await new Promise<void>((done) => hub.server.listen(0, "127.0.0.1", done));
  hub.url = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
  return hub;
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cresset-attach-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe.each([
  { edition: "Node", command: process.execPath, file: "cresset-notify.mjs" },
  { edition: "Python", command: python(), file: "cresset_notify.py" },
])("$edition --attach", ({ command, file }) => {
  const invoke = async (hub: Hub, args: string[]) => {
    writeFileSync(join(dir, "client.json"), JSON.stringify({ url: hub.url, token_key: "KIT_ATTACH_TOKEN", remote_config: false, senders: { s: { mode: "cresset" } } }));
    const result = await run(command!, [join(__dirname, "..", "clients", file), "send", "--sender", "s", ...args], { ...process.env, CRESSET_CONFIG: join(dir, "client.json"), KIT_ATTACH_TOKEN: secret });
    expect(result.stdout).not.toContain(secret);
    return { status: result.status, body: JSON.parse(result.stdout) };
  };
  const pdf = () => {
    const path = join(dir, "weekly report (1).pdf");
    writeFileSync(path, "%PDF-1.7 test");
    return path;
  };

  it.skipIf(!command)("uploads the file first and posts the event with its link", async () => {
    const hub = await startHub();
    try {
      const out = await invoke(hub, ["--title", "Weekly report: test", "--scope", "community", "--attach", pdf()]);
      expect(out).toMatchObject({ status: 0, body: { delivered: true, attach: { ok: true, url: "https://cresset.example/f/FILEID/weekly-report--1-.pdf", bytes: 13 } } });
      expect(hub.puts).toEqual([{ path: "/v1/files/weekly-report--1-.pdf", bytes: 13, auth: `Bearer ${secret}` }]);
      expect(hub.events).toHaveLength(1);
      expect(hub.events[0]).toMatchObject({ title: "Weekly report: test", scope: "community", link: "https://cresset.example/f/FILEID/weekly-report--1-.pdf" });
    } finally {
      hub.server.closeAllConnections();
      hub.server.close();
    }
  });

  it.skipIf(!command)("keeps a link the caller gave", async () => {
    const hub = await startHub();
    try {
      await invoke(hub, ["--title", "t", "--link", "https://example.com/own", "--attach", pdf()]);
      expect(hub.events[0]).toMatchObject({ link: "https://example.com/own" });
    } finally {
      hub.server.closeAllConnections();
      hub.server.close();
    }
  });

  it.skipIf(!command)("sends and spools nothing when the upload is refused", async () => {
    const hub = await startHub();
    hub.uploadStatus = 415;
    try {
      const out = await invoke(hub, ["--title", "t", "--attach", pdf()]);
      expect(out).toMatchObject({ status: 1, body: { delivered: false, spooled: false, attach: { ok: false } } });
      expect(hub.events).toHaveLength(0);
      expect(existsSync(join(dir, "spool")) ? readdirSync(join(dir, "spool")).filter((name) => name.endsWith(".json")) : []).toEqual([]);
    } finally {
      hub.server.closeAllConnections();
      hub.server.close();
    }
  });

  it.skipIf(!command)("sends and spools nothing when the file is missing", async () => {
    const hub = await startHub();
    try {
      const out = await invoke(hub, ["--title", "t", "--attach", join(dir, "gone.pdf")]);
      expect(out).toMatchObject({ status: 1, body: { delivered: false, attach: { ok: false } } });
      expect(hub.puts).toHaveLength(0);
      expect(hub.events).toHaveLength(0);
    } finally {
      hub.server.closeAllConnections();
      hub.server.close();
    }
  });
});
