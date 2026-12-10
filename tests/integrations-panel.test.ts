import { describe, expect, it, vi } from "vitest";
import { consolePage } from "../src/console";
import type { Env } from "../src/types";
import { ADMIN, useHub } from "./harness";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

describe("integrations panel", () => {
  const h = useHub(Hub);
  const list = async () => {
    const response = await h.request("/v1/integrations", "GET", ADMIN);
    expect(response.status).toBe(200);
    return response.json<{ default_mode: string; unregistered: { source: string; events_7d: number; last_event_at: string }[] }>();
  };

  it("lists recent sources by seven-day activity and excludes registered and internal sources", async () => {
    const register = await h.request("/v1/integrations", "PUT", ADMIN, { integrations: [
      { id: "by-id", name: "By ID", layer: "shared", source: "unused" },
      { id: "alias", name: "By source", layer: "producer", source: "by-source" },
      { id: "no-source", name: "No source", layer: "local" },
    ] });
    expect(register.status).toBe(200);
    await h.fire(await h.sourceToken("too-old"));
    h.minutes(15 * 1440);
    const olderAt = new Date().toISOString();
    await h.fire(await h.sourceToken("older"));
    const frequent = await h.sourceToken("frequent");
    await h.fire(frequent);
    h.minutes(17 * 1440);
    const recentAt = new Date().toISOString();
    for (const source of ["by-id", "by-source", "cresset", "once"]) await h.fire(await h.sourceToken(source));
    await h.fire(frequent);
    await h.fire(frequent, { host: "second" });

    expect(await list()).toMatchObject({ default_mode: "cresset", unregistered: [
      { source: "frequent", events_7d: 2, last_event_at: recentAt },
      { source: "once", events_7d: 1, last_event_at: recentAt },
      { source: "older", events_7d: 0, last_event_at: olderAt },
    ] });
  });

  it("limits the list to 100 sources", async () => {
    for (let i = 0; i < 101; i++) await h.fire(await h.sourceToken(`source-${String(i).padStart(3, "0")}`));
    const { unregistered } = await list();
    expect(unregistered).toHaveLength(100);
    expect(unregistered[0]?.source).toBe("source-000");
    expect(unregistered.at(-1)?.source).toBe("source-099");
  });

  it("lets only an admin save a valid default", async () => {
    const path = "/v1/integrations-defaults";
    for (const token of [undefined, await h.sourceToken(), await h.sourceToken("agent", { scope: "agent" })]) {
      expect((await h.request(path, "POST", token, { default_mode: "direct" })).status).toBe(401);
    }
    expect((await h.request(path, "POST", ADMIN, { default_mode: "other" })).status).toBe(400);
    const response = await h.request(path, "POST", ADMIN, { default_mode: "direct" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, default_mode: "direct" });
    expect((await list()).default_mode).toBe("direct");
  });

  it("registers an observed source with defaults and refuses a conflicting ID", async () => {
    const token = await h.sourceToken("Build.Agent");
    await h.fire(token);
    expect((await list()).unregistered[0]?.source).toBe("Build.Agent");
    expect((await h.request("/v1/integrations-defaults", "POST", ADMIN, { default_mode: "both" })).status).toBe(200);
    const path = "/v1/integrations/register";
    expect((await h.request(path, "POST", token, { source: "Build.Agent" })).status).toBe(401);
    expect((await h.request(path, "POST", ADMIN, { source: "invalid source" })).status).toBe(400);
    const response = await h.request(path, "POST", ADMIN, { source: "Build.Agent" });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true, id: "build-agent", mode: "both" });
    expect((await h.request(path, "POST", ADMIN, { source: "build-agent", mode: "direct" })).status).toBe(409);
    expect(await list()).toMatchObject({ unregistered: [], integrations: [{ id: "build-agent", source: "Build.Agent", name: "Build.Agent", layer: "producer", mode: "both" }], summary: { total: 1, both: 1 } });
  });

  it("supports explicit registration fields and editing a sender named register", async () => {
    const path = "/v1/integrations/register";
    const response = await h.request(path, "POST", ADMIN, { source: "register", name: "Register notices", layer: "shared", mode: "direct" });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true, id: "register", mode: "direct" });
    expect((await h.request(path + "?edit=1", "POST", ADMIN, { mode: "cresset" })).status).toBe(200);
    expect(await list()).toMatchObject({ integrations: [{ id: "register", name: "Register notices", layer: "shared", mode: "cresset" }] });
  });

  it("upserts and removes a sender rule through versioned routing saves", async () => {
    h.boot({ ...h.env, DISCORD_ADAPTER_URL: "https://adapter.example.com/cresset", DISCORD_ADAPTER_SECRET: "test-adapter-placeholder" });
    const source = "Build." + "a".repeat(58);
    const id = source.toLowerCase().replace(".", "-");
    const registration = await h.request("/v1/integrations/register", "POST", ADMIN, { source, name: "Build alerts" });
    expect(await registration.json()).toEqual({ ok: true, id, mode: "cresset" });
    const token = await h.sourceToken(source);
    expect((await h.request(`/v1/sources/${source}/mute`, "POST", ADMIN, { hours: 1 })).status).toBe(200);

    const ruleId = "source-" + id;
    const original = await h.routingState();
    const rule = { id: ruleId, name: "Build alerts", match: { source }, route: "telegram" };
    const create = await h.request("/v1/routing", "POST", ADMIN, {
      config: { ...original.config, rules: [rule, ...original.config.rules] }, base_version: original.version,
    });
    expect(create.status).toBe(200);
    const created = await h.routingState();
    expect(created.version).toBeGreaterThan(original.version);
    expect(created.config.rules[0]).toMatchObject(rule);

    const changedRule = { ...rule, route: "admins-critical" };
    const update = await h.request("/v1/routing", "POST", ADMIN, {
      config: { ...created.config, rules: created.config.rules.map((r) => r.id === ruleId ? changedRule : r) }, base_version: created.version,
    });
    expect(update.status).toBe(200);
    const preview = await h.request("/v1/routing/simulate", "POST", ADMIN, { event: { source, scope: "owner", tier: 1 } });
    expect(await preview.json()).toMatchObject({ decision: {
      rule: { id: ruleId }, route: { id: "admins-critical" }, muted: false,
      steps: expect.arrayContaining([
        expect.objectContaining({ channel: "telegram", status: "send" }),
        expect.objectContaining({ channel: "discord-admins", status: "skipped", reason: "owner_scope" }),
      ]),
    } });
    expect(await h.fire(token)).toMatchObject({ delivered: true, rule: ruleId, route: "admins-critical" });

    const current = await h.routingState();
    const config = { ...current.config, rules: current.config.rules.filter((r) => r.id !== ruleId) };
    expect((await h.request("/v1/routing", "POST", ADMIN, { config, base_version: created.version })).status).toBe(409);
    expect((await h.request("/v1/routing", "POST", ADMIN, { config, base_version: current.version })).status).toBe(200);
    expect((await h.routingState()).config.rules).toEqual(original.config.rules);
    expect(await h.fire(token, { host: "after-delete" })).toMatchObject({ delivered: true, rule: "owner-telegram", route: "telegram" });
  });

  it("includes the integration controls and their labels in the console page", () => {
    const html = consolePage("test-nonce", "integrations");
    for (const fragment of [
      '<body data-view="integrations">', 'id="intdefault"', 'id="intunregistered"', 'id="intlist"',
      "Default mode for unknown senders", "Unregistered sources", "Alert route", "Normal routing rules",
      "Direct (no Cresset)", "Both (old path and a Cresset copy)", "Cresset first (old path as fallback)",
      "Cresset could not save this route. Try again.", "Cresset could not save the default mode. Try again.",
      'intField("int-mode-"+r.id', 'intField("int-route-"+r.id', "btn(T.int_add",
    ]) {
      expect(html).toContain(fragment);
    }
  });
});
