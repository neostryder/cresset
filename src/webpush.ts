const encoder = new TextEncoder();

const HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];

export type PushSubscription = { endpoint: string; p256dh: string; auth: string };
export type Vapid = { privateJwk: JsonWebKey; publicKey: string };

export const b64u = (bytes: ArrayBuffer | Uint8Array): string => {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let text = "";
  for (const byte of data) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const fromB64u = (text: string): Uint8Array => {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
};

export function allowedEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" && url.port === "" && url.username === "" && HOSTS.some((pattern) => pattern.test(url.hostname)) && endpoint.length <= 2048;
  } catch {
    return false;
  }
}

export function validSubscription(sub: PushSubscription): boolean {
  if (!allowedEndpoint(sub.endpoint) || !/^[A-Za-z0-9_-]{22}$/.test(sub.auth) || !/^[A-Za-z0-9_-]{87}$/.test(sub.p256dh)) return false;
  const point = fromB64u(sub.p256dh);
  return point.length === 65 && point[0] === 4;
}

export async function generateVapid(): Promise<Vapid> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { privateJwk: (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey, publicKey: b64u((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer) };
}

async function vapidHeader(endpoint: string, vapid: Vapid, subject: string, nowMs: number): Promise<string> {
  const head = b64u(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64u(encoder.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub: subject })));
  const key = await crypto.subtle.importKey("jwk", vapid.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(`${head}.${body}`));
  return `vapid t=${head}.${body}.${b64u(signature)}, k=${vapid.publicKey}`;
}

async function hkdf(salt: Uint8Array, ikm: ArrayBuffer | Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource }, key, bytes * 8));
}

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** RFC 8291 aes128gcm encryption of one message for one subscription. */
export async function encryptPayload(sub: PushSubscription, payload: Uint8Array, salt: Uint8Array = crypto.getRandomValues(new Uint8Array(16)), fixed?: CryptoKeyPair): Promise<Uint8Array> {
  const receiver = fromB64u(sub.p256dh);
  const ephemeral = fixed ?? ((await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair);
  const sender = new Uint8Array((await crypto.subtle.exportKey("raw", ephemeral.publicKey)) as ArrayBuffer);
  const receiverKey = await crypto.subtle.importKey("raw", receiver as BufferSource, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: receiverKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, ephemeral.privateKey, 256);
  const ikm = await hkdf(fromB64u(sub.auth), shared, concat(encoder.encode("WebPush: info\0"), receiver, sender), 32);
  const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek as BufferSource, "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce as BufferSource }, aes, concat(payload, new Uint8Array([2])) as BufferSource));
  return concat(salt, new Uint8Array([0, 0, 16, 0, sender.length]), sender, sealed);
}

export type PushMessage = { title: string; body: string; tag: string; urgent: boolean; clear?: boolean; decision?: { id: string; options: { id: string; label: string }[] } };

/** Returns "sent", "gone" (the subscription is dead and should be removed), or "failed". */
export async function sendPush(sub: PushSubscription, message: PushMessage, vapid: Vapid, subject: string, fetcher: typeof fetch = fetch, nowMs: number = Date.now()): Promise<"sent" | "gone" | "failed"> {
  if (!validSubscription(sub)) return "gone";
  try {
    const body = await encryptPayload(sub, encoder.encode(JSON.stringify({ title: message.title.slice(0, 120), body: message.body.slice(0, 240), tag: message.tag, url: "/console", ...(message.clear === true ? { clear: true } : {}), ...(message.decision ? { decision: { id: message.decision.id, options: message.decision.options.slice(0, 2).map((option) => ({ id: option.id.slice(0, 64), label: option.label.slice(0, 40) })) } } : {}) })));
    const response = await fetcher(sub.endpoint, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: { "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "3600", Urgency: message.urgent ? "high" : "normal", Authorization: await vapidHeader(sub.endpoint, vapid, subject, nowMs) },
      body: body as BodyInit,
    });
    if (response.status === 404 || response.status === 410) return "gone";
    return response.ok ? "sent" : "failed";
  } catch {
    return "failed";
  }
}
