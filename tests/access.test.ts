import { beforeEach, describe, expect, it, vi } from "vitest";
import { accessConfigured, clearAccessKeys, verifyAccessJwt } from "../src/access";

const team = "example.cloudflareaccess.com";
const audience = "a".repeat(64);
const config = { teamDomain: team, audience };
const now = Date.parse("2026-11-08T12:00:00Z");
const seconds = Math.floor(now / 1000);

const b64 = (data: string | ArrayBuffer): string => {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

async function keypair() {
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { pair, jwk: { ...jwk, kid: "k1" } };
}

async function token(pair: CryptoKeyPair, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}): Promise<string> {
  const head = b64(JSON.stringify({ alg: "RS256", kid: "k1", ...header }));
  const body = b64(JSON.stringify({ iss: `https://${team}`, aud: [audience], exp: seconds + 600, nbf: seconds - 10, ...claims }));
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64(signature)}`;
}

describe("Cloudflare Access verification", () => {
  let fetcher: ReturnType<typeof vi.fn<typeof fetch>>;
  let signing: Awaited<ReturnType<typeof keypair>>;

  beforeEach(async () => {
    clearAccessKeys();
    signing = await keypair();
    fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ keys: [signing.jwk] }));
  });

  const verify = (value: string | null | undefined, cfg: { teamDomain?: string; audience?: string } = config) => verifyAccessJwt(value, cfg, fetcher, now);

  it("accepts a correctly signed token for this team and audience", async () => {
    expect(await verify(await token(signing.pair))).toBe(true);
  });

  it("accepts a string audience", async () => {
    expect(await verify(await token(signing.pair, { aud: audience }))).toBe(true);
  });

  it("rejects a missing, malformed, or oversized token", async () => {
    expect(await verify(undefined)).toBe(false);
    expect(await verify("")).toBe(false);
    expect(await verify("a.b")).toBe(false);
    expect(await verify("!!.!!.!!")).toBe(false);
    expect(await verify("a".repeat(5000))).toBe(false);
  });

  it("rejects the wrong issuer, audience, or an expired or not-yet-valid token", async () => {
    expect(await verify(await token(signing.pair, { iss: "https://evil.cloudflareaccess.com" }))).toBe(false);
    expect(await verify(await token(signing.pair, { aud: ["b".repeat(64)] }))).toBe(false);
    expect(await verify(await token(signing.pair, { exp: seconds - 3600 }))).toBe(false);
    expect(await verify(await token(signing.pair, { nbf: seconds + 3600 }))).toBe(false);
    expect(await verify(await token(signing.pair, { exp: "soon" }))).toBe(false);
  });

  it("rejects other algorithms and unknown key ids", async () => {
    expect(await verify(await token(signing.pair, {}, { alg: "none" }))).toBe(false);
    expect(await verify(await token(signing.pair, {}, { alg: "HS256" }))).toBe(false);
    expect(await verify(await token(signing.pair, {}, { kid: "other" }))).toBe(false);
  });

  it("rejects a token signed by a different key", async () => {
    const other = await keypair();
    expect(await verify(await token(other.pair))).toBe(false);
  });

  it("rejects a token whose body was altered after signing", async () => {
    const [head, , signature] = (await token(signing.pair)).split(".") as [string, string, string];
    const body = b64(JSON.stringify({ iss: `https://${team}`, aud: [audience], exp: seconds + 99999 }));
    expect(await verify(`${head}.${body}.${signature}`)).toBe(false);
  });

  it("fails closed when the keys cannot be fetched", async () => {
    fetcher.mockRejectedValue(new Error("offline"));
    expect(await verify(await token(signing.pair))).toBe(false);
    fetcher.mockResolvedValue(new Response("nope", { status: 500 }));
    clearAccessKeys();
    expect(await verify(await token(signing.pair))).toBe(false);
  });

  it("caches keys, and refetches at most once a minute for an unknown key id", async () => {
    const good = await token(signing.pair);
    await verify(good);
    await verify(good);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const unknown = await token(signing.pair, {}, { kid: "rotated" });
    await verify(unknown);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await verifyAccessJwt(unknown, config, fetcher, now + 61_000);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("is unconfigured unless the team domain and audience look right", () => {
    expect(accessConfigured(config)).toBe(true);
    expect(accessConfigured({})).toBe(false);
    expect(accessConfigured({ teamDomain: team })).toBe(false);
    expect(accessConfigured({ teamDomain: "evil.example.com", audience })).toBe(false);
    expect(accessConfigured({ teamDomain: team, audience: "short" })).toBe(false);
  });

  it("never verifies when unconfigured", async () => {
    expect(await verify(await token(signing.pair), {})).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
