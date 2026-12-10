import type { EventState, Investigation, StoredEvent } from "./types";

export const SNOOZE_DEFAULT_MS = 4 * 60 * 60 * 1000;
export const SNOOZE_MAX_MS = 30 * 24 * 60 * 60 * 1000;
export const REALERT_MS = 6 * 60 * 60 * 1000;

export class LifecycleError extends Error {
  constructor(readonly code: string, readonly status: 400 | 409 = 409) {
    super(code);
  }
}

export type StateRequest = {
  state: "open" | "acked" | "snoozed" | "resolved";
  snooze_until?: string | undefined;
  resolution?: string | undefined;
  by?: string | undefined;
};

const allowed: Record<EventState, readonly EventState[]> = {
  open: ["acked", "snoozed", "resolved"],
  investigating: ["resolved"],
  acked: ["open", "snoozed", "resolved"],
  snoozed: ["open", "acked", "snoozed", "resolved"],
  resolved: ["open"],
};

export function isMergeable(event: StoredEvent, now: string): boolean {
  if (event.state === "open" || event.state === "investigating") return true;
  return event.state === "snoozed" && event.snoozed_until !== null && event.snoozed_until > now;
}

export const REALERT_MAX_MS = 7 * 24 * 60 * 60 * 1000;

/** How long an open event stays quiet before a repeat of it notifies again: 6 hours at first, then as long as it has already been alerting (12 hours, a day, two days), up to a week. */
export function realertAfterMs(event: StoredEvent): number {
  const alerting = Date.parse(event.last_alert_at) - Date.parse(event.created_at);
  return Math.min(REALERT_MAX_MS, Math.max(REALERT_MS, Number.isFinite(alerting) ? alerting : 0));
}

export function shouldRealert(event: StoredEvent, now: string): boolean {
  return event.state === "open" && event.tier <= 3 && event.telegram_message_id !== null && Date.parse(now) - Date.parse(event.last_alert_at) >= realertAfterMs(event);
}

export function transitionEvent(event: StoredEvent, request: StateRequest, now: string): StoredEvent {
  if (request.state === event.state && request.state !== "snoozed") return event;
  if (!allowed[event.state].includes(request.state)) throw new LifecycleError("invalid_transition");
  const cleared = { ...event, acked_at: null, acked_via: null, snoozed_until: null, resolved_at: null, resolution: null, resolved_by: null };
  switch (request.state) {
    case "open":
      return { ...cleared, state: "open" };
    case "acked":
      return { ...cleared, state: "acked", acked_at: now };
    case "snoozed": {
      const until = request.snooze_until === undefined ? new Date(Date.parse(now) + SNOOZE_DEFAULT_MS) : new Date(request.snooze_until);
      if (!(until.getTime() > Date.parse(now)) || until.getTime() - Date.parse(now) > SNOOZE_MAX_MS) throw new LifecycleError("invalid_snooze", 400);
      return { ...cleared, state: "snoozed", snoozed_until: until.toISOString() };
    }
    case "resolved":
      return { ...cleared, state: "resolved", resolved_at: now, resolution: request.resolution ?? null, resolved_by: request.by ?? "owner" };
  }
}

export function acknowledgeFromTelegram(event: StoredEvent, now: string): StoredEvent {
  if (event.state === "investigating" || event.state === "resolved") return event;
  return transitionEvent(event, { state: "acked" }, now);
}

export function isActiveInvestigation(investigation: Investigation): boolean {
  return investigation.state === "requested" || investigation.state === "claimed" || investigation.state === "working";
}

export function claimInvestigation(investigation: Investigation, event: StoredEvent, claim: { agent: string; model?: string | undefined }, now: string): { investigation: Investigation; event: StoredEvent } {
  if (investigation.state !== "requested") throw new LifecycleError("invalid_transition");
  if (event.state === "resolved") throw new LifecycleError("event_resolved");
  return {
    investigation: { ...investigation, state: "claimed", agent: claim.agent, model: claim.model ?? null, claimed_at: now, updated_at: now },
    event: { ...event, state: "investigating", acked_at: null, acked_via: null, snoozed_until: null },
  };
}

export function reportInvestigation(investigation: Investigation, event: StoredEvent, report: { state: "working" | "fixed" | "needs_human" | "failed"; summary?: string | undefined }, now: string): { investigation: Investigation; event: StoredEvent } {
  if (investigation.state !== "claimed" && investigation.state !== "working") throw new LifecycleError("invalid_transition");
  if (report.state === "fixed" && report.summary === undefined) throw new LifecycleError("summary_required", 400);
  const next = { ...investigation, state: report.state, summary: report.summary ?? investigation.summary, updated_at: now };
  if (report.state === "working") return { investigation: next, event };
  if (report.state === "fixed") {
    return { investigation: next, event: { ...event, state: "resolved", resolved_at: now, resolution: report.summary ?? null, resolved_by: investigation.agent ?? "agent" } };
  }
  return { investigation: next, event: event.state === "investigating" ? { ...event, state: "open", acked_at: null, acked_via: null } : event };
}
