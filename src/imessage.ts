import { plainMessage, postWith } from "./outbound";
import type { Fetcher, OutboundPayload, SendResult } from "./outbound";

/** The Worker secrets the iMessage channel needs. The address and the server's location never appear in the repo or in the routing config. */
export type ImessageEnv = {
  BLUEBUBBLES_URL?: string | undefined;
  BLUEBUBBLES_PASSWORD?: string | undefined;
  BLUEBUBBLES_ACCESS_ID?: string | undefined;
  BLUEBUBBLES_ACCESS_SECRET?: string | undefined;
  IMESSAGE_OWNER_ADDRESS?: string | undefined;
};

const ADDRESS = /^(?:\+[0-9]{7,15}|[^\s@;]+@[^\s@;]+\.[^\s@;]+)$/;

export function imessageReady(env: ImessageEnv): boolean {
  return imessageIssue(env) === undefined;
}

/** The first thing wrong with the iMessage settings, named without quoting any value. */
export function imessageIssue(env: ImessageEnv): string | undefined {
  if (!env.BLUEBUBBLES_URL || !env.BLUEBUBBLES_PASSWORD || !env.IMESSAGE_OWNER_ADDRESS || Boolean(env.BLUEBUBBLES_ACCESS_ID) !== Boolean(env.BLUEBUBBLES_ACCESS_SECRET)) return "not_configured";
  try {
    const url = new URL(env.BLUEBUBBLES_URL);
    if (url.username || url.password || (url.protocol !== "https:" && (url.protocol !== "http:" || env.BLUEBUBBLES_ACCESS_ID))) return "bad_url";
  } catch {
    return "bad_url";
  }
  return ADDRESS.test(env.IMESSAGE_OWNER_ADDRESS) ? undefined : "bad_address";
}

function accessHeaders(env: ImessageEnv): Record<string, string> {
  return env.BLUEBUBBLES_ACCESS_ID && env.BLUEBUBBLES_ACCESS_SECRET
    ? { "CF-Access-Client-Id": env.BLUEBUBBLES_ACCESS_ID, "CF-Access-Client-Secret": env.BLUEBUBBLES_ACCESS_SECRET }
    : {};
}

/** The request for one plain-text send. Plain text only: edits, effects, and the Private API are not used, since they are the parts that break between macOS releases. */
export function imessageRequest(env: ImessageEnv, payload: OutboundPayload): { url: string; init: RequestInit } {
  const url = new URL("/api/v1/message/text", env.BLUEBUBBLES_URL);
  url.searchParams.set("password", env.BLUEBUBBLES_PASSWORD ?? "");
  const body = { chatGuid: `iMessage;-;${env.IMESSAGE_OWNER_ADDRESS}`, tempGuid: `cresset-${crypto.randomUUID()}`, message: plainMessage(payload, 1800), method: "apple-script" };
  return {
    url: url.toString(),
    init: { headers: { "content-type": "application/json", ...accessHeaders(env) }, body: JSON.stringify(body) },
  };
}

/** The text of one message BlueBubbles holds, by its guid, so the Hub can tell which alert a tapback or a reply landed on. Undefined when it cannot be read. */
export async function imessageMessageText(env: ImessageEnv, guid: string, fetcher: Fetcher = fetch): Promise<string | undefined> {
  if (imessageIssue(env) !== undefined) return undefined;
  const url = new URL(`/api/v1/message/${encodeURIComponent(guid)}`, env.BLUEBUBBLES_URL);
  url.searchParams.set("password", env.BLUEBUBBLES_PASSWORD ?? "");
  try {
    const response = await fetcher(url.toString(), { headers: accessHeaders(env), redirect: "manual", signal: AbortSignal.timeout(8000) });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { data?: { text?: unknown } };
    return typeof body.data?.text === "string" && body.data.text !== "" ? body.data.text : undefined;
  } catch {
    return undefined;
  }
}

export async function sendImessage(env: ImessageEnv, payload: OutboundPayload, fetcher: Fetcher = fetch): Promise<SendResult> {
  const issue = imessageIssue(env);
  if (issue !== undefined) return { ok: false, detail: issue };
  const { url, init } = imessageRequest(env, payload);
  return postWith(url, init, 40_000, fetcher);
}
