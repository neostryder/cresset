import { Hono } from "hono";
import type { Context } from "hono";
import { ADAPTER_ANSWER_PATH, ADAPTER_SIGNATURE_FORMAT, ADAPTER_SIGNATURE_HEADER } from "./adapter-wire.mjs";
import { accessConfigured, verifyAccessJwt } from "./access";
import { CONSOLE_HEADERS, CONSOLE_SW, consoleIcon, consoleManifest, consolePage } from "./console";
import { boundedBody, oversizedLength, readLimited } from "./body";
import { FILE_MAX_BYTES } from "./files";
import { docsPage } from "./docs-page";
import { INTEGRATION_MD } from "./integration-doc";
import { integrationWatchPatchSchema } from "./integrations";
import { handleMcp } from "./mcp";
import type { Env } from "./types";

export { Hub } from "./hub";

const app = new Hono<{ Bindings: Env }>();

export function authorizedHeaders(method: string, path: string, authorization: string | null, telegramSecret: string | null, signature: string | null = null): boolean {
  if (method === "POST" && path === ADAPTER_ANSWER_PATH) return signature !== null && ADAPTER_SIGNATURE_FORMAT.test(signature);
  if (method === "POST" && path === "/v1/in/telegram") return telegramSecret !== null && telegramSecret.length > 0 && telegramSecret.length <= 256;
  if (method === "POST" && /^\/v1\/in\/bluebubbles\/[A-Za-z0-9_-]{1,256}$/.test(path)) return true;
  return authorization !== null && /^Bearer \S{1,256}$/.test(authorization);
}

export { boundedBody, oversizedLength };

const forward = async (c: Context<{ Bindings: Env }>) => {
  if (oversizedLength(c.req.header("Content-Length") ?? null)) return c.json({ error: "too_large" }, 413);
  const body = await boundedBody(c.req.raw.body);
  if (body === undefined) return c.json({ error: "too_large" }, 413);
  const request = c.req.raw.body === null ? c.req.raw : new Request(c.req.raw, { body });
  return c.env.HUB.get(c.env.HUB.idFromName("hub")).fetch(request);
};

async function consoleGate(c: Context<{ Bindings: Env }>, next: () => Promise<void>): Promise<Response | void> {
  const config = { teamDomain: c.env.CF_ACCESS_TEAM_DOMAIN, audience: c.env.CF_ACCESS_AUD };
  if (!accessConfigured(config)) return c.json({ error: "not_found" }, 404);
  if (!(await verifyAccessJwt(c.req.header("Cf-Access-Jwt-Assertion"), config))) return c.json({ error: "not_found" }, 404);
  if (c.req.path.startsWith("/console/api/")) {
    if (c.req.header("X-Cresset-Console") !== "1") return c.json({ error: "forbidden" }, 403);
    if (c.req.method === "POST" && c.req.header("Origin") !== new URL(c.req.url).origin) return c.json({ error: "forbidden" }, 403);
  }
  return next();
}

async function consoleBody(c: Context<{ Bindings: Env }>): Promise<Record<string, unknown> | undefined> {
  if (oversizedLength(c.req.header("Content-Length") ?? null)) return undefined;
  const bytes = await boundedBody(c.req.raw.body);
  if (bytes === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function hubAsAdmin(env: Env, method: string, path: string, body: string | undefined): Promise<Response> {
  const init: RequestInit = { method, headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}`, "Content-Type": "application/json" } };
  if (body !== undefined) init.body = body;
  return env.HUB.get(env.HUB.idFromName("hub")).fetch(new Request(`https://hub${path}`, init));
}

const CONSOLE_READS: Record<string, string> = { "/console/api/proposals": "/v1/routing/proposals?limit=60", "/console/api/decisions": "/v1/decisions?state=open&limit=50", "/console/api/settled": "/v1/decisions?limit=100", "/console/api/events": "/v1/events?limit=100", "/console/api/health": "/v1/health", "/console/api/push-key": "/v1/push/key", "/console/api/push-settings": "/v1/push/settings", "/console/api/routing": "/v1/routing", "/console/api/integrations": "/v1/integrations", "/console/api/automation": "/v1/automation" };

app.use("/console", consoleGate);
app.use("/console/*", consoleGate);
for (const [path, view] of [["/console", "inbox"], ["/console/routing", "routing"], ["/console/channels", "channels"], ["/console/integrations", "integrations"], ["/console/automation", "automation"]] as const) {
  app.get(path, () => {
    const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
    return new Response(consolePage(nonce, view), { headers: CONSOLE_HEADERS(nonce) });
  });
}
app.get("/console/docs", () => {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  return new Response(docsPage(nonce, INTEGRATION_MD), { headers: CONSOLE_HEADERS(nonce) });
});
app.get("/console/docs.md", () => new Response(INTEGRATION_MD, { headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } }));
app.get("/console/manifest.webmanifest", () => new Response(consoleManifest(), { headers: { "Content-Type": "application/manifest+json", "Cache-Control": "no-store" } }));
app.get("/console/sw.js", () => new Response(CONSOLE_SW, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store", "Service-Worker-Allowed": "/console" } }));
app.get("/console/:icon{[a-z0-9-]+\\.png}", (c) => {
  const bytes = consoleIcon(c.req.param("icon"));
  return bytes === undefined ? c.json({ error: "not_found" }, 404) : new Response(bytes, { headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=86400" } });
});
for (const [path, target] of Object.entries(CONSOLE_READS)) app.get(path, (c) => hubAsAdmin(c.env, "GET", target, undefined));
app.get("/console/api/decisions/:id/log", async (c) => {
  const id = c.req.param("id");
  if (!/^[a-f0-9-]{36}$/.test(id)) return c.json({ error: "not_found" }, 404);
  return hubAsAdmin(c.env, "GET", `/v1/decisions/${id}`, undefined);
});
app.get("/console/api/events/:id/packet", async (c) => {
  const id = c.req.param("id");
  if (!/^[a-f0-9-]{36}$/.test(id)) return c.json({ error: "not_found" }, 404);
  return hubAsAdmin(c.env, "GET", `/v1/events/${id}/packet`, undefined);
});
app.get("/console/api/*", (c) => c.json({ error: "not_found" }, 404));
app.post("/console/api/decisions/:id/answer", async (c) => {
  const id = c.req.param("id");
  if (!/^[a-f0-9-]{36}$/.test(id)) return c.json({ error: "not_found" }, 404);
  const body = await consoleBody(c);
  if (body === undefined) return c.json({ error: "invalid" }, 400);
  return hubAsAdmin(c.env, "POST", `/v1/decisions/${id}/answer`, JSON.stringify({ ...body, by: "console" }));
});
app.post("/console/api/decisions/:id/reply", async (c) => {
  const id = c.req.param("id");
  if (!/^[a-f0-9-]{36}$/.test(id)) return c.json({ error: "not_found" }, 404);
  const body = await consoleBody(c);
  if (body === undefined) return c.json({ error: "invalid" }, 400);
  return hubAsAdmin(c.env, "POST", `/v1/decisions/${id}/reply`, JSON.stringify({ text: body.text, by: "console" }));
});
app.post("/console/api/push/subscribe", async (c) => {
  const body = await consoleBody(c);
  if (body === undefined) return c.json({ error: "invalid" }, 400);
  return hubAsAdmin(c.env, "POST", "/v1/push/subscribe", JSON.stringify(body));
});
app.post("/console/api/push/settings", async (c) => {
  const body = await consoleBody(c);
  if (body === undefined) return c.json({ error: "invalid" }, 400);
  return hubAsAdmin(c.env, "POST", "/v1/push/settings", JSON.stringify(body));
});
app.post("/console/api/automation", async (c) => {
  const body = await consoleBody(c);
  if (body === undefined) return c.json({ error: "invalid" }, 400);
  return hubAsAdmin(c.env, "POST", "/v1/automation", JSON.stringify(body));
});
app.post("/console/api/automation/noise", async (c) => {
  const body = await consoleBody(c);
  if (body === undefined) return c.json({ error: "invalid" }, 400);
  return hubAsAdmin(c.env, "POST", "/v1/automation/noise", JSON.stringify(body));
});
app.post("/console/api/automation/canary", async (c) => {
  const body = await consoleBody(c);
  if (body === undefined) return c.json({ error: "invalid" }, 400);
  return hubAsAdmin(c.env, "POST", "/v1/automation/canary", JSON.stringify(body));
});
app.post("/console/api/routing", async (c) => {
  const body = await consoleBody(c);
  if (body === undefined) return c.json({ error: "invalid" }, 400);
  return hubAsAdmin(c.env, "POST", "/v1/routing", JSON.stringify({ config: body.config, label: body.label, base_version: body.base_version }));
});
app.post("/console/api/routing/:action{undo|redo|restore|simulate}", async (c) => {
  const body = await consoleBody(c);
  if (body === undefined) return c.json({ error: "invalid" }, 400);
  return hubAsAdmin(c.env, "POST", `/v1/routing/${c.req.param("action")}`, JSON.stringify(body));
});
app.post("/console/api/proposals/:id/:verdict{approve|reject}", async (c) => {
  const id = c.req.param("id");
  if (!/^[a-f0-9-]{36}$/.test(id)) return c.json({ error: "not_found" }, 404);
  const body = await consoleBody(c);
  if (body === undefined) return c.json({ error: "invalid" }, 400);
  return hubAsAdmin(c.env, "POST", `/v1/routing/proposals/${id}/${c.req.param("verdict")}`, JSON.stringify({ ...(typeof body.note === "string" && body.note.trim() !== "" ? { note: body.note } : {}) }));
});
for (const [path, target] of [["/integrations-defaults", "/v1/integrations-defaults"], ["/integrations-register", "/v1/integrations/register"]] as const) {
  app.post("/console/api" + path, async (c) => {
    const body = await consoleBody(c);
    if (body === undefined) return c.json({ error: "invalid" }, 400);
    return hubAsAdmin(c.env, "POST", target, JSON.stringify(body));
  });
}
app.post("/console/api/integrations/:id", async (c) => {
  const id = c.req.param("id");
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) return c.json({ error: "not_found" }, 404);
  const body = await consoleBody(c);
  if (body === undefined) return c.json({ error: "invalid" }, 400);
  const watch = integrationWatchPatchSchema.safeParse(body);
  if (!watch.success) return c.json({ error: "invalid" }, 400);
  const path = `/v1/integrations/${id}${id === "register" ? "?edit=1" : ""}`;
  return hubAsAdmin(c.env, "POST", path, JSON.stringify({ ...watch.data, ...(typeof body.mode === "string" ? { mode: body.mode } : {}), ...(typeof body.owner_chat === "string" ? { owner_chat: body.owner_chat } : {}) }));
});
app.post("/console/api/agents/:machine/collectors/:name", async (c) => {
  const machine = c.req.param("machine");
  const name = c.req.param("name");
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(machine) || !/^[a-z]{1,20}$/.test(name)) return c.json({ error: "not_found" }, 404);
  const body = await consoleBody(c);
  if (body === undefined || typeof body.on !== "boolean") return c.json({ error: "invalid" }, 400);
  return hubAsAdmin(c.env, "POST", `/v1/agents/${machine}/collectors/${name}`, JSON.stringify({ on: body.on }));
});
app.post("/console/api/channels/:id/test", async (c) => {
  const id = c.req.param("id");
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) return c.json({ error: "not_found" }, 404);
  return hubAsAdmin(c.env, "POST", `/v1/channels/${id}/test`, "{}");
});
app.post("/console/api/push/unsubscribe", async (c) => {
  const body = await consoleBody(c);
  if (body === undefined) return c.json({ error: "invalid" }, 400);
  return hubAsAdmin(c.env, "POST", "/v1/push/unsubscribe", JSON.stringify(body));
});
app.post("/console/api/sources/:name/mute", async (c) => {
  const name = c.req.param("name");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) return c.json({ error: "not_found" }, 404);
  const body = await consoleBody(c);
  if (body === undefined) return c.json({ error: "invalid" }, 400);
  return hubAsAdmin(c.env, "POST", `/v1/sources/${name}/mute`, JSON.stringify({ hours: body.hours }));
});
app.post("/console/api/events/:id/snooze", async (c) => {
  const id = c.req.param("id");
  if (!/^[a-f0-9-]{36}$/.test(id)) return c.json({ error: "not_found" }, 404);
  return hubAsAdmin(c.env, "POST", `/v1/events/${id}/state`, JSON.stringify({ state: "snoozed", snooze_until: new Date(Date.now() + 3600_000).toISOString(), by: "console" }));
});
app.post("/console/api/events/:id/investigate", async (c) => {
  const id = c.req.param("id");
  if (!/^[a-f0-9-]{36}$/.test(id)) return c.json({ error: "not_found" }, 404);
  return hubAsAdmin(c.env, "POST", `/v1/events/${id}/investigate`, "{}");
});
app.post("/console/api/events/:id/ack", async (c) => {
  const id = c.req.param("id");
  if (!/^[a-f0-9-]{36}$/.test(id)) return c.json({ error: "not_found" }, 404);
  return hubAsAdmin(c.env, "POST", `/v1/events/${id}/ack`, JSON.stringify({ via: "console" }));
});

app.get("/health", (c) => c.json({ ok: true }));
app.get("/docs", (c) => c.redirect("/console/docs", 302));
app.all("/mcp", (c) => handleMcp(c.req.raw, c.env));
app.use("/v1/*", async (c, next) => {
  if (!authorizedHeaders(c.req.method, c.req.path, c.req.header("Authorization") ?? null, c.req.header("X-Telegram-Bot-Api-Secret-Token") ?? null, c.req.header(ADAPTER_SIGNATURE_HEADER) ?? null)) return c.json({ error: "unauthorized" }, 401);
  return next();
});
app.post("/v1/sources", forward);
app.get("/v1/sources", forward);
app.post("/v1/sources/:name/owner-only", forward);
app.delete("/v1/sources/:name", forward);
app.post("/v1/events", forward);
app.get("/v1/events", forward);
app.get("/v1/sender-config", forward);
app.get("/v1/integrations", forward);
app.post("/v1/integrations-defaults", forward);
app.put("/v1/integrations", forward);
app.post("/v1/integrations/:id", forward);
app.delete("/v1/integrations/:id", forward);
app.get("/v1/events/:id", forward);
app.get("/v1/events/:id/packet", forward);
app.put("/v1/files/:name", async (c) => {
  const length = c.req.header("Content-Length");
  if (length !== undefined && Number(length) > FILE_MAX_BYTES) return c.json({ error: "too_large" }, 413);
  const body = await readLimited(c.req.raw.body, FILE_MAX_BYTES);
  if (body === undefined) return c.json({ error: "too_large" }, 413);
  return c.env.HUB.get(c.env.HUB.idFromName("hub")).fetch(new Request(c.req.raw, { body }));
});
app.get("/f/:id/:name", (c) => c.env.HUB.get(c.env.HUB.idFromName("hub")).fetch(c.req.raw));
app.post("/v1/decisions", forward);
app.get("/v1/decisions", forward);
app.get("/v1/decisions/:id", forward);
app.post("/v1/decisions/:id/answer", forward);
app.post("/v1/decisions/:id/reply", forward);
app.get("/v1/health", forward);
app.get("/v1/push/key", forward);
app.get("/v1/push/settings", forward);
app.post("/v1/push/settings", forward);
app.get("/v1/whoami", forward);
app.get("/v1/automation", forward);
app.post("/v1/automation", forward);
app.post("/v1/automation/noise", forward);
app.post("/v1/automation/canary", forward);
app.get("/v1/routing", forward);
app.get("/v1/routing/proposals", forward);
app.post("/v1/routing/proposals", forward);
app.post("/v1/routing/proposals/:id/:verdict{approve|reject}", forward);
app.post("/v1/routing", forward);
app.post("/v1/routing/:action{undo|redo|restore|simulate}", forward);
app.post("/v1/channels/:id/test", forward);
app.get("/v1/agent/ws", forward);
app.post("/v1/agents/:machine/collectors/:name", forward);
app.post("/v1/push/subscribe", forward);
app.post("/v1/push/unsubscribe", forward);
app.post("/v1/events/:id/ack", forward);
app.post("/v1/events/:id/state", forward);
app.post("/v1/events/:id/investigate", forward);
app.get("/v1/investigations", forward);
app.post("/v1/investigations/:id/claim", forward);
app.post("/v1/investigations/:id/report", forward);
app.post("/v1/in/telegram", forward);
app.post(ADAPTER_ANSWER_PATH, forward);
app.post("/v1/in/bluebubbles/:secret", forward);
app.post("/v1/admin/telegram/webhook", forward);
app.notFound((c) => c.json({ error: "not_found" }, 404));
app.onError((_error, c) => c.json({ error: "internal" }, 500));

export default app;
