import { z } from "zod";
import { idSchema, routeSchema, routingConfigSchema, ruleIdSchema, ruleSchema, savedRoutingConfigSchema } from "./routing";
import type { RoutingConfig } from "./routing";
import type { Proposal } from "./types";

export const MAX_CHANGES = 20;
export const MAX_PENDING_PER_PROPOSER = 10;
export const MAX_PENDING_TOTAL = 50;

/** The only edits an agent may ask for. Channels, credentials, and sources are never proposable. */
export const changeSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("upsert_rule"), rule: ruleSchema, position: z.number().int().min(0).max(1000).optional() }).strict(),
  z.object({ op: z.literal("remove_rule"), id: ruleIdSchema }).strict(),
  z.object({ op: z.literal("upsert_route"), route: routeSchema }).strict(),
  z.object({ op: z.literal("remove_route"), id: idSchema }).strict(),
  z.object({ op: z.literal("set_default_route"), id: idSchema }).strict(),
  z.object({ op: z.literal("set_channel_enabled"), id: idSchema, enabled: z.boolean() }).strict(),
]);

export type Change = z.infer<typeof changeSchema>;

export const changesSchema = z.array(changeSchema).min(1).max(MAX_CHANGES);

export const proposalSchema = z.object({
  label: z.string().trim().min(1).max(80).refine((value) => !/[\u0000-\u001f\u007f]/.test(value)),
  rationale: z.string().trim().min(1).max(1000).optional(),
  changes: changesSchema,
}).strict();

export type Applied = { ok: true; config: RoutingConfig } | { ok: false; error: "unknown_target" | "invalid" | "no_change"; issues: { path: string; message: string }[] };

const fail = (error: "unknown_target" | "invalid" | "no_change", message: string, path = ""): Applied => ({ ok: false, error, issues: [{ path, message }] });

/** Applies the changes to a copy of the config and validates the result with the same schema manual saves use. */
export function applyChanges(base: RoutingConfig, changes: Change[], schema = routingConfigSchema): Applied {
  const config: RoutingConfig = structuredClone(base);
  for (const [index, change] of changes.entries()) {
    const at = `changes.${index}`;
    switch (change.op) {
      case "upsert_rule": {
        const existing = config.rules.findIndex((rule) => rule.id === change.rule.id);
        if (existing >= 0) config.rules.splice(existing, 1);
        const target = Math.min(change.position ?? (existing >= 0 ? existing : config.rules.length), config.rules.length);
        config.rules.splice(target, 0, ruleSchema.parse(change.rule));
        break;
      }
      case "remove_rule": {
        if (!config.rules.some((rule) => rule.id === change.id)) return fail("unknown_target", "unknown_rule", at);
        config.rules = config.rules.filter((rule) => rule.id !== change.id);
        break;
      }
      case "upsert_route": {
        const route = routeSchema.parse(change.route);
        const found = config.routes.findIndex((candidate) => candidate.id === route.id);
        if (found >= 0) config.routes[found] = route;
        else config.routes.push(route);
        break;
      }
      case "remove_route": {
        if (!config.routes.some((route) => route.id === change.id)) return fail("unknown_target", "unknown_route", at);
        config.routes = config.routes.filter((route) => route.id !== change.id);
        break;
      }
      case "set_default_route":
        config.default_route = change.id;
        break;
      case "set_channel_enabled": {
        const channel = config.channels.find((candidate) => candidate.id === change.id);
        if (channel === undefined) return fail("unknown_target", "unknown_channel", at);
        channel.enabled = change.enabled;
        break;
      }
    }
  }
  const parsed = schema.safeParse(config);
  if (!parsed.success) return { ok: false, error: "invalid", issues: parsed.error.issues.slice(0, 8).map((issue) => ({ path: issue.path.join("."), message: issue.message })) };
  if (JSON.stringify(parsed.data) === JSON.stringify(savedRoutingConfigSchema.parse(base))) return fail("no_change", "no_change");
  return { ok: true, config: parsed.data };
}

/** One plain sentence per change, for the console queue and the agent's own read-back. */
export function describeChange(change: Change): string {
  switch (change.op) {
    case "upsert_rule":
      return `Set rule "${change.rule.name}" (${change.rule.id}) to use route ${change.rule.route}${change.position === undefined ? "" : ` at position ${change.position + 1}`}`;
    case "remove_rule":
      return `Remove rule ${change.id}`;
    case "upsert_route":
      return `Set route "${change.route.name}" (${change.route.id}) with ${change.route.steps.length} step${change.route.steps.length === 1 ? "" : "s"}${change.route.hold ? ", held for the digest" : ""}`;
    case "remove_route":
      return `Remove route ${change.id}`;
    case "set_default_route":
      return `Make ${change.id} the default route`;
    case "set_channel_enabled":
      return `${change.enabled ? "Enable" : "Disable"} channel ${change.id}`;
  }
}

export function publicProposal(proposal: Proposal): Omit<Proposal, "changes"> & { changes: Change[]; summary: string[] } {
  const changes = JSON.parse(proposal.changes) as Change[];
  return { ...proposal, changes, summary: changes.map(describeChange) };
}
