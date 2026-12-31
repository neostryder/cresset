export type Fields = Record<string, unknown>;
export type Sender = Record<string, any> & { name: string; mode: "direct" | "both" | "cresset" };
export type Transport = (url: string, path: string, token: string, payload: Record<string, any>, timeoutSeconds: number) => Promise<{ status: number; body: Record<string, any> }>;
export type Options = { fallback?: (event: Record<string, any>) => unknown; transport?: Transport; token?: string };
export type Result = { mode: string; sender: string; delivered: boolean; spooled: boolean; direct?: Record<string, any>; cresset?: Record<string, any> };
export const VERSION: string;
export const MODES: string[];
export class NetworkError extends Error {}
export class Rejected extends Error {
  constructor(status: number, detail: unknown);
  status: number;
  detail: unknown;
}
export class Spool {
  constructor(directory: string);
  dir: string;
  rejected: string;
  entries(): Array<[string, Record<string, any>]>;
  add(kind: string, senderName: string, key: string, payload: Record<string, any>, fallbackDelivered: boolean): string;
  count(): [number, number];
}
export function homeDir(): string;
export function configPath(): string;
export function loadConfig(path?: string, options?: { optional?: boolean }): Record<string, any>;
export function senderConfig(cfg: Record<string, any>, name: string): Sender;
export function severityNumber(value: unknown): number | undefined;
export function buildEvent(fields: Fields, sender: Sender): Record<string, any>;
export function eventKey(event: Record<string, any>, senderName: string): string;
export function getToken(sender: Sender, runner?: (argv: string[], timeoutSeconds: number) => { status: number | null; stdout?: string; error?: Error }): string;
export function httpPost(baseUrl: string, path: string, token: string, payload: unknown, timeoutSeconds: number): ReturnType<Transport>;
export function httpPutFile(baseUrl: string, path: string, token: string, data: Uint8Array, timeoutSeconds: number): ReturnType<Transport>;
export function uploadFile(sender: Sender, path: string, options?: { transport?: (url: string, path: string, token: string, data: Uint8Array, timeoutSeconds: number) => ReturnType<Transport>; token?: string }): Promise<{ url: string; bytes?: number; expires_at?: string; [key: string]: unknown }>;
export function drainSpool(sender: Sender, transport?: Transport, token?: string): Promise<{ sent: number; rejected: number; remaining: number; blocked: boolean; busy?: boolean }>;
export function runFallback(sender: Sender, event: Record<string, any>, callback?: Options["fallback"]): Promise<Record<string, any>>;
export function deliver(sender: Sender, kind: "event" | "ask", payload: Record<string, any>, options?: Options): Promise<Result>;
export function sendEvent(fields: Fields, senderName: string, options?: Options & { cfg?: Record<string, any> }): Promise<Result>;
export function buildAsk(fields: Fields, sender: Sender): Record<string, any>;
export function askDecision(fields: Fields, senderName: string, options?: Options & { cfg?: Record<string, any> }): Promise<Result>;
export function adaptHook(kind: "claude" | "codex", text: string, sender: Sender): Fields | undefined;
export function main(argv: string[], readStdin?: () => string): Promise<number>;
