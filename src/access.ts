const TEAM_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}\.cloudflareaccess\.com$/;
const KEYS_TTL_MS = 60 * 60 * 1000;
const REFRESH_MIN_MS = 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;

export type AccessConfig = { teamDomain?: string | undefined; audience?: string | undefined };

type Jwk = JsonWebKey & { kid?: string };

const cache = new Map<string, { keys: Jwk[]; fetchedAt: number }>();

export function accessConfigured(config: AccessConfig): boolean {
  return config.teamDomain !== undefined && TEAM_PATTERN.test(config.teamDomain) && config.audience !== undefined && /^[a-f0-9]{16,128}$/.test(config.audience);
}

function decode(part: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) return undefined;
  const padded = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
  try {
    return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
}

function json(part: string): Record<string, unknown> | undefined {
  const bytes = decode(part);
  if (bytes === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

async function keysFor(team: string, fetcher: typeof fetch, now: number, refresh: boolean): Promise<Jwk[]> {
  const cached = cache.get(team);
  const age = cached === undefined ? Infinity : now - cached.fetchedAt;
  if (cached && age < (refresh ? REFRESH_MIN_MS : KEYS_TTL_MS)) return cached.keys;
  const response = await fetcher(`https://${team}/cdn-cgi/access/certs`, { redirect: "manual", signal: AbortSignal.timeout(5000) });
  if (!response.ok) return cached?.keys ?? [];
  const body = (await response.json()) as { keys?: Jwk[] };
  const keys = Array.isArray(body.keys) ? body.keys.filter((key) => key.kty === "RSA") : [];
  cache.set(team, { keys, fetchedAt: now });
  return keys;
}

export function clearAccessKeys(): void {
  cache.clear();
}

export async function verifyAccessJwt(token: string | null | undefined, config: AccessConfig, fetcher: typeof fetch = fetch, nowMs: number = Date.now()): Promise<boolean> {
  if (!token || token.length > 4096 || !accessConfigured(config)) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [head, body, signature] = parts as [string, string, string];
  const header = json(head);
  const claims = json(body);
  const signed = decode(signature);
  if (!header || !claims || !signed || header.alg !== "RS256" || typeof header.kid !== "string") return false;
  const team = config.teamDomain as string;
  const now = Math.floor(nowMs / 1000);
  if (claims.iss !== `https://${team}`) return false;
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audience.includes(config.audience)) return false;
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SECONDS < now) return false;
  if (typeof claims.nbf === "number" && claims.nbf - CLOCK_SKEW_SECONDS > now) return false;
  for (const refresh of [false, true]) {
    let keys: Jwk[];
    try {
      keys = await keysFor(team, fetcher, nowMs, refresh);
    } catch {
      return false;
    }
    const jwk = keys.find((key) => key.kid === header.kid);
    if (!jwk || typeof jwk.n !== "string" || typeof jwk.e !== "string") continue;
    try {
      const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
      return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signed, new TextEncoder().encode(`${head}.${body}`));
    } catch {
      return false;
    }
  }
  return false;
}
