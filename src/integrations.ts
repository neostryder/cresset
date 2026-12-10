import { z } from "zod";

export const INTEGRATION_MODES = ["direct", "both", "cresset"] as const;
export type IntegrationMode = (typeof INTEGRATION_MODES)[number];
export const INTEGRATION_LAYERS = ["shared", "product", "harness", "producer", "local"] as const;
export type IntegrationLayer = (typeof INTEGRATION_LAYERS)[number];

export const MAX_INTEGRATIONS = 200;

const noControl = (value: string) => !/[\u0000-\u001f\u007f]/.test(value);
const label = (max: number) => z.string().trim().min(1).max(max).refine(noControl);

export const senderNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/);
export const integrationModeSchema = z.enum(INTEGRATION_MODES);
export const DEFAULT_SENDER_MODE: IntegrationMode = "cresset";
export const integrationDefaultsSchema = z.object({ default_mode: integrationModeSchema }).strict();
export const integrationRegisterSchema = z.object({
  source: senderNameSchema,
  name: label(80).optional(),
  layer: z.enum(INTEGRATION_LAYERS).default("producer"),
  mode: integrationModeSchema.optional(),
}).strict();

/** The registry is authoritative for sender modes. Clients ask the Hub which mode to use. */
export const integrationSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  name: label(80),
  layer: z.enum(INTEGRATION_LAYERS),
  mode: integrationModeSchema.default("direct"),
  source: senderNameSchema.nullable().default(null),
  owner_chat: label(80).nullable().default(null),
  machine: label(80).nullable().default(null),
  path: label(200).nullable().default(null),
  note: label(500).nullable().default(null),
  /** How often this sender should be heard from. Null means nobody is watching for silence. */
  expect_every_min: z.number().int().min(1).max(43200).nullable().default(null),
  /** Extra minutes past the expected interval before Cresset calls the sender quiet. */
  grace_min: z.number().int().min(0).max(10080).default(15),
  /** The tier of the alert Cresset raises when the sender goes quiet. */
  watch_tier: z.number().int().min(1).max(4).default(2),
}).strict();

export type Integration = z.infer<typeof integrationSchema>;

export const integrationWatchPatchSchema = z.object({
  expect_every_min: z.number().int().min(1).max(43200).nullable().optional(),
  grace_min: z.number().int().min(0).max(10080).optional(),
  watch_tier: z.number().int().min(1).max(4).optional(),
});

export const integrationPatchSchema = z.object({
  name: label(80).optional(),
  layer: z.enum(INTEGRATION_LAYERS).optional(),
  mode: integrationModeSchema.optional(),
  source: senderNameSchema.nullable().optional(),
  owner_chat: label(80).nullable().optional(),
  machine: label(80).nullable().optional(),
  path: label(200).nullable().optional(),
  note: label(500).nullable().optional(),
  ...integrationWatchPatchSchema.shape,
}).strict().refine((patch) => Object.keys(patch).length > 0, { message: "empty_patch" });

export const integrationsBulkSchema = z.object({ integrations: z.array(integrationSchema).min(1).max(MAX_INTEGRATIONS) }).strict();

export type IntegrationRow = Integration & { position: number; updated_at: string };
export type IntegrationView = Integration & { last_event_at: string | null; events_7d: number; bypasses: boolean };

/** A sender "bypasses" Cresset while its mode is direct: its notices never reach the Hub. */
export function viewOf(row: Integration, activity: { last_event_at: string | null; events_7d: number } | undefined): IntegrationView {
  return { ...row, last_event_at: activity?.last_event_at ?? null, events_7d: activity?.events_7d ?? 0, bypasses: row.mode === "direct" };
}

export function summarize(rows: IntegrationView[]): { total: number; direct: number; both: number; cresset: number } {
  return { total: rows.length, direct: rows.filter((r) => r.mode === "direct").length, both: rows.filter((r) => r.mode === "both").length, cresset: rows.filter((r) => r.mode === "cresset").length };
}
