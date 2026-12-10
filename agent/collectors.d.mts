import type { EventLogConfig, WevtutilResult } from "./eventlog.mjs";
import type { NotificationApp, NotificationRead, NotificationsConfig } from "./notifications.mjs";
export type CollectorName = "eventlog" | "notifications";
export type CollectorsConfig = { eventlog: EventLogConfig | null; notifications: NotificationsConfig | null };
export type CollectorState = { state: "off" | "on" | "unconfigured" | "unsupported" | "no_token" | "error"; detail: string; last_event_at: string | null };
export const COLLECTOR_NAMES: CollectorName[];
export function parseCollectors(raw: unknown): CollectorsConfig;
export function readSwitches(dir: string): Record<CollectorName, boolean>;
export function createCollectors(options: {
  collectors: CollectorsConfig;
  dir: string;
  machine: string;
  os: string;
  submit: (identity: string, event: Record<string, unknown>, key: string | null) => { status: string };
  tokenCheck: (identity: string) => string;
  log?: (text: string) => void;
  run?: (args: string[]) => Promise<WevtutilResult>;
  read?: (apps: NotificationApp[]) => Promise<NotificationRead>;
  now?: () => number;
  timers?: { setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (handle: unknown) => void };
  random?: () => number;
}): {
  status(): Record<CollectorName, CollectorState>;
  set(name: string, on: boolean): { ok: boolean; reason: string };
  start(): void;
  stop(): void;
  pollNow(name: CollectorName): Promise<Record<string, unknown>>;
};
