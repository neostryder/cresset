import { plainMessage, postWith } from "./outbound";
import type { Fetcher, OutboundPayload, SendResult } from "./outbound";

/** The Worker secret the Teams channel needs: the URL of a Workflows webhook that posts to a chat with the owner. */
export type TeamsEnv = { TEAMS_WEBHOOK_URL?: string | undefined };

/** Hosts a Teams Workflows ("When a Teams webhook request is received") URL can have. A URL anywhere else is refused, so a typo cannot send alerts to a stranger. */
const HOSTS = [/(^|\.)logic\.azure\.com$/, /(^|\.)api\.powerplatform\.com$/, /(^|\.)webhook\.office\.com$/];

export function teamsUrlIssue(value: string | undefined): string | undefined {
  if (!value) return "not_configured";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username !== "" || !HOSTS.some((pattern) => pattern.test(url.hostname))) return "bad_url";
    return undefined;
  } catch {
    return "bad_url";
  }
}

export function teamsReady(env: TeamsEnv): boolean {
  return teamsUrlIssue(env.TEAMS_WEBHOOK_URL) === undefined;
}

/** A message with one adaptive card, the shape the Workflows webhook trigger expects. */
export function teamsBody(payload: OutboundPayload): string {
  const text = plainMessage(payload, 10_000);
  const card = {
    type: "AdaptiveCard",
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    version: "1.4",
    body: [{ type: "TextBlock", text, wrap: true }],
  };
  return JSON.stringify({ type: "message", attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null, content: card }] });
}

export async function sendTeams(env: TeamsEnv, payload: OutboundPayload, fetcher: Fetcher = fetch): Promise<SendResult> {
  const issue = teamsUrlIssue(env.TEAMS_WEBHOOK_URL);
  if (issue !== undefined) return { ok: false, detail: issue };
  return postWith(env.TEAMS_WEBHOOK_URL ?? "", { headers: { "content-type": "application/json" }, body: teamsBody(payload) }, 15_000, fetcher);
}
