import { describe, expect, it } from "vitest";
import { redactEvent } from "../src/redact";

describe("secret masking", () => {
  it.each([
    "Bearer sample-value", "bearer abc.def.ghi",
    "-----BEGIN PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----",
    "password=hunter2", "TOKEN = example", "api_key=example",
    '"api_key":"example"', "token: abc123def456",
    "AKIAIOSFODNN7EXAMPLE", "ASIAIOSFODNN7EXAMPLE",
    "ghp_example", "github_pat_example_value",
    "123456789:" + "x".repeat(35),
    "abcdef0123456789".repeat(3), "deadbeef".repeat(6),
    "AbCdEf0123456789_-".repeat(3), "Abc12345".repeat(5),
  ])("masks a secret-shaped value", (value) => {
    expect(redactEvent({ title: value })).toEqual({ event: { title: "[redacted]" }, fields: ["title"] });
  });

  it("returns all offending field names in a stable order", () => {
    const event = { host: "token=x", component: "password=x", owner: "api_key=x", title: "token=x", description: "password=x", next_step: "api_key=x", evidence_tail: "bearer x" };
    const result = redactEvent(event);
    expect(result.fields).toEqual(["host", "component", "owner", "title", "description", "next_step", "evidence_tail"]);
    expect(Object.values(result.event)).toEqual(Array(7).fill("[redacted]"));
    expect(event.host).toBe("token=x");
  });

  it("masks every occurrence and preserves surrounding text", () => {
    expect(redactEvent({ description: "Before password=hunter2, token: abc123def456; after ghp_example and ghp_other" })).toEqual({ event: { description: "Before [redacted], [redacted]; after [redacted] and [redacted]" }, fields: ["description"] });
  });

  it.each([
    "The database is down. Restart the database.",
    "A password reset failed. The token expired.",
    "request_id=123e4567-e89b-12d3-a456-426614174000",
    "deadbeef".repeat(5), "https://status.example.com/checks", "",
    "/var/app/gateway/platforms/bluebubbles.py",
    `/home/${"abcdef0123456789".repeat(3)}/file.py`,
    `C:\\home\\${"abcdef0123456789".repeat(3)}\\file.py`,
    `https://status.example.com/${"Abc12345".repeat(6)}`,
    `https://${"Abc12345".repeat(6)}.example.com/check`,
    `identifier.${"Abc12345".repeat(6)}`,
    "ordinary_identifier_without_any_digits_".repeat(2),
    "AbCdEf0123456789+/".repeat(3) + "=",
  ])("accepts ordinary operational text", (value) => {
    expect(redactEvent({ description: value })).toEqual({ event: { description: value }, fields: [] });
  });

  it("accepts absent optional fields", () => {
    expect(redactEvent({})).toEqual({ event: {}, fields: [] });
  });
});
