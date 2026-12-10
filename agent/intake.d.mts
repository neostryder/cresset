export const DEFAULT_PORT: number;
export const MAX_BODY: number;
export const SECRET_FILE: string;
export function sameSecret(given: string, expected: string): boolean;
export function normalizeIntakeEvent(input: unknown, machine: string): { errors: string[] } | { event: Record<string, unknown>; key: string | null; errors?: undefined };
export function windowsAclOpen(listing: string): boolean;
export function loadSecret(dir: string, os?: string, runner?: (file: string, args: string[]) => { status: number | null; stdout?: string; error?: Error }): { secret?: string; problem?: string };
export type IntakeOptions = {
  secret: string;
  port?: number;
  machine: string;
  submit: (event: Record<string, unknown>, key: string | null) => { status: string; seq?: number };
  stats: () => { depth: number; oldest_s: number | null; dead: number };
  log?: (text: string) => void;
  now?: () => number;
};
export function createIntake(options: IntakeOptions): { start(): Promise<number>; stop(): Promise<void>; server: import("node:net").Server };
