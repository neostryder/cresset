import type { CompareRecord, DiffEvent, DiffResult } from "./cresset.mjs";
export class DiffUsageError extends Error {}
export function parseSince(value: string | undefined, now?: Date): Date;
export function parseCompareLog(text: string): CompareRecord[];
export function diffReport(input: { records: CompareRecord[]; eventsBySender: Record<string, DiffEvent[]>; since: Date; now?: Date; graceMinutes?: number; excludeTitles?: string[]; onlySenders?: string[] }): DiffResult;
export function formatDiff(result: DiffResult): string;
