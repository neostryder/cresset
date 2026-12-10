import { describe, expect, it } from "vitest";
import { constantTimeEqual, createSourceToken, fingerprint, sha256 } from "../src/crypto";

describe("crypto", () => {
  it("hashes a known SHA-256 vector", async () => {
    expect(await sha256("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("compares equal, unequal, empty, and Unicode inputs", async () => {
    expect(await constantTimeEqual("same", "same")).toBe(true);
    expect(await constantTimeEqual("same", "samf")).toBe(false);
    expect(await constantTimeEqual("same", "same-longer")).toBe(false);
    expect(await constantTimeEqual("", "")).toBe(true);
    expect(await constantTimeEqual("", "a")).toBe(false);
    expect(await constantTimeEqual("\u00e9", "e")).toBe(false);
  });

  it("creates distinct 32-byte base64url source tokens", () => {
    const first = createSourceToken();
    expect(first).toMatch(/^crs_[A-Za-z0-9_-]{43}$/);
    expect(atob(first.slice(4).replaceAll("-", "+").replaceAll("_", "/") + "=")).toHaveLength(32);
    expect(first).not.toBe(createSourceToken());
  });

  it("separates source identity and tuple boundaries in fingerprints", async () => {
    const hash = await fingerprint("ab", "c", "db", "down");
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(hash).toBe(await sha256(JSON.stringify(["ab", "c", "db", "down"])));
    expect(hash).not.toBe(await fingerprint("a", "bc", "db", "down"));
    expect(hash).not.toBe(await fingerprint("other", "c", "db", "down"));
  });
});
