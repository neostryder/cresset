import { DurableObject } from "cloudflare:workers";
import { Hono } from "hono";
import { z } from "zod";
import { BLUEBUBBLES_SOURCE, bluebubblesAnswer, bluebubblesEvent, bluebubblesFreeReply, bluebubblesReply, ignoredChats } from "./bluebubbles";
import { decisionDmPayload, decisionHandledNote, decisionOutbound, decisionUpdatePayload, ladderStart } from "./decision-delivery";
import { imessageMessageText } from "./imessage";
import { ChannelRuntime, actionOf } from "./channel-runtime";
import { isOutboundAction, outboundPayload, testOutboundPayload } from "./outbound";
import type { OutboundPayload } from "./outbound";
import { constantTimeEqual, createSourceToken, fingerprint as eventFingerprint, sha256 } from "./crypto";
import { CALLBACK_BACKOFF_MS, CALLBACK_MAX_ATTEMPTS, DECISION_DIGEST_INTERVAL_MS, DECISION_FLOOD_LIMIT, DECISION_FLOOD_WINDOW_MS, answerDecision, callbackBody, decisionDigestText, decisionOptions, defaultDue, escalationDue, matchOption, nextDue, optionForEmoji, optionLabel, prepareDecision, publicDecision, reactionOption, replyTarget, signCallback } from "./decision";
import { DEFAULT_AUTOMATION, automationPatchSchema, describeReminders, mergeAutomation, nextDailyAt, nextWeeklyAt, readAutomation, reminderNotBefore, reminderPlan } from "./automation";
import type { Automation } from "./automation";
import { DELIVERY_RECOVER_MIN, DELIVERY_WINDOW_MIN, WATCH_COST, WATCH_RECHECK_MIN, agentDescription, backTitle, canaryDescription, canaryTitle, deliveryDescription, quietDeadline, quietDescription, quietTitle } from "./watch";
import { AUTOMATION_STRINGS, originKind, whereWords } from "./automation-strings";
import { detailText, reactionIntent, replyIntent, sameAddress } from "./replies";
import type { ReplyIntent } from "./replies";
import { NOISE_DAYS, REPORT_SOURCES, ackRate, planProposals, reportBody, reportTitle } from "./noise";
import type { FlapLine, NoiseReport, Planned } from "./noise";
import { INTERNAL_SOURCE, SOURCE_BURST_FACTOR, flapSettingsFor, flapTitle, flapDescription, groupKey } from "./flap";
import type { FlapSettings } from "./flap";
import { acknowledgeEvent, mergeOpenEvent } from "./ingest";
import { integrationDefaultsSchema, integrationPatchSchema, integrationRegisterSchema, integrationSchema, integrationsBulkSchema, senderNameSchema, summarize, viewOf } from "./integrations";
import type { Integration } from "./integrations";
import { classifyAlertReply, classifyReply } from "./jev";
import { DIGEST_INTERVAL_MS, OUTBOX_BACKOFF_MS, OUTBOX_MAX_ATTEMPTS, digestPayload, dmPayload, outboxPayload, ownerDigestPayload, testDmPayload } from "./route";
import type { OutboxRow } from "./route";
import { COLLECTORS, agentMachine } from "./agents";
import type { AgentStatus, CollectorName } from "./agents";
import type { ChannelHealth } from "./channel-runtime";
import { LifecycleError, claimInvestigation, isMergeable, reportInvestigation, shouldRealert, transitionEvent } from "./lifecycle";
import { buildPacket, formatPacketText, publicEvent } from "./packet";
import { humanSpan, localClock, localDay, nextNudgeAt, nudgeDue, pushSettingsSchema, readPushSettings, shouldPush } from "./pushsettings";
import type { PushSettings } from "./pushsettings";
import { CONSOLE_STRINGS } from "./console-strings";
import { MAX_MUTE_HOURS, readMutes, withMute } from "./mute";
import { redactText } from "./redact";
import { ADAPTER_ANSWER_PATH, ADAPTER_MAX_SKEW_SECONDS, ADAPTER_REFUSAL_REASON, ADAPTER_SIGNATURE_HEADER, ADAPTER_TIMESTAMP_FORMAT, ADAPTER_TIMESTAMP_HEADER, discordAnswerSchema } from "./adapter-wire.mjs";
import { CATEGORIES, channelAvailable, createRoutingConfigSchema, decide, delivery, deliveryDm, discordRecipient, discordTargets, isOutboxKind, pushSettingsOf, routableEvent, savedRoutingConfigSchema, seedConfig, silentDm, withPhase5, withPhase8, withPushSettings } from "./routing";
import type { Channel, RouteDecision, RoutableEvent, RoutingConfig } from "./routing";
import { answerSchema, claimSchema, decisionSchema, ownerOnlySchema, parseEvent, reportSchema, sourceSchema, stateSchema } from "./schema";
import type { NormalizedEvent } from "./schema";
import { FILE_ID, FILE_MAX_BYTES, FILE_MAX_PER_SOURCE, FILE_TTL_DAYS, fileHeaders, fileType, joinChunks, looksLike, newFileId, servable, splitChunks } from "./files";
import { Store } from "./store";
import type { EventFilter, FlapRow, ReminderRow, WatchRow } from "./store";
import { answerCallbackQuery, editDecision, editMessageText, sendDecision, sendMessage, sendStatus, setWebhook } from "./telegram";
import type { TelegramResult } from "./telegram";
import { deliveryPlan } from "./tier";
import { DECISION_STATES, EVENT_KINDS, EVENT_SCOPES, EVENT_STATES, INVESTIGATION_STATES } from "./types";
import { applyChanges, changesSchema, MAX_PENDING_PER_PROPOSER, MAX_PENDING_TOTAL, proposalSchema, publicProposal } from "./proposals";
import type { Change } from "./proposals";
import { PROPOSAL_STATES } from "./types";
import type { Decision, DecisionState, Env, EventState, Investigation, InvestigationState, Principal, Proposal, ProposalState, StoredEvent } from "./types";
import { generateVapid, sendPush, validSubscription } from "./webpush";
import type { PushMessage, Vapid } from "./webpush";

const label = z.string().trim().min(1).max(120).refine((value) => !/[\u0000-\u001f\u007f]/.test(value));

const simulateSchema = z.object({
  event_id: z.uuid().optional(),
  event: z.object({
    source: label.default("simulator"),
    host: label.default("simulator"),
    component: label.default("simulator"),
    class: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).default("test"),
    kind: z.enum(EVENT_KINDS).default("alert"),
    scope: z.enum(EVENT_SCOPES).default("owner"),
    tier: z.number().int().min(1).max(5).default(3),
    project: label.optional(),
    category: z.enum(CATEGORIES).optional(),
    has_body: z.boolean().default(false),
  }).strict().optional(),
  at: z.iso.datetime({ offset: true }).optional(),
  changes: changesSchema.optional(),
}).strict().refine((value) => (value.event_id === undefined) !== (value.event === undefined), { message: "one_of_event_or_event_id" });

/**
 * The free plan allows 50 outbound requests per invocation. An alarm spends from this budget on reminders (one Telegram send plus one request per push
 * subscription) and on outbox rows (up to three each), and whatever does not fit stays due for the next alarm.
 */
const ALARM_BUDGET = 44;
const REMINDER_CAP = 6;
const OUTBOX_COST = 3;
/** How long a presence question waits for the desktop agents before the phone push goes out as usual. */
const PRESENCE_WAIT_MS = 1500;
/** The most channels one daily canary run tests, so a run stays inside the free plan's subrequest limit. */
const CANARY_MAX_CHANNELS = 10;

type FlapPlan = { key: string; component: string; class: string; settings: FlapSettings; row: FlapRow | undefined; count: number; worst: number; deliver: boolean };

type HubContext ={ Variables: { principal: Principal } };

/** Agent and admin tokens may read the whole hub and act on events; a plain source token may not. */
const canRead = (principal: Principal): boolean => principal.kind !== "source";

/** The machine name of a local agent's own source token (a source named agent-<machine>), or undefined for every other principal. */
const machineOf = (principal: Principal): string | undefined => (principal.kind === "source" ? agentMachine(principal.source.name) : undefined);

const scopeOf = (principal: Principal): "admin" | "agent" | "send" => (principal.kind === "admin" ? "admin" : principal.kind === "agent" ? "agent" : "send");

/** Who to record for a change: the owner's console and admin token, or the named agent. */
const actor = (principal: Principal): string => (principal.kind === "agent" ? `agent:${principal.source.name}` : principal.kind === "source" ? principal.source.name : "admin");

/** A notification carries answer buttons only for a decision with at most two options. */
const pushDecision = (id: string, options: { id: string; label: string }[]): Pick<PushMessage, "decision"> => (options.length >= 1 && options.length <= 2 ? { decision: { id, options } } : {});

const callbackSchema = z.object({
  callback_query: z.object({
    id: z.string().min(1).max(256),
    from: z.object({ id: z.number().int().safe() }),
    message: z.object({ chat: z.object({ id: z.number().int().safe() }) }).optional(),
    data: z.string().max(64).optional(),
  }),
});

const messageSchema = z.object({
  message: z.object({
    message_id: z.number().int().safe(),
    text: z.string().max(4096).optional(),
    chat: z.object({ id: z.number().int().safe() }),
    from: z.object({ id: z.number().int().safe() }).optional(),
    reply_to_message: z.object({ message_id: z.number().int().safe(), text: z.string().max(4096).optional() }).optional(),
  }),
});

const reactionType = z.object({ type: z.string().max(32), emoji: z.string().max(32).optional() });

const reactionSchema = z.object({
  message_reaction: z.object({
    chat: z.object({ id: z.number().int().safe() }),
    message_id: z.number().int().safe(),
    user: z.object({ id: z.number().int().safe() }).optional(),
    old_reaction: z.array(reactionType).max(20).default([]),
    new_reaction: z.array(reactionType).max(20).default([]),
  }),
});

export class Hub extends DurableObject<Env> {
  private readonly store: Store;
  private readonly channels: ChannelRuntime;
  private readonly discordTargets: ReturnType<typeof discordTargets>;
  private readonly discordRecipient: string;
  private readonly routingSchema: ReturnType<typeof createRoutingConfigSchema>;
  private readonly app = new Hono<HubContext>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Store(ctx.storage.sql);
    this.discordTargets = discordTargets(env.DISCORD_TARGETS);
    this.discordRecipient = discordRecipient(env.DISCORD_RECIPIENT);
    this.routingSchema = createRoutingConfigSchema(this.discordTargets, this.discordRecipient);
    this.channels = new ChannelRuntime(ctx, env, this.store, undefined, (eventId) => this.background(this.toastClicked(eventId)));
    // The Worker answers the agent's 30-second ping on its own, so a quiet connection costs no wake-ups.
    if (typeof WebSocketRequestResponsePair !== "undefined") ctx.setWebSocketAutoResponse?.(new WebSocketRequestResponsePair("ping", "pong"));
    void ctx.blockConcurrencyWhile(async () => {
      this.store.initialize();
      this.seedRouting();
      this.seedChannels();
      if (this.store.meta("last_digest_at") === undefined) this.store.setMeta("last_digest_at", new Date().toISOString());
      if (this.store.meta("last_decision_digest_at") === undefined) this.store.setMeta("last_decision_digest_at", new Date().toISOString());
      await this.schedule();
    });
    this.routes();
  }

  override fetch(request: Request): Promise<Response> {
    const response = this.queue.then(() => this.app.fetch(request));
    this.queue = response.catch(() => undefined);
    return response;
  }

  private async principal(header: string | undefined): Promise<Principal | undefined> {
    if (header !== undefined && header.length > 300) return undefined;
    const match = /^Bearer ([^\s]+)$/.exec(header ?? "");
    if (!match?.[1]) return undefined;
    const token = match[1];
    if (this.env.ADMIN_TOKEN && await constantTimeEqual(token, this.env.ADMIN_TOKEN)) return { kind: "admin" };
    if (!/^cr[sa]_[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    const source = this.store.sourceByHash(await sha256(token));
    if (!source) return undefined;
    return source.scope === "agent" ? { kind: "agent", source } : { kind: "source", source };
  }

  private record(eventId: string, route: string, result: TelegramResult): void {
    this.store.delivery(eventId, route, result.status, result.detail, new Date().toISOString());
  }

  private view(event: StoredEvent): StoredEvent & { investigation?: Investigation | undefined } {
    return { ...event, investigation: this.store.latestInvestigation(event.id) };
  }

  private async edit(event: StoredEvent): Promise<boolean> {
    if (event.telegram_message_id === null) return false;
    const result = await editMessageText(this.env.TELEGRAM_BOT_TOKEN, this.env.TELEGRAM_CHAT_ID, this.view(event));
    this.record(event.id, "telegram.edit", result);
    return result.status === "sent";
  }

  private async deliver(event: StoredEvent, interrupt: boolean, realert = false, forceSilent = false): Promise<boolean> {
    if (event.telegram_message_id !== null && !realert) return this.edit(event);
    const plan = deliveryPlan(event.tier, interrupt, event.kind);
    if (!plan.send) return false;
    const result = await sendMessage(this.env.TELEGRAM_BOT_TOKEN, this.env.TELEGRAM_CHAT_ID, this.view(event), plan.silent || forceSilent);
    this.record(event.id, "telegram.send", result);
    if (result.messageId !== undefined) this.store.setMessageId(event.id, result.messageId, new Date().toISOString());
    // A failed send is the one thing the delivery watch exists to notice, so the alarm is re-set to look at it soon.
    if (result.status !== "sent") await this.schedule();
    return result.status === "sent";
  }

  private async notify(event: StoredEvent, text: string): Promise<void> {
    this.record(event.id, "telegram.status", await sendStatus(this.env.TELEGRAM_BOT_TOKEN, this.env.TELEGRAM_CHAT_ID, text, event.telegram_message_id, false));
  }

  /** Acknowledges an event from any channel; `via` names the channel and is kept as a delivery row so the event shows who stopped its reminders. */
  private ack(event: StoredEvent, via: string): StoredEvent {
    const now = new Date().toISOString();
    const taken = acknowledgeEvent(event, now);
    const acked = taken === event || taken.state !== "acked" ? taken : { ...taken, acked_via: via };
    if (acked !== event) this.store.saveLifecycle(acked);
    if (acked.state !== "open") this.store.dropReminder(event.id);
    return acked;
  }

  private request(event: StoredEvent, by: string): { investigation: Investigation; created: boolean } {
    if (event.state === "resolved") throw new LifecycleError("event_resolved");
    const active = this.store.activeInvestigation(event.id);
    if (active) return { investigation: active, created: false };
    const now = new Date().toISOString();
    const investigation: Investigation = { id: crypto.randomUUID(), event_id: event.id, state: "requested", requested_by: by, requested_at: now, agent: null, model: null, claimed_at: null, updated_at: now, summary: null };
    this.store.insertInvestigation(investigation);
    return { investigation, created: true };
  }

  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    this.channels.onMessage(socket, message, Date.now());
  }

  override webSocketClose(socket: WebSocket): void {
    this.channels.onClose(socket, new Date().toISOString());
  }

  override webSocketError(socket: WebSocket): void {
    this.channels.onClose(socket, new Date().toISOString());
  }

  override async alarm(): Promise<void> {
    const run = this.queue.then(() => this.runDue(new Date().toISOString()));
    this.queue = run.catch(() => undefined);
    await run;
  }

  private async vapid(): Promise<Vapid> {
    const saved = this.store.meta("vapid");
    if (saved !== undefined) return JSON.parse(saved) as Vapid;
    const made = await generateVapid();
    this.store.setMeta("vapid", JSON.stringify(made));
    return made;
  }

  private background(work: Promise<void>): void {
    try {
      this.ctx.waitUntil(work);
    } catch {
      void work;
    }
  }

  private routingCache: RoutingConfig | undefined;

  /** The first run writes the seed rules, carrying over any push settings saved before the rules existed. */
  private seedRouting(): void {
    if (this.store.routingConfig() !== undefined) return;
    const push = readPushSettings(this.store.meta("push_settings"), this.env.PUSH_TIME_ZONE);
    const config = withPhase8(withPhase5(this.routingSchema.parse(seedConfig(push, this.discordTargets)), this.env.TOAST_MACHINE?.trim()));
    this.store.setMeta("phase5_seeded", new Date().toISOString());
    this.store.setMeta("phase8_seeded", new Date().toISOString());
    this.store.replaceRouting(config);
    this.store.addRoutingVersion(new Date().toISOString(), "Seed rules", config);
  }

  /** A Hub that predates the Phase 5 channels gets them once, as one new routing version. A new Hub gets them in its seed version. */
  private seedChannels(): void {
    if (this.store.meta("phase5_seeded") === undefined) {
      this.store.setMeta("phase5_seeded", new Date().toISOString());
      const config = this.routing();
      const next = withPhase5(config, this.env.TOAST_MACHINE?.trim());
      if (next !== config) this.saveRouting(next, "Phase 5 channels and routes");
    }
    if (this.store.meta("phase8_seeded") === undefined) {
      this.store.setMeta("phase8_seeded", new Date().toISOString());
      const config = this.routing();
      const next = withPhase8(config);
      if (next !== config) this.saveRouting(next, "Phase 8 report rule");
    }
  }

  private routing(): RoutingConfig {
    this.routingCache ??= this.store.routingConfig() ?? seedConfig(readPushSettings(undefined, this.env.PUSH_TIME_ZONE), this.discordTargets);
    return this.routingCache;
  }

  private saveRouting(config: RoutingConfig, label: string): void {
    this.store.replaceRouting(config);
    this.store.addRoutingVersion(new Date().toISOString(), label, config);
    this.routingCache = this.store.routingConfig();
  }

  private restoreRouting(version: number): boolean {
    const snapshot = this.store.routingVersion(version);
    if (snapshot === undefined) return false;
    const config = savedRoutingConfigSchema.parse(snapshot);
    this.store.replaceRouting(config);
    this.store.setCurrentRoutingVersion(version);
    this.routingCache = this.store.routingConfig();
    return true;
  }

  private pushSettings(): PushSettings {
    return pushSettingsOf(this.routing());
  }

  private automation(): Automation {
    return readAutomation(this.store.meta("automation"));
  }

  private decide(event: RoutableEvent, now = new Date(), config: RoutingConfig = this.routing()): RouteDecision {
    return decide(config, event, { now, mutes: readMutes(this.store.meta("mutes"), now), discordReady: this.adapterConfigured(), discordTargets: this.discordTargets, discordRecipient: this.discordRecipient, ready: this.channels.ready(), toastMachines: this.channels.toastMachines() });
  }

  private routingState(): { version: number | null; config: RoutingConfig; discord_targets: readonly string[]; discord_recipient: string; versions: { id: number; at: string; label: string }[]; available: Record<string, boolean>; health: Record<string, ChannelHealth>; agents: AgentStatus[]; can_undo: boolean; can_redo: boolean } {
    const config = this.routing();
    const version = this.store.currentRoutingVersion();
    const ctx = { discordReady: this.adapterConfigured(), discordTargets: this.discordTargets, discordRecipient: this.discordRecipient, ready: this.channels.ready(), toastMachines: this.channels.toastMachines() };
    return {
      health: this.channels.health(config.channels, Date.now()),
      agents: this.channels.agents(Date.now()),
      version: version ?? null,
      config,
      discord_targets: this.discordTargets,
      discord_recipient: this.discordRecipient,
      versions: this.store.routingVersions(30),
      available: Object.fromEntries(config.channels.map((channel) => [channel.id, channel.enabled && channelAvailable(channel, ctx)])),
      can_undo: version !== undefined && this.store.neighborRoutingVersion(version, "before") !== undefined,
      can_redo: version !== undefined && this.store.neighborRoutingVersion(version, "after") !== undefined,
    };
  }

  /** Delivers a new event the way its rule says: Telegram now, Discord through the outbox, push in the background. The stored event is never touched by routing. */
  private async dispatch(event: StoredEvent, interrupt: boolean, now: string): Promise<{ decision: RouteDecision; delivered: boolean }> {
    const decision = this.decide(routableEvent(event), new Date(now));
    const plan = delivery(decision);
    if (decision.hold) this.store.hold(event.id);
    const delivered = plan.telegram && await this.deliver(event, interrupt, false, plan.telegramSilent === true);
    if (plan.discord.length) {
      this.store.enqueue(event.id, outboxPayload(event, plan.discord), now);
      await this.schedule();
    }
    const recipients = deliveryDm(decision);
    const quiet = silentDm(decision);
    for (const recipient of recipients) this.store.enqueue(event.id, dmPayload(event, recipient, quiet.includes(recipient)), now);
    const queued = this.queueOutbound(event, decision, now, 0);
    if ((recipients.length && !plan.discord.length) || queued) await this.schedule();
    this.armReminder(event, decision, now);
    if (plan.push && await this.presencePush(event, decision, now, 0)) this.background(this.pushNow({ title: event.title, body: `${event.source}, tier ${event.tier}`, tag: `event-${event.id}`, urgent: event.tier === 1 }, event.id));
    return { decision, delivered };
  }

  /**
   * Presence-aware phone push. Only a rule that sets `presence: "toast"` (and the global presence switch, on by default) is affected. When an agent reports the owner
   * active at a desktop (input within `active_s`) and a desktop toast channel covers that machine, a tier 2 to 5 alert shows as a toast and the phone does not buzz;
   * a tier 1 alert still pushes to the phone and gets the toast as well. If no agent answers, none can tell, or no toast channel exists, the phone push goes out as usual.
   * Whatever it changed is recorded on the event so a skipped push is never silent. Returns whether the phone push should still be sent.
   */
  private async presencePush(event: StoredEvent, decision: RouteDecision, now: string, reminder: number): Promise<boolean> {
    const settings = this.automation().presence;
    if (!settings.enabled || decision.presence !== "toast") return true;
    const toastSteps = decision.steps.filter((step) => step.kind === "toast" && step.status === "send");
    const answers = await this.channels.probePresence(PRESENCE_WAIT_MS);
    const active = answers.filter((answer) => answer.idle_s !== null && answer.idle_s < settings.active_s);
    if (active.length === 0) return true;
    const channels = this.routing().channels.filter((channel) => channel.kind === "toast" && channel.enabled && this.channels.setupIssue("toast") === undefined);
    const shown: string[] = [];
    for (const answer of active) {
      if (toastSteps.some((step) => step.machine === "" || step.machine === answer.machine)) {
        shown.push(answer.machine);
        continue;
      }
      const channel = channels.find((candidate) => candidate.config.machine === answer.machine) ?? channels.find((candidate) => candidate.config.machine === "");
      if (channel === undefined) continue;
      this.store.enqueue(event.id, outboundPayload("toast", channel.id, event, { reminder, fallback: [], machine: String(channel.config.machine ?? "") }), now);
      shown.push(answer.machine);
    }
    if (shown.length === 0) return true;
    await this.schedule();
    const keep = event.tier === 1;
    this.store.delivery(event.id, "presence", "sent", `${keep ? "tier1_phone_kept" : "phone_skipped"},toast:${[...new Set(shown)].join("+")}`, now);
    return keep;
  }

  /** Queues one outbox row for each iMessage, email, toast, or Teams step the decision sends. */
  private queueOutbound(event: StoredEvent, decision: Pick<RouteDecision, "steps" | "onFailure">, now: string, reminder: number): boolean {
    const fallback = decision.onFailure.map((step) => step.channel);
    let queued = false;
    for (const step of decision.steps) {
      const action = step.status === "send" && isOutboxKind(step.kind) ? actionOf(step.kind) : undefined;
      if (action === undefined) continue;
      this.store.enqueue(event.id, outboundPayload(action, step.channel, event, { reminder, fallback, machine: step.machine ?? "" }), now);
      queued = true;
    }
    return queued;
  }

  /**
   * A new event keeps reminding until somebody acknowledges it when its route has a ladder or a repeat, or when the unacknowledged-reminder rule covers its tier.
   * Only alerts and triage events are re-sent by that rule; a digest, a status, or a notice is information, not something to answer.
   */
  private armReminder(event: StoredEvent, decision: RouteDecision, now: string): void {
    const answerable = event.kind === "alert" || event.kind === "triage";
    const plan = reminderPlan(decision, event.tier, answerable ? this.automation().unacked : { ...DEFAULT_AUTOMATION.unacked, enabled: false });
    if (plan === undefined) return;
    this.store.setReminder(event.id, new Date(Date.parse(now) + plan.first_min * 60_000).toISOString(), plan.every_min, plan.times);
  }

  /**
   * One reminder: the next rung of the route's ladder, then (if the route repeats) the last rung again, or the plain repeat of the route's steps.
   * The decision is made again now, so a muted source, a disabled channel, or an edited route takes effect on the next reminder.
   */
  private async remind(due: ReminderRow, now: string, budget: { left: number }): Promise<void> {
    const event = this.store.event(due.event_id);
    if (event === undefined || event.state !== "open") return this.store.dropReminder(due.event_id);
    const at = new Date(now);
    const decision = this.decide(routableEvent(event), at);
    const plan = reminderPlan(decision, event.tier, this.automation().unacked);
    if (plan === undefined) return this.store.dropReminder(due.event_id);
    const ladder = decision.ladder ?? [];
    const inRungs = plan.kind === "ladder" && due.rung < ladder.length;
    const rung = inRungs ? ladder[due.rung] : undefined;
    const steps = rung !== undefined ? rung.steps : plan.kind === "ladder" ? (ladder[ladder.length - 1]?.steps ?? decision.steps) : decision.steps;
    const sendable = steps.filter((step) => step.status === "send");
    const heldByQuiet = steps.some((step) => step.status === "skipped" && step.reason === "quiet_hours");
    // The catch-all rule always respects quiet hours; a route's own ladder waits only when quiet hours is all that stopped the rung. Tier 1 never waits.
    const notBefore = reminderNotBefore(this.pushSettings(), event.tier, plan.kind === "unacked" || (sendable.length === 0 && heldByQuiet), at);
    if (notBefore > at.getTime()) {
      this.store.deferReminder(due.event_id, new Date(notBefore).toISOString());
      return;
    }
    const count = due.sent + 1;
    const ready = { steps: sendable, onFailure: decision.onFailure };
    const plain = delivery(ready);
    if (plain.telegram) {
      await this.deliver(event, true, true, false);
      budget.left -= 1;
    }
    for (const recipient of deliveryDm(ready)) this.store.enqueue(event.id, dmPayload(event, recipient, false), now);
    this.queueOutbound(event, ready, now, count);
    if (plain.push && await this.presencePush(event, { ...decision, steps }, now, count)) {
      const subs = this.store.pushSubs().length;
      budget.left -= subs;
      this.background(this.pushNow({ title: `Reminder ${count}: ${event.title}`, body: `${event.source}, tier ${event.tier}`, tag: `event-${event.id}-r${count}`, urgent: event.tier === 1 }, event.id));
    }
    const label = rung !== undefined ? `rung_${due.rung + 1}_of_${ladder.length}` : `reminder_${plan.kind === "ladder" ? count - ladder.length : count}_of_${due.times}`;
    this.store.delivery(event.id, "reminder", sendable.length === 0 ? "skipped" : "sent", sendable.length === 0 ? `${label} nothing_deliverable` : label, now);
    const next = this.nextReminderAt(plan.kind, due, ladder, count, at.getTime());
    if (next === undefined) this.store.dropReminder(due.event_id);
    else this.store.advanceReminder(due.event_id, count, new Date(next.at).toISOString(), next.rung);
  }

  /** When the reminder after this one is due, or undefined when the ladder and any repeats are finished. */
  private nextReminderAt(kind: "ladder" | "repeat" | "unacked", due: ReminderRow, ladder: { after_min: number }[], count: number, now: number): { at: number; rung: number } | undefined {
    if (kind === "ladder") {
      const length = ladder.length;
      const repeat = due.times > 0 && due.every_min > 0;
      if (due.rung < length) {
        const following = ladder[due.rung + 1];
        if (following !== undefined) return { at: now + following.after_min * 60_000, rung: due.rung + 1 };
        return repeat ? { at: now + due.every_min * 60_000, rung: length } : undefined;
      }
      return repeat && count - length < due.times ? { at: now + due.every_min * 60_000, rung: due.rung } : undefined;
    }
    return count < due.times ? { at: now + due.every_min * 60_000, rung: 0 } : undefined;
  }

  /** The public address of this Worker, remembered from real requests so a summary notice can link back to the console. */
  private rememberOrigin(url: string): void {
    const origin = new URL(url).origin;
    if (!origin.startsWith("https://") || /^https:\/\/(hub|cresset\.test)$/.test(origin)) return;
    if (this.store.meta("origin") !== origin) this.store.setMeta("origin", origin);
  }

  /** Why a report's files cannot be mailed, or undefined when every one is stored, unexpired, and the sender's own. */
  private mailProblem(mail: NonNullable<NormalizedEvent["mail"]>, source: string, now: string): string | undefined {
    const wanted: { id: string; type?: string }[] = [
      ...(mail.html === undefined ? [] : [{ id: mail.html, type: "text/html" }]),
      ...(mail.text === undefined ? [] : [{ id: mail.text, type: "text/plain" }]),
      ...(mail.attachments ?? []).map((id) => ({ id })),
    ];
    for (const item of wanted) {
      const file = this.store.fileInfo(item.id, now);
      if (file === undefined || file.source !== source) return "mail_file_missing";
      if (item.type !== undefined && file.type !== item.type) return "mail_file_type";
    }
    return undefined;
  }

  /** Stored request origin, then PUBLIC_ORIGIN when it is an https host, then the documented placeholder. */
  private publicOrigin(): string {
    const stored = this.store.meta("origin");
    if (stored) return stored;
    const configured = this.env.PUBLIC_ORIGIN?.replace(/\/+$/, "");
    if (configured !== undefined && /^https:\/\/[^/\s]+$/.test(configured)) return configured;
    return "https://cresset.example.com";
  }

  /** VAPID_SUBJECT when it is a mailto address, otherwise the documented placeholder. */
  private vapidSubject(): string {
    const configured = this.env.VAPID_SUBJECT?.trim();
    if (configured !== undefined && /^mailto:\S+$/.test(configured)) return configured;
    return "mailto:admin@example.com";
  }

  private consoleLink(eventId?: string): string {
    return `${this.publicOrigin()}/console${eventId === undefined ? "" : `?event=${eventId}`}`;
  }

  /** Cresset's own events need a source row. It is created disabled, with a token hash nobody holds, so nothing can ever sign in as it. */
  private ensureInternalSource(now: string): void {
    if (this.store.sourceByName(INTERNAL_SOURCE) !== undefined) return;
    this.store.createSource({ id: crypto.randomUUID(), name: INTERNAL_SOURCE, token_hash: `internal-${crypto.randomUUID()}-${crypto.randomUUID()}`, created_at: now, budget_per_day: 100000, disabled_at: null, scope: "send", owner_only: 1 });
    this.store.disableSource(INTERNAL_SOURCE, now);
  }

  /** Raises one event about Cresset itself, owner scope, merging into the open one with the same fingerprint. Goes through the same routing as any other event. */
  private async internalEvent(spec: { component: string; class: string; tier: number; title: string; description: string; kind: "alert" | "notice" | "digest" | "status"; fingerprint: string; link?: string }, now: string): Promise<StoredEvent> {
    this.ensureInternalSource(now);
    const input = await parseEvent({ host: "cresset", component: spec.component, class: spec.class, severity: spec.tier, title: spec.title, description: spec.description, kind: spec.kind, scope: "owner", fingerprint: spec.fingerprint, ...(spec.link === undefined ? {} : { link: spec.link }) }, INTERNAL_SOURCE, now);
    const existing = this.store.activeEvent(INTERNAL_SOURCE, input.fingerprint);
    const merged = mergeOpenEvent(existing, input, now);
    if (merged !== undefined) {
      this.store.mergeEvent(merged);
      return merged;
    }
    const event = this.store.insertEvent(input, crypto.randomUUID(), now);
    await this.dispatch(event, input.interrupt, now);
    return event;
  }

  /** Marks an event handled by Cresset (a recovery, or a summary replaced by a newer one) and updates its Telegram message. */
  private async resolveInternal(eventId: string, note: string, now: string): Promise<void> {
    const event = this.store.event(eventId);
    if (event === undefined || event.state === "resolved") return;
    const resolved = transitionEvent(event, { state: "resolved", resolution: note, by: "cresset" }, now);
    this.store.saveLifecycle(resolved);
    this.store.dropReminder(eventId);
    await this.edit(resolved);
  }

  /**
   * Decides whether a new alert joins a flapping group. A group is the same source, component, and class. Once more than the threshold arrive inside the window,
   * the rest are stored in full but collapsed into one periodic summary, and a tier 1 alert with a fingerprint the group has not sent in the window still goes through.
   */
  private flapPlan(input: NormalizedEvent, now: string): FlapPlan | undefined {
    if (input.source === INTERNAL_SOURCE || (input.kind !== "alert" && input.kind !== "triage")) return undefined;
    const decision = this.decide(routableEvent({ ...input, project: input.project ?? null, category: input.category ?? null, body: input.body ?? null }), new Date(now));
    const settings = flapSettingsFor(this.automation().flap, decision.flap);
    if (settings === undefined) return undefined;
    const since = new Date(Date.parse(now) - settings.window_min * 60_000).toISOString();
    const fresh = input.tier === 1 && !this.store.fingerprintSeen(input.source, input.fingerprint, since);
    // First the one component and class, then the whole source: a sender that keeps changing its class or component (a down alert, then a back alert, then another) never trips the group check alone.
    const limits: { component: string; class: string; threshold: number }[] = [
      { component: input.component, class: input.class, threshold: settings.threshold },
      { component: "*", class: "*", threshold: settings.threshold * SOURCE_BURST_FACTOR },
    ];
    for (const limit of limits) {
      const key = groupKey(input.source, limit.component, limit.class);
      let row = this.store.flap(key);
      if (row !== undefined && row.last_event_at < since) {
        this.store.dropFlap(key);
        row = undefined;
      }
      const window = this.store.groupWindow(input.source, limit.component, limit.class, since);
      if (row === undefined && window.n + 1 <= limit.threshold) continue;
      return { key, component: limit.component, class: limit.class, settings, row, count: window.n + 1, worst: Math.min(window.worst, input.tier), deliver: fresh };
    }
    return undefined;
  }

  /**
   * A recovery: an event that says an earlier problem from the same source is over. It resolves each open event it names (by fingerprint, or by class for the same host and component),
   * and is itself stored already resolved, so a recovery never opens a new warning and never notifies. The original's Telegram message is edited to show it resolved.
   */
  private async recoverEvents(input: NormalizedEvent, now: string): Promise<{ id: string; tier: number; deduped: false; delivered: false; recovery: true; resolved: string[]; redacted: boolean }> {
    const targets = new Set(input.recovers ?? []);
    for (const klass of input.recovers_class ?? []) targets.add(await eventFingerprint(input.source, input.host, input.component, klass));
    const resolved: string[] = [];
    for (const target of targets) {
      for (const open of this.store.unresolvedByFingerprint(input.source, target)) {
        await this.resolveInternal(open.id, `Recovered: ${input.title}`.slice(0, 1000), now);
        resolved.push(open.id);
      }
    }
    const stored = this.store.insertEvent(input, crypto.randomUUID(), now);
    const note = resolved.length === 0 ? "Recovery with no open alert to close" : `Recovery closed ${resolved.length} open alert${resolved.length === 1 ? "" : "s"}`;
    this.store.saveLifecycle(transitionEvent(stored, { state: "resolved", resolution: note, by: "cresset" }, now));
    return { id: stored.id, tier: stored.tier, deduped: false, delivered: false, recovery: true, resolved, redacted: Boolean(stored.redacted) };
  }

  private async flapRecord(event: StoredEvent, plan: FlapPlan, now: string): Promise<void> {
    const prev = plan.row;
    const row: FlapRow = {
      key: plan.key, source: event.source, component: plan.component, class: plan.class, since: prev?.since ?? now,
      suppressed: (prev?.suppressed ?? 0) + (plan.deliver ? 0 : 1), total: prev === undefined ? plan.count : prev.total + 1,
      last_event_id: event.id, last_title: event.title, last_tier: event.tier, min_tier: Math.min(prev?.min_tier ?? plan.worst, event.tier), last_event_at: now,
      next_summary_at: prev?.next_summary_at ?? now, summaries: prev?.summaries ?? 0, window_min: plan.settings.window_min, summary_min: plan.settings.summary_min, summary_event_id: prev?.summary_event_id ?? null,
    };
    if (prev === undefined) await this.flapSummary(row, now);
    else this.store.saveFlap(row);
  }

  /** Raises the summary notice for a group: how many alerts, the last title, and a link. The previous summary for the group is closed so only the newest stays open. */
  private async flapSummary(row: FlapRow, now: string): Promise<void> {
    const since = new Date(Date.parse(now) - row.window_min * 60_000).toISOString();
    const window = this.store.groupWindow(row.source, row.component, row.class, since);
    const next: FlapRow = { ...row, suppressed: 0, summaries: row.summaries + 1, next_summary_at: new Date(Date.parse(now) + row.summary_min * 60_000).toISOString() };
    const summary = await this.internalEvent({
      component: "flap-summary", class: "summary", tier: Math.min(window.worst, row.min_tier), kind: "notice", fingerprint: `flap:${row.key}:${next.summaries}`,
      title: flapTitle(row.source, window.n, window.worst, window.mildest, row.window_min), description: flapDescription(row.last_title, row.suppressed, window.n, row.since), link: this.consoleLink(row.last_event_id),
    }, now);
    if (row.summary_event_id !== null && row.summary_event_id !== summary.id) await this.resolveInternal(row.summary_event_id, "replaced by a newer summary", now);
    this.store.saveFlap({ ...next, summary_event_id: summary.id });
  }

  /** The alarm side of flap aggregation: send a due periodic summary when alerts were held back, and end the group once it has been quiet for a whole window. */
  private async runFlaps(now: string, budget: { left: number }): Promise<void> {
    for (const row of this.store.dueFlaps(now, 4)) {
      if (budget.left < 4) break;
      const quiet = Date.parse(now) - Date.parse(row.last_event_at) >= row.window_min * 60_000;
      if (row.suppressed > 0) {
        await this.flapSummary(row, now);
        budget.left -= 4;
      } else if (quiet) this.store.dropFlap(row.key);
      else this.store.saveFlap({ ...row, next_summary_at: new Date(Date.parse(now) + row.summary_min * 60_000).toISOString() });
    }
  }

  /** Raises Cresset's own alert that something it watches is wrong. If Telegram could not take it, the next working owner channel does. */
  private async raiseWatch(spec: { id: string; kind: WatchRow["kind"]; subject: string; tier: number; component: string; class: string; title: string; description: string }, now: string): Promise<void> {
    const event = await this.internalEvent({ component: spec.component, class: spec.class, tier: spec.tier, title: spec.title, description: spec.description, kind: "alert", fingerprint: `watch:${spec.id}`, link: this.consoleLink() }, now);
    this.store.saveWatch({ id: spec.id, kind: spec.kind, state: "late", since: now, alert_event_id: event.id, detail: spec.subject });
    await this.ownerFallbackAlert(event, now);
  }

  /** Closes a raised watch: the alert is resolved, and a quiet "back" notice says so. */
  private async recoverWatch(row: WatchRow, why: string, title: string | undefined, now: string): Promise<void> {
    if (row.alert_event_id !== null) await this.resolveInternal(row.alert_event_id, why, now);
    this.store.dropWatch(row.id);
    if (title === undefined) return;
    const back = await this.internalEvent({ component: "watch", class: "recovered", tier: 4, title, description: `${why}. The alert about it is resolved.`, kind: "notice", fingerprint: `watch-back:${row.id}:${now}`, link: this.consoleLink() }, now);
    // The notice only reports that something ended, so it is stored resolved and never piles up as an open event.
    await this.resolveInternal(back.id, "recovery notice", now);
  }

  /** When an alert about Cresset itself did not reach Telegram, sends it again through the first working owner channel that is not Telegram, push, or a shared one. */
  private async ownerFallbackAlert(event: StoredEvent, now: string): Promise<void> {
    if (!this.store.recentDeliveries(event.id, 10).some((row) => row.route === "telegram.send" && row.status === "failed")) return;
    const channels = this.routing().channels;
    const health = this.channels.health(channels, Date.parse(now));
    const order = ["imessage", "email", "toast", "discord_dm"];
    const pick = channels
      .filter((channel) => channel.enabled && order.includes(channel.kind) && (health[channel.id]?.state === "ok" || health[channel.id]?.state === "untested"))
      .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))[0];
    if (pick === undefined) {
      this.store.delivery(event.id, "fallback", "failed", "no_working_channel", now);
      return;
    }
    await this.deliverFallback(event, pick.id, now);
  }

  /** A sender that went quiet and is heard from again clears its alert at once, on the request that proved it is alive. */
  private async recoverQuiet(sourceName: string, now: string): Promise<void> {
    for (const row of this.store.raisedWatchesForSource(sourceName)) await this.recoverWatch(row, `${sourceName} is sending again`, backTitle(row.detail), now);
  }

  /** The alarm side of the dead-man's switch: raise an alert for each sender, agent, or the delivery path that has gone quiet or wrong, and close the ones that recovered. */
  private async runWatches(now: string, budget: { left: number }): Promise<void> {
    const settings = this.automation().deadman;
    if (!settings.enabled) return;
    const nowMs = Date.parse(now);
    const watched = this.store.watchedIntegrations();
    for (const row of watched) {
      const id = `integration:${row.id}`;
      const raised = this.store.watch(id);
      const late = nowMs >= quietDeadline(row.heard, row.updated_at, row.expect_every_min, row.grace_min);
      if (late && raised === undefined && budget.left >= WATCH_COST) {
        budget.left -= WATCH_COST;
        await this.raiseWatch({ id, kind: "integration", subject: row.name, tier: row.watch_tier, component: "dead-man", class: "quiet-sender", title: quietTitle(row.name), description: quietDescription(row.name, row.expect_every_min, row.grace_min, row.heard, nowMs) }, now);
      } else if (!late && raised !== undefined && budget.left >= WATCH_COST) {
        budget.left -= WATCH_COST;
        await this.recoverWatch(raised, `${row.name} is sending again`, backTitle(row.name), now);
      }
    }
    const live = new Set(watched.map((row) => `integration:${row.id}`));
    for (const raised of this.store.watches()) {
      if (raised.kind === "integration" && !live.has(raised.id)) await this.recoverWatch(raised, `${raised.detail} is no longer watched`, undefined, now);
    }
    if (settings.agents) {
      for (const agent of this.channels.agents(nowMs)) {
        const id = `agent:${agent.machine}`;
        const raised = this.store.watch(id);
        const late = agent.state !== "online" && agent.last_seen !== null && nowMs - Date.parse(agent.last_seen) >= settings.agent_grace_min * 60_000;
        if (late && raised === undefined && budget.left >= WATCH_COST) {
          budget.left -= WATCH_COST;
          await this.raiseWatch({ id, kind: "agent", subject: `The ${agent.machine} agent`, tier: settings.agent_tier, component: "dead-man", class: "quiet-agent", title: `The ${agent.machine} agent has gone quiet`, description: agentDescription(agent.machine, agent.last_seen!, nowMs) }, now);
        } else if (agent.state === "online" && raised !== undefined && budget.left >= WATCH_COST) {
          budget.left -= WATCH_COST;
          await this.recoverWatch(raised, `The ${agent.machine} agent is connected again`, backTitle(`The ${agent.machine} agent`), now);
        }
      }
    }
    if (settings.delivery) {
      const raised = this.store.watch("delivery");
      const recent = this.store.failedDeliveries(new Date(nowMs - DELIVERY_WINDOW_MIN * 60_000).toISOString());
      const total = recent.reduce((sum, row) => sum + row.n, 0);
      if (raised === undefined && total >= settings.delivery_failures && budget.left >= WATCH_COST) {
        budget.left -= WATCH_COST;
        await this.raiseWatch({ id: "delivery", kind: "delivery", subject: "Delivery", tier: 2, component: "dead-man", class: "delivery-failing", title: "Cresset is failing to deliver alerts", description: deliveryDescription(recent, DELIVERY_WINDOW_MIN) }, now);
      } else if (raised !== undefined && budget.left >= WATCH_COST && this.store.failedDeliveries(new Date(nowMs - DELIVERY_RECOVER_MIN * 60_000).toISOString()).length === 0) {
        budget.left -= WATCH_COST;
        await this.recoverWatch(raised, "Deliveries are succeeding again", "Delivery is working again", now);
      }
    }
  }

  /** The soonest time the alarm needs to look at a watch: the earliest quiet deadline, a re-check for any open agent or delivery alert, and a prompt look when failures are building up. */
  private nextWatch(): string | undefined {
    const settings = this.automation().deadman;
    if (!settings.enabled) return undefined;
    const nowMs = Date.now();
    const open = new Set(this.store.watches().map((row) => row.id));
    const times: number[] = [];
    for (const row of this.store.watchedIntegrations()) {
      if (!open.has(`integration:${row.id}`)) times.push(quietDeadline(row.heard, row.updated_at, row.expect_every_min, row.grace_min));
    }
    if (settings.agents) {
      for (const row of this.store.agents()) {
        if (row.last_seen === null) continue;
        times.push(open.has(`agent:${row.machine}`) ? nowMs + WATCH_RECHECK_MIN * 60_000 : Date.parse(row.last_seen) + settings.agent_grace_min * 60_000);
      }
    }
    if (settings.delivery) {
      const total = this.store.failedDeliveries(new Date(nowMs - DELIVERY_WINDOW_MIN * 60_000).toISOString()).reduce((sum, row) => sum + row.n, 0);
      if (open.has("delivery")) times.push(nowMs + WATCH_RECHECK_MIN * 60_000);
      else if (total >= settings.delivery_failures) times.push(nowMs);
      else if (total > 0) times.push(nowMs + 5 * 60_000);
    }
    if (times.length === 0) return undefined;
    return new Date(Math.min(...times)).toISOString();
  }

  /** The week's numbers and the demotions worth proposing, computed without storing or sending anything. */
  private buildNoise(now: string): { report: NoiseReport; planned: Planned[] } {
    const settings = this.automation().noise;
    const since = new Date(Date.parse(now) - NOISE_DAYS * 86400_000).toISOString();
    const stats = this.store.noiseStats(since);
    const mutes = readMutes(this.store.meta("mutes"), new Date(now));
    const pending = new Set(this.store.listProposals("pending", 60).map((proposal) => proposal.label));
    const config = this.routing();
    const planned = planProposals(stats, settings.min_events, { rules: new Set(config.rules.map((rule) => rule.id)), muted: new Set(Object.keys(mutes)), pendingLabels: pending }).filter((plan) => applyChanges(config, plan.changes, this.routingSchema).ok);
    const groups = new Map<string, FlapLine>();
    for (const row of this.store.flapSummaries(since)) {
      const key = row.fingerprint.slice(5, row.fingerprint.lastIndexOf(":"));
      const seen = groups.get(key);
      if (seen === undefined) groups.set(key, { group: key.split("|").join("/"), summaries: 1, title: row.title });
      else seen.summaries += 1;
    }
    const sources = stats.slice(0, REPORT_SOURCES).map((row) => ({ ...row, ack_rate: ackRate(row.acked, row.ignored) }));
    const report: NoiseReport = {
      since, until: now, events: stats.reduce((sum, row) => sum + row.events, 0), sources, flaps: [...groups.values()].slice(0, 5),
      muted: Object.entries(mutes).map(([source, until]) => ({ source, until })), held_total: stats.reduce((sum, row) => sum + row.held, 0),
      proposals: planned.map((plan) => ({ source: plan.source, route: plan.route, label: plan.label, rationale: plan.rationale })),
    };
    return { report, planned };
  }

  /** Sends the weekly noise report to the owner and queues each proposed demotion for approval. Nothing is applied: an owner approves a proposal in the console. */
  private async runNoiseReport(now: string): Promise<NoiseReport & { at: string; event_id: string }> {
    const { report, planned } = this.buildNoise(now);
    for (const plan of planned) {
      if (this.store.pendingProposalCount("cresset") >= MAX_PENDING_PER_PROPOSER || this.store.pendingProposalCount() >= MAX_PENDING_TOTAL) break;
      this.store.insertProposal({ id: crypto.randomUUID(), state: "pending", proposed_by: "cresset", label: plan.label, rationale: plan.rationale, changes: JSON.stringify(plan.changes), created_at: now, decided_at: null, decision_note: null, applied_version: null });
    }
    const event = await this.internalEvent({ component: "noise-report", class: "weekly", tier: 4, kind: "digest", fingerprint: `noise:${now}`, title: reportTitle(report.events, report.sources.length), description: reportBody(report), link: this.consoleLink() }, now);
    const saved = { ...report, at: now, event_id: event.id };
    this.store.setMeta("noise_last", JSON.stringify(saved));
    return saved;
  }

  private noiseNextAt(): string | undefined {
    const settings = this.automation().noise;
    if (!settings.enabled) return undefined;
    let next = this.store.meta("noise_next_at");
    if (next === undefined) {
      next = new Date(nextWeeklyAt(this.pushSettings().tz, settings.dow, settings.at, new Date())).toISOString();
      this.store.setMeta("noise_next_at", next);
    }
    return next;
  }

  private async maybeNoiseReport(now: string, budget: { left: number }): Promise<void> {
    const next = this.noiseNextAt();
    if (next === undefined || next > now || budget.left < WATCH_COST) return;
    budget.left -= WATCH_COST;
    const settings = this.automation().noise;
    this.store.setMeta("noise_next_at", new Date(nextWeeklyAt(this.pushSettings().tz, settings.dow, settings.at, new Date(now))).toISOString());
    await this.runNoiseReport(now);
  }

  private noiseStatus(): { enabled: boolean; next_at: string | null; last: unknown } {
    const raw = this.store.meta("noise_last");
    let last: unknown = null;
    try {
      last = raw === undefined ? null : JSON.parse(raw);
    } catch {
      last = null;
    }
    return { enabled: this.automation().noise.enabled, next_at: this.store.meta("noise_next_at") ?? null, last };
  }

  /** One owner channel's test message, the same one the console's Test button sends. Never throws. */
  private async testChannel(channel: Channel, now: string): Promise<{ ok: boolean; detail: string }> {
    if (channel.kind === "discord_dm") {
      const result = await this.postAdapter(JSON.stringify(testDmPayload(String(channel.config.recipient ?? this.discordRecipient))), now);
      return { ok: result.ok, detail: result.ok ? "sent" : result.detail };
    }
    if (isOutboxKind(channel.kind)) {
      const result = await this.channels.test(channel, now);
      return { ok: result.ok, detail: result.ok ? "sent" : result.detail };
    }
    if (channel.kind === "telegram") {
      const result = await sendStatus(this.env.TELEGRAM_BOT_TOKEN, this.env.TELEGRAM_CHAT_ID, "Test message from the Cresset console. If you can read this, Telegram delivery works.", null, false);
      return { ok: result.status === "sent", detail: result.detail };
    }
    if (this.store.pushSubs().length === 0) return { ok: false, detail: "no_subscribers" };
    await this.pushNow({ title: "Cresset test", body: "If you can read this, push delivery works.", tag: "test", urgent: false });
    return { ok: true, detail: "sent" };
  }

  /** The channels the daily canary would test and the ones it would leave out, each with the reason. Nothing is sent. */
  private canaryPlan(): { test: Channel[]; skipped: { id: string; name: string; reason: string }[]; cost: number } {
    const settings = this.automation().canary;
    const ctx = { discordReady: this.adapterConfigured(), discordTargets: this.discordTargets, discordRecipient: this.discordRecipient, ready: this.channels.ready(), toastMachines: this.channels.toastMachines() };
    const test: Channel[] = [];
    const skipped: { id: string; name: string; reason: string }[] = [];
    let cost = 0;
    for (const channel of this.routing().channels) {
      const reason = channel.audience !== "owner" ? "shared" : !channel.enabled ? "disabled" : settings.off.includes(channel.id) ? "turned_off" : !channelAvailable(channel, ctx) ? "not_set_up" : channel.kind === "push" && this.store.pushSubs().length === 0 ? "no_subscribers" : test.length >= CANARY_MAX_CHANNELS ? "too_many" : undefined;
      if (reason !== undefined) {
        skipped.push({ id: channel.id, name: channel.name, reason });
        continue;
      }
      test.push(channel);
      cost += channel.kind === "push" ? this.store.pushSubs().length : 1;
    }
    return { test, skipped, cost };
  }

  /**
   * Sends one low-tier test through every enabled owner channel the owner has not turned the canary off for, records the result of each, raises a tier 2 alert about a channel
   * that failed (it goes out through the normal route, and Telegram's own failure takes the working-channel fallback), and clears the alert for a channel that passes again.
   */
  private async runCanary(now: string): Promise<{ at: string; results: { id: string; name: string; kind: string; ok: boolean; detail: string }[]; skipped: { id: string; name: string; reason: string }[] }> {
    const plan = this.canaryPlan();
    const results: { id: string; name: string; kind: string; ok: boolean; detail: string }[] = [];
    for (const channel of plan.test) {
      const result = await this.testChannel(channel, now);
      this.channels.record(channel.id, result, now);
      results.push({ id: channel.id, name: channel.name, kind: channel.kind, ok: result.ok, detail: result.detail });
    }
    for (const result of results) {
      const fingerprint = `canary:${result.id}`;
      const open = this.store.activeEvent(INTERNAL_SOURCE, fingerprint);
      if (!result.ok) {
        await this.internalEvent({ component: "canary", class: result.id, tier: 2, kind: "alert", fingerprint, title: canaryTitle(result.name), description: canaryDescription(result.name, result.detail), link: this.consoleLink() }, now);
      } else if (open !== undefined) {
        await this.resolveInternal(open.id, `${result.name} passed the daily test`, now);
      }
    }
    const saved = { at: now, results, skipped: plan.skipped };
    this.store.setMeta("canary_last", JSON.stringify(saved));
    return saved;
  }

  private canaryNextAt(): string | undefined {
    const settings = this.automation().canary;
    if (!settings.enabled) return undefined;
    let next = this.store.meta("canary_next_at");
    if (next === undefined) {
      next = new Date(nextDailyAt(this.pushSettings().tz, settings.at, new Date())).toISOString();
      this.store.setMeta("canary_next_at", next);
    }
    return next;
  }

  private async maybeCanary(now: string, budget: { left: number }): Promise<void> {
    const next = this.canaryNextAt();
    if (next === undefined || next > now) return;
    const cost = this.canaryPlan().cost + WATCH_COST;
    if (budget.left < cost) return;
    budget.left -= cost;
    this.store.setMeta("canary_next_at", new Date(nextDailyAt(this.pushSettings().tz, this.automation().canary.at, new Date(now))).toISOString());
    await this.runCanary(now);
  }

  private canaryStatus(): { enabled: boolean; next_at: string | null; last: unknown; plan: { test: { id: string; name: string; kind: string }[]; skipped: { id: string; name: string; reason: string }[] } } {
    const raw = this.store.meta("canary_last");
    let last: unknown = null;
    try {
      last = raw === undefined ? null : JSON.parse(raw);
    } catch {
      last = null;
    }
    const plan = this.canaryPlan();
    return { enabled: this.automation().canary.enabled, next_at: this.store.meta("canary_next_at") ?? null, last, plan: { test: plan.test.map((channel) => ({ id: channel.id, name: channel.name, kind: channel.kind })), skipped: plan.skipped } };
  }

  private ownerDigestStatus(): { enabled: boolean; next_at: string | null; last_at: string | null; pending: boolean } {
    return {
      enabled: this.automation().owner_digest.enabled,
      next_at: this.ownerDigestNextAt() ?? null,
      last_at: this.store.meta("owner_digest_last_at") ?? null,
      pending: this.store.ownerDigestPending(),
    };
  }

  private automationStatus(): { noise: { enabled: boolean; next_at: string | null; last: unknown }; canary: ReturnType<Hub["canaryStatus"]>; owner_digest: ReturnType<Hub["ownerDigestStatus"]>; watches: WatchRow[] } {
    return { noise: this.noiseStatus(), canary: this.canaryStatus(), owner_digest: this.ownerDigestStatus(), watches: this.store.watches() };
  }

  /**
   * Mark-read sync: when an event is acknowledged on one channel, the same alert is retired on the others it went to. The Telegram message is edited by the
   * caller. A phone push is replaced and closed, a desktop toast is closed when the agent can, and an iMessage keeps its message but gets one short "handled"
   * note (if that is on). Email is left as it is. What was done is recorded on the event so nothing happens out of sight.
   */
  private async syncAck(event: StoredEvent, via: string, now: string): Promise<void> {
    const settings = this.automation().mark_read;
    if (!settings.enabled || event.state !== "acked") return;
    const decision = this.decide(routableEvent(event), new Date(now));
    const steps = [...decision.steps, ...(decision.ladder ?? []).flatMap((rung) => rung.steps)].filter((step) => step.status === "send");
    const origin = originKind(via);
    const did: string[] = [];
    if (steps.some((step) => step.kind === "push") && this.store.pushSubs().length > 0) {
      this.background(this.pushNow({ title: AUTOMATION_STRINGS.push_handled_title, body: "", tag: `event-${event.id}`, urgent: false, clear: true }));
      did.push("push_cleared");
    }
    const machines = new Set(steps.filter((step) => step.kind === "toast").map((step) => step.machine ?? ""));
    for (const machine of machines) {
      if (this.channels.clearToast(machine, event.id) > 0) did.push(`toast_closed${machine === "" ? "" : `:${machine}`}`);
    }
    // The note only makes sense for a message that actually arrived.
    const messaged = this.store.recentDeliveries(event.id, 20).some((row) => row.route === "imessage.send" && row.status === "sent");
    if (settings.imessage_note && origin !== "imessage" && messaged) {
      for (const step of steps.filter((candidate) => candidate.kind === "imessage")) {
        const payload = outboundPayload("imessage", step.channel, event, { fallback: [] });
        this.store.enqueue(event.id, { ...payload, tier: 4, severity: "info", title: AUTOMATION_STRINGS.handled_note_title, body: AUTOMATION_STRINGS.handled_note_body.replace("{title}", event.title).replace("{where}", whereWords(via)).slice(0, 600), link: null }, now);
        did.push("imessage_note");
        break;
      }
    }
    if (did.length > 0) {
      this.store.delivery(event.id, "mark_read", "sent", did.join(","), now);
      await this.schedule();
    }
  }

  /** The owner clicked a desktop toast: that alert is acknowledged, and the other channels that carried it are retired like any other acknowledgment. */
  private async toastClicked(eventId: string): Promise<void> {
    if (!this.automation().replies.toast_click) return;
    const event = this.store.event(eventId);
    if (event === undefined || event.state !== "open" || event.kind === "digest") return;
    const acked = this.ack(event, "toast");
    if (acked === event) return;
    this.store.delivery(event.id, "reply", "sent", "ack:toast", new Date().toISOString());
    await this.edit(acked);
    await this.syncAck(acked, "toast", new Date().toISOString());
  }

  /** The alert a message in the owner's iMessage thread is, found by reading that message from BlueBubbles and matching its headline to a recently delivered alert. */
  private async alertForMessage(guid: string): Promise<StoredEvent | undefined> {
    const text = await imessageMessageText(this.env, guid);
    if (text === undefined) return undefined;
    return this.store.recentDelivered("imessage.send", 40).find((event) => text.includes(event.title.slice(0, 140).trim()));
  }

  /**
   * Interprets a short reply from the owner by a fixed table (no AI): a thumbs up, heart, "ok" and similar acknowledge, a question mark asks for more detail. It acts on
   * the event named by the message the reply answers, or else the newest open event that channel delivered, and answers on the same channel so the owner sees it worked.
   * Returns false when replies are switched off, so the caller treats the message as it always did.
   */
  private async chatReply(origin: "imessage" | "telegram", intent: ReplyIntent, named: StoredEvent | undefined, replyTo: number | null): Promise<boolean> {
    if (!this.automation().replies.enabled) return false;
    const now = new Date().toISOString();
    const event = named ?? (origin === "imessage" ? this.store.latestOpenDelivered("imessage.send") : this.store.latestOpenTelegram());
    let text: string;
    if (event === undefined) {
      text = AUTOMATION_STRINGS.reply_nothing;
    } else if (intent === "detail") {
      text = detailText(event);
      this.store.delivery(event.id, "reply", "sent", `detail:${origin}`, now);
    } else if (event.state !== "open") {
      text = AUTOMATION_STRINGS.reply_already.replace("{title}", event.title);
    } else {
      const acked = this.ack(event, origin);
      if (acked !== event) {
        await this.edit(acked);
        await this.syncAck(acked, origin, now);
        this.store.delivery(event.id, "reply", "sent", `ack:${origin}`, now);
      }
      text = AUTOMATION_STRINGS.reply_acked.replace("{title}", event.title);
    }
    if (origin === "telegram") {
      await sendStatus(this.env.TELEGRAM_BOT_TOKEN, this.env.TELEGRAM_CHAT_ID, text.slice(0, 1500), replyTo, true);
      return true;
    }
    const channel = this.routing().channels.find((candidate) => candidate.kind === "imessage" && candidate.enabled);
    if (channel !== undefined && event !== undefined) this.store.enqueue(event.id, { ...outboundPayload("imessage", channel.id, event, { fallback: [] }), tier: 4, severity: "info", title: intent === "detail" ? event.title : AUTOMATION_STRINGS.handled_note_title, body: text, link: null }, now);
    else if (channel !== undefined) this.store.enqueue(null, { ...testOutboundPayload("imessage", channel.id), title: AUTOMATION_STRINGS.handled_note_title, body: text, test: false }, now);
    await this.schedule();
    return true;
  }

  private async maybeNudge(now: string): Promise<void> {
    const settings = this.pushSettings();
    const when = new Date(now);
    if (!nudgeDue(settings, when, this.store.meta("last_nudge_day"))) return;
    this.store.setMeta("last_nudge_day", localDay(settings, when));
    const count = this.store.openDecisionCount();
    const oldest = this.store.oldestOpenDecision();
    if (count === 0 || oldest === undefined) return;
    const span = humanSpan(when.getTime() - Date.parse(oldest));
    const body = count === 1 ? CONSOLE_STRINGS.nudge_body_one.replace("{span}", span) : CONSOLE_STRINGS.nudge_body_many.replace("{count}", String(count)).replace("{span}", span);
    await this.notifyPush({ title: CONSOLE_STRINGS.nudge_title, body, tag: "nudge", urgent: false }, "nudge", 1);
  }

  private async notifyPush(message: PushMessage, kind: "decision" | "nudge", tier: number): Promise<void> {
    if (!shouldPush(this.pushSettings(), kind, tier)) return;
    await this.pushNow(message);
  }

  private async pushNow(message: PushMessage, eventId?: string): Promise<void> {
    const subs = this.store.pushSubs();
    if (subs.length === 0) return;
    const vapid = await this.vapid();
    for (const sub of subs) {
      const result = await sendPush(sub, message, vapid, this.vapidSubject());
      if (result === "gone") this.store.removePushSub(sub.endpoint);
      if (result === "sent" && eventId !== undefined) {
        this.store.delivery(eventId, "push.send", "sent", "accepted", new Date().toISOString());
        eventId = undefined;
      }
    }
  }

  private adapterConfigured(): boolean {
    return Boolean(this.env.DISCORD_ADAPTER_URL && this.env.DISCORD_ADAPTER_SECRET);
  }

  private async schedule(): Promise<void> {
    const nudge = nextNudgeAt(this.pushSettings(), new Date(), this.store.meta("last_nudge_day"));
    const times = [nextDue(this.store.pendingDecisions()), this.store.nextOutbox(), this.store.nextReminder(), this.store.nextFlap(), this.nextWatch(), this.noiseNextAt(), this.canaryNextAt(), this.ownerDigestNextAt(), nudge === undefined ? undefined : new Date(nudge).toISOString()];
    const last = this.store.meta("last_digest_at");
    if (this.adapterConfigured() && last !== undefined) times.push(new Date(Date.parse(last) + DIGEST_INTERVAL_MS).toISOString());
    const decisionLast = this.store.meta("last_decision_digest_at");
    if (decisionLast !== undefined) times.push(new Date(Date.parse(decisionLast) + DECISION_DIGEST_INTERVAL_MS).toISOString());
    const due = times.filter((time): time is string => time !== undefined).sort()[0];
    if (due !== undefined) await this.ctx.storage.setAlarm?.(Math.max(Date.parse(due), Date.now() + 1000));
  }

  /** One signed POST to the Discord adapter. Never throws. */
  private async postAdapter(payload: string, now: string): Promise<{ ok: boolean; detail: string }> {
    if (!this.adapterConfigured()) return { ok: false, detail: "no_adapter" };
    const timestamp = String(Math.floor(Date.parse(now) / 1000));
    try {
      const response = await fetch(this.env.DISCORD_ADAPTER_URL!, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json", [ADAPTER_TIMESTAMP_HEADER]: timestamp, [ADAPTER_SIGNATURE_HEADER]: await signCallback(this.env.DISCORD_ADAPTER_SECRET!, timestamp, payload) },
        body: payload,
        signal: AbortSignal.timeout(8000),
      });
      // A refused send carries the adapter's short reason (for example dm_closed), so the log says why and not only that it failed.
      const reason = response.ok ? undefined : ((await response.json().catch(() => ({}))) as { reason?: unknown }).reason;
      return { ok: response.ok, detail: typeof reason === "string" && ADAPTER_REFUSAL_REASON.test(reason) ? `http_${response.status} ${reason}` : `http_${response.status}` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : "network" };
    }
  }

  /** Delivers one fallback channel for an event whose first-choice channel failed for good. Telegram and push resend directly; the others queue again without a fallback of their own. */
  private async deliverFallback(event: StoredEvent, channelId: string, now: string): Promise<void> {
    const channel = this.routing().channels.find((candidate) => candidate.id === channelId);
    if (channel === undefined || !channel.enabled) return;
    if (channel.kind === "telegram") await this.deliver(event, true, true, false);
    else if (channel.kind === "push") this.background(this.pushNow({ title: event.title, body: `${event.source}, tier ${event.tier}`, tag: `event-${event.id}`, urgent: event.tier === 1 }, event.id));
    else if (channel.kind === "discord_dm") this.store.enqueue(event.id, dmPayload(event, String(channel.config.recipient ?? this.discordRecipient), false), now);
    else if (isOutboxKind(channel.kind)) {
      const action = actionOf(channel.kind);
      if (action !== undefined) this.store.enqueue(event.id, outboundPayload(action, channel.id, event, { machine: channel.kind === "toast" ? String(channel.config.machine ?? "") : "" }), now);
    }
    this.store.delivery(event.id, "fallback", "sent", channelId, now);
  }

  private async sendChannelRow(row: OutboxRow, payload: OutboundPayload, now: string): Promise<void> {
    const attempts = row.attempts + 1;
    const ids = payload.owner_digest_ids;
    if (ids !== undefined && !this.automation().owner_digest.enabled) {
      this.store.saveOutbox({ ...row, state: "failed", next_at: null });
      return;
    }
    const issue = ids === undefined ? undefined : this.ownerDigestChannelIssue();
    const result = issue === undefined ? await this.channels.send(payload) : { ok: false, detail: issue };
    this.channels.record(payload.channel, result, now);
    if (row.event_id !== null) this.store.delivery(row.event_id, `${payload.action}.send`, result.ok ? "sent" : "failed", `attempt_${attempts} ${result.detail}`, now);
    if (result.ok) {
      const sent: OutboxRow = { ...row, state: "sent", attempts, next_at: null };
      if (ids === undefined) this.store.saveOutbox(sent);
      else this.ctx.storage.transactionSync(() => {
        const sentAt = new Date().toISOString();
        this.store.saveOutbox(sent);
        this.store.markDigested(ids, sentAt);
        this.store.setMeta("owner_digest_through_at", row.created_at);
        this.store.setMeta("owner_digest_sent_at", sentAt);
      });
      return;
    }
    const event = row.event_id === null ? undefined : this.store.event(row.event_id);
    if (attempts === 1 && event !== undefined) {
      for (const channelId of payload.fallback) await this.deliverFallback(event, channelId, now);
    }
    if (attempts >= OUTBOX_MAX_ATTEMPTS) {
      this.store.saveOutbox({ ...row, state: "failed", attempts, next_at: null });
      await sendStatus(this.env.TELEGRAM_BOT_TOKEN, this.env.TELEGRAM_CHAT_ID, `Gave up sending to ${payload.channel} after ${attempts} tries: ${payload.title}${row.event_id ? `\nRead the saved event at /v1/events/${row.event_id}` : ""}`, null, false);
      return;
    }
    const moved = attempts === 1 && payload.decision_id !== undefined && (await this.askOnTelegram(payload.decision_id));
    if (attempts === 1 && !moved && payload.tier <= 2 && payload.fallback.length === 0) {
      await sendStatus(this.env.TELEGRAM_BOT_TOKEN, this.env.TELEGRAM_CHAT_ID, `Could not send to ${payload.channel} (${result.detail}); retrying: ${payload.title}`, null, false);
    }
    const wait = OUTBOX_BACKOFF_MS[attempts - 1] ?? OUTBOX_BACKOFF_MS[OUTBOX_BACKOFF_MS.length - 1]!;
    this.store.saveOutbox({ ...row, attempts, next_at: new Date(Date.parse(now) + wait).toISOString() });
  }

  private async sendOutbox(row: OutboxRow, now: string): Promise<void> {
    const action = (JSON.parse(row.payload) as { action?: string }).action;
    if (isOutboundAction(action)) return this.sendChannelRow(row, JSON.parse(row.payload) as OutboundPayload, now);
    const attempts = row.attempts + 1;
    const { ok, detail } = await this.postAdapter(row.payload, now);
    const route = (JSON.parse(row.payload) as { action?: string }).action === "dm" ? "discord.dm" : "discord.post";
    if (row.event_id !== null) this.store.delivery(row.event_id, route, ok ? "sent" : "failed", `attempt_${attempts} ${detail}`, now);
    const decisionId = (JSON.parse(row.payload) as { decision_id?: unknown }).decision_id;
    if (typeof decisionId === "string") this.store.decisionLog(decisionId, action === "decision_update" ? "discord.update" : "discord.dm", ok ? "sent" : "failed", `attempt_${attempts} ${detail}`, now);
    if (ok) {
      this.store.saveOutbox({ ...row, state: "sent", attempts, next_at: null });
      return;
    }
    if (attempts >= OUTBOX_MAX_ATTEMPTS) {
      this.store.saveOutbox({ ...row, state: "failed", attempts, next_at: null });
      const payload = JSON.parse(row.payload) as { title: string };
      await sendStatus(this.env.TELEGRAM_BOT_TOKEN, this.env.TELEGRAM_CHAT_ID, `Gave up posting to Discord after ${attempts} tries: ${payload.title}${row.event_id ? `\nRead the saved event at /v1/events/${row.event_id}` : ""}`, null, false);
      return;
    }
    const wait = OUTBOX_BACKOFF_MS[attempts - 1] ?? OUTBOX_BACKOFF_MS[OUTBOX_BACKOFF_MS.length - 1]!;
    this.store.saveOutbox({ ...row, attempts, next_at: new Date(Date.parse(now) + wait).toISOString() });
  }

  private maybeDigest(now: string): void {
    const last = this.store.meta("last_digest_at");
    if (last === undefined) {
      this.store.setMeta("last_digest_at", now);
      return;
    }
    if (!this.adapterConfigured() || Date.parse(now) - Date.parse(last) < DIGEST_INTERVAL_MS) return;
    const events = this.store.undigestedEvents();
    if (events.length) {
      this.store.enqueue(null, digestPayload(events, this.discordTargets[1] ?? this.discordTargets[0]), now);
      this.store.markDigested(events.map((event) => event.id), now);
    }
    this.store.setMeta("last_digest_at", now);
  }

  private ownerDigestNextAt(now = new Date()): string | undefined {
    const { enabled, at } = this.automation().owner_digest;
    if (!enabled || this.store.ownerDigestPending()) return undefined;
    const settings = { ...this.pushSettings(), nudge: true, nudge_at: at };
    const last = this.store.meta("owner_digest_last_at") ?? "";
    const sent = this.store.meta("owner_digest_sent_at") ?? "";
    const latest = last > sent ? last : sent;
    const next = nextNudgeAt(settings, now, latest ? localDay(settings, new Date(latest)) : undefined);
    if (next === undefined || next <= now.getTime()) return now.toISOString();

    // The UTC offset can change between this check and the next local slot.
    const slot = localClock(settings.tz, new Date(next));
    const target = Number(at.slice(0, 2)) * 60 + Number(at.slice(3));
    const adjusted = next + (target - slot.minutes) * 60_000;
    const local = localClock(settings.tz, new Date(adjusted));
    return new Date(adjusted > now.getTime() && local.day === slot.day && local.minutes === target ? adjusted : next).toISOString();
  }

  private ownerDigestChannelIssue(): string | undefined {
    const channel = this.routing().channels.find((candidate) => candidate.id === "email-me");
    if (channel?.kind !== "email" || channel.audience !== "owner") return "missing_channel";
    return channel.enabled ? undefined : "disabled";
  }

  private maybeOwnerDigest(now: string): void {
    const next = this.ownerDigestNextAt(new Date(now));
    if (next === undefined || next > now) return;
    const { min_tier, max_items } = this.automation().owner_digest;
    const events = this.store.ownerDigestEvents(this.store.meta("owner_digest_through_at") ?? "", min_tier);
    if (events.length === 0) {
      this.store.setMeta("owner_digest_through_at", now);
    } else {
      const issue = this.ownerDigestChannelIssue();
      if (issue === undefined) {
        this.ctx.storage.transactionSync(() => {
          this.store.enqueue(null, ownerDigestPayload(events, max_items, this.consoleLink()), now);
          this.store.setMeta("owner_digest_last_at", now);
        });
        return;
      }
      this.channels.record("email-me", { ok: false, detail: issue }, now);
    }
    this.store.setMeta("owner_digest_last_at", now);
  }

  private logDecision(decision: Decision, route: string, result: TelegramResult): void {
    this.store.decisionLog(decision.id, route, result.status, result.detail, new Date().toISOString());
  }

  private async announceDecision(decision: Decision): Promise<{ decision: Decision; delivered: boolean }> {
    const result = await sendDecision(this.env.TELEGRAM_BOT_TOKEN, this.env.TELEGRAM_CHAT_ID, decision);
    this.logDecision(decision, "telegram.send", result);
    if (result.messageId === undefined) return { decision, delivered: false };
    const sent = { ...decision, telegram_message_id: result.messageId };
    this.store.saveDecision(sent);
    return { decision: sent, delivered: true };
  }

  private async editDecisionMessage(decision: Decision): Promise<void> {
    if (decision.telegram_message_id === null) return;
    this.logDecision(decision, "telegram.edit", await editDecision(this.env.TELEGRAM_BOT_TOKEN, this.env.TELEGRAM_CHAT_ID, decision));
  }

  private async settle(decision: Decision): Promise<Decision> {
    this.store.saveDecision(decision);
    await this.editDecisionMessage(decision);
    this.closeDecisionElsewhere(decision, new Date().toISOString());
    await this.schedule();
    return decision;
  }

  /** A question whose phone message could not be sent goes to Telegram, while the owner has questions set to iMessage only. */
  private async askOnTelegram(id: string): Promise<boolean> {
    const decision = this.store.decision(id);
    if (decision === undefined || decision.state !== "open" || decision.telegram_message_id !== null || !this.automation().decisions.imessage_only) return false;
    return (await this.announceDecision(decision)).delivered;
  }

  private imessageChannelId(): string | undefined {
    return this.routing().channels.find((candidate) => candidate.kind === "imessage" && candidate.enabled)?.id;
  }

  /** The first step for a new question: the owner's Discord direct messages, and the time the iMessage step is due (at once when the question is urgent). */
  private startDecisionLadder(decision: Decision, now: string): Decision {
    const settings = this.automation().decisions;
    if (this.adapterConfigured() && settings.discord_dm && decision.only_channel === null) {
      this.store.enqueue(null, decisionDmPayload(decision, this.discordRecipient), now);
      this.store.decisionLog(decision.id, "discord.dm", "queued", "question", now);
    }
    const { at, immediate } = ladderStart(decision, settings, now);
    const planned = { ...decision, ladder_at: at };
    this.store.saveDecision(planned);
    return immediate ? this.runLadderStep(planned, now) : planned;
  }

  /** The iMessage step: one message that names each option, its number, and its tapback. A question with no iMessage channel skips the step and says so in its log. */
  private runLadderStep(decision: Decision, now: string): Decision {
    const channel = this.imessageChannelId();
    if (channel === undefined) {
      this.store.decisionLog(decision.id, "imessage.send", "skipped", "no_channel", now);
      const skipped = { ...decision, ladder_at: null };
      this.store.saveDecision(skipped);
      return skipped;
    }
    this.store.enqueue(null, decisionOutbound(channel, decision), now);
    this.store.decisionLog(decision.id, "imessage.send", "queued", decision.urgent === 1 ? "urgent" : "escalated", now);
    const sent = { ...decision, ladder_at: null, ladder_rung: decision.ladder_rung + 1, last_alert_at: now };
    this.store.saveDecision(sent);
    return sent;
  }

  /** A settled question closes its Discord message, and the owner's iMessage thread gets a short note when that thread was ever asked, so no message is left waiting for a reply. */
  private closeDecisionElsewhere(decision: Decision, now: string): void {
    if (this.adapterConfigured() && this.automation().decisions.discord_dm && decision.only_channel === null) this.store.enqueue(null, decisionUpdatePayload(decision, this.discordRecipient), now);
    const channel = this.imessageChannelId();
    if (channel !== undefined && decision.ladder_rung >= 1 && decision.answered_by !== "imessage") {
      this.store.enqueue(null, { ...testOutboundPayload("imessage", channel), title: AUTOMATION_STRINGS.handled_note_title, body: decisionHandledNote(decision).slice(0, 600), tier: 4, severity: "info", test: false }, now);
    }
  }

  /** An answer from the owner's iMessage, whether a tapback, a threaded reply, or a number or word. Returns true when it settled a question. */
  private async answerFromImessage(answer: { emoji?: string | undefined; text?: string | undefined; target?: string | undefined }): Promise<boolean> {
    let decision: Decision | undefined;
    if (answer.target !== undefined) {
      const text = await imessageMessageText(this.env, answer.target);
      const id = replyTarget(text);
      decision = id === undefined ? undefined : this.store.decision(id);
    } else if (answer.text !== undefined) {
      decision = this.store.messagedDecisions()[0];
    }
    if (decision === undefined || decision.state !== "open") return false;
    const options = decisionOptions(decision);
    const option = answer.emoji !== undefined ? optionForEmoji(options, answer.emoji) : answer.text === undefined ? undefined : matchOption(options, answer.text);
    const now = new Date().toISOString();
    try {
      if (option !== undefined) {
        await this.settle(answerDecision(decision, { option: option.id, by: "imessage" }, now));
        await this.receipt(option.label, now);
        return true;
      }
      // Words that match no option are the owner's own answer, but only when they were threaded to the question or it is the only one asked.
      if (answer.text !== undefined && decision.allow_text === 1 && (answer.target !== undefined || this.store.messagedDecisions().length === 1)) {
        await this.settle(answerDecision(decision, { text: answer.text, by: "imessage" }, now));
        await this.receipt(answer.text, now);
        return true;
      }
    } catch (error) {
      if (!(error instanceof LifecycleError)) throw error;
    }
    return false;
  }

  /** Tells the owner their iMessage answer was taken, so a tapback or a number is never left in doubt. */
  private async receipt(answer: string, now: string): Promise<void> {
    const channel = this.imessageChannelId();
    if (channel === undefined) return;
    const body = AUTOMATION_STRINGS.answer_received.replace("{answer}", () => answer.slice(0, 120));
    this.store.enqueue(null, { ...testOutboundPayload("imessage", channel), title: body, body, tier: 4, severity: "info", test: false, plain: true }, now);
    await this.schedule();
  }

  private async attemptCallback(decision: Decision, now: string): Promise<Decision> {
    const source = this.store.sourceByName(decision.source);
    const attempts = decision.callback_attempts + 1;
    let detail = "no_source";
    let ok = false;
    if (source && decision.callback_url !== null) {
      const body = JSON.stringify(callbackBody(decision));
      const timestamp = String(Math.floor(Date.parse(now) / 1000));
      try {
        const response = await fetch(decision.callback_url, {
          method: "POST",
          redirect: "manual",
          headers: { "content-type": "application/json", "x-cresset-decision": decision.id, "x-cresset-timestamp": timestamp, "x-cresset-signature": await signCallback(source.token_hash, timestamp, body) },
          body,
          signal: AbortSignal.timeout(5000),
        });
        ok = response.ok;
        detail = `http_${response.status}`;
      } catch (error) {
        detail = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : "network";
      }
    }
    this.store.decisionLog(decision.id, "callback", ok ? "sent" : "failed", `attempt_${attempts} ${detail}`, now);
    if (ok) return { ...decision, callback_state: "delivered", callback_attempts: attempts, callback_next_at: null };
    if (attempts >= CALLBACK_MAX_ATTEMPTS) {
      const result = await sendStatus(this.env.TELEGRAM_BOT_TOKEN, this.env.TELEGRAM_CHAT_ID, `Could not send your answer for "${decision.title}" to ${decision.source} after ${attempts} tries. Your answer is saved at /v1/decisions/${decision.id}.`, decision.telegram_message_id, false);
      this.logDecision(decision, "telegram.status", result);
      return { ...decision, callback_state: "failed", callback_attempts: attempts, callback_next_at: null };
    }
    const wait = CALLBACK_BACKOFF_MS[attempts - 1] ?? CALLBACK_BACKOFF_MS[CALLBACK_BACKOFF_MS.length - 1]!;
    return { ...decision, callback_attempts: attempts, callback_next_at: new Date(Date.parse(now) + wait).toISOString() };
  }

  private async escalate(decision: Decision, now: string): Promise<Decision> {
    // The overdue mark is a silent edit of the original message. It never sends a second message, and the decision is then only listed in the weekly summary.
    const escalated: Decision = { ...decision, escalated_at: now, escalation_count: 1, last_alert_at: now };
    this.store.saveDecision(escalated);
    await this.editDecisionMessage(escalated);
    return escalated;
  }

  private async maybeDecisionDigest(now: string): Promise<void> {
    const last = this.store.meta("last_decision_digest_at");
    if (last === undefined) {
      this.store.setMeta("last_decision_digest_at", now);
      return;
    }
    if (Date.parse(now) - Date.parse(last) < DECISION_DIGEST_INTERVAL_MS) return;
    this.store.setMeta("last_decision_digest_at", now);
    const open = this.store.listDecisions("open", undefined, 200).filter((decision) => decision.only_channel === null);
    if (open.length === 0) return;
    await sendStatus(this.env.TELEGRAM_BOT_TOKEN, this.env.TELEGRAM_CHAT_ID, decisionDigestText(open, now), null, true);
  }

  private async runDue(now: string): Promise<void> {
    try {
      for (const pending of this.store.pendingDecisions()) {
        let current = pending;
        if (current.state === "open" && current.ladder_at !== null && current.ladder_rung === 0 && current.ladder_at <= now && !defaultDue(current, now)) current = this.runLadderStep(current, now);
        if (defaultDue(current, now)) {
          current = answerDecision(current, { option: current.default_option ?? undefined, by: "default" }, now, "defaulted");
          this.store.saveDecision(current);
          await this.editDecisionMessage(current);
          this.closeDecisionElsewhere(current, now);
        } else if (escalationDue(current, now)) {
          current = await this.escalate(current, now);
        }
        if (current.state !== "open" && current.callback_state === "pending" && current.callback_next_at !== null && current.callback_next_at <= now) {
          current = await this.attemptCallback(current, now);
          this.store.saveDecision(current);
        }
      }
      this.maybeDigest(now);
      await this.maybeDecisionDigest(now);
      await this.maybeNudge(now);
      const budget = { left: ALARM_BUDGET };
      const reminderCost = 1 + this.store.pushSubs().length;
      let reminded = 0;
      for (const due of this.store.dueReminders(now, REMINDER_CAP)) {
        if (reminded > 0 && budget.left < reminderCost) break;
        await this.remind(due, now, budget);
        reminded += 1;
      }
      await this.runFlaps(now, budget);
      await this.runWatches(now, budget);
      await this.maybeNoiseReport(now, budget);
      await this.maybeCanary(now, budget);
      this.maybeOwnerDigest(now);
      // A row can use up to three requests (the send, a fallback, and a status notice), so what is left of the budget goes out that many rows at a time.
      const rows = Math.max(1, Math.min(15, Math.floor(budget.left / OUTBOX_COST)));
      for (const row of this.store.dueOutbox(now).slice(0, rows)) await this.sendOutbox(row, now);
    } finally {
      await this.schedule();
    }
  }

  private async handleReply(message: z.infer<typeof messageSchema>["message"], users: Set<string>): Promise<void> {
    if (String(message.chat.id) !== this.env.TELEGRAM_CHAT_ID || message.from === undefined || !users.has(String(message.from.id)) || message.text === undefined) return;
    const id = message.reply_to_message === undefined ? undefined : replyTarget(message.reply_to_message.text);
    const decision = message.reply_to_message === undefined ? undefined : (id === undefined ? undefined : this.store.decision(id)) ?? this.store.decisionByMessage(message.reply_to_message.message_id);
    if (!decision || decision.state !== "open") {
      // Not an answer to a question: a short reply from the fixed table acknowledges an event or asks for its detail.
      const intent = replyIntent(message.text);
      if (intent !== undefined) await this.chatReply("telegram", intent, message.reply_to_message === undefined ? undefined : this.store.eventByMessage(message.reply_to_message.message_id), message.message_id);
      return;
    }
    const now = new Date().toISOString();
    const options = decisionOptions(decision);
    let option = matchOption(options, message.text);
    let words: string | undefined;
    if (!option && this.env.TYPESAFE_API_KEY) {
      const read = await classifyReply(this.env.TYPESAFE_API_KEY, decision, options, message.text);
      this.logDecision(decision, "jev.classify", { status: read.status, detail: read.detail, code: 0 });
      if (read.option) {
        option = read.option;
        words = message.text;
      }
    }
    try {
      if (option) await this.settle(answerDecision(decision, { option: option.id, text: words, by: "telegram" }, now));
      else if (decision.allow_text === 1) await this.settle(answerDecision(decision, { text: message.text, by: "telegram" }, now));
      else this.logDecision(decision, "telegram.status", await sendStatus(this.env.TELEGRAM_BOT_TOKEN, this.env.TELEGRAM_CHAT_ID, "That reply does not match any option. Reply with an option number or tap a button.", message.message_id, true));
    } catch (error) {
      if (!(error instanceof LifecycleError)) throw error;
    }
  }

  private async handleReaction(reaction: z.infer<typeof reactionSchema>["message_reaction"], users: Set<string>): Promise<void> {
    if (String(reaction.chat.id) !== this.env.TELEGRAM_CHAT_ID || reaction.user === undefined || !users.has(String(reaction.user.id))) return;
    const decision = this.store.decisionByMessage(reaction.message_id);
    if (!decision || decision.state !== "open") {
      const intent = reactionIntent(reaction.new_reaction.map((entry) => entry.emoji));
      const event = this.store.eventByMessage(reaction.message_id);
      if (intent !== undefined && event !== undefined) await this.chatReply("telegram", intent, event, reaction.message_id);
      return;
    }
    const option = reactionOption(decisionOptions(decision), reaction.old_reaction, reaction.new_reaction);
    if (!option) return;
    try {
      await this.settle(answerDecision(decision, { option: option.id, by: "telegram" }, new Date().toISOString()));
    } catch (error) {
      if (!(error instanceof LifecycleError)) throw error;
    }
  }

  private routes(): void {
    this.app.onError((error, c) => {
      if (error instanceof LifecycleError) return c.json({ error: error.code }, error.status);
      if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ error: "invalid" }, 400);
      if (error instanceof RangeError) return c.json({ error: "count_overflow" }, 422);
      return c.json({ error: "internal" }, 500);
    });
    this.app.notFound((c) => c.json({ error: "not_found" }, 404));
    this.app.use("/v1/*", async (c, next) => {
      if (c.req.method === "POST" && (c.req.path === "/v1/in/telegram" || c.req.path === "/v1/in/discord" || c.req.path.startsWith("/v1/in/bluebubbles/"))) return next();
      const principal = await this.principal(c.req.header("Authorization"));
      if (!principal) return c.json({ error: "unauthorized" }, 401);
      c.set("principal", principal);
      return next();
    });

    this.app.put("/v1/files/:name", async (c) => {
      const principal = c.get("principal");
      if (principal.kind === "admin") return c.json({ error: "unauthorized" }, 401);
      const source = principal.source.name;
      const name = c.req.param("name");
      const type = fileType(name);
      if (type === undefined) return c.json({ error: "unsupported_type" }, 415);
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      if (bytes.length === 0) return c.json({ error: "invalid" }, 400);
      if (bytes.length > FILE_MAX_BYTES) return c.json({ error: "too_large" }, 413);
      if (!looksLike(type, bytes)) return c.json({ error: "unsupported_type" }, 415);
      const now = new Date();
      this.store.purgeFiles(now.toISOString());
      if (this.store.fileCount(source) >= FILE_MAX_PER_SOURCE) return c.json({ error: "file_limit" }, 429);
      this.rememberOrigin(c.req.url);
      const id = newFileId();
      const expires = new Date(now.getTime() + FILE_TTL_DAYS * 86_400_000).toISOString();
      const hidden = !servable(type) || c.req.query("private") === "1";
      this.store.saveFile({ id, source, name, type, bytes: bytes.length, created_at: now.toISOString(), expires_at: expires, private: hidden ? 1 : 0 }, splitChunks(bytes));
      const origin = this.publicOrigin();
      c.header("Cache-Control", "no-store");
      // A private file has no public link: its id goes in a report event, and only the email channel reads it.
      return c.json({ id, url: hidden ? null : `${origin}/f/${id}/${name}`, bytes: bytes.length, content_type: type, expires_at: expires, private: hidden }, 201);
    });

    this.app.get("/f/:id/:name", (c) => {
      const id = c.req.param("id");
      const found = FILE_ID.test(id) ? this.store.loadFile(id, new Date().toISOString()) : undefined;
      if (found === undefined || found.file.private === 1) return c.json({ error: "not_found" }, 404);
      return new Response(joinChunks(found.chunks, found.file.bytes), { headers: fileHeaders(found.file.type, found.file.name, found.file.bytes) });
    });

    this.app.post("/v1/sources", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const input = sourceSchema.parse(await c.req.json());
      if (this.store.sourceByName(input.name)) return c.json({ error: "source_exists" }, 409);
      const token = createSourceToken(input.scope === "agent" ? "cra" : "crs");
      const id = crypto.randomUUID();
      this.store.createSource({ id, ...input, owner_only: input.owner_only ? 1 : 0, token_hash: await sha256(token), created_at: new Date().toISOString(), disabled_at: null });
      c.header("Cache-Control", "no-store");
      return c.json({ id, token, scope: input.scope, owner_only: input.owner_only }, 201);
    });

    this.app.get("/v1/sources", (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      return c.json({ sources: this.store.listSources().map((row) => ({ ...row, owner_only: row.owner_only === 1 })) });
    });

    this.app.post("/v1/sources/:name/owner-only", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const name = c.req.param("name");
      if (!this.store.sourceByName(name)) return c.json({ error: "not_found" }, 404);
      const input = ownerOnlySchema.parse(await c.req.json());
      this.store.setSourceOwnerOnly(name, input.owner_only);
      return c.json({ name, owner_only: input.owner_only });
    });

    this.app.delete("/v1/sources/:name", (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const name = c.req.param("name");
      if (!this.store.sourceByName(name)) return c.json({ error: "not_found" }, 404);
      this.store.disableSource(name, new Date().toISOString());
      return c.json({ ok: true });
    });

    this.app.post("/v1/events", async (c) => {
      const principal = c.get("principal");
      if (principal.kind === "admin") return c.json({ error: "unauthorized" }, 401);
      const now = new Date().toISOString();
      const parsed = await parseEvent(await c.req.json(), principal.source.name, now);
      // An owner-only source never reaches a shared channel, whatever scope the sender asks for.
      const input = principal.source.owner_only === 1 ? { ...parsed, scope: "owner" as const } : parsed;
      const mailProblem = input.mail === undefined ? undefined : this.mailProblem(input.mail, input.source, now);
      if (mailProblem !== undefined) return c.json({ error: mailProblem }, 422);
      if (!this.store.consumeBudget(principal.source, now.slice(0, 10), now)) return c.json({ error: "budget" }, 429);
      await this.recoverQuiet(principal.source.name, now);
      if (input.recovers !== undefined || input.recovers_class !== undefined) return c.json(await this.recoverEvents(input, now), 201);
      let existing = input.mail === undefined ? this.store.activeEvent(input.source, input.fingerprint) : undefined;
      if (existing && !isMergeable(existing, now)) {
        this.store.saveLifecycle(transitionEvent(existing, { state: "acked" }, now));
        existing = undefined;
      }
      // A report is one delivery, so it never merges into an open event: a merge would drop its mail.
      const merged = mergeOpenEvent(existing, input, now);
      if (merged) {
        this.store.mergeEvent(merged);
        const decision = this.decide(routableEvent(merged), new Date(now));
        const plan = delivery(decision);
        const delivered = plan.telegram && await this.deliver(merged, input.interrupt, shouldRealert(merged, now), plan.telegramSilent === true);
        return c.json({ id: merged.id, tier: merged.tier, deduped: true, delivered, redacted: Boolean(merged.redacted), ...(decision.muted ? { muted: true } : {}) });
      }
      this.rememberOrigin(c.req.url);
      const flap = this.flapPlan(input, now);
      const event = this.store.insertEvent(input, crypto.randomUUID(), now, flap !== undefined && !flap.deliver ? flap.key : null);
      if (flap !== undefined) {
        await this.flapRecord(event, flap, now);
        if (!flap.deliver) return c.json({ id: event.id, tier: event.tier, deduped: false, delivered: false, collapsed: true, redacted: Boolean(event.redacted) }, 201);
      }
      const { decision, delivered } = await this.dispatch(event, input.interrupt, now);
      return c.json({ id: event.id, tier: event.tier, deduped: false, delivered, redacted: Boolean(event.redacted), routes: decision.routing, rule: decision.rule?.id ?? null, route: decision.route.id }, 201);
    });

    this.app.get("/v1/events", (c) => {
      const principal = c.get("principal");
      const query = c.req.query();
      const limit = query.limit === undefined ? 50 : Number(query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) return c.json({ error: "invalid_query" }, 400);
      if (query.state !== undefined && !(EVENT_STATES as readonly string[]).includes(query.state)) return c.json({ error: "invalid_query" }, 400);
      const tierValues = c.req.queries("tier") ?? [];
      if (tierValues.some((value) => !/^[1-5]$/.test(value))) return c.json({ error: "invalid_query" }, 400);
      const max = query.max_tier;
      if (max !== undefined && (!/^[1-5]$/.test(max) || tierValues.length)) return c.json({ error: "invalid_query" }, 400);
      const tiers = max === undefined ? tierValues.map(Number) : [1, 2, 3, 4, 5].filter((tier) => tier <= Number(max));
      const filter: EventFilter = { tiers, limit };
      if (query.since !== undefined) {
        if (!/^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})$/.test(query.since) || Number.isNaN(Date.parse(query.since))) return c.json({ error: "invalid_query" }, 400);
        filter.since = new Date(query.since).toISOString();
      }
      if (query.source !== undefined) {
        if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(query.source)) return c.json({ error: "invalid_query" }, 400);
        filter.source = query.source;
      }
      if (principal.kind === "source") filter.source = principal.source.name;
      if (query.state !== undefined) filter.state = query.state as EventState;
      return c.json({ events: this.store.listEvents(filter).map(publicEvent) });
    });

    this.app.get("/v1/sender-config", (c) => {
      const sender = senderNameSchema.parse(c.req.query("sender"));
      const row = this.store.senderIntegration(sender);
      const defaultMode = this.store.defaultSenderMode();
      const updatedAt = row?.updated_at ?? this.store.meta("default_sender_mode_updated_at") ?? new Date(0).toISOString();
      return c.json({ sender, mode: row?.mode ?? defaultMode, known: row !== undefined, integration_id: row?.id ?? null, default_mode: defaultMode, updated_at: updatedAt });
    });

    this.app.get("/v1/integrations", (c) => {
      if (!canRead(c.get("principal"))) return c.json({ error: "unauthorized" }, 401);
      const now = Date.now();
      const weekAgo = new Date(now - 7 * 86400_000).toISOString();
      const monthAgo = new Date(now - 30 * 86400_000).toISOString();
      const activity = this.store.sourceActivity(weekAgo);
      const rows = this.store.integrationRows().map((row) => {
        const { position: _position, updated_at: _updated, ...integration } = row;
        return viewOf(integration, activity[row.source ?? row.id]);
      });
      const unregistered = this.store.unregisteredSourceActivity(weekAgo, monthAgo, INTERNAL_SOURCE);
      return c.json({ integrations: rows, summary: summarize(rows), default_mode: this.store.defaultSenderMode(), unregistered });
    });

    this.app.post("/v1/integrations-defaults", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const { default_mode } = integrationDefaultsSchema.parse(await c.req.json());
      this.ctx.storage.transactionSync(() => {
        this.store.setMeta("default_sender_mode", default_mode);
        this.store.setMeta("default_sender_mode_updated_at", new Date().toISOString());
      });
      return c.json({ ok: true, default_mode });
    });

    this.app.put("/v1/integrations", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const body = integrationsBulkSchema.parse(await c.req.json());
      if (new Set(body.integrations.map((row) => row.id)).size !== body.integrations.length) return c.json({ error: "duplicate_id" }, 422);
      const created = this.store.upsertIntegrations(body.integrations, new Date().toISOString());
      await this.schedule();
      return c.json({ ok: true, created, updated: body.integrations.length - created });
    });

    this.app.post("/v1/integrations/:id", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const id = c.req.param("id");
      if (id === "register" && c.req.query("edit") !== "1") {
        const body = integrationRegisterSchema.parse(await c.req.json());
        const integrationId = body.source.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
        if (this.store.integration(integrationId) !== undefined) return c.json({ error: "integration_exists" }, 409);
        const mode = body.mode ?? this.store.defaultSenderMode();
        const row = integrationSchema.parse({ ...body, id: integrationId, name: body.name ?? body.source, mode });
        this.store.upsertIntegrations([row], new Date().toISOString());
        return c.json({ ok: true, id: integrationId, mode }, 201);
      }
      const existing = this.store.integration(id);
      if (existing === undefined) return c.json({ error: "not_found" }, 404);
      const patch = integrationPatchSchema.parse(await c.req.json());
      const { position: _position, updated_at: _updated, ...current } = existing;
      const merged: Integration = { ...current, ...patch } as Integration;
      this.store.upsertIntegrations([merged], new Date().toISOString());
      await this.schedule();
      return c.json({ ok: true, id: merged.id, mode: merged.mode });
    });

    this.app.delete("/v1/integrations/:id", (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      return this.store.deleteIntegration(c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "not_found" }, 404);
    });

    this.app.get("/v1/events/:id", (c) => {
      const event = this.store.event(c.req.param("id"));
      const principal = c.get("principal");
      if (!event || (principal.kind === "source" && principal.source.name !== event.source)) return c.json({ error: "not_found" }, 404);
      return c.json(publicEvent(event));
    });

    this.app.get("/v1/events/:id/packet", (c) => {
      const event = this.store.event(c.req.param("id"));
      const principal = c.get("principal");
      if (!event || (principal.kind === "source" && principal.source.name !== event.source)) return c.json({ error: "not_found" }, 404);
      const packet = buildPacket(event, this.store.history(event.source, event.fingerprint, event.id, 10), this.store.recentDeliveries(event.id, 10), this.store.investigationsFor(event.id));
      if (c.req.query("format") === "text") return c.text(formatPacketText(packet));
      // What happens next if nobody answers, so the console can show it: the time of the next reminder or rung, and the plan in plain lines.
      const open = event.state === "open";
      const decision = open ? this.decide(routableEvent(event)) : undefined;
      const escalation = decision === undefined ? [] : describeReminders(reminderPlan(decision, event.tier, this.automation().unacked), decision);
      return c.json({ ...packet, next_reminder_at: open ? this.store.reminder(event.id)?.next_at ?? null : null, escalation });
    });

    this.app.post("/v1/events/:id/state", async (c) => {
      if (!canRead(c.get("principal"))) return c.json({ error: "unauthorized" }, 401);
      const principal = c.get("principal");
      const parsedState = stateSchema.parse(await c.req.json());
      const body = principal.kind === "agent" ? { ...parsedState, by: actor(principal) } : parsedState;
      const event = this.store.event(c.req.param("id"));
      if (!event) return c.json({ error: "not_found" }, 404);
      const now = new Date().toISOString();
      const next = transitionEvent(event, { ...body, resolution: body.resolution === undefined ? undefined : redactText(body.resolution) }, now);
      if (next !== event) {
        this.store.saveLifecycle(next);
        if (next.state === "resolved") this.store.cancelActiveInvestigations(next.id, now);
      }
      const delivered = await this.edit(next);
      return c.json({ id: next.id, state: next.state, snoozed_until: next.snoozed_until, resolved_at: next.resolved_at, delivered });
    });

    this.app.post("/v1/events/:id/investigate", async (c) => {
      if (!canRead(c.get("principal"))) return c.json({ error: "unauthorized" }, 401);
      const event = this.store.event(c.req.param("id"));
      if (!event) return c.json({ error: "not_found" }, 404);
      const { investigation, created } = this.request(event, actor(c.get("principal")));
      const delivered = created ? await this.edit(event) : false;
      return c.json({ investigation, delivered }, created ? 201 : 200);
    });

    this.app.get("/v1/investigations", (c) => {
      const principal = c.get("principal");
      const machine = machineOf(principal);
      if (principal.kind !== "admin" && machine === undefined) return c.json({ error: "unauthorized" }, 401);
      const query = c.req.query();
      const limit = query.limit === undefined ? 50 : Number(query.limit);
      const states = c.req.queries("state") ?? [];
      if (!Number.isInteger(limit) || limit < 1 || limit > 200 || states.some((value) => !(INVESTIGATION_STATES as readonly string[]).includes(value))) return c.json({ error: "invalid_query" }, 400);
      // A machine's agent can see only the requests still waiting for someone to claim them.
      return c.json({ investigations: this.store.listInvestigations(machine === undefined ? (states as InvestigationState[]) : ["requested"], limit) });
    });

    this.app.post("/v1/investigations/:id/claim", async (c) => {
      const principal = c.get("principal");
      const machine = machineOf(principal);
      if (principal.kind !== "admin" && machine === undefined) return c.json({ error: "unauthorized" }, 401);
      // A machine's agent claims under its own source name; whatever name or model it sends is ignored.
      const body = machine === undefined ? claimSchema.parse(await c.req.json()) : { agent: principal.kind === "source" ? principal.source.name : "agent", model: "local-handler" };
      const investigation = this.store.investigation(c.req.param("id"));
      const event = investigation && this.store.event(investigation.event_id);
      if (!investigation || !event) return c.json({ error: "not_found" }, 404);
      const claimed = claimInvestigation(investigation, event, body, new Date().toISOString());
      this.store.saveInvestigation(claimed.investigation);
      this.store.saveLifecycle(claimed.event);
      const delivered = await this.edit(claimed.event);
      await this.notify(claimed.event, `Investigation started by ${body.agent}: ${event.title}`);
      if (machine === undefined) return c.json({ investigation: claimed.investigation, event_id: event.id, delivered });
      // The agent needs the event's packet to hand to its handler, and a send-scope token cannot read other sources' events.
      const packet = buildPacket(claimed.event, this.store.history(event.source, event.fingerprint, event.id, 10), this.store.recentDeliveries(event.id, 10), this.store.investigationsFor(event.id));
      return c.json({ investigation: claimed.investigation, event_id: event.id, delivered, packet });
    });

    this.app.post("/v1/investigations/:id/report", async (c) => {
      const principal = c.get("principal");
      const machine = machineOf(principal);
      if (principal.kind !== "admin" && machine === undefined) return c.json({ error: "unauthorized" }, 401);
      const body = reportSchema.parse(await c.req.json());
      const investigation = this.store.investigation(c.req.param("id"));
      const event = investigation && this.store.event(investigation.event_id);
      if (!investigation || !event) return c.json({ error: "not_found" }, 404);
      // A machine's agent reports only on an investigation it claimed itself.
      if (principal.kind === "source" && investigation.agent !== principal.source.name) return c.json({ error: "not_found" }, 404);
      const summary = body.summary === undefined ? undefined : redactText(body.summary);
      const reported = reportInvestigation(investigation, event, { state: body.state, summary }, new Date().toISOString());
      this.store.saveInvestigation(reported.investigation);
      if (reported.event !== event) this.store.saveLifecycle(reported.event);
      let delivered = false;
      if (body.state !== "working") {
        delivered = await this.edit(reported.event);
        const lead = body.state === "fixed" ? "Fixed" : body.state === "needs_human" ? "Needs you" : "Investigation failed";
        await this.notify(reported.event, `${lead} (${investigation.agent ?? "agent"}): ${event.title}${summary ? `\n${summary}` : ""}`);
      }
      return c.json({ investigation: reported.investigation, state: reported.event.state, delivered });
    });

    this.app.post("/v1/decisions", async (c) => {
      const principal = c.get("principal");
      if (principal.kind === "admin") return c.json({ error: "unauthorized" }, 401);
      const now = new Date().toISOString();
      const input = decisionSchema.parse(await c.req.json());
      if (input.external_ref !== undefined) {
        const existing = this.store.decisionByRef(principal.source.name, input.external_ref);
        if (existing) return c.json({ id: existing.id, state: existing.state, expires_at: existing.expires_at, deduped: true, delivered: existing.telegram_message_id !== null });
      }
      if (!this.store.consumeBudget(principal.source, now.slice(0, 10), now)) return c.json({ error: "budget" }, 429);
      await this.recoverQuiet(principal.source.name, now);
      // An iMessage-only question with no iMessage channel would reach nobody, so the asker is told instead.
      if (input.only === "imessage" && this.imessageChannelId() === undefined) return c.json({ error: "no_channel" }, 409);
      const decision = prepareDecision(input, principal.source.name, crypto.randomUUID(), now);
      if (this.automation().decisions.imessage_only && this.imessageChannelId() !== undefined) decision.only_channel = "imessage";
      // A source that floods, or repeats a question that is still open, is held back from Telegram and push. Its decisions stay open and appear in the weekly summary and the console.
      const hold = this.store.announcedDecisionsSince(decision.source, new Date(Date.parse(now) - DECISION_FLOOD_WINDOW_MS).toISOString()) >= DECISION_FLOOD_LIMIT ? "flood" : this.store.hasOpenTwin(decision.source, decision.title, decision.description) ? "duplicate" : undefined;
      this.store.insertDecision(decision);
      if (hold !== undefined) {
        this.store.decisionLog(decision.id, "hold", "quiet", hold, now);
        await this.schedule();
        return c.json({ id: decision.id, state: decision.state, expires_at: decision.expires_at, deduped: false, delivered: false, held: hold, redacted: Boolean(decision.redacted) }, 201);
      }
      const announced = decision.only_channel === null ? await this.announceDecision(decision) : { decision, delivered: true };
      const delivered = announced.delivered;
      const sent = this.startDecisionLadder(announced.decision, now);
      await this.schedule();
      if (sent.only_channel === null) this.background(this.notifyPush({ title: sent.title, body: `Decision waiting from ${sent.source} for ${sent.project}`, tag: `decision-${sent.id}`, urgent: true, ...pushDecision(sent.id, JSON.parse(sent.options) as { id: string; label: string }[]) }, "decision", 1));
      return c.json({ id: sent.id, state: sent.state, expires_at: sent.expires_at, deduped: false, delivered, redacted: Boolean(sent.redacted) }, 201);
    });

    this.app.get("/v1/decisions", (c) => {
      const principal = c.get("principal");
      const query = c.req.query();
      const limit = query.limit === undefined ? 50 : Number(query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200 || (query.state !== undefined && !(DECISION_STATES as readonly string[]).includes(query.state))) return c.json({ error: "invalid_query" }, 400);
      return c.json({ decisions: this.store.listDecisions(query.state as DecisionState | undefined, principal.kind === "source" ? principal.source.name : undefined, limit).map(publicDecision) });
    });

    this.app.get("/v1/decisions/:id", (c) => {
      const decision = this.store.decision(c.req.param("id"));
      const principal = c.get("principal");
      if (!decision || (principal.kind === "source" && principal.source.name !== decision.source)) return c.json({ error: "not_found" }, 404);
      return c.json({ ...publicDecision(decision), log: this.store.recentDecisionLog(decision.id, 20) });
    });

    this.app.post("/v1/decisions/:id/answer", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const body = answerSchema.parse(await c.req.json());
      const decision = this.store.decision(c.req.param("id"));
      if (!decision) return c.json({ error: "not_found" }, 404);
      const answered = await this.settle(answerDecision(decision, { ...body, by: body.by ?? "admin" }, new Date().toISOString()));
      return c.json(publicDecision(answered));
    });

    this.app.get("/v1/push/key", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      return c.json({ key: (await this.vapid()).publicKey });
    });

    this.app.post("/v1/push/subscribe", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const body = z.object({ endpoint: z.string().max(2048), p256dh: z.string().max(128), auth: z.string().max(64) }).strict().parse(await c.req.json());
      if (!validSubscription(body)) return c.json({ error: "invalid_subscription" }, 400);
      this.store.addPushSub(body, new Date().toISOString());
      return c.json({ ok: true });
    });

    this.app.get("/v1/push/settings", (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      return c.json(this.pushSettings());
    });

    this.app.post("/v1/push/settings", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const body = pushSettingsSchema.parse(await c.req.json());
      this.saveRouting(withPushSettings(this.routing(), body), "Alert settings");
      await this.schedule();
      return c.json(body);
    });

    this.app.get("/v1/automation", (c) => {
      if (!canRead(c.get("principal"))) return c.json({ error: "unauthorized" }, 401);
      return c.json({ settings: this.automation(), defaults: DEFAULT_AUTOMATION, status: this.automationStatus() });
    });

    this.app.post("/v1/automation", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const patch = automationPatchSchema.safeParse(await c.req.json().catch(() => null));
      if (!patch.success) return c.json({ error: "invalid", issues: patch.error.issues.slice(0, 8).map((issue) => ({ path: issue.path.join("."), message: issue.message })) }, 422);
      const merged = mergeAutomation(this.automation(), patch.data);
      if (merged === undefined) return c.json({ error: "invalid" }, 422);
      this.store.setMeta("automation", JSON.stringify(merged));
      if (patch.data.canary !== undefined) this.store.setMeta("canary_next_at", new Date(nextDailyAt(this.pushSettings().tz, merged.canary.at, new Date())).toISOString());
      if (patch.data.noise !== undefined) this.store.setMeta("noise_next_at", new Date(nextWeeklyAt(this.pushSettings().tz, merged.noise.dow, merged.noise.at, new Date())).toISOString());
      await this.schedule();
      return c.json({ settings: merged, defaults: DEFAULT_AUTOMATION, status: this.automationStatus() });
    });

    this.app.post("/v1/automation/noise", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const body = z.object({ send: z.boolean().default(false) }).strict().safeParse(await c.req.json().catch(() => ({})));
      if (!body.success) return c.json({ error: "invalid" }, 422);
      const now = new Date().toISOString();
      if (!body.data.send) {
        const { report } = this.buildNoise(now);
        return c.json({ sent: false, report });
      }
      const report = await this.runNoiseReport(now);
      await this.schedule();
      return c.json({ sent: true, report });
    });

    this.app.post("/v1/automation/canary", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const body = z.object({ run: z.boolean().default(false) }).strict().safeParse(await c.req.json().catch(() => ({})));
      if (!body.success) return c.json({ error: "invalid" }, 422);
      if (!body.data.run) return c.json({ ran: false, ...this.canaryStatus() });
      const result = await this.runCanary(new Date().toISOString());
      return c.json({ ran: true, result, ...this.canaryStatus() });
    });

    this.app.get("/v1/whoami", (c) => {
      const principal = c.get("principal");
      return c.json({ scope: scopeOf(principal), name: principal.kind === "admin" ? "admin" : principal.source.name });
    });

    this.app.get("/v1/routing", (c) => {
      if (!canRead(c.get("principal"))) return c.json({ error: "unauthorized" }, 401);
      return c.json(this.routingState());
    });

    this.app.post("/v1/routing", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const body = z.object({ config: z.unknown(), label: z.string().trim().min(1).max(80).default("Edited rules"), base_version: z.number().int().optional() }).strict().parse(await c.req.json());
      if (body.base_version !== undefined && body.base_version !== this.store.currentRoutingVersion()) return c.json({ error: "stale" }, 409);
      const parsed = this.routingSchema.safeParse(body.config);
      if (!parsed.success) return c.json({ error: "invalid", issues: parsed.error.issues.slice(0, 8).map((issue) => ({ path: issue.path.join("."), message: issue.message })) }, 422);
      this.saveRouting(parsed.data, body.label);
      return c.json(this.routingState());
    });

    for (const direction of ["undo", "redo"] as const) {
      this.app.post(`/v1/routing/${direction}`, (c) => {
        if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
        const current = this.store.currentRoutingVersion();
        const target = current === undefined ? undefined : this.store.neighborRoutingVersion(current, direction === "undo" ? "before" : "after");
        if (target === undefined || !this.restoreRouting(target)) return c.json({ error: "nothing_to_" + direction }, 409);
        return c.json(this.routingState());
      });
    }

    this.app.post("/v1/routing/restore", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const body = z.object({ version: z.number().int().positive() }).strict().parse(await c.req.json());
      if (!this.restoreRouting(body.version)) return c.json({ error: "not_found" }, 404);
      return c.json(this.routingState());
    });

    this.app.post("/v1/routing/simulate", async (c) => {
      if (!canRead(c.get("principal"))) return c.json({ error: "unauthorized" }, 401);
      const body = simulateSchema.parse(await c.req.json());
      let routable: RoutableEvent | undefined;
      if (body.event_id !== undefined) {
        const stored = this.store.event(body.event_id);
        if (stored === undefined) return c.json({ error: "not_found" }, 404);
        routable = routableEvent(stored);
      } else if (body.event !== undefined) {
        const fake = body.event;
        routable = routableEvent({ source: fake.source, host: fake.host, component: fake.component, class: fake.class, kind: fake.kind, scope: fake.scope, project: fake.project ?? null, tier: fake.tier, category: fake.category ?? null, body: fake.has_body ? "body" : null });
      }
      if (routable === undefined) return c.json({ error: "invalid" }, 400);
      const at = body.at === undefined ? new Date() : new Date(body.at);
      const reminders = (decision: RouteDecision): string[] => describeReminders(reminderPlan(decision, routable.tier, this.automation().unacked), decision);
      if (body.changes === undefined) {
        const decision = this.decide(routable, at);
        return c.json({ event: routable, at: at.toISOString(), decision, reminders: reminders(decision) });
      }
      const applied = applyChanges(this.routing(), body.changes, this.routingSchema);
      if (!applied.ok) return c.json({ error: applied.error, issues: applied.issues }, 422);
      const changed = this.decide(routable, at, applied.config);
      return c.json({ event: routable, at: at.toISOString(), decision: changed, reminders: reminders(changed), with_changes: true });
    });

    this.app.post("/v1/routing/proposals", async (c) => {
      const principal = c.get("principal");
      if (!canRead(principal)) return c.json({ error: "unauthorized" }, 401);
      const body = proposalSchema.parse(await c.req.json());
      const by = actor(principal);
      if (this.store.pendingProposalCount(by) >= MAX_PENDING_PER_PROPOSER || this.store.pendingProposalCount() >= MAX_PENDING_TOTAL) return c.json({ error: "too_many_pending" }, 429);
      const applied = applyChanges(this.routing(), body.changes, this.routingSchema);
      if (!applied.ok) return c.json({ error: applied.error, issues: applied.issues }, 422);
      const proposal: Proposal = { id: crypto.randomUUID(), state: "pending", proposed_by: by, label: redactText(body.label), rationale: body.rationale === undefined ? null : redactText(body.rationale), changes: JSON.stringify(body.changes), created_at: new Date().toISOString(), decided_at: null, decision_note: null, applied_version: null };
      this.store.insertProposal(proposal);
      this.background(this.notifyPush({ title: "Routing change waiting", body: `${by} proposed: ${proposal.label}`, tag: `proposal-${proposal.id}`, urgent: false }, "nudge", 3));
      return c.json(publicProposal(proposal), 201);
    });

    this.app.get("/v1/routing/proposals", (c) => {
      if (!canRead(c.get("principal"))) return c.json({ error: "unauthorized" }, 401);
      const query = c.req.query();
      const limit = query.limit === undefined ? 50 : Number(query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200 || (query.state !== undefined && !(PROPOSAL_STATES as readonly string[]).includes(query.state))) return c.json({ error: "invalid_query" }, 400);
      return c.json({ proposals: this.store.listProposals(query.state as ProposalState | undefined, limit).map(publicProposal) });
    });

    this.app.post("/v1/routing/proposals/:id/:verdict{approve|reject}", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const body = z.object({ note: z.string().trim().min(1).max(500).optional() }).strict().parse(await c.req.json());
      const proposal = this.store.proposal(c.req.param("id"));
      if (!proposal) return c.json({ error: "not_found" }, 404);
      if (proposal.state !== "pending") return c.json({ error: "not_pending" }, 409);
      const now = new Date().toISOString();
      if (c.req.param("verdict") === "reject") {
        this.store.decideProposal(proposal.id, "rejected", now, body.note ?? null, null);
        return c.json(publicProposal(this.store.proposal(proposal.id) ?? proposal));
      }
      const applied = applyChanges(this.routing(), JSON.parse(proposal.changes) as Change[], this.routingSchema);
      if (!applied.ok) {
        this.store.decideProposal(proposal.id, "failed", now, applied.issues.map((issue) => `${issue.path} ${issue.message}`.trim()).join("; ").slice(0, 500), null);
        return c.json({ error: applied.error, issues: applied.issues, proposal: publicProposal(this.store.proposal(proposal.id) ?? proposal) }, 409);
      }
      this.saveRouting(applied.config, `Proposal: ${proposal.label}`.slice(0, 80));
      this.store.decideProposal(proposal.id, "approved", now, body.note ?? null, this.store.currentRoutingVersion() ?? null);
      return c.json({ proposal: publicProposal(this.store.proposal(proposal.id) ?? proposal), routing: this.routingState() });
    });

    this.app.post("/v1/channels/:id/test", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const channel = this.routing().channels.find((candidate) => candidate.id === c.req.param("id"));
      if (channel === undefined) return c.json({ error: "not_found" }, 404);
      if (channel.audience !== "owner") return c.json({ error: "shared_channel" }, 422);
      if (!channel.enabled) return c.json({ error: "disabled" }, 409);
      return c.json(await this.testChannel(channel, new Date().toISOString()));
    });

    this.app.post("/v1/push/unsubscribe", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const body = z.object({ endpoint: z.string().max(2048) }).strict().parse(await c.req.json());
      this.store.removePushSub(body.endpoint);
      return c.json({ ok: true });
    });

    this.app.post("/v1/agents/:machine/collectors/:name", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const machine = c.req.param("machine");
      const name = c.req.param("name");
      if (!(COLLECTORS as readonly string[]).includes(name)) return c.json({ error: "not_found" }, 404);
      if (!this.store.agents().some((row) => row.machine === machine)) return c.json({ error: "not_found" }, 404);
      const body = z.object({ on: z.boolean() }).strict().parse(await c.req.json());
      if (!this.channels.sendCollector(machine, { t: "collector", name: name as CollectorName, on: body.on })) return c.json({ error: "agent_offline" }, 409);
      return c.json({ ok: true, machine, name, on: body.on });
    });

    this.app.get("/v1/agent/ws", async (c) => {
      const principal = c.get("principal");
      if (principal.kind !== "source") return c.json({ error: "unauthorized" }, 401);
      if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") return c.json({ error: "upgrade_required" }, 426);
      const upgraded = this.channels.upgrade(principal.source.name, new Date().toISOString());
      if (upgraded === undefined) return c.json({ error: "not_an_agent" }, 403);
      await this.schedule();
      return upgraded;
    });

    this.app.get("/v1/health", (c) => {
      if (!canRead(c.get("principal"))) return c.json({ error: "unauthorized" }, 401);
      const outbox = this.store.outboxCounts();
      return c.json({
        telegram: Boolean(this.env.TELEGRAM_BOT_TOKEN && this.env.TELEGRAM_CHAT_ID),
        jev: Boolean(this.env.TYPESAFE_API_KEY),
        discord_adapter: Boolean(this.env.DISCORD_ADAPTER_URL && this.env.DISCORD_ADAPTER_SECRET),
        agents: this.channels.agents(Date.now()),
        outbox_pending: outbox.pending,
        outbox_failed: outbox.failed,
        last_digest_at: this.store.meta("last_digest_at") ?? null,
        last_decision_digest_at: this.store.meta("last_decision_digest_at") ?? null,
        oldest_open_decision_at: this.store.oldestOpenDecision() ?? null,
        day: this.store.daySummary(new Date(Date.now() - 86400_000).toISOString()),
        muted: Object.entries(readMutes(this.store.meta("mutes"), new Date())).map(([source, until]) => ({ source, until })),
      });
    });

    this.app.post("/v1/sources/:name/mute", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const name = c.req.param("name");
      if (!this.store.sourceByName(name)) return c.json({ error: "not_found" }, 404);
      const body = z.object({ hours: z.number().int().min(0).max(MAX_MUTE_HOURS) }).strict().parse(await c.req.json());
      const now = new Date();
      const next = withMute(readMutes(this.store.meta("mutes"), now), name, body.hours, now);
      this.store.setMeta("mutes", JSON.stringify(next));
      return c.json({ source: name, until: next[name] ?? null });
    });

    this.app.post("/v1/decisions/:id/reply", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const body = z.object({ text: z.string().trim().min(1).max(2000), by: z.string().max(64).optional() }).strict().parse(await c.req.json());
      const decision = this.store.decision(c.req.param("id"));
      if (!decision) return c.json({ error: "not_found" }, 404);
      if (decision.state !== "open") return c.json({ error: "not_open" }, 409);
      const by = body.by ?? "admin";
      const options = decisionOptions(decision);
      let option = matchOption(options, body.text);
      let words: string | undefined;
      if (!option && this.env.TYPESAFE_API_KEY) {
        const read = await classifyReply(this.env.TYPESAFE_API_KEY, decision, options, body.text);
        this.logDecision(decision, "jev.classify", { status: read.status, detail: read.detail, code: 0 });
        if (read.option) {
          option = read.option;
          words = body.text;
        }
      }
      if (!option && decision.allow_text !== 1) return c.json({ error: "no_match" }, 422);
      const answered = await this.settle(answerDecision(decision, option ? { option: option.id, text: words, by } : { text: body.text, by }, new Date().toISOString()));
      return c.json(publicDecision(answered));
    });

    this.app.post("/v1/events/:id/ack", async (c) => {
      if (!canRead(c.get("principal"))) return c.json({ error: "unauthorized" }, 401);
      const event = this.store.event(c.req.param("id"));
      if (!event) return c.json({ error: "not_found" }, 404);
      const principal = c.get("principal");
      const body = z.object({ via: z.enum(["console", "mcp"]).optional() }).safeParse(await c.req.json().catch(() => ({})));
      const via = principal.kind === "admin" ? (body.success ? body.data.via : undefined) ?? "api" : principal.kind === "source" ? principal.source.name : `mcp:${principal.source.name}`;
      const acked = this.ack(event, via);
      const delivered = await this.edit(acked);
      if (acked !== event) await this.syncAck(acked, via, new Date().toISOString());
      return c.json({ id: acked.id, state: acked.state, acked_at: acked.acked_at, delivered });
    });

    this.app.post("/v1/in/telegram", async (c) => {
      const secret = c.req.header("X-Telegram-Bot-Api-Secret-Token") ?? "";
      if (!this.env.TELEGRAM_WEBHOOK_SECRET || !await constantTimeEqual(secret, this.env.TELEGRAM_WEBHOOK_SECRET)) return c.json({ error: "unauthorized" }, 401);
      const payload: unknown = await c.req.json().catch(() => null);
      const users = new Set((this.env.TELEGRAM_USER_IDS ?? this.env.TELEGRAM_CHAT_ID).split(",").map((id) => id.trim()).filter((id) => /^\d+$/.test(id)));
      const parsed = callbackSchema.safeParse(payload);
      if (!parsed.success) {
        const reply = messageSchema.safeParse(payload);
        if (reply.success) await this.handleReply(reply.data.message, users);
        else {
          const reaction = reactionSchema.safeParse(payload);
          if (reaction.success) await this.handleReaction(reaction.data.message_reaction, users);
        }
        return c.json({ ok: true });
      }
      const callback = parsed.data.callback_query;
      if (!users.has(String(callback.from.id)) || String(callback.message?.chat.id) !== this.env.TELEGRAM_CHAT_ID) return c.json({ ok: true });
      const decide = /^(?:dec:([a-f0-9-]{36}):(\d)|dsm:([a-f0-9-]{36}))$/.exec(callback.data ?? "");
      if (decide) {
        const decision = this.store.decision(decide[1] ?? decide[3] ?? "");
        if (decision) {
          try {
            const option = decide[2] === undefined ? undefined : decisionOptions(decision)[Number(decide[2])];
            if (decide[2] === undefined || option) await this.settle(answerDecision(decision, option ? { option: option.id, by: "telegram" } : { dismiss: true, by: "telegram" }, new Date().toISOString()));
          } catch (error) {
            if (!(error instanceof LifecycleError)) throw error;
          }
          this.logDecision(decision, "telegram.callback", await answerCallbackQuery(this.env.TELEGRAM_BOT_TOKEN, callback.id));
        }
        return c.json({ ok: true });
      }
      const match = /^(ack|snz|inv):([a-f0-9-]{36})$/.exec(callback.data ?? "");
      if (!match?.[2]) return c.json({ ok: true });
      const event = this.store.event(match[2]);
      if (!event) return c.json({ ok: true });
      let current = event;
      try {
        if (match[1] === "ack") current = this.ack(event, "telegram_button");
        else if (match[1] === "snz") {
          current = transitionEvent(event, { state: "snoozed" }, new Date().toISOString());
          if (current !== event) this.store.saveLifecycle(current);
        } else this.request(event, "telegram");
      } catch (error) {
        if (!(error instanceof LifecycleError)) throw error;
      }
      this.record(event.id, "telegram.callback", await answerCallbackQuery(this.env.TELEGRAM_BOT_TOKEN, callback.id));
      await this.edit(current);
      if (match[1] === "ack" && current !== event) await this.syncAck(current, "telegram_button", new Date().toISOString());
      return c.json({ ok: true });
    });

    // The Discord adapter reports the owner's button press, reaction, or reply. It signs the body the same way Cresset signs what it sends, and checks the owner itself.
    this.app.post(ADAPTER_ANSWER_PATH, async (c) => {
      const secret = this.env.DISCORD_ADAPTER_SECRET;
      const body = await c.req.text();
      const timestamp = c.req.header(ADAPTER_TIMESTAMP_HEADER) ?? "";
      const signature = c.req.header(ADAPTER_SIGNATURE_HEADER) ?? "";
      if (!secret || !ADAPTER_TIMESTAMP_FORMAT.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > ADAPTER_MAX_SKEW_SECONDS || !await constantTimeEqual(signature, await signCallback(secret, timestamp, body))) return c.json({ error: "unauthorized" }, 401);
      const input = discordAnswerSchema.parse(JSON.parse(body));
      const decision = this.store.decision(input.decision_id);
      if (!decision) return c.json({ error: "not_found" }, 404);
      if (decision.state !== "open") return c.json({ ok: false, error: "already_decided", state: decision.state, option_id: decision.option_id, option_label: optionLabel(decision) ?? null }, 200);
      const now = new Date().toISOString();
      const options = decisionOptions(decision);
      const option = input.option_id !== undefined ? options.find((candidate) => candidate.id === input.option_id) : input.emoji !== undefined ? optionForEmoji(options, input.emoji) : input.text === undefined ? undefined : matchOption(options, input.text);
      let request: { option?: string; text?: string; by: string; dismiss?: boolean } | undefined;
      if (input.dismiss === true) request = { dismiss: true, by: "discord" };
      else if (option !== undefined) request = { option: option.id, by: "discord" };
      else if (input.text !== undefined && decision.allow_text === 1 && input.emoji === undefined && input.option_id === undefined) request = { text: input.text, by: "discord" };
      if (request === undefined) return c.json({ ok: false, error: input.emoji !== undefined ? "emoji_not_an_option" : "no_match" }, 200);
      const answered = await this.settle(answerDecision(decision, request, now));
      this.store.decisionLog(decision.id, "discord.answer", "sent", input.option_id !== undefined ? "button" : input.emoji !== undefined ? "reaction" : "reply", now);
      return c.json({ ok: true, state: answered.state, option_id: answered.option_id, option_label: optionLabel(answered) ?? null });
    });

    this.app.post("/v1/in/bluebubbles/:secret", async (c) => {
      const expected = this.env.BLUEBUBBLES_WEBHOOK_SECRET;
      if (!expected || !await constantTimeEqual(c.req.param("secret"), expected)) return c.json({ error: "unauthorized" }, 401);
      const payload: unknown = await c.req.json().catch(() => null);
      const bridged = ignoredChats(this.env.BLUEBUBBLES_IGNORE_CHATS);
      const mapped = bluebubblesEvent(payload, bridged);
      // A tapback or short typed reply from the owner's own address acknowledges an alert or asks for its detail instead of becoming a "Message from" event.
      const reply = bluebubblesReply(payload, bridged);
      const replies = this.automation().replies;
      // A tapback, a threaded reply, or a number or word from the owner may answer a question Cresset asked by iMessage. It is checked first, and only a message that settles a question stops here.
      const answer = bluebubblesAnswer(payload, bridged);
      if (answer !== undefined && sameAddress(answer.address, this.env.IMESSAGE_OWNER_ADDRESS) && this.store.meta("last_answer_guid") !== answer.guid) {
        this.store.setMeta("last_answer_guid", answer.guid);
        if (await this.answerFromImessage(answer)) return c.json({ ok: true, decision: true });
      }
      const isOwner = (address: string) => replies.enabled && sameAddress(address, this.env.IMESSAGE_OWNER_ADDRESS);
      const fromOwner = reply !== undefined && isOwner(reply.address);
      // A typed message the fixed table does not know is read by a model, but only when the owner sent it and an alert is open for it to answer.
      const free = !fromOwner && replies.model && this.env.TYPESAFE_API_KEY ? bluebubblesFreeReply(payload, bridged) : undefined;
      const freeFromOwner = free !== undefined && isOwner(free.address);
      if (!mapped && !fromOwner) return c.json({ ok: true, ignored: true });
      const source = this.store.sourceByName(BLUEBUBBLES_SOURCE);
      if (!source || source.disabled_at !== null) return c.json({ error: "unauthorized" }, 401);
      const now = new Date().toISOString();
      let budgeted = false;
      if (fromOwner) {
        if (!this.store.consumeBudget(source, now.slice(0, 10), now)) return c.json({ error: "budget" }, 429);
        await this.recoverQuiet(source.name, now);
        if (this.store.meta("last_reply_guid") === reply.guid) return c.json({ ok: true, duplicate: true });
        this.store.setMeta("last_reply_guid", reply.guid);
        // A tapback or a threaded reply names the message it landed on, so it acts on that alert alone and not on the newest one.
        const named = reply.target === undefined ? undefined : await this.alertForMessage(reply.target);
        // A tapback on a message Cresset cannot match to an alert is left alone, so a tapback on ordinary chat never acknowledges something else.
        if (reply.target !== undefined && named === undefined) return c.json({ ok: true, ignored: true, unmatched: true });
        await this.chatReply("imessage", reply.intent, named, null);
        return c.json({ ok: true, reply: reply.intent, ...(named === undefined ? {} : { alert: named.id }) });
      }
      if (freeFromOwner) {
        if (this.store.meta("last_reply_guid") === free.guid) return c.json({ ok: true, duplicate: true });
        const named = free.target === undefined ? this.store.latestOpenDelivered("imessage.send") : await this.alertForMessage(free.target);
        if (named !== undefined && named.state === "open") {
          if (!this.store.consumeBudget(source, now.slice(0, 10), now)) return c.json({ error: "budget" }, 429);
          budgeted = true;
          const read = await classifyAlertReply(this.env.TYPESAFE_API_KEY, named, free.text);
          this.store.delivery(named.id, "jev.reply", read.status, read.detail, now);
          if (read.intent !== undefined) {
            await this.recoverQuiet(source.name, now);
            this.store.setMeta("last_reply_guid", free.guid);
            await this.chatReply("imessage", read.intent, named, null);
            return c.json({ ok: true, reply: read.intent, read: "model", alert: named.id });
          }
        }
      }
      if (!mapped) return c.json({ ok: true, ignored: true });
      const input = await parseEvent(mapped, source.name, now);
      if (!budgeted && !this.store.consumeBudget(source, now.slice(0, 10), now)) return c.json({ error: "budget" }, 429);
      await this.recoverQuiet(source.name, now);
      if (this.store.activeEvent(input.source, input.fingerprint)) return c.json({ ok: true, duplicate: true });
      const event = this.store.insertEvent(input, crypto.randomUUID(), now);
      const { delivered } = await this.dispatch(event, input.interrupt, now);
      return c.json({ id: event.id, tier: event.tier, delivered, redacted: Boolean(event.redacted) }, 201);
    });

    this.app.post("/v1/admin/telegram/webhook", async (c) => {
      if (c.get("principal").kind !== "admin") return c.json({ error: "unauthorized" }, 401);
      const body = z.object({ url: z.url({ protocol: /^https$/ }).max(2048) }).strict().parse(await c.req.json());
      if (new URL(body.url).host !== new URL(c.req.url).host) return c.json({ error: "invalid" }, 400);
      const result = await setWebhook(this.env.TELEGRAM_BOT_TOKEN, this.env.TELEGRAM_WEBHOOK_SECRET, body.url);
      return c.json({ code: result.code });
    });
  }
}
