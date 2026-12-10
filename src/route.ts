import type { z } from "zod";
import type { adapterActions } from "./adapter-wire.mjs";
import { DEFAULT_PUSH_SETTINGS } from "./pushsettings";
import type { OutboundPayload } from "./outbound";
import { TIER_NAMES } from "./tier";
import type { Tier } from "./tier";
import type { EventKind, EventScope, StoredEvent } from "./types";
import { DISCORD_TARGETS, decide, legacyRouting, routableEvent, seedConfig } from "./routing";
import type { DiscordTarget, Routing } from "./routing";

export { DISCORD_TARGETS };
export type { DiscordTarget, Routing };

export const OUTBOX_BACKOFF_MS = [60 * 1000, 5 * 60 * 1000, 30 * 60 * 1000, 2 * 60 * 60 * 1000, 6 * 60 * 60 * 1000] as const;
export const OUTBOX_MAX_ATTEMPTS = OUTBOX_BACKOFF_MS.length + 1;
export const DIGEST_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

const SEED = seedConfig(DEFAULT_PUSH_SETTINGS);

/** The Telegram, Discord, and digest routing under the seed rules, which reproduce the original hard-coded routing. The Hub decides with the saved rules in `routing.ts`. */
export function routeEvent(event: { scope: EventScope; kind: EventKind; tier: Tier; body: string | null }, adapter: boolean): Routing {
  const routable = routableEvent({ ...event, source: "", host: "", component: "", class: "", project: null });
  return legacyRouting(decide(SEED, routable, { now: new Date(0), mutes: {}, discordReady: adapter }));
}

export type OutboxPayload = z.infer<typeof adapterActions.post>;

export function outboxPayload(event: StoredEvent, destinations: DiscordTarget[]): OutboxPayload {
  return {
    action: "post", event_id: event.id, kind: event.kind, scope: event.scope, severity: TIER_NAMES[event.tier], tier: event.tier,
    project: event.project, repo: event.repo, title: event.title, body: event.body ?? event.description, link: event.link, thread_key: event.thread_key,
    tags: [event.kind], destinations,
  };
}

export function digestPayload(events: StoredEvent[], destination: DiscordTarget = DISCORD_TARGETS[1]): OutboxPayload {
  const lines: string[] = [];
  let used = 0;
  for (const event of events) {
    const line = `- ${TIER_NAMES[event.tier]}${event.project ? ` ${event.project}` : ""}: ${event.title}${event.link ? ` ${event.link}` : ""}`;
    if (used + line.length + 1 > 7800) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length < events.length) lines.push(`- ${events.length - lines.length} more items not shown`);
  return {
    action: "post", event_id: null, kind: "digest", scope: "admins", severity: "info", tier: 4, project: null, repo: null,
    title: `Weekly digest: ${events.length} ${events.length === 1 ? "item" : "items"}`, body: lines.join("\n"), link: null, thread_key: null, tags: ["digest"], destinations: [destination],
  };
}

export type OwnerDigestEvent = Pick<StoredEvent, "id" | "source" | "title" | "tier" | "count">;

export function ownerDigestPayload(events: OwnerDigestEvent[], maxItems: number, link: string): OutboundPayload {
  const groups = new Map<string, Map<string, { tier: number; count: bigint }>>();
  for (const event of events) {
    let titles = groups.get(event.source);
    if (titles === undefined) {
      titles = new Map();
      groups.set(event.source, titles);
    }
    const group = titles.get(event.title);
    if (group === undefined) titles.set(event.title, { tier: event.tier, count: BigInt(event.count) });
    else {
      group.tier = Math.min(group.tier, event.tier);
      group.count += BigInt(event.count);
    }
  }
  const items = [...groups].flatMap(([source, titles]) => [...titles].map(([title, group]) =>
    `- ${source}: ${title.replace(/\s+/g, " ").trim()} (tier ${group.tier}, ${group.count}x)`));
  const lines: string[] = [];
  let used = link.length;
  for (const line of items.slice(0, maxItems)) {
    if (used + line.length + 1 > 7800) break;
    lines.push(line);
    used += line.length + 1;
  }
  const omitted = items.length - lines.length;
  if (omitted > 0) lines.push(`- ${omitted} more ${omitted === 1 ? "entry" : "entries"} did not fit in this email.`);
  return {
    action: "email", channel: "email-me", event_id: null, source: "cresset", tier: 4, severity: "info", project: null,
    title: `Cresset evening digest: ${items.length} ${items.length === 1 ? "entry" : "entries"}`, body: lines.join("\n"), link,
    reminder: 0, fallback: [], machine: "", test: false, owner_digest_ids: events.map((event) => event.id),
  };
}

/** A direct message to the owner through the signed adapter. Only errors and criticals buzz, as the DM endpoint has always done. */
export type DmPayload = z.infer<typeof adapterActions.dm>;

export function dmPayload(event: StoredEvent, recipient: string, silent = false): DmPayload {
  return {
    action: "dm", event_id: event.id, recipient, source: event.source, level: event.tier <= 2 ? "error" : event.tier === 3 ? "warn" : "info", buzz: event.tier <= 2 && !silent,
    tier: event.tier, severity: TIER_NAMES[event.tier], project: event.project, title: event.title, body: event.body ?? event.description, link: event.link,
  };
}

export function testDmPayload(recipient: string): DmPayload {
  return { action: "dm", event_id: null, recipient, source: "cresset", level: "info", buzz: false, tier: 4, severity: TIER_NAMES[4], project: null, title: "Cresset test", body: "If you can read this, Discord DM delivery works.", link: null };
}

export type OutboxRow = {
  id: string;
  event_id: string | null;
  payload: string;
  state: "pending" | "sent" | "failed";
  attempts: number;
  next_at: string | null;
  created_at: string;
};
