import { acknowledgeFromTelegram, isMergeable } from "./lifecycle";
import type { NormalizedEvent } from "./schema";
import type { StoredEvent } from "./types";

export function mergeOpenEvent(existing: StoredEvent | undefined, incoming: NormalizedEvent, now = new Date().toISOString()): StoredEvent | undefined {
  if (!existing || !isMergeable(existing, now) || existing.source !== incoming.source || existing.fingerprint !== incoming.fingerprint) {
    return undefined;
  }
  const count = existing.count + incoming.count;
  if (!Number.isSafeInteger(count)) throw new RangeError("count_overflow");
  return {
    ...existing,
    first_seen: existing.first_seen < incoming.first_seen ? existing.first_seen : incoming.first_seen,
    last_seen: existing.last_seen > incoming.last_seen ? existing.last_seen : incoming.last_seen,
    count,
    redacted: existing.redacted || incoming.redacted,
  };
}

export const acknowledgeEvent = acknowledgeFromTelegram;
