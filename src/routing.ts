import { z } from "zod";
import { isMuted } from "./mute";
import type { Mutes } from "./mute";
import { DEFAULT_PUSH_SETTINGS, inQuietHours, pushSettingsSchema } from "./pushsettings";
import type { PushSettings } from "./pushsettings";
import type { Tier } from "./tier";
import { MACHINE_ID } from "./agents";
import { EVENT_KINDS, EVENT_SCOPES } from "./types";
import type { EventKind, EventScope } from "./types";

/** Destinations of the signed Discord adapter. */
export const DISCORD_TARGETS = ["admins", "admins-chatter", "community", "general-dev"] as const;
export type DiscordTarget = string;

export function discordTargets(setting: string | undefined): readonly DiscordTarget[] {
  const targets = [...new Set((setting ?? "").split(",").map((target) => target.trim()).filter(Boolean))];
  return targets.length === 0 ? DISCORD_TARGETS : targets;
}

export type Routing = { telegram: boolean; discord: DiscordTarget[]; digest: boolean };

export const CATEGORIES = ["health", "job", "usage", "decision", "digest", "community", "workitem", "presence", "security", "local"] as const;
export type Category = (typeof CATEGORIES)[number];

export const CHANNEL_KINDS = ["telegram", "discord", "discord_dm", "push", "imessage", "email", "toast", "teams"] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];
export type Audience = "owner" | "shared";

/** Who can read a channel is a property of its kind, never of the saved settings. */
export const AUDIENCE: Record<ChannelKind, Audience> = { telegram: "owner", discord: "shared", discord_dm: "owner", push: "owner", imessage: "owner", email: "owner", toast: "owner", teams: "owner" };

/** Kinds whose messages leave through the Hub outbox with their own sender, besides the Discord adapter. */
export const OUTBOX_KINDS = ["imessage", "email", "toast", "teams"] as const;
export const isOutboxKind = (kind: string): kind is (typeof OUTBOX_KINDS)[number] => (OUTBOX_KINDS as readonly string[]).includes(kind);

/** A desktop toast names the machine whose agent shows it; an empty name means every connected agent. */
export const toastConfigSchema = z.object({ machine: z.union([MACHINE_ID, z.literal("")]).default("") }).strict();

export const MAX_CHANNELS = 40;
export const MAX_ROUTES = 60;
export const MAX_RULES = 200;
export const MAX_STEPS = 12;

const id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/);
export const idSchema = id;
export const ruleIdSchema = z.string().regex(/^(?:[a-z0-9][a-z0-9_-]{0,39}|source-[a-z0-9][a-z0-9_-]{0,63})$/);
const name = z.string().trim().min(1).max(80).refine((value) => !/[\u0000-\u001f\u007f]/.test(value));
const pattern = z.string().min(1).max(120).refine((value) => !/[\u0000-\u001f\u007f]/.test(value));
const tier = z.number().int().min(1).max(5);

/** An owner DM names its recipient by a short label ("owner"); the adapter maps the label to a Discord user, so no Discord id is stored here. */
export const DEFAULT_DISCORD_RECIPIENT = "owner";

export function discordRecipient(setting: string | undefined): string {
  return id.parse(setting?.trim() || DEFAULT_DISCORD_RECIPIENT);
}

const stepSchema = z.object({ channel: id, if_body: z.boolean().default(false), silent: z.boolean().default(false) }).strict();

const dmConfigSchema = z.object({ recipient: id.optional() }).strict();

const channelSchema = (targets: readonly DiscordTarget[] | null, recipient: string) => z.object({
  id,
  name,
  kind: z.enum(CHANNEL_KINDS),
  enabled: z.boolean().default(true),
  audience: z.string().optional(),
  config: z.record(z.string(), z.unknown()).default({}),
}).strict().superRefine((channel, context) => {
  if (channel.kind === "discord") {
    const target = channel.config.target;
    if (typeof target !== "string" || !target || (targets !== null && !targets.includes(target))) context.addIssue({ code: "custom", path: ["config", "target"], message: "unknown_target" });
  } else if (channel.kind === "discord_dm") {
    if (!dmConfigSchema.safeParse(channel.config).success) context.addIssue({ code: "custom", path: ["config", "recipient"], message: "unknown_recipient" });
  } else if (channel.kind === "push") {
    if (!pushSettingsSchema.safeParse(channel.config).success) context.addIssue({ code: "custom", path: ["config"], message: "invalid_push_settings" });
  } else if (channel.kind === "toast") {
    if (!toastConfigSchema.safeParse(channel.config).success) context.addIssue({ code: "custom", path: ["config", "machine"], message: "unknown_machine" });
  } else if (Object.keys(channel.config).length) {
    context.addIssue({ code: "custom", path: ["config"], message: "no_settings" });
  }
}).transform((channel) => {
  const { audience: _ignored, ...rest } = channel;
  const config = channel.kind === "push" ? (pushSettingsSchema.parse(channel.config) as Record<string, unknown>) : channel.kind === "discord_dm" ? { recipient: dmConfigSchema.parse(channel.config).recipient ?? recipient } : channel.kind === "toast" ? (toastConfigSchema.parse(channel.config) as Record<string, unknown>) : channel.config;
  return { ...rest, config, audience: AUDIENCE[channel.kind] };
});

/** Repeat the delivery of an event nobody has acknowledged: `times` more sends, `every_min` minutes apart. */
export const repeatSchema = z.object({ every_min: z.number().int().min(1).max(1440), times: z.number().int().min(1).max(10) }).strict();

/** One more rung of an escalation ladder: when nobody has acknowledged the event `after_min` minutes after the previous rung went out, send these steps. */
export const rungSchema = z.object({ after_min: z.number().int().min(1).max(1440), steps: z.array(stepSchema).min(1).max(MAX_STEPS) }).strict();

export const MAX_RUNGS = 6;

export const routeSchema = z.object({
  id,
  name,
  hold: z.boolean().default(false),
  steps: z.array(stepSchema).max(MAX_STEPS).default([]),
  fallback: z.array(stepSchema).max(MAX_STEPS).default([]),
  repeat: repeatSchema.optional(),
  /** The rungs after the first: `steps` go out at once, then each rung in turn while the event stays unacknowledged. A `repeat` then re-sends the last rung. */
  escalate: z.array(rungSchema).min(1).max(MAX_RUNGS).optional(),
}).strict();

const matchSchema = z.object({
  source: pattern.optional(),
  host: pattern.optional(),
  component: pattern.optional(),
  class: pattern.optional(),
  project: pattern.optional(),
  kind: z.enum(EVENT_KINDS).optional(),
  scope: z.enum(EVENT_SCOPES).optional(),
  category: z.enum(CATEGORIES).optional(),
  has_body: z.boolean().optional(),
  tier_min: tier.optional(),
  tier_max: tier.optional(),
}).strict().refine((match) => match.tier_min === undefined || match.tier_max === undefined || match.tier_min <= match.tier_max, { message: "invalid_tier_range" });

/** Per-rule flap settings. Anything left out takes the global setting; `off` turns collapsing off for the rule's events. */
export const flapOptionsSchema = z.object({
  off: z.boolean().optional(),
  threshold: z.number().int().min(2).max(100).optional(),
  window_min: z.number().int().min(5).max(1440).optional(),
  summary_min: z.number().int().min(5).max(1440).optional(),
}).strict();

export type FlapOptions = z.infer<typeof flapOptionsSchema>;

const optionsSchema = z.object({
  mute: z.enum(["respect", "ignore"]).default("respect"),
  quiet: z.enum(["respect", "ignore"]).default("respect"),
  push_max_tier: tier.optional(),
  flap: flapOptionsSchema.optional(),
  /** `toast`: while the owner is active at a desktop, the phone does not buzz and a toast shows instead. Off unless the owner turns it on. Tier 1 ignores it. */
  presence: z.enum(["off", "toast"]).optional(),
}).strict();

export const ruleSchema = z.object({ id: ruleIdSchema, name, enabled: z.boolean().default(true), match: matchSchema.default({}), route: id, options: optionsSchema.default({ mute: "respect", quiet: "respect" }) }).strict();

export const createRoutingConfigSchema = (targets: readonly DiscordTarget[] | null = DISCORD_TARGETS, recipient = DEFAULT_DISCORD_RECIPIENT) => z.object({
  default_route: id,
  channels: z.array(channelSchema(targets, recipient)).max(MAX_CHANNELS),
  routes: z.array(routeSchema).max(MAX_ROUTES),
  rules: z.array(ruleSchema).max(MAX_RULES),
}).strict().superRefine((config, context) => {
  const unique = (label: string, ids: string[]) => {
    if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", path: [label], message: "duplicate_id" });
  };
  unique("channels", config.channels.map((channel) => channel.id));
  unique("routes", config.routes.map((route) => route.id));
  unique("rules", config.rules.map((rule) => rule.id));
  const channels = new Set(config.channels.map((channel) => channel.id));
  const routes = new Set(config.routes.map((route) => route.id));
  if (!routes.has(config.default_route)) context.addIssue({ code: "custom", path: ["default_route"], message: "unknown_route" });
  config.routes.forEach((route, index) => {
    route.escalate?.forEach((rung, rungIndex) => {
      const used = rung.steps.map((step) => step.channel);
      if (new Set(used).size !== used.length) context.addIssue({ code: "custom", path: ["routes", index, "escalate", rungIndex, "steps"], message: "duplicate_channel" });
      if (used.some((channel) => !channels.has(channel))) context.addIssue({ code: "custom", path: ["routes", index, "escalate", rungIndex, "steps"], message: "unknown_channel" });
    });
    for (const list of ["steps", "fallback"] as const) {
      const used = route[list].map((step) => step.channel);
      if (new Set(used).size !== used.length) context.addIssue({ code: "custom", path: ["routes", index, list], message: "duplicate_channel" });
      if (used.some((channel) => !channels.has(channel))) context.addIssue({ code: "custom", path: ["routes", index, list], message: "unknown_channel" });
    }
  });
  config.rules.forEach((rule, index) => {
    if (!routes.has(rule.route)) context.addIssue({ code: "custom", path: ["rules", index, "route"], message: "unknown_route" });
  });
});

export const routingConfigSchema = createRoutingConfigSchema();
// Historical versions can contain destinations that are no longer available for delivery.
export const savedRoutingConfigSchema = createRoutingConfigSchema(null);

export type RoutingConfig = z.infer<typeof routingConfigSchema>;
export type Channel = RoutingConfig["channels"][number];
export type Route = RoutingConfig["routes"][number];
export type Rule = RoutingConfig["rules"][number];
export type RuleMatch = Rule["match"];
export type RuleOptions = Rule["options"];
export type RouteStep = Route["steps"][number];

export function parseRoutingConfig(input: unknown): RoutingConfig {
  return routingConfigSchema.parse(input);
}

/** Seed rules that reproduce the routing that was hard-coded before the engine existed. */
export function seedConfig(push: PushSettings = DEFAULT_PUSH_SETTINGS, targets: readonly DiscordTarget[] = DISCORD_TARGETS): RoutingConfig {
  const channel = (channelId: string, label: string, kind: ChannelKind, config: Record<string, unknown> = {}): Channel => ({ id: channelId, name: label, kind, enabled: true, audience: AUDIENCE[kind], config });
  const step = (channelId: string, ifBody = false): RouteStep => ({ channel: channelId, if_body: ifBody, silent: false });
  const route = (routeId: string, label: string, steps: RouteStep[], fallback: RouteStep[] = [], hold = false): Route => ({ id: routeId, name: label, hold, steps, fallback });
  const options: RuleOptions = { mute: "respect", quiet: "respect" };
  const rule = (ruleId: string, label: string, match: RuleMatch, routeId: string): Rule => ({ id: ruleId, name: label, enabled: true, match, route: routeId, options: { ...options } });
  const [admins, chatter, community] = targets;
  const adminStep = admins === undefined ? [] : [step("discord-admins")];
  const chatterStep = chatter === undefined ? adminStep : [step("discord-admins-chatter")];
  const communityStep = community === undefined ? adminStep : [step("discord-community")];
  return {
    default_route: "log-only",
    channels: [
      channel("telegram", "Telegram: me", "telegram"),
      ...([["discord-admins", admins], ["discord-admins-chatter", chatter], ["discord-community", community]] as const).flatMap(([channelId, target]) =>
        target === undefined ? [] : [channel(channelId, `Discord #${target}`.slice(0, 80), "discord", { target })]),
      channel("push", "Push: phone", "push", { ...push }),
    ],
    routes: [
      route("telegram", "Telegram", [step("telegram"), step("push")]),
      route("digest", "Hold for the weekly digest", [step("push")], [], true),
      route("log-only", "Log only", []),
      route("admins-critical", "Admins, critical", [step("telegram"), ...adminStep, ...(chatter === undefined ? [] : [step("discord-admins-chatter", true)]), step("push")]),
      route("admins-urgent", "Admins, urgent", [...adminStep, ...(chatter === undefined ? [] : [step("discord-admins-chatter", true)]), step("push")], [step("telegram")]),
      route("admins-chatter", "Admins, chatter", [...chatterStep, step("push")]),
      route("community-critical", "Community, critical", [step("telegram"), ...communityStep, step("push")]),
      route("community", "Community", [...communityStep, step("push")]),
    ],
    rules: [
      rule("digest-items", "Digest items wait for the digest", { kind: "digest" }, "digest"),
      rule("owner-telegram", "Owner events go to Telegram", { scope: "owner" }, "telegram"),
      rule("admins-critical", "Admin critical", { scope: "admins", tier_min: 1, tier_max: 1 }, "admins-critical"),
      rule("admins-urgent", "Admin errors and warnings", { scope: "admins", tier_min: 2, tier_max: 3 }, "admins-urgent"),
      rule("admins-chatter", "Admin information", { scope: "admins", tier_min: 4, tier_max: 4 }, "admins-chatter"),
      rule("community-critical", "Community critical", { scope: "community", tier_min: 1, tier_max: 1 }, "community-critical"),
      rule("community-general", "Community, lower tiers", { scope: "community", tier_min: 2, tier_max: 4 }, "community"),
      rule("outside-owner-transactional", "Transactional outside the owner scope is only stored", { tier_min: 5, tier_max: 5 }, "log-only"),
    ],
  };
}

/**
 * The four Phase 5 channels (iMessage, email, a desktop toast, Teams) and a route for each, added once and without any rule,
 * so nothing is routed to them until the owner points a rule at one. A channel or route that already exists is left alone.
 * The toast route uses an existing toast channel when one is already configured.
 */
export function withPhase5(config: RoutingConfig, machine = ""): RoutingConfig {
  const have = new Set(config.channels.map((channel) => channel.id));
  const routeIds = new Set(config.routes.map((route) => route.id));
  const step = (channelId: string): RouteStep => ({ channel: channelId, if_body: false, silent: false });
  const existingToast = config.channels.find((channel) => channel.kind === "toast" && channel.enabled)
    ?? config.channels.find((channel) => channel.kind === "toast");
  const toast = existingToast ?? { id: "toast-desktop", name: machine ? `Desktop toast: ${machine}` : "Desktop toast", kind: "toast" as const, enabled: true, audience: AUDIENCE.toast, config: { machine } };
  const channels: Channel[] = [
    { id: "imessage-me", name: "iMessage: me", kind: "imessage" as const, enabled: true, audience: AUDIENCE.imessage, config: {} },
    { id: "email-me", name: "Email: me", kind: "email" as const, enabled: true, audience: AUDIENCE.email, config: {} },
    ...(!existingToast ? [toast] : []),
    { id: "teams-me", name: "Teams: me", kind: "teams" as const, enabled: true, audience: AUDIENCE.teams, config: {} },
  ].filter((channel) => !have.has(channel.id));
  const routes: Route[] = [
    { id: "wake-me", name: "Wake me (critical)", hold: false, steps: [step("imessage-me"), step("telegram"), step("push")], fallback: [], repeat: { every_min: 10, times: 3 } },
    { id: "email-low", name: "Email, low urgency", hold: false, steps: [step("email-me")], fallback: [step("telegram")] },
    ...(existingToast || !have.has(toast.id) ? [{ id: "toast-desk", name: toast.name, hold: false, steps: [step(toast.id)], fallback: [step("telegram")] }] : []),
    { id: "teams-self", name: "Teams self-message", hold: false, steps: [step("teams-me")], fallback: [step("telegram")] },
  ].filter((route) => !routeIds.has(route.id));
  if (channels.length === 0 && routes.length === 0) return config;
  return savedRoutingConfigSchema.parse({ ...config, channels: [...config.channels, ...channels], routes: [...config.routes, ...routes] });
}

/**
 * The Phase 8 rule that lets Cresset's own weekly noise report reach the owner. Digest-kind events are otherwise held for the weekly digest,
 * so this narrower rule (source and kind both match) sends the report to Telegram. Added once; deleting it later sticks.
 */
export function withPhase8(config: RoutingConfig): RoutingConfig {
  if (config.rules.some((rule) => rule.id === "cresset-report") || !config.routes.some((route) => route.id === "telegram")) return config;
  const rule: Rule = { id: "cresset-report", name: "Cresset's weekly noise report goes to Telegram", enabled: true, match: { source: "cresset", kind: "digest" }, route: "telegram", options: { mute: "respect", quiet: "respect" } };
  return savedRoutingConfigSchema.parse({ ...config, rules: [...config.rules, rule] });
}

/** The settings of the first enabled push channel, or the defaults. */
export function pushSettingsOf(config: RoutingConfig): PushSettings {
  const channel = config.channels.find((candidate) => candidate.kind === "push" && candidate.enabled) ?? config.channels.find((candidate) => candidate.kind === "push");
  const parsed = channel === undefined ? undefined : pushSettingsSchema.safeParse(channel.config);
  return parsed?.success ? parsed.data : DEFAULT_PUSH_SETTINGS;
}

/** The same config with the push channel's settings replaced. */
export function withPushSettings(config: RoutingConfig, settings: PushSettings): RoutingConfig {
  const target = config.channels.find((channel) => channel.kind === "push" && channel.enabled) ?? config.channels.find((channel) => channel.kind === "push");
  if (target === undefined) return config;
  return { ...config, channels: config.channels.map((channel) => (channel === target ? { ...channel, config: { ...settings } } : channel)) };
}

export type RoutableEvent = {
  source: string;
  host: string;
  component: string;
  class: string;
  kind: EventKind;
  scope: EventScope;
  project: string | null;
  tier: Tier;
  category: Category;
  has_body: boolean;
};

const CLASS_HINTS: [RegExp, Category][] = [
  [/(?:^|[_-])(?:usage|quota|budget|limit|spend|credit|balance)(?:$|[_-])/i, "usage"],
  [/(?:^|[_-])(?:auth|login|security|breach|intrusion|token|credential|cert|certificate)(?:$|[_-])/i, "security"],
  [/(?:^|[_-])(?:heartbeat|presence|idle|online|offline)(?:$|[_-])/i, "presence"],
  [/(?:^|[_-])(?:job|task|cron|run|build|backup|deploy|release|sweep)(?:$|[_-])/i, "job"],
  [/(?:^|[_-])(?:toast|desktop|local)(?:$|[_-])/i, "local"],
];

/** The category an event carries, or the one derived from its kind and class for senders that predate the field. */
export function effectiveCategory(event: { category?: string | null; kind: string; class: string }): Category {
  if (event.category !== undefined && event.category !== null && (CATEGORIES as readonly string[]).includes(event.category)) return event.category as Category;
  if (event.kind === "digest") return "digest";
  if (event.kind === "moderation") return "community";
  if (event.kind === "triage") return "workitem";
  for (const [hint, category] of CLASS_HINTS) if (hint.test(event.class)) return category;
  return event.kind === "notice" ? "job" : "health";
}

export function routableEvent(event: { source: string; host: string; component: string; class: string; kind: string; scope: string; project: string | null; tier: number; category?: string | null; body: string | null }): RoutableEvent {
  return {
    source: event.source, host: event.host, component: event.component, class: event.class, project: event.project, kind: event.kind as EventKind, scope: event.scope as EventScope,
    tier: event.tier as Tier, category: effectiveCategory(event), has_body: event.body !== null,
  };
}

/** How much a rule's match narrows the field; a rule that names narrower things wins. */
const WEIGHT = { source: 64, class: 32, component: 32, host: 16, project: 16, category: 8, kind: 4, has_body: 4, scope: 2, tier: 1 } as const;

export function specificity(match: RuleMatch): number {
  let score = 0;
  for (const field of ["source", "class", "component", "host", "project", "category", "kind", "has_body", "scope"] as const) if (match[field] !== undefined) score += WEIGHT[field];
  if (match.tier_min !== undefined || match.tier_max !== undefined) score += WEIGHT.tier;
  return score;
}

function like(want: string, have: string): boolean {
  if (!want.includes("*")) return want === have;
  return new RegExp(`^${want.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(have);
}

export function matches(match: RuleMatch, event: RoutableEvent): boolean {
  if (match.source !== undefined && !like(match.source, event.source)) return false;
  if (match.host !== undefined && !like(match.host, event.host)) return false;
  if (match.component !== undefined && !like(match.component, event.component)) return false;
  if (match.class !== undefined && !like(match.class, event.class)) return false;
  if (match.project !== undefined && (event.project === null || !like(match.project, event.project))) return false;
  if (match.kind !== undefined && match.kind !== event.kind) return false;
  if (match.scope !== undefined && match.scope !== event.scope) return false;
  if (match.category !== undefined && match.category !== event.category) return false;
  if (match.has_body !== undefined && match.has_body !== event.has_body) return false;
  if (match.tier_min !== undefined && event.tier < match.tier_min) return false;
  if (match.tier_max !== undefined && event.tier > match.tier_max) return false;
  return true;
}

export type RoutingContext = { now: Date; mutes: Mutes; discordReady: boolean; discordTargets?: readonly DiscordTarget[]; discordRecipient?: string; ready?: Partial<Record<ChannelKind, boolean>>; toastMachines?: readonly string[] };

/** `ready` carries whether each new kind has its settings (secrets, a registered agent); a kind it leaves out counts as ready. */
export function channelAvailable(channel: Channel, ctx: Pick<RoutingContext, "discordReady" | "discordTargets" | "ready" | "toastMachines">): boolean {
  if (channel.kind === "discord") return ctx.discordReady && (ctx.discordTargets ?? DISCORD_TARGETS).includes(channel.config.target as DiscordTarget);
  if (channel.kind === "discord_dm") return ctx.discordReady;
  if (channel.kind === "toast" && channel.config.machine && ctx.toastMachines) return ctx.toastMachines.includes(String(channel.config.machine));
  return ctx.ready?.[channel.kind] !== false;
}

export type SkipReason = "disabled" | "unavailable" | "owner_scope" | "no_body" | "muted" | "quiet_hours" | "tier_cap";

export type DecisionStep = { channel: string; name: string; kind: ChannelKind; target?: DiscordTarget; recipient?: string; machine?: string; status: "send" | "skipped"; reason?: SkipReason; via?: "fallback"; silent?: true };

export type RouteDecision = {
  rule: { id: string; name: string; specificity: number } | null;
  route: { id: string; name: string };
  hold: boolean;
  muted: boolean;
  category: Category;
  steps: DecisionStep[];
  /** The route's fallback steps that could be sent, for a channel whose delivery fails for good after the decision was made. */
  onFailure: DecisionStep[];
  repeat?: { every_min: number; times: number };
  /** The escalation rungs after the first, each already checked against the same safety rules as `steps`. Present only for a route that has a ladder. */
  ladder?: { after_min: number; steps: DecisionStep[] }[];
  /** The winning rule's own flap-collapsing settings and presence option, when it sets them. */
  flap?: z.infer<typeof flapOptionsSchema>;
  presence?: "off" | "toast";
  shadowed: { id: string; name: string }[];
  /** The Telegram, Discord and digest answer before mutes, quiet hours, and tier caps apply. */
  routing: Routing;
};

const DEFAULT_OPTIONS: RuleOptions = { mute: "respect", quiet: "respect" };

/**
 * Picks the winning rule (the narrowest match, then the higher one in the list), follows its route, and applies the safety rules:
 * an owner-scope event never reaches a shared channel, tier 1 is never muted, and nothing here removes a stored event.
 */
export function decide(config: RoutingConfig, event: RoutableEvent, ctx: RoutingContext): RouteDecision {
  const candidates = config.rules
    .map((rule, index) => ({ rule, index, score: specificity(rule.match) }))
    .filter(({ rule }) => rule.enabled && matches(rule.match, event))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const winner = candidates[0];
  const route = config.routes.find((candidate) => candidate.id === (winner?.rule.route ?? config.default_route)) ?? { id: config.default_route, name: config.default_route, hold: false, steps: [], fallback: [] };
  const options = winner?.rule.options ?? DEFAULT_OPTIONS;
  const channels = new Map(config.channels.map((channel) => [channel.id, channel]));

  const resolve = (steps: RouteStep[], via?: "fallback"): { step: DecisionStep; broke: boolean }[] => steps.flatMap((wanted) => {
    const channel = channels.get(wanted.channel);
    if (channel === undefined) return [];
    const base: DecisionStep = { channel: channel.id, name: channel.name, kind: channel.kind, status: "send", ...(channel.kind === "discord" ? { target: channel.config.target as DiscordTarget } : {}), ...(channel.kind === "discord_dm" ? { recipient: String(channel.config.recipient ?? ctx.discordRecipient ?? DEFAULT_DISCORD_RECIPIENT) } : {}), ...(channel.kind === "toast" ? { machine: String(channel.config.machine ?? "") } : {}), ...(via === undefined ? {} : { via }), ...(wanted.silent && event.tier !== 1 ? { silent: true as const } : {}) };
    const skip = (reason: SkipReason): { step: DecisionStep; broke: boolean } => ({ step: { ...base, status: "skipped", reason }, broke: reason !== "no_body" });
    if (!channel.enabled) return [skip("disabled")];
    if (!channelAvailable(channel, ctx)) return [skip("unavailable")];
    if (event.scope === "owner" && channel.audience === "shared") return [skip("owner_scope")];
    if (wanted.if_body && !event.has_body) return [skip("no_body")];
    return [{ step: base, broke: false }];
  });

  const primary = resolve(route.steps);
  const steps = primary.map((entry) => entry.step);
  if (primary.some((entry) => entry.broke)) {
    for (const entry of resolve(route.fallback, "fallback")) {
      if (!steps.some((existing) => existing.channel === entry.step.channel && existing.status === "send")) steps.push(entry.step);
    }
  }

  const sent = steps.filter((step) => step.status === "send");
  const discord: DiscordTarget[] = [];
  for (const step of sent) if (step.target !== undefined && !discord.includes(step.target)) discord.push(step.target);
  const routing: Routing = { telegram: sent.some((step) => step.kind === "telegram"), discord, digest: route.hold };

  const muted = options.mute === "respect" && isMuted(ctx.mutes, event.source, event.tier);
  /** Mutes, push tier caps, and quiet hours, applied to one list of steps. */
  const gate = (list: DecisionStep[]): void => {
    for (const step of list) {
      if (step.status !== "send") continue;
      if (muted) {
        step.status = "skipped";
        step.reason = "muted";
      } else if (step.kind === "push") {
        const settings = pushSettingsFor(channels.get(step.channel));
        if (event.tier > (options.push_max_tier ?? settings.max_tier)) {
          step.status = "skipped";
          step.reason = "tier_cap";
        } else if (options.quiet === "respect" && event.tier !== 1 && inQuietHours(settings, ctx.now)) {
          step.status = "skipped";
          step.reason = "quiet_hours";
        }
      }
    }
  };
  gate(steps);
  const ladder = (route.escalate ?? []).map((rung) => {
    const list = resolve(rung.steps).map((entry) => entry.step);
    gate(list);
    return { after_min: rung.after_min, steps: list };
  });

  return {
    rule: winner === undefined ? null : { id: winner.rule.id, name: winner.rule.name, specificity: winner.score },
    route: { id: route.id, name: route.name },
    hold: route.hold,
    muted,
    category: event.category,
    steps,
    onFailure: resolve(route.fallback, "fallback").map((entry) => entry.step).filter((step) => step.status === "send"),
    ...(route.repeat === undefined ? {} : { repeat: route.repeat }),
    ...(ladder.length === 0 ? {} : { ladder }),
    ...(options.flap === undefined ? {} : { flap: options.flap }),
    ...(options.presence === undefined ? {} : { presence: options.presence }),
    shadowed: candidates.slice(1).map(({ rule }) => ({ id: rule.id, name: rule.name })),
    routing,
  };
}

function pushSettingsFor(channel: Channel | undefined): PushSettings {
  const parsed = channel === undefined ? undefined : pushSettingsSchema.safeParse(channel.config);
  return parsed?.success ? parsed.data : DEFAULT_PUSH_SETTINGS;
}

export function legacyRouting(decision: RouteDecision): Routing {
  return decision.routing;
}

/** What the Hub has to deliver now, after mutes, quiet hours, and tier caps. */
export function delivery(decision: Pick<RouteDecision, "steps">): { telegram: boolean; telegramSilent?: true; discord: DiscordTarget[]; push: boolean } {
  const sent = decision.steps.filter((step) => step.status === "send");
  const discord: DiscordTarget[] = [];
  for (const step of sent) if (step.target !== undefined && !discord.includes(step.target)) discord.push(step.target);
  const silent = sent.some((step) => step.kind === "telegram" && step.silent === true);
  return { telegram: sent.some((step) => step.kind === "telegram"), ...(silent ? { telegramSilent: true as const } : {}), discord, push: sent.some((step) => step.kind === "push") };
}

/** The owner DM recipients whose step is marked silent, so their messages go out without a buzz. */
export function silentDm(decision: Pick<RouteDecision, "steps">): string[] {
  return decision.steps.filter((step) => step.status === "send" && step.kind === "discord_dm" && step.silent === true && step.recipient !== undefined).map((step) => step.recipient as string);
}

/** The owner DM recipients to deliver to now, in step order, without repeats. */
export function deliveryDm(decision: Pick<RouteDecision, "steps">): string[] {
  const out: string[] = [];
  for (const step of decision.steps) if (step.status === "send" && step.kind === "discord_dm" && step.recipient !== undefined && !out.includes(step.recipient)) out.push(step.recipient);
  return out;
}
