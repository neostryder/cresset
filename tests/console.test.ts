import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearAccessKeys } from "../src/access";
import { CONSOLE_SW } from "../src/console";
import { integrationPatchSchema } from "../src/integrations";
import type { Env } from "../src/types";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: unknown, protected readonly env: unknown) {}
  },
}));

const { default: app } = await import("../src/worker");

const team = "example.cloudflareaccess.com";
const audience = "c".repeat(64);
const id = "11111111-2222-3333-4444-555555555555";
const origin = "https://cresset.test";

const b64 = (data: string | ArrayBuffer): string => {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

describe("console routes", () => {
  let jwt: string;
  let hubCalls: { url: string; method: string; auth: string | null; body: string }[];
  let env: Env;

  beforeEach(async () => {
    clearAccessKeys();
    const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const jwk = { ...((await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey), kid: "k1" };
    const now = Math.floor(Date.now() / 1000);
    const head = b64(JSON.stringify({ alg: "RS256", kid: "k1" }));
    const body = b64(JSON.stringify({ iss: `https://${team}`, aud: [audience], exp: now + 600, nbf: now - 10 }));
    jwt = `${head}.${body}.${b64(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(`${head}.${body}`)))}`;
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ keys: [jwk] })));
    hubCalls = [];
    const hub = {
      idFromName: () => "hub",
      get: () => ({
        fetch: async (request: Request) => {
          const body = await request.text();
          hubCalls.push({ url: request.url, method: request.method, auth: request.headers.get("Authorization"), body });
          if (request.method === "POST" && request.url === "https://hub/v1/integrations/relays" && !integrationPatchSchema.safeParse(JSON.parse(body)).success) {
            return Response.json({ error: "invalid" }, { status: 400 });
          }
          return Response.json({ ok: true, decisions: [], events: [] });
        },
      }),
    };
    env = { ADMIN_TOKEN: "test-admin-placeholder", CF_ACCESS_TEAM_DOMAIN: team, CF_ACCESS_AUD: audience, HUB: hub } as unknown as Env;
  });

  const call = (path: string, init: RequestInit = {}, options: { jwt?: string | null; env?: Env } = {}) => {
    const headers = new Headers(init.headers);
    const token = options.jwt === undefined ? jwt : options.jwt;
    if (token !== null) headers.set("Cf-Access-Jwt-Assertion", token);
    return app.fetch(new Request(`${origin}${path}`, { ...init, headers }), options.env ?? env);
  };
  const api = { "X-Cresset-Console": "1" };
  const post = (path: string, body: unknown, extra: Record<string, string> = {}) => call(path, { method: "POST", headers: { ...api, Origin: origin, "Content-Type": "application/json", ...extra }, body: JSON.stringify(body) });

  it("serves the page with a nonce policy and no store", async () => {
    const response = await call("/console");
    expect(response.status).toBe(200);
    const policy = response.headers.get("Content-Security-Policy") ?? "";
    const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1];
    expect(nonce).toBeTruthy();
    const html = await response.text();
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain("Decisions waiting");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  });

  it("uses a different nonce on each load", async () => {
    const first = (await call("/console")).headers.get("Content-Security-Policy");
    const second = (await call("/console")).headers.get("Content-Security-Policy");
    expect(first).not.toBe(second);
  });

  it("answers 404 when Access is not configured", async () => {
    const bare = { ...env, CF_ACCESS_TEAM_DOMAIN: undefined, CF_ACCESS_AUD: undefined } as unknown as Env;
    expect((await call("/console", {}, { env: bare })).status).toBe(404);
    expect((await call("/console/api/decisions", { headers: api }, { env: bare })).status).toBe(404);
    expect(hubCalls).toHaveLength(0);
  });

  it("answers 404 without a valid Access token", async () => {
    expect((await call("/console", {}, { jwt: null })).status).toBe(404);
    expect((await call("/console", {}, { jwt: "a.b.c" })).status).toBe(404);
    expect((await call("/console/api/decisions", { headers: api }, { jwt: null })).status).toBe(404);
    expect(hubCalls).toHaveLength(0);
  });

  it("requires the console header on API calls", async () => {
    expect((await call("/console/api/decisions")).status).toBe(403);
    expect(hubCalls).toHaveLength(0);
  });

  it("lists open decisions and recent events through the Hub as admin", async () => {
    expect((await call("/console/api/decisions", { headers: api })).status).toBe(200);
    expect((await call("/console/api/events", { headers: api })).status).toBe(200);
    expect(hubCalls.map((x) => x.url)).toEqual(["https://hub/v1/decisions?state=open&limit=50", "https://hub/v1/events?limit=100"]);
    expect(hubCalls.every((x) => x.auth === "Bearer test-admin-placeholder")).toBe(true);
  });

  it("forwards an answer marked as coming from the console", async () => {
    const response = await post(`/console/api/decisions/${id}/answer`, { option: "accept", by: "someone-else" });
    expect(response.status).toBe(200);
    expect(hubCalls[0]).toMatchObject({ url: `https://hub/v1/decisions/${id}/answer`, method: "POST" });
    expect(JSON.parse(hubCalls[0]?.body ?? "{}")).toEqual({ option: "accept", by: "console" });
  });

  it("forwards a dismissal and an acknowledgement", async () => {
    await post(`/console/api/decisions/${id}/answer`, { dismiss: true });
    await post(`/console/api/events/${id}/ack`, {});
    expect(hubCalls.map((x) => x.url)).toEqual([`https://hub/v1/decisions/${id}/answer`, `https://hub/v1/events/${id}/ack`]);
  });

  it("rejects a cross-origin or originless POST", async () => {
    expect((await post(`/console/api/decisions/${id}/answer`, { option: "a" }, { Origin: "https://evil.example" })).status).toBe(403);
    const noOrigin = await call(`/console/api/decisions/${id}/answer`, { method: "POST", headers: { ...api, "Content-Type": "application/json" }, body: "{}" });
    expect(noOrigin.status).toBe(403);
    expect(hubCalls).toHaveLength(0);
  });

  it("rejects malformed ids and bodies", async () => {
    expect((await post("/console/api/decisions/not-an-id/answer", { option: "a" })).status).toBe(404);
    expect((await post(`/console/api/events/${id}x/ack`, {})).status).toBe(404);
    const bad = await call(`/console/api/decisions/${id}/answer`, { method: "POST", headers: { ...api, Origin: origin }, body: "not json" });
    expect(bad.status).toBe(400);
    expect(hubCalls).toHaveLength(0);
  });

  it("does not expose other API paths", async () => {
    expect((await call("/console/api/sources", { headers: api })).status).toBe(404);
    expect((await call("/console/api/events/" + id, { headers: api })).status).toBe(404);
    expect(hubCalls).toHaveLength(0);
  });

  it("proxies a source mute with a validated name and an origin check", async () => {
    expect((await post("/console/api/sources/watchdog/mute", { hours: 1 })).status).toBe(200);
    expect((await post("/console/api/sources/bad%20name/mute", { hours: 1 })).status).toBe(404);
    expect((await call("/console/api/sources/watchdog/mute", { method: "POST", headers: { ...api, "Content-Type": "application/json" }, body: "{}" })).status).toBe(403);
    expect(hubCalls).toHaveLength(1);
    expect(hubCalls[0]?.url).toBe("https://hub/v1/sources/watchdog/mute");
  });

  it("fetches one event's packet by id and nothing else under events", async () => {
    expect((await call(`/console/api/events/${id}/packet`, { headers: api })).status).toBe(200);
    expect((await call("/console/api/events/nope/packet", { headers: api })).status).toBe(404);
    expect((await call(`/console/api/events/${id}/packet`)).status).toBe(403);
    expect(hubCalls.map((x) => x.url)).toEqual([`https://hub/v1/events/${id}/packet`]);
  });

  it("lists settled decisions and fetches one decision's log", async () => {
    expect((await call("/console/api/settled", { headers: api })).status).toBe(200);
    expect((await call(`/console/api/decisions/${id}/log`, { headers: api })).status).toBe(200);
    expect((await call("/console/api/decisions/nope/log", { headers: api })).status).toBe(404);
    expect(hubCalls.map((x) => x.url)).toEqual(["https://hub/v1/decisions?limit=100", `https://hub/v1/decisions/${id}`]);
  });

  it("snoozes an event for one hour and requests an investigation", async () => {
    const before = Date.now();
    await post(`/console/api/events/${id}/snooze`, {});
    await post(`/console/api/events/${id}/investigate`, {});
    expect(hubCalls[0]?.url).toBe(`https://hub/v1/events/${id}/state`);
    const body = JSON.parse(hubCalls[0]?.body ?? "{}") as { state: string; snooze_until: string; by: string };
    expect(body).toMatchObject({ state: "snoozed", by: "console" });
    const until = Date.parse(body.snooze_until);
    expect(until).toBeGreaterThanOrEqual(before + 3_600_000 - 1000);
    expect(until).toBeLessThanOrEqual(Date.now() + 3_600_000 + 1000);
    expect(hubCalls[1]?.url).toBe(`https://hub/v1/events/${id}/investigate`);
    expect((await post("/console/api/events/bad/snooze", {})).status).toBe(404);
  });

  it("forwards a free-text reply as coming from the console", async () => {
    expect((await post(`/console/api/decisions/${id}/reply`, { text: "go with the first one", by: "someone-else" })).status).toBe(200);
    expect(hubCalls[0]).toMatchObject({ url: `https://hub/v1/decisions/${id}/reply`, method: "POST" });
    expect(JSON.parse(hubCalls[0]?.body ?? "{}")).toEqual({ text: "go with the first one", by: "console" });
    expect((await post("/console/api/decisions/nope/reply", { text: "x" })).status).toBe(404);
    expect((await post(`/console/api/decisions/${id}/reply`, { text: "x" }, { Origin: "https://evil.example" })).status).toBe(403);
    expect(hubCalls).toHaveLength(1);
  });

  it("reads health and the push key, and forwards push subscriptions, through the Hub as admin", async () => {
    await call("/console/api/health", { headers: api });
    await call("/console/api/push-key", { headers: api });
    await call("/console/api/push-settings", { headers: api });
    await post("/console/api/push/settings", { max_tier: 1 });
    await post("/console/api/push/subscribe", { endpoint: "https://fcm.googleapis.com/fcm/send/abc", p256dh: "p", auth: "a" });
    await post("/console/api/push/unsubscribe", { endpoint: "https://fcm.googleapis.com/fcm/send/abc" });
    expect(hubCalls.map((x) => `${x.method} ${x.url}`)).toEqual(["GET https://hub/v1/health", "GET https://hub/v1/push/key", "GET https://hub/v1/push/settings", "POST https://hub/v1/push/settings", "POST https://hub/v1/push/subscribe", "POST https://hub/v1/push/unsubscribe"]);
    expect(hubCalls.every((x) => x.auth === "Bearer test-admin-placeholder")).toBe(true);
    expect((await call("/console/api/health", { headers: api }, { jwt: null })).status).toBe(404);
    expect((await post("/console/api/push/subscribe", {}, { Origin: "https://evil.example" })).status).toBe(403);
  });

  it("serves a page with the reply box, health strip, and alerts button, and a service worker that shows pushes", async () => {
    const html = await (await call("/console")).text();
    expect(html).toContain('id="health"');
    expect(html).toContain('id="push"');
    expect(html).toContain('id="alertform"');
    expect(html).toContain('id="esearch"');
    expect(html).toContain('id="etier"');
    expect(html).toContain("/mute");
    expect(html).toContain('name="nudge"');
    expect(html).toContain('name="nudge_at"');
    expect(html).toContain("/packet");
    expect(html).toContain("/decisions/\"+d.id+\"/reply");
    const sw = await (await call("/console/sw.js")).text();
    expect(sw).toContain('addEventListener("push"');
    expect(sw).toContain('addEventListener("notificationclick"');
    expect(sw).toContain("showNotification");
  });

  it("shows answer buttons for a two-option decision and answers from the notification", async () => {
    type Handler = (event: Record<string, unknown>) => void;
    const handlers: Record<string, Handler> = {};
    const shown: { title: string; options: Record<string, unknown> }[] = [];
    const waits: Promise<unknown>[] = [];
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}", { status: 200 }));
    const scope = {
      addEventListener: (type: string, handler: Handler) => { handlers[type] = handler; },
      registration: { showNotification: async (title: string, options: Record<string, unknown>) => { shown.push({ title, options }); } },
      clients: { claim: () => undefined, matchAll: async () => [], openWindow: vi.fn() },
      skipWaiting: () => undefined,
    };
    new Function("self", "fetch", "caches", CONSOLE_SW)(scope, fetcher, {});
    const waitUntil = (promise: Promise<unknown>) => { waits.push(promise); };
    const push = async (payload: unknown) => { handlers.push?.({ data: { json: () => payload }, waitUntil }); await Promise.all(waits.splice(0)); };
    const decision = { id, options: [{ id: "ship", label: "Ship it" }, { id: "hold", label: "Hold" }] };
    await push({ title: "Decision", body: "from widget", tag: `decision-${id}`, decision });
    expect(shown[0]?.options.actions).toEqual([{ action: "ship", title: "Ship it" }, { action: "hold", title: "Hold" }]);
    await push({ title: "Many", body: "x", tag: "decision-x", decision: { id, options: [{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C" }] } });
    expect(shown[1]?.options.actions).toBeUndefined();
    await push({ title: "Event", body: "x", tag: "event-1" });
    expect(shown[2]?.options.actions).toBeUndefined();
    const click = async (action: string) => { handlers.notificationclick?.({ action, notification: { data: shown[0]?.options.data, tag: `decision-${id}`, close: () => undefined }, waitUntil }); await Promise.all(waits.splice(0)); };
    await click("ship");
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/console/api/decisions/${id}/answer`);
    expect(JSON.parse(String(init.body))).toEqual({ option: "ship" });
    expect((init.headers as Record<string, string>)["X-Cresset-Console"]).toBe("1");
    expect(shown[3]?.title).toBe("Answered: Ship it");
    fetcher.mockResolvedValueOnce(new Response("{}", { status: 500 }));
    await click("hold");
    expect(shown[4]?.title).toBe("Your answer was not sent. Open the console to answer.");
    await click("nonsense");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("serves the app manifest, service worker, and icons only behind Access", async () => {
    const manifest = await call("/console/manifest.webmanifest");
    expect(manifest.status).toBe(200);
    expect(await manifest.json()).toMatchObject({ start_url: "/console", scope: "/console", display: "standalone" });
    const sw = await call("/console/sw.js");
    expect(sw.headers.get("Service-Worker-Allowed")).toBe("/console");
    expect(sw.headers.get("Content-Type")).toContain("javascript");
    const icon = await call("/console/icon-192.png");
    expect(icon.headers.get("Content-Type")).toBe("image/png");
    const bytes = new Uint8Array(await icon.arrayBuffer());
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect((await call("/console/nope.png")).status).toBe(404);
    expect((await call("/console/manifest.webmanifest", {}, { jwt: null })).status).toBe(404);
    expect((await call("/console/sw.js", {}, { jwt: null })).status).toBe(404);
  });

  describe("routing and channels pages", () => {
    it("serves the same page for each view, marked with the view to open, behind Access", async () => {
      for (const [path, view] of [["/console", "inbox"], ["/console/routing", "routing"], ["/console/channels", "channels"], ["/console/integrations", "integrations"]] as const) {
        const response = await call(path);
        expect(response.status, path).toBe(200);
        const html = await response.text();
        expect(html).toContain(`<body data-view="${view}">`);
        expect(html).toContain('id="view-routing"');
        expect(html).toContain('id="view-channels"');
        expect(html).toContain("Version history");
        expect((await call(path, {}, { jwt: null })).status, path).toBe(404);
      }
    });

    it("ships page scripts that parse and carry no inline style attributes", async () => {
      const html = await (await call("/console/routing")).text();
      const scripts = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)].map((match) => match[1] ?? "");
      expect(scripts).toHaveLength(2);
      for (const script of scripts) expect(() => new Function(script)).not.toThrow();
      expect(html).not.toMatch(/\sstyle="/);
      const data = JSON.parse(/<script type="application\/json" id="rd">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "{}") as { kinds: string[]; scopes: string[]; categories: string[] };
      expect(data.kinds).toContain("notice");
      expect(data.scopes).toEqual(["owner", "admins", "community"]);
      expect(data.categories).toContain("usage");
    });

    it("forwards integration defaults and registration through the console gate", async () => {
      const defaults = { default_mode: "both" };
      const registration = { source: "Build.Agent" };
      expect((await post("/console/api/integrations-defaults", defaults)).status).toBe(200);
      expect((await post("/console/api/integrations-register", registration)).status).toBe(200);
      expect((await post("/console/api/integrations/register", { mode: "direct" })).status).toBe(200);
      expect((await post("/console/api/integrations-register", registration, { Origin: "https://other.example" })).status).toBe(403);
      expect(hubCalls.map((x) => x.url)).toEqual(["https://hub/v1/integrations-defaults", "https://hub/v1/integrations/register", "https://hub/v1/integrations/register?edit=1"]);
      expect(hubCalls.map((x) => JSON.parse(x.body ?? "{}"))).toEqual([defaults, registration, { mode: "direct" }]);
    });

    it("forwards silence watch updates and clears through the console gate", async () => {
      const path = "/console/api/integrations/relays";
      const watch = { expect_every_min: 1, grace_min: 0, watch_tier: 1 };
      const mixed = { expect_every_min: 43200, grace_min: 10080, watch_tier: 4, mode: "both", owner_chat: "Relays" };
      const clear = { expect_every_min: null };
      for (const body of [watch, mixed, clear]) expect((await post(path, body)).status).toBe(200);
      expect(hubCalls.map((x) => x.url)).toEqual(Array(3).fill("https://hub/v1/integrations/relays"));
      expect(hubCalls.map((x) => JSON.parse(x.body))).toEqual([watch, mixed, clear]);
    });

    it("rejects invalid silence watch fields before calling the Hub", async () => {
      const invalid = [
        { expect_every_min: 0 }, { expect_every_min: 43201 }, { expect_every_min: 1.5 }, { expect_every_min: "1" },
        { grace_min: -1 }, { grace_min: 10081 }, { grace_min: 0.5 }, { grace_min: null }, { grace_min: false },
        { watch_tier: 0 }, { watch_tier: 5 }, { watch_tier: 1.5 }, { watch_tier: null }, { watch_tier: "2" },
      ];
      for (const body of invalid) {
        const response = await post("/console/api/integrations/relays", { ...body, mode: "both" });
        expect(response.status, JSON.stringify(body)).toBe(400);
        expect(await response.json()).toEqual({ error: "invalid" });
      }
      expect(hubCalls).toHaveLength(0);
    });

    it("reads the rules and sends saves, undo, redo, restore, and simulations to the Hub as admin", async () => {
      expect((await call("/console/api/routing", { headers: api })).status).toBe(200);
      await post("/console/api/routing", { config: { default_route: "x" }, label: "Edit", base_version: 3, extra: "dropped" });
      for (const action of ["undo", "redo", "restore", "simulate"]) await post(`/console/api/routing/${action}`, { version: 2 });
      expect((await post("/console/api/routing/delete", {})).status).toBe(404);
      expect(hubCalls.map((x) => `${x.method} ${x.url}`)).toEqual(["GET https://hub/v1/routing", "POST https://hub/v1/routing", "POST https://hub/v1/routing/undo", "POST https://hub/v1/routing/redo", "POST https://hub/v1/routing/restore", "POST https://hub/v1/routing/simulate"]);
      expect(JSON.parse(hubCalls[1]?.body ?? "{}")).toEqual({ config: { default_route: "x" }, label: "Edit", base_version: 3 });
      expect(hubCalls.every((x) => x.auth === "Bearer test-admin-placeholder")).toBe(true);
    });

    it("proxies a channel test for a well-formed channel id only, with the console checks", async () => {
      expect((await post("/console/api/channels/discord-admins/test", {})).status).toBe(200);
      expect((await post("/console/api/channels/Bad_Id/test", {})).status).toBe(404);
      expect((await post("/console/api/channels/telegram/test", {}, { Origin: "https://evil.example" })).status).toBe(403);
      expect((await call("/console/api/channels/telegram/test", { method: "POST", headers: { Origin: origin } })).status).toBe(403);
      expect(hubCalls.map((x) => x.url)).toEqual(["https://hub/v1/channels/discord-admins/test"]);
    });

    it("forwards the admin routing endpoints on the bearer API and keeps them behind a token", async () => {
      for (const [method, path] of [["GET", "/v1/routing"], ["POST", "/v1/routing"], ["POST", "/v1/routing/simulate"], ["POST", "/v1/channels/telegram/test"]] as const) {
        expect((await call(path, { method }, { jwt: null })).status, path).toBe(401);
        expect((await call(path, { method, headers: { Authorization: "Bearer x" } }, { jwt: null })).status, path).toBe(200);
      }
    });
  });

  describe("proposals and the integration guide", () => {
    it("lists proposals and sends approve and reject to the Hub as admin, with the console checks", async () => {
      expect((await call("/console/api/proposals", { headers: api })).status).toBe(200);
      expect((await post(`/console/api/proposals/${id}/approve`, { note: "  ok  ", extra: "dropped" })).status).toBe(200);
      expect((await post(`/console/api/proposals/${id}/reject`, {})).status).toBe(200);
      expect((await post(`/console/api/proposals/${id}/delete`, {})).status).toBe(404);
      expect((await post(`/console/api/proposals/${id}/approve`, {}, { Origin: "https://evil.example" })).status).toBe(403);
      expect((await call(`/console/api/proposals/${id}/approve`, { method: "POST", headers: { Origin: origin } })).status).toBe(403);
      expect((await call("/console/api/proposals", { headers: api }, { jwt: null })).status).toBe(404);
      expect(hubCalls.map((x) => `${x.method} ${x.url}`)).toEqual(["GET https://hub/v1/routing/proposals?limit=60", `POST https://hub/v1/routing/proposals/${id}/approve`, `POST https://hub/v1/routing/proposals/${id}/reject`]);
      expect(JSON.parse(hubCalls[1]?.body ?? "{}")).toEqual({ note: "  ok  " });
      expect(hubCalls.every((x) => x.auth === "Bearer test-admin-placeholder")).toBe(true);
    });

    it("renders the proposals panel and a docs link on the Routing page", async () => {
      const html = await (await call("/console/routing")).text();
      expect(html).toContain('id="proposals"');
      expect(html).toContain("Proposed changes");
      expect(html).toContain('href="/console/docs"');
      expect(html).toContain("Approve and apply");
    });

    it("serves the integration guide behind Access and redirects /docs to it", async () => {
      const page = await call("/console/docs");
      expect(page.status).toBe(200);
      expect(page.headers.get("Content-Security-Policy")).toContain("nonce-");
      const html = await page.text();
      expect(html).toContain("<h1");
      expect(html).toContain("Agent quick start");
      expect((await call("/console/docs", {}, { jwt: null })).status).toBe(404);
      const raw = await call("/console/docs.md");
      expect(raw.headers.get("Content-Type")).toContain("text/markdown");
      expect(await raw.text()).toContain("# Cresset integration guide");
      const redirect = await call("/docs", { redirect: "manual" }, { jwt: null });
      expect(redirect.status).toBe(302);
      expect(redirect.headers.get("Location")).toBe("/console/docs");
    });
  });

  it("leaves the existing bearer API unchanged", async () => {
    expect((await call("/v1/events", {}, { jwt: null })).status).toBe(401);
    expect((await call("/health", {}, { jwt: null })).status).toBe(200);
  });
});
