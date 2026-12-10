import type { Spool } from "./spool.mjs";
export type ForwarderOptions = {
  spool: Spool;
  url: string;
  token: (identity: string) => string;
  resetToken?: (identity: string) => void;
  fetchImpl?: (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ status: number; arrayBuffer(): Promise<ArrayBuffer> }>;
  log?: (text: string) => void;
  held?: () => boolean;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  version?: string;
  timeoutMs?: number;
};
export function createForwarder(options: ForwarderOptions): {
  step(): Promise<"sent" | "dead" | "failed" | "idle" | "held">;
  run(): Promise<void>;
  wake(): void;
  stop(): void;
  state(): { last: string | null; last_ok_at: number | null; blocked: string[] };
};
