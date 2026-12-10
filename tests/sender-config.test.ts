import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/types";
import { ADMIN, useHub } from "./harness";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { default: worker, Hub } = await import("../src/worker");

describe("sender configuration", () => {
  const h = useHub(Hub);
  const senderPath = (sender: string) => "/v1/sender-config?" + new URLSearchParams({ sender });

  it("looks up a sender by ID before source and returns only public fields", async () => {
    const sender = await h.sourceToken("sender");
    const saved = await h.request("/v1/integrations", "PUT", ADMIN, { integrations: [
      { id: "alias", name: "Alias", layer: "producer", source: "priority", mode: "both" },
      { id: "priority", name: "Priority", layer: "producer", source: "Sender.Name", mode: "direct", owner_chat: "Owner chat" },
    ] });
    expect(saved.status).toBe(200);
    const writes = h.writes;
    for (const name of ["priority", "Sender.Name"]) {
      const response = await h.request(senderPath(name), "GET", sender);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ sender: name, mode: "direct", known: true, integration_id: "priority", default_mode: "cresset", updated_at: new Date().toISOString() });
    }
    expect(h.writes).toBe(writes);
  });

  it("uses the saved Hub default for an unknown sender without writing", async () => {
    const path = senderPath("unlisted");
    let writes = h.writes;
    const initial = await h.request(path, "GET", ADMIN);
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({ sender: "unlisted", mode: "cresset", known: false, integration_id: null, default_mode: "cresset", updated_at: "1970-01-01T00:00:00.000Z" });
    expect(h.writes).toBe(writes);

    expect((await h.request("/v1/integrations-defaults", "POST", ADMIN, { default_mode: "both" })).status).toBe(200);
    const savedAt = new Date().toISOString();
    h.minutes(1);
    writes = h.writes;
    const response = await h.request(path, "GET", ADMIN);
    expect(await response.json()).toEqual({ sender: "unlisted", mode: "both", known: false, integration_id: null, default_mode: "both", updated_at: savedAt });
    expect(h.writes).toBe(writes);
  });

  it("forwards through the Worker for each authenticated scope", async () => {
    const env = { ...h.env, HUB: { idFromName: () => ({}), get: () => h.hub } as unknown as Env["HUB"] };
    const sender = await h.sourceToken("sender");
    const agent = await h.sourceToken("operator", { scope: "agent" });
    for (const token of [sender, agent, ADMIN]) {
      const response = await worker.request(senderPath("test"), { headers: { Authorization: `Bearer ${token}` } }, env);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ sender: "test", known: false });
    }
    expect((await worker.request(senderPath("test"), {}, env)).status).toBe(401);
    expect((await worker.request(senderPath("test"), { headers: { Authorization: "Bearer unknown" } }, env)).status).toBe(401);
  });

  it("rejects missing or invalid sender names", async () => {
    expect((await h.request("/v1/sender-config", "GET", ADMIN)).status).toBe(400);
    for (const invalid of ["", "-start", "with spaces", "a/b", "a\n", "a".repeat(65)]) {
      expect((await h.request(senderPath(invalid), "GET", ADMIN)).status).toBe(400);
    }
    expect((await h.request(senderPath("A" + "._-".repeat(21)), "GET", ADMIN)).status).toBe(200);
  });
});
