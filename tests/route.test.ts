import { describe, expect, it } from "vitest";
import { eventSchema } from "../src/schema";
import { digestPayload, outboxPayload, routeEvent } from "../src/route";
import type { Tier } from "../src/tier";
import type { EventKind, EventScope } from "../src/types";
import { input, storedEvent } from "./fixtures";

type Case = { scope: EventScope; kind: EventKind; tier: Tier; body: string | null; adapter: boolean };
const route = (overrides: Partial<Case>) => routeEvent({ scope: "owner", kind: "alert", tier: 2, body: null, ...overrides }, overrides.adapter ?? true);

describe("routing", () => {
  it("keeps owner-scope events on Telegram only, whatever the tier or adapter", () => {
    for (const tier of [1, 2, 3, 4, 5] as const) {
      expect(route({ scope: "owner", tier })).toEqual({ telegram: true, discord: [], digest: false });
      expect(route({ scope: "owner", tier, adapter: false })).toEqual({ telegram: true, discord: [], digest: false });
    }
  });

  it("sends urgent admin items as a pointer, and adds a thread when there is a body", () => {
    expect(route({ scope: "admins", tier: 3 })).toEqual({ telegram: false, discord: ["admins"], digest: false });
    expect(route({ scope: "admins", tier: 2, body: "long report" })).toEqual({ telegram: false, discord: ["admins", "admins-chatter"], digest: false });
  });

  it("also notifies Telegram for critical admin and community items", () => {
    expect(route({ scope: "admins", tier: 1 })).toMatchObject({ telegram: true, discord: ["admins"] });
    expect(route({ scope: "community", tier: 1 })).toMatchObject({ telegram: true, discord: ["community"] });
    expect(route({ scope: "community", tier: 3 })).toMatchObject({ telegram: false, discord: ["community"] });
  });

  it("puts lower-urgency admin items in the chatter forum only", () => {
    expect(route({ scope: "admins", tier: 4, body: "x" })).toEqual({ telegram: false, discord: ["admins-chatter"], digest: false });
  });

  it("drops transactional items outside the owner scope and holds digest items", () => {
    expect(route({ scope: "admins", tier: 5 })).toEqual({ telegram: false, discord: [], digest: false });
    expect(route({ scope: "admins", kind: "digest", tier: 3 })).toEqual({ telegram: false, discord: [], digest: true });
    expect(route({ scope: "owner", kind: "digest", tier: 1 })).toEqual({ telegram: false, discord: [], digest: true });
  });

  it("falls back to Telegram for urgent items when no adapter is configured", () => {
    expect(route({ scope: "admins", tier: 3, adapter: false })).toEqual({ telegram: true, discord: [], digest: false });
    expect(route({ scope: "admins", tier: 4, adapter: false })).toEqual({ telegram: false, discord: [], digest: false });
    expect(route({ scope: "community", tier: 3, adapter: false })).toEqual({ telegram: false, discord: [], digest: false });
    expect(route({ scope: "community", tier: 1, adapter: false })).toEqual({ telegram: true, discord: [], digest: false });
  });
});

describe("hint fields", () => {
  const hints = { kind: "triage", scope: "admins", project: "sample-project", repo: "example/sample-project", body: "Full report", thread_key: "issue-42", link: "https://github.com/example/sample-project/issues/42" };

  it("accepts hints and the actionable and informational severities", () => {
    expect(eventSchema.parse({ ...input, ...hints, severity: "actionable" })).toMatchObject({ ...hints, severity: 3 });
    expect(eventSchema.parse({ ...input, severity: "informational" }).severity).toBe(4);
    expect(eventSchema.parse(input)).toMatchObject({ kind: "alert", scope: "owner" });
  });

  it.each([{ kind: "command" }, { scope: "everyone" }, { link: "javascript:alert(1)" }, { body: "x".repeat(8001) }, { thread_key: "" }, { project: "" }])("rejects %j", (bad) => {
    expect(eventSchema.safeParse({ ...input, ...bad }).success).toBe(false);
  });
});

describe("outbox payloads", () => {
  it("describes the event for the adapter, using the body when present", async () => {
    const event = await storedEvent({ scope: "admins", kind: "triage", project: "sample-project", repo: "r", body: "Full report", link: "https://example.com/x", thread_key: "k" });
    expect(outboxPayload(event, ["admins", "admins-chatter"])).toEqual({
      action: "post", event_id: event.id, kind: "triage", scope: "admins", severity: "error", tier: 2, project: "sample-project", repo: "r",
      title: event.title, body: "Full report", link: "https://example.com/x", thread_key: "k", tags: ["triage"], destinations: ["admins", "admins-chatter"],
    });
    expect(outboxPayload({ ...event, body: null }, ["admins"]).body).toBe(event.description);
  });

  it("summarizes digest items and caps the length", async () => {
    const event = await storedEvent({ kind: "digest", project: "widget", link: "https://example.com/y" });
    const digest = digestPayload([event, { ...event, id: "2", project: null, link: null, title: "Second" }]);
    expect(digest).toMatchObject({ kind: "digest", title: "Weekly digest: 2 items", destinations: ["admins-chatter"], event_id: null });
    expect(digest.body).toBe(`- error widget: ${event.title} https://example.com/y\n- error: Second`);
    expect(digestPayload([event]).title).toBe("Weekly digest: 1 item");
    const many = Array.from({ length: 400 }, (_, index) => ({ ...event, id: String(index) }));
    const capped = digestPayload(many);
    expect(capped.body.length).toBeLessThanOrEqual(8000);
    expect(capped.body).toMatch(/- \d+ more items not shown$/);
  });
});
