import { parseEvent } from "../src/schema";
import type { StoredEvent } from "../src/types";

export const now = "2026-11-07T12:00:00.000Z";
export const input = {
  host: "db-1",
  component: "postgres",
  class: "down",
  severity: "error",
  title: "Database unavailable",
  description: "The database stopped accepting connections.",
};

export const decisionInput = {
  project: "sample-project",
  title: "Triage verdict is ambiguous",
  description: "Jev could not decide between two outcomes.",
  options: [
    { id: "accept", label: "Accept the report" },
    { id: "reject", label: "Reject the report" },
    { id: "ask", label: "Ask for more detail" },
  ],
  external_ref: "issue-42",
};

export async function storedEvent(overrides: Partial<StoredEvent> = {}): Promise<StoredEvent> {
  const { interrupt: _interrupt, ...normalized } = await parseEvent(input, "monitor", now);
  return {
    ...normalized,
    id: "b77f1f3d-cf22-4aae-a990-e405004d0e22",
    owner: null,
    next_step: null,
    evidence_tail: null,
    origin: null,
    reproduce: null,
    runbook: null,
    related: null,
    mail: null,
    project: null,
    repo: null,
    body: null,
    thread_key: null,
    link: null,
    category: null,
    held: 0,
    digested_at: null,
    state: "open",
    acked_at: null,
    acked_via: null,
    flap_key: null,
    snoozed_until: null,
    resolved_at: null,
    resolution: null,
    resolved_by: null,
    last_alert_at: now,
    telegram_message_id: 123,
    created_at: now,
    ...overrides,
  };
}
