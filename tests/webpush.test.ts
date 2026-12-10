import { describe, expect, it, vi } from "vitest";
import { allowedEndpoint, b64u, encryptPayload, fromB64u, generateVapid, sendPush, validSubscription } from "../src/webpush";

const sub = {
  endpoint: "https://fcm.googleapis.com/fcm/send/abc",
  p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
};

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const ecdh = { name: "ECDH", namedCurve: "P-256" } as const;

async function ecdhPair(publicKey: string, privateKey: string): Promise<CryptoKeyPair> {
  const raw = fromB64u(publicKey);
  const x = b64u(raw.slice(1, 33));
  const y = b64u(raw.slice(33, 65));
  return {
    publicKey: await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x, y, ext: true }, ecdh, true, []),
    privateKey: await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x, y, d: privateKey, ext: true }, ecdh, true, ["deriveBits"]),
  };
}

describe("web push encryption", () => {
  it("matches the RFC 8291 appendix A example", async () => {
    const sender = await ecdhPair("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8", "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw");
    const body = await encryptPayload(sub, text("When I grow up, I want to be a watermelon"), fromB64u("DGv6ra1nlYgDCS1FRnbzlw"), sender);
    expect(b64u(body)).toBe("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
  });

  it("round-trips for a fresh receiver key", async () => {
    const receiver = (await crypto.subtle.generateKey(ecdh, true, ["deriveBits"])) as CryptoKeyPair;
    const mine = { endpoint: sub.endpoint, p256dh: b64u((await crypto.subtle.exportKey("raw", receiver.publicKey)) as ArrayBuffer), auth: b64u(crypto.getRandomValues(new Uint8Array(16))) };
    const body = await encryptPayload(mine, text("hello"));
    expect(body[20]).toBe(65);
    const salt = body.slice(0, 16);
    const sender = body.slice(21, 86);
    const senderKey = await crypto.subtle.importKey("raw", sender, ecdh, false, []);
    const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: senderKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, receiver.privateKey, 256);
    const derive = async (saltBytes: Uint8Array, ikm: ArrayBuffer | Uint8Array, info: Uint8Array, bytes: number) => new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: saltBytes, info }, await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), bytes * 8));
    const keyInfo = new Uint8Array([...text("WebPush: info\0"), ...fromB64u(mine.p256dh), ...sender]);
    const ikm = await derive(fromB64u(mine.auth), shared, keyInfo, 32);
    const cek = await derive(salt, ikm, text("Content-Encoding: aes128gcm\0"), 16);
    const nonce = await derive(salt, ikm, text("Content-Encoding: nonce\0"), 12);
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]), body.slice(86)));
    expect(new TextDecoder().decode(plain.slice(0, -1))).toBe("hello");
    expect(plain[plain.length - 1]).toBe(2);
  });
});

describe("web push sending", () => {
  const message = { title: "Database unavailable", body: "widget, tier 1", tag: "event-1", urgent: true };

  it("posts an encrypted body with a VAPID header the public key verifies", async () => {
    const vapid = await generateVapid();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 201 }));
    const now = Date.parse("2026-11-08T12:00:00Z");
    expect(await sendPush(sub, message, vapid, "mailto:admin@example.com", fetcher, now)).toBe("sent");
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(sub.endpoint);
    const headers = init.headers as Record<string, string>;
    expect(headers["Content-Encoding"]).toBe("aes128gcm");
    expect(headers.Urgency).toBe("high");
    const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(headers.Authorization ?? "");
    expect(match).not.toBeNull();
    const [, head, body, signature, key] = match as unknown as [string, string, string, string, string];
    expect(key).toBe(vapid.publicKey);
    expect(JSON.parse(new TextDecoder().decode(fromB64u(body)))).toMatchObject({ aud: "https://fcm.googleapis.com", sub: "mailto:admin@example.com", exp: Math.floor(now / 1000) + 43200 });
    const verifyKey = await crypto.subtle.importKey("raw", fromB64u(vapid.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifyKey, fromB64u(signature), text(`${head}.${body}`))).toBe(true);
    expect(new TextDecoder().decode(init.body as Uint8Array)).not.toContain("Database");
  });

  it("reports dead subscriptions as gone and other errors as failed", async () => {
    const vapid = await generateVapid();
    expect(await sendPush(sub, message, vapid, "mailto:a@b.c", vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 410 })))).toBe("gone");
    expect(await sendPush(sub, message, vapid, "mailto:a@b.c", vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 500 })))).toBe("failed");
    expect(await sendPush(sub, message, vapid, "mailto:a@b.c", vi.fn<typeof fetch>().mockRejectedValue(new Error("down")))).toBe("failed");
  });

  it("only talks to the known push services over https", async () => {
    expect(allowedEndpoint("https://fcm.googleapis.com/fcm/send/x")).toBe(true);
    expect(allowedEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x")).toBe(true);
    expect(allowedEndpoint("https://web.push.apple.com/x")).toBe(true);
    expect(allowedEndpoint("https://wns2-par02p.notify.windows.com/w/?token=x")).toBe(true);
    expect(allowedEndpoint("http://fcm.googleapis.com/x")).toBe(false);
    expect(allowedEndpoint("https://evil.example/x")).toBe(false);
    expect(allowedEndpoint("https://fcm.googleapis.com.evil.example/x")).toBe(false);
    expect(allowedEndpoint("https://user@fcm.googleapis.com/x")).toBe(false);
    expect(allowedEndpoint("https://fcm.googleapis.com:8443/x")).toBe(false);
    expect(validSubscription({ ...sub, auth: "short" })).toBe(false);
    expect(validSubscription({ ...sub, p256dh: "x".repeat(87) })).toBe(false);
    const fetcher = vi.fn<typeof fetch>();
    expect(await sendPush({ ...sub, endpoint: "https://evil.example/x" }, message, await generateVapid(), "mailto:a@b.c", fetcher)).toBe("gone");
    expect(fetcher).not.toHaveBeenCalled();
  });
});
