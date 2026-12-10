import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { DIGEST_TEXT, answerDecision, callbackBody, decisionDigestText, defaultDue, escalationDue, matchOption, nextDue, prepareDecision, publicDecision, replyTarget, signCallback } from "../src/decision";
import { LifecycleError } from "../src/lifecycle";
import { decisionSchema } from "../src/schema";
import { decisionInput, now } from "./fixtures";

const make = (overrides: Record<string, unknown> = {}, at = now) => prepareDecision(decisionSchema.parse({ ...decisionInput, ...overrides }), "hermes", "d1", at);

describe("decision schema", () => {
  it("accepts two to eight options and rejects other counts", () => {
    expect(decisionSchema.safeParse(decisionInput).success).toBe(true);
    expect(decisionSchema.safeParse({ ...decisionInput, options: decisionInput.options.slice(0, 1) }).success).toBe(false);
    const many = Array.from({ length: 9 }, (_, index) => ({ id: `o${index}`, label: `Option ${index}` }));
    expect(decisionSchema.safeParse({ ...decisionInput, options: many }).success).toBe(false);
    expect(decisionSchema.safeParse({ ...decisionInput, options: many.slice(0, 8) }).success).toBe(true);
  });

  it("rejects duplicate ids, unknown defaults, a default time without a default, and unsafe callback URLs", () => {
    expect(decisionSchema.safeParse({ ...decisionInput, options: [decisionInput.options[0], decisionInput.options[0]] }).success).toBe(false);
    expect(decisionSchema.safeParse({ ...decisionInput, default_option: "nope" }).success).toBe(false);
    expect(decisionSchema.safeParse({ ...decisionInput, default_at: "2026-11-09T00:00:00Z" }).success).toBe(false);
    for (const callback_url of ["http://example.com/cb", "https://user:pw@example.com/cb", "https://localhost/cb", "https://127.0.0.1/cb", "https://[::1]/cb"]) {
      expect(decisionSchema.safeParse({ ...decisionInput, callback_url }).success, callback_url).toBe(false);
    }
    expect(decisionSchema.safeParse({ ...decisionInput, callback_url: "https://bot.example.com/cb" }).success).toBe(true);
  });
});

describe("prepareDecision", () => {
  it("defaults the deadline to 24 hours and keeps the request open", () => {
    const decision = make();
    expect(decision).toMatchObject({ state: "open", expires_at: "2026-11-08T12:00:00.000Z", callback_state: "none", decider: "owner", allow_text: 1 });
  });

  it("rejects a deadline in the past and a default time before the deadline", () => {
    expect(() => make({ expires_at: "2026-11-07T11:00:00Z" })).toThrow(ZodError);
    expect(() => make({ expires_at: "2026-11-08T00:00:00Z", default_option: "ask", default_at: "2026-11-07T20:00:00Z" })).toThrow(ZodError);
  });

  it("redacts secrets in text and marks the request", () => {
    const decision = make({ description: "password: hunter2", title: "Rotate key" });
    expect(decision.description).toBe("[redacted]");
    expect(decision.redacted).toBe(1);
  });

  it("starts the callback pending when a URL is given", () => {
    expect(make({ callback_url: "https://bot.example.com/cb" }).callback_state).toBe("pending");
  });
});

describe("matchOption", () => {
  const options = decisionInput.options;
  it.each([
    ["2", "reject"],
    ["Accept", "accept"],
    ["accept the report", "accept"],
    ["I pick reject.", "reject"],
    ["ask for", "ask"],
    ["ASK!", "ask"],
  ])("maps %j to %s", (reply, id) => {
    expect(matchOption(options, reply)?.id).toBe(id);
  });

  it.each(["", "4", "0", "maybe later", "accept or reject", "please accept this one but only after you check the logs"])("leaves %j as free text", (reply) => {
    expect(matchOption(options, reply)).toBeUndefined();
  });
});

describe("answerDecision", () => {
  it("records an option answer and queues the callback", () => {
    const decision = make({ callback_url: "https://bot.example.com/cb" });
    const answered = answerDecision(decision, { option: "accept", by: "telegram" }, now);
    expect(answered).toMatchObject({ state: "answered", option_id: "accept", answered_by: "telegram", answered_at: now, callback_next_at: now });
  });

  it("records free text without an option and redacts it", () => {
    const answered = answerDecision(make(), { text: "go ahead, password: hunter2" }, now);
    expect(answered).toMatchObject({ state: "answered", option_id: null, answer_text: "go ahead, [redacted]" });
    expect(answered.callback_next_at).toBeNull();
  });

  it("dismisses, defaults, and refuses a second answer", () => {
    expect(answerDecision(make(), { dismiss: true }, now).state).toBe("dismissed");
    expect(answerDecision(make(), { option: "ask", by: "default" }, now, "defaulted").state).toBe("defaulted");
    const done = answerDecision(make(), { option: "ask" }, now);
    expect(() => answerDecision(done, { option: "accept" }, now)).toThrow(LifecycleError);
  });

  it("rejects unknown options and text when text is not allowed", () => {
    expect(() => answerDecision(make(), { option: "nope" }, now)).toThrow(LifecycleError);
    expect(() => answerDecision(make({ allow_text: false }), { text: "hello" }, now)).toThrow(LifecycleError);
  });
});

describe("escalation and scheduling", () => {
  const decision = make({ expires_at: "2026-11-07T14:00:00Z", default_option: "ask", default_at: "2026-11-07T20:00:00Z" });

  it("escalates once at the deadline and never repeats", () => {
    expect(escalationDue(decision, "2026-11-07T13:59:00.000Z")).toBe(false);
    expect(escalationDue(decision, "2026-11-07T14:00:00.000Z")).toBe(true);
    const escalated = { ...decision, escalated_at: "2026-11-07T14:00:00.000Z", escalation_count: 1, last_alert_at: "2026-11-07T14:00:00.000Z" };
    expect(escalationDue(escalated, "2026-11-07T16:00:00.000Z")).toBe(false);
    expect(escalationDue(escalated, "2026-12-07T16:00:00.000Z")).toBe(false);
    expect(escalationDue({ ...decision, state: "answered" }, "2026-11-08T00:00:00.000Z")).toBe(false);
  });

  it("applies the default only when the requester named one", () => {
    expect(defaultDue(decision, "2026-11-07T19:59:00.000Z")).toBe(false);
    expect(defaultDue(decision, "2026-11-07T20:00:00.000Z")).toBe(true);
    expect(defaultDue(make({ expires_at: "2026-11-07T14:00:00Z" }), "2026-11-09T00:00:00.000Z")).toBe(false);
  });

  it("reports the earliest due time across deadlines, defaults, and callbacks", () => {
    const pending = answerDecision(make({ callback_url: "https://bot.example.com/cb" }), { option: "accept" }, "2026-11-07T12:30:00.000Z");
    expect(nextDue([decision, pending])).toBe("2026-11-07T12:30:00.000Z");
    expect(nextDue([decision])).toBe("2026-11-07T14:00:00.000Z");
    expect(nextDue([])).toBeUndefined();
    expect(nextDue([{ ...decision, escalated_at: "2026-11-07T14:00:00.000Z", last_alert_at: "2026-11-07T14:00:00.000Z", default_option: null, default_at: null }])).toBeUndefined();
  });
});

describe("weekly decision summary", () => {
  const now = "2026-11-14T12:00:00.000Z";

  it("lists open decisions oldest first and flags overdue and held-back ones", () => {
    const sent = { ...make({ title: "Older question" }), telegram_message_id: 11 };
    const overdue = { ...make({ title: "Overdue question" }), telegram_message_id: 12, created_at: "2026-11-01T12:00:00.000Z", escalated_at: "2026-11-02T12:00:00.000Z" };
    const quiet = { ...make({ title: "Quiet question" }), created_at: "2026-11-13T12:00:00.000Z" };
    const answered = { ...make({ title: "Answered question" }), state: "answered" as const };
    const text = decisionDigestText([quiet, sent, overdue, answered], now);
    expect(text.split("\n")[0]).toBe("Weekly summary of open decisions: 3");
    expect(text).not.toContain("Answered question");
    expect(text.indexOf("Overdue question")).toBeLessThan(text.indexOf("Quiet question"));
    expect(text).toContain(`Overdue question (sample-project, sent by hermes): open for 13 days${DIGEST_TEXT.overdue}`);
    expect(text).toContain(`Quiet question (sample-project, sent by hermes): open for 24 h${DIGEST_TEXT.quiet}`);
    expect(text.endsWith(DIGEST_TEXT.footer)).toBe(true);
  });

  it("stays inside one Telegram message however many decisions are open", () => {
    const many = Array.from({ length: 200 }, (_, index) => ({ ...make({ title: `Question number ${index} ${"x".repeat(100)}` }), id: `id-${index}` }));
    const text = decisionDigestText(many, now);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toMatch(/- and \d+ more, listed in the console/);
  });
});

describe("callback payload and signature", () => {
  it("describes the outcome and signs timestamp and body with HMAC-SHA256", async () => {
    const answered = answerDecision(make(), { option: "reject", text: "duplicate", by: "telegram" }, now);
    expect(callbackBody(answered)).toEqual({ decision_id: "d1", external_ref: "issue-42", project: "sample-project", title: answered.title, outcome: "answered", option_id: "reject", option_label: "Reject the report", text: "duplicate", answered_by: "telegram", answered_at: now });
    const signature = await signCallback("key", "1000", "{}");
    expect(signature).toMatch(/^sha256=[a-f0-9]{64}$/);
    expect(await signCallback("key", "1000", "{}")).toBe(signature);
    expect(await signCallback("key", "1001", "{}")).not.toBe(signature);
    expect(await signCallback("other", "1000", "{}")).not.toBe(signature);
  });

  it("hides internal fields from the public view", () => {
    const view = publicDecision(make());
    expect(view.options).toHaveLength(3);
    expect(view).not.toHaveProperty("telegram_message_id");
    expect(view.allow_text).toBe(true);
  });
});

describe("replyTarget", () => {
  it("reads the decision id from the replied-to message text", () => {
    expect(replyTarget("DECISION NEEDED\nID: 6f9619ff-8b86-d011-b42d-00c04fc964ff")).toBe("6f9619ff-8b86-d011-b42d-00c04fc964ff");
    expect(replyTarget("no id here")).toBeUndefined();
    expect(replyTarget(undefined)).toBeUndefined();
  });
});
