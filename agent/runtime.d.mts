import type { AgentConfig } from "./cresset-agent.mjs";
import type { CollectorName, CollectorState } from "./collectors.mjs";
import type { Spool } from "./spool.mjs";

export type RuntimeStatus = {
  spool: { depth: number; oldest_s: number | null; dead: number; held: boolean };
  intake: { on: boolean; port: number | null };
  investigations: { handler: boolean; running: boolean };
  collectors: Record<CollectorName, CollectorState>;
};
export type RuntimeDeps = {
  fetchImpl?: (url: string | URL, init: Record<string, unknown>) => Promise<{ status: number; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer> }>;
  log?: (text: string) => void;
  resolve?: (key: string) => string;
  now?: () => number;
  random?: () => number;
  os?: string;
  hold?: () => boolean;
  investigationsOff?: () => boolean;
  run?: (args: string[]) => Promise<{ code: number | null; stdout: string; error?: string | null }>;
  read?: (apps: unknown[]) => Promise<{ status: string; items: unknown[]; ignored: number; error: string | null }>;
};
export type Runtime = {
  spool: Spool;
  submit(identity: string, event: Record<string, unknown>, key?: string | null): { status: string; seq?: number };
  forwarder: { step(): Promise<string>; run(): Promise<void>; wake(): void; stop(): void; state(): { last: string | null; last_ok_at: number | null; blocked: string[] } };
  collectors: { status(): Record<CollectorName, CollectorState>; set(name: string, on: boolean): { ok: boolean; reason: string }; start(): void; stop(): void; pollNow(name: CollectorName): Promise<Record<string, unknown>> };
  status(): RuntimeStatus;
  token(identity: string): string;
  api(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }>;
  readonly intakePort: number | null;
  start(): Promise<void>;
  stop(): Promise<void>;
};
export function createRuntime(config: AgentConfig, deps?: RuntimeDeps): Runtime;
export function runAgent(config: AgentConfig): Promise<void>;
