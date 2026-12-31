import type { NormalizedEvent } from "./schema";
import type { DeliveryEntry, HistoryEntry } from "./packet";
import type { OutboxRow, OwnerDigestEvent } from "./route";
import type { AgentRow } from "./agents";
import type { SourceStats } from "./noise";
import { DEFAULT_SENDER_MODE, integrationModeSchema } from "./integrations";
import type { Integration, IntegrationMode, IntegrationRow } from "./integrations";
import type { RoutingConfig } from "./routing";
import { groupKey } from "./flap";
import type { Decision, DecisionState, EventState, Investigation, InvestigationState, Proposal, ProposalState, Source, StoredEvent } from "./types";

/** One flapping group (source, component, class) while it is being collapsed into periodic summaries. */
export type FlapRow = { key: string; source: string; component: string; class: string; since: string; suppressed: number; total: number; last_event_id: string; last_title: string; last_tier: number; min_tier: number; last_event_at: string; next_summary_at: string; summaries: number; window_min: number; summary_min: number; summary_event_id: string | null };

/** A raised watch: something Cresset expects to hear from (a sender, an agent) or to work (delivery) that has gone wrong. A row exists only while the alert is open. */
export type WatchRow = { id: string; kind: "integration" | "agent" | "delivery"; state: "late"; since: string; alert_event_id: string | null; detail: string };

/** One stored file: who handed it in, what it is, and when it stops being kept. A private file (1) is never served at a public link and is read only by the email channel. */
export type FileRow = { id: string; source: string; name: string; type: string; bytes: number; created_at: string; expires_at: string; private: number };

export type ReminderRow = { event_id: string; next_at: string; sent: number; every_min: number; times: number; rung: number };

export type EventFilter = {
  source?: string;
  since?: string;
  tiers: number[];
  state?: EventState;
  limit: number;
};

export class Store {
  constructor(private readonly sql: SqlStorage) {}

  initialize(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL, budget_per_day INTEGER NOT NULL, disabled_at TEXT
      );
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, source TEXT NOT NULL REFERENCES sources(name), host TEXT NOT NULL,
        component TEXT NOT NULL, class TEXT NOT NULL, tier INTEGER NOT NULL, kind TEXT NOT NULL,
        title TEXT NOT NULL, description TEXT NOT NULL, assessment TEXT NOT NULL, owner TEXT,
        next_step TEXT, fingerprint TEXT NOT NULL, evidence_tail TEXT, first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL, count INTEGER NOT NULL, state TEXT NOT NULL, acked_at TEXT,
        telegram_message_id INTEGER, created_at TEXT NOT NULL, redacted INTEGER NOT NULL DEFAULT 0 CHECK (redacted IN (0, 1)),
        origin TEXT, reproduce TEXT, runbook TEXT, related TEXT, snoozed_until TEXT, resolved_at TEXT,
        resolution TEXT, resolved_by TEXT, last_alert_at TEXT, project TEXT, repo TEXT, body TEXT, thread_key TEXT, link TEXT, digested_at TEXT
      );
      DROP INDEX IF EXISTS events_open_fingerprint;
      CREATE INDEX IF NOT EXISTS events_tier_listing ON events(tier, created_at DESC);
      CREATE INDEX IF NOT EXISTS events_source_listing ON events(source, created_at DESC);
      CREATE INDEX IF NOT EXISTS events_last_seen ON events(last_seen);
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(id), route TEXT NOT NULL,
        status TEXT NOT NULL, detail TEXT NOT NULL, at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS deliveries_event ON deliveries(event_id);
      CREATE TABLE IF NOT EXISTS investigations (
        id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(id), state TEXT NOT NULL,
        requested_by TEXT NOT NULL, requested_at TEXT NOT NULL, agent TEXT, model TEXT,
        claimed_at TEXT, updated_at TEXT NOT NULL, summary TEXT
      );
      CREATE INDEX IF NOT EXISTS investigations_event ON investigations(event_id, requested_at DESC);
      CREATE INDEX IF NOT EXISTS investigations_state ON investigations(state, requested_at);
      CREATE TABLE IF NOT EXISTS decisions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL REFERENCES sources(name), external_ref TEXT,
        project TEXT NOT NULL, title TEXT NOT NULL, description TEXT, source_url TEXT, options TEXT NOT NULL,
        decider TEXT NOT NULL, allow_text INTEGER NOT NULL, state TEXT NOT NULL, option_id TEXT, answer_text TEXT,
        answered_by TEXT, answered_at TEXT, expires_at TEXT NOT NULL, default_option TEXT, default_at TEXT,
        escalated_at TEXT, escalation_count INTEGER NOT NULL, callback_url TEXT, callback_state TEXT NOT NULL,
        callback_attempts INTEGER NOT NULL, callback_next_at TEXT, telegram_message_id INTEGER,
        last_alert_at TEXT NOT NULL, created_at TEXT NOT NULL, redacted INTEGER NOT NULL CHECK (redacted IN (0, 1))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS decisions_external_ref ON decisions(source, external_ref) WHERE external_ref IS NOT NULL;
      CREATE INDEX IF NOT EXISTS decisions_listing ON decisions(state, created_at DESC);
      CREATE TABLE IF NOT EXISTS decision_log (
        id TEXT PRIMARY KEY, decision_id TEXT NOT NULL REFERENCES decisions(id), route TEXT NOT NULL,
        status TEXT NOT NULL, detail TEXT NOT NULL, at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY, event_id TEXT, payload TEXT NOT NULL, state TEXT NOT NULL,
        attempts INTEGER NOT NULL, next_at TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(state, next_at);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY, position INTEGER NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
        audience TEXT NOT NULL, enabled INTEGER NOT NULL, config TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS routes (
        id TEXT PRIMARY KEY, position INTEGER NOT NULL, name TEXT NOT NULL, hold INTEGER NOT NULL,
        steps TEXT NOT NULL, fallback TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rules (
        id TEXT PRIMARY KEY, position INTEGER NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL,
        match TEXT NOT NULL, route TEXT NOT NULL, options TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS routing_versions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, label TEXT NOT NULL, snapshot TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS routing_proposals (
        id TEXT PRIMARY KEY, state TEXT NOT NULL, proposed_by TEXT NOT NULL, label TEXT NOT NULL, rationale TEXT,
        changes TEXT NOT NULL, created_at TEXT NOT NULL, decided_at TEXT, decision_note TEXT, applied_version INTEGER
      );
      CREATE TABLE IF NOT EXISTS integrations (
        id TEXT PRIMARY KEY, position INTEGER NOT NULL, name TEXT NOT NULL, layer TEXT NOT NULL, mode TEXT NOT NULL,
        source TEXT, owner_chat TEXT, machine TEXT, path TEXT, note TEXT, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS integrations_source ON integrations(source, position, id);
      CREATE TABLE IF NOT EXISTS watches (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL, since TEXT NOT NULL, alert_event_id TEXT, detail TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS agents (
        machine TEXT PRIMARY KEY, os TEXT NOT NULL, version TEXT NOT NULL, toasts INTEGER NOT NULL, first_seen TEXT NOT NULL,
        connected_at TEXT, last_seen TEXT, disconnected_at TEXT
      );
      CREATE TABLE IF NOT EXISTS reminders (
        event_id TEXT PRIMARY KEY, next_at TEXT NOT NULL, sent INTEGER NOT NULL, every_min INTEGER NOT NULL, times INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS flaps (
        key TEXT PRIMARY KEY, source TEXT NOT NULL, component TEXT NOT NULL, class TEXT NOT NULL, since TEXT NOT NULL,
        suppressed INTEGER NOT NULL, total INTEGER NOT NULL, last_event_id TEXT NOT NULL, last_title TEXT NOT NULL,
        last_tier INTEGER NOT NULL, min_tier INTEGER NOT NULL, last_event_at TEXT NOT NULL, next_summary_at TEXT NOT NULL, summaries INTEGER NOT NULL DEFAULT 0,
        window_min INTEGER NOT NULL DEFAULT 60, summary_min INTEGER NOT NULL DEFAULT 60, summary_event_id TEXT
      );
      CREATE TABLE IF NOT EXISTS source_daily_usage (
        source_id TEXT NOT NULL REFERENCES sources(id), day TEXT NOT NULL,
        accepted INTEGER NOT NULL, rejected INTEGER NOT NULL,
        PRIMARY KEY (source_id, day)
      );
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL,
        bytes INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS file_chunks (
        id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE, seq INTEGER NOT NULL, data BLOB NOT NULL,
        PRIMARY KEY (id, seq)
      );
    `);
    this.addColumn("routes", "repeat", "TEXT");
    this.addColumn("routes", "escalate", "TEXT");
    this.addColumn("reminders", "rung", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("agents", "status", "TEXT");
    this.addColumn("sources", "disabled_at", "TEXT");
    this.addColumn("sources", "scope", "TEXT NOT NULL DEFAULT 'send'");
    this.addColumn("sources", "owner_only", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("events", "redacted", "INTEGER NOT NULL DEFAULT 0 CHECK (redacted IN (0, 1))");
    this.addColumn("events", "scope", "TEXT NOT NULL DEFAULT 'owner'");
    this.addColumn("events", "category", "TEXT");
    this.addColumn("decisions", "urgent", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("decisions", "escalate_min", "INTEGER");
    this.addColumn("decisions", "ladder_at", "TEXT");
    this.addColumn("decisions", "ladder_rung", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("decisions", "only_channel", "TEXT");
    this.addColumn("events", "held", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("events", "acked_via", "TEXT");
    this.addColumn("events", "flap_key", "TEXT");
    this.addColumn("source_daily_usage", "last_at", "TEXT");
    this.addColumn("files", "private", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("integrations", "expect_every_min", "INTEGER");
    this.addColumn("integrations", "grace_min", "INTEGER NOT NULL DEFAULT 15");
    this.addColumn("integrations", "watch_tier", "INTEGER NOT NULL DEFAULT 2");
    for (const column of ["origin", "reproduce", "runbook", "related", "snoozed_until", "resolved_at", "resolution", "resolved_by", "last_alert_at", "project", "repo", "body", "thread_key", "link", "digested_at", "mail"]) {
      this.addColumn("events", column, "TEXT");
    }
    this.sql.exec("UPDATE events SET last_alert_at = created_at WHERE last_alert_at IS NULL");
    this.sql.exec("CREATE INDEX IF NOT EXISTS events_active_fingerprint ON events(source, fingerprint) WHERE state IN ('open', 'investigating', 'snoozed')");
    this.sql.exec("CREATE INDEX IF NOT EXISTS events_fingerprint_history ON events(source, fingerprint, created_at DESC)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS events_flap_group ON events(source, component, class, created_at)");
  }

  private addColumn(table: string, column: string, definition: string): void {
    if (!this.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().some((existing) => existing.name === column)) {
      this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  sourceByHash(hash: string): Source | undefined {
    return this.sql.exec<Source>("SELECT * FROM sources WHERE token_hash = ? AND disabled_at IS NULL", hash).toArray()[0];
  }

  sourceByName(name: string): Source | undefined {
    return this.sql.exec<Source>("SELECT * FROM sources WHERE name = ?", name).toArray()[0];
  }

  createSource(source: Source): void {
    this.sql.exec("INSERT INTO sources (id, name, token_hash, created_at, budget_per_day, scope, owner_only) VALUES (?, ?, ?, ?, ?, ?, ?)", source.id, source.name, source.token_hash, source.created_at, source.budget_per_day, source.scope, source.owner_only);
  }

  setSourceOwnerOnly(name: string, ownerOnly: boolean): void {
    this.sql.exec("UPDATE sources SET owner_only = ? WHERE name = ?", ownerOnly ? 1 : 0, name);
  }

  /** Every source, without its token hash. */
  listSources(): Omit<Source, "token_hash">[] {
    return this.sql.exec<Omit<Source, "token_hash">>("SELECT id, name, created_at, budget_per_day, disabled_at, scope, owner_only FROM sources ORDER BY name").toArray();
  }

  disableSource(name: string, at: string): void {
    this.sql.exec("UPDATE sources SET disabled_at = ? WHERE name = ?", at, name);
  }

  /** Drops every file past its expiry, chunks first. */
  purgeFiles(now: string): void {
    this.sql.exec("DELETE FROM file_chunks WHERE id IN (SELECT id FROM files WHERE expires_at <= ?)", now);
    this.sql.exec("DELETE FROM files WHERE expires_at <= ?", now);
  }

  fileCount(source: string): number {
    return Number(this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM files WHERE source = ?", source).toArray()[0]?.n ?? 0);
  }

  saveFile(file: FileRow, chunks: ArrayBuffer[]): void {
    this.sql.exec("INSERT INTO files (id, source, name, type, bytes, created_at, expires_at, private) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", file.id, file.source, file.name, file.type, file.bytes, file.created_at, file.expires_at, file.private);
    chunks.forEach((chunk, seq) => this.sql.exec("INSERT INTO file_chunks (id, seq, data) VALUES (?, ?, ?)", file.id, seq, chunk));
  }

  /** A stored file's row without its bytes, or undefined when the id is unknown or the file has expired. */
  fileInfo(id: string, now: string): FileRow | undefined {
    return this.sql.exec<FileRow>("SELECT * FROM files WHERE id = ? AND expires_at > ?", id, now).toArray()[0];
  }

  /** A stored file and its bytes in order, or undefined when the id is unknown or the file has expired. */
  loadFile(id: string, now: string): { file: FileRow; chunks: ArrayBuffer[] } | undefined {
    const file = this.sql.exec<FileRow>("SELECT * FROM files WHERE id = ? AND expires_at > ?", id, now).toArray()[0];
    if (!file) return undefined;
    const chunks = this.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM file_chunks WHERE id = ? ORDER BY seq", id).toArray().map((row) => row.data);
    return { file, chunks };
  }

  insertProposal(proposal: Proposal): void {
    this.sql.exec("INSERT INTO routing_proposals (id, state, proposed_by, label, rationale, changes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", proposal.id, proposal.state, proposal.proposed_by, proposal.label, proposal.rationale, proposal.changes, proposal.created_at);
  }

  proposal(id: string): Proposal | undefined {
    return this.sql.exec<Proposal>("SELECT * FROM routing_proposals WHERE id = ?", id).toArray()[0];
  }

  listProposals(state: ProposalState | undefined, limit: number): Proposal[] {
    return state === undefined
      ? this.sql.exec<Proposal>("SELECT * FROM routing_proposals ORDER BY created_at DESC, rowid DESC LIMIT ?", limit).toArray()
      : this.sql.exec<Proposal>("SELECT * FROM routing_proposals WHERE state = ? ORDER BY created_at DESC, rowid DESC LIMIT ?", state, limit).toArray();
  }

  pendingProposalCount(proposedBy?: string): number {
    const rows = proposedBy === undefined
      ? this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM routing_proposals WHERE state = 'pending'").toArray()
      : this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM routing_proposals WHERE state = 'pending' AND proposed_by = ?", proposedBy).toArray();
    return rows[0]?.n ?? 0;
  }

  decideProposal(id: string, state: ProposalState, at: string, note: string | null, appliedVersion: number | null): void {
    this.sql.exec("UPDATE routing_proposals SET state = ?, decided_at = ?, decision_note = ?, applied_version = ? WHERE id = ?", state, at, note, appliedVersion, id);
    this.sql.exec("DELETE FROM routing_proposals WHERE state != 'pending' AND id NOT IN (SELECT id FROM routing_proposals WHERE state != 'pending' ORDER BY created_at DESC, rowid DESC LIMIT 200)");
  }

  /** Counts one more event against the source's daily budget and records when the source was last heard, in the same write. */
  consumeBudget(source: Source, day: string, at: string = new Date().toISOString()): boolean {
    const usage = this.sql.exec<{ accepted: number }>("SELECT accepted FROM source_daily_usage WHERE source_id = ? AND day = ?", source.id, day).toArray()[0];
    const accepted = (usage?.accepted ?? 0) < source.budget_per_day;
    this.sql.exec(`INSERT INTO source_daily_usage (source_id, day, accepted, rejected, last_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(source_id, day) DO UPDATE SET accepted = accepted + excluded.accepted, rejected = rejected + excluded.rejected, last_at = excluded.last_at`, source.id, day, accepted ? 1 : 0, accepted ? 0 : 1, at);
    return accepted;
  }

  /** One row per source for the weekly noise report: volume, how many alerts were acknowledged or ignored, how many were collapsed, and the same split for tier 3 and lower. */
  noiseStats(since: string): SourceStats[] {
    return this.sql.exec<SourceStats>(
      `SELECT source, COUNT(*) AS events, COALESCE(SUM(count), 0) AS occurrences,
        COALESCE(SUM(CASE WHEN acked_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS acked,
        COALESCE(SUM(CASE WHEN acked_at IS NULL AND tier <= 3 AND kind IN ('alert', 'triage') THEN 1 ELSE 0 END), 0) AS ignored,
        COALESCE(SUM(CASE WHEN flap_key IS NOT NULL THEN 1 ELSE 0 END), 0) AS held,
        MIN(tier) AS worst,
        COALESCE(SUM(CASE WHEN acked_at IS NOT NULL AND tier >= 3 AND kind IN ('alert', 'triage') THEN 1 ELSE 0 END), 0) AS low_acked,
        COALESCE(SUM(CASE WHEN acked_at IS NULL AND tier >= 3 AND kind IN ('alert', 'triage') THEN 1 ELSE 0 END), 0) AS low_ignored
       FROM events WHERE created_at >= ? AND source != 'cresset' GROUP BY source ORDER BY events DESC, source`, since).toArray();
  }

  /** Flap summary notices raised since a time, newest first, for the noise report's list of flapping groups. */
  flapSummaries(since: string): { fingerprint: string; title: string }[] {
    return this.sql.exec<{ fingerprint: string; title: string }>("SELECT fingerprint, title FROM events WHERE source = 'cresset' AND fingerprint LIKE 'flap:%' AND created_at >= ? ORDER BY created_at DESC", since).toArray();
  }

  /** Each registered sender that declares an expected interval, with when its source was last heard (or null if never). */
  watchedIntegrations(): { id: string; name: string; source: string; expect_every_min: number; grace_min: number; watch_tier: number; updated_at: string; heard: string | null }[] {
    return this.sql.exec<{ id: string; name: string; source: string; expect_every_min: number; grace_min: number; watch_tier: number; updated_at: string; heard: string | null }>(
      `SELECT i.id, i.name, i.source, i.expect_every_min, i.grace_min, i.watch_tier, i.updated_at,
        COALESCE((SELECT MAX(u.last_at) FROM source_daily_usage u JOIN sources s ON s.id = u.source_id WHERE s.name = i.source), (SELECT MAX(e.last_seen) FROM events e WHERE e.source = i.source)) AS heard
       FROM integrations i WHERE i.expect_every_min IS NOT NULL AND i.source IS NOT NULL ORDER BY i.id`).toArray();
  }

  watch(id: string): WatchRow | undefined {
    return this.sql.exec<WatchRow>("SELECT * FROM watches WHERE id = ?", id).toArray()[0];
  }

  watches(): WatchRow[] {
    return this.sql.exec<WatchRow>("SELECT * FROM watches ORDER BY since DESC").toArray();
  }

  saveWatch(row: WatchRow): void {
    this.sql.exec("INSERT OR REPLACE INTO watches (id, kind, state, since, alert_event_id, detail) VALUES (?, ?, ?, ?, ?, ?)", row.id, row.kind, row.state, row.since, row.alert_event_id, row.detail);
  }

  dropWatch(id: string): void {
    this.sql.exec("DELETE FROM watches WHERE id = ?", id);
  }

  /** The quiet-sender watches that are raised for the integrations that read a source. */
  raisedWatchesForSource(source: string): WatchRow[] {
    return this.sql.exec<WatchRow>("SELECT w.* FROM watches w JOIN integrations i ON w.id = 'integration:' || i.id WHERE i.source = ?", source).toArray();
  }

  /** How many different events had a failed delivery since a time, by route. Reads only the newest 400 delivery rows so it stays cheap however large the table grows. */
  failedDeliveries(since: string): { route: string; n: number }[] {
    return this.sql.exec<{ route: string; n: number }>(
      "SELECT route, COUNT(DISTINCT event_id) AS n FROM (SELECT route, event_id, status, at FROM deliveries ORDER BY rowid DESC LIMIT 400) WHERE status = 'failed' AND at >= ? GROUP BY route ORDER BY n DESC", since).toArray();
  }

  /** How many events a source sent for one component and class since a time, with the most and least severe tier among them. */
  groupWindow(source: string, component: string, klass: string, since: string): { n: number; worst: number; mildest: number } {
    // The "*" group is the whole source, whatever its component or class: the burst budget counts the alerts it sent that no group summary already holds.
    const wide = component === "*" && klass === "*";
    const row = wide
      ? this.sql.exec<{ n: number; worst: number | null; mildest: number | null }>("SELECT COUNT(*) AS n, MIN(tier) AS worst, MAX(tier) AS mildest FROM events WHERE source = ? AND created_at >= ? AND kind IN ('alert', 'triage') AND (flap_key IS NULL OR flap_key = ?)", source, since, groupKey(source, "*", "*")).toArray()[0]
      : this.sql.exec<{ n: number; worst: number | null; mildest: number | null }>("SELECT COUNT(*) AS n, MIN(tier) AS worst, MAX(tier) AS mildest FROM events WHERE source = ? AND component = ? AND class = ? AND created_at >= ? AND kind IN ('alert', 'triage')", source, component, klass, since).toArray()[0];
    return { n: row?.n ?? 0, worst: row?.worst ?? 5, mildest: row?.mildest ?? 5 };
  }

  /** True when the source already sent this fingerprint for the group since a time. */
  fingerprintSeen(source: string, fingerprint: string, since: string): boolean {
    return this.sql.exec("SELECT 1 FROM events WHERE source = ? AND fingerprint = ? AND created_at >= ? LIMIT 1", source, fingerprint, since).toArray().length > 0;
  }

  flap(key: string): FlapRow | undefined {
    return this.sql.exec<FlapRow>("SELECT * FROM flaps WHERE key = ?", key).toArray()[0];
  }

  saveFlap(row: FlapRow): void {
    this.sql.exec(`INSERT INTO flaps (key, source, component, class, since, suppressed, total, last_event_id, last_title, last_tier, min_tier, last_event_at, next_summary_at, summaries, window_min, summary_min, summary_event_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET suppressed = excluded.suppressed, total = excluded.total, last_event_id = excluded.last_event_id, last_title = excluded.last_title,
        last_tier = excluded.last_tier, min_tier = excluded.min_tier, last_event_at = excluded.last_event_at, next_summary_at = excluded.next_summary_at, summaries = excluded.summaries,
        window_min = excluded.window_min, summary_min = excluded.summary_min, summary_event_id = excluded.summary_event_id`,
    row.key, row.source, row.component, row.class, row.since, row.suppressed, row.total, row.last_event_id, row.last_title, row.last_tier, row.min_tier, row.last_event_at, row.next_summary_at, row.summaries, row.window_min, row.summary_min, row.summary_event_id);
  }

  dropFlap(key: string): void {
    this.sql.exec("DELETE FROM flaps WHERE key = ?", key);
  }

  dueFlaps(now: string, limit = 20): FlapRow[] {
    return this.sql.exec<FlapRow>("SELECT * FROM flaps WHERE next_summary_at <= ? ORDER BY next_summary_at LIMIT ?", now, limit).toArray();
  }

  flaps(): FlapRow[] {
    return this.sql.exec<FlapRow>("SELECT * FROM flaps ORDER BY since DESC").toArray();
  }

  nextFlap(): string | undefined {
    return this.sql.exec<{ next_at: string | null }>("SELECT MIN(next_summary_at) AS next_at FROM flaps").toArray()[0]?.next_at ?? undefined;
  }

  activeEvent(source: string, fingerprint: string): StoredEvent | undefined {
    return this.sql.exec<StoredEvent>("SELECT * FROM events WHERE source = ? AND fingerprint = ? AND state IN ('open', 'investigating', 'snoozed') ORDER BY created_at DESC LIMIT 1", source, fingerprint).toArray()[0];
  }

  /** Every event of a source with this fingerprint that is not resolved yet, including acknowledged ones. */
  unresolvedByFingerprint(source: string, fingerprint: string): StoredEvent[] {
    return this.sql.exec<StoredEvent>("SELECT * FROM events WHERE source = ? AND fingerprint = ? AND state != 'resolved' ORDER BY created_at", source, fingerprint).toArray();
  }

  event(id: string): StoredEvent | undefined {
    return this.sql.exec<StoredEvent>("SELECT * FROM events WHERE id = ?", id).toArray()[0];
  }

  /** The event whose Telegram message has this id, so a reaction or a reply to that message finds it. */
  eventByMessage(messageId: number): StoredEvent | undefined {
    return this.sql.exec<StoredEvent>("SELECT * FROM events WHERE telegram_message_id = ? ORDER BY created_at DESC LIMIT 1", messageId).toArray()[0];
  }

  /** The newest open event Telegram was told about, other than a digest. */
  latestOpenTelegram(): StoredEvent | undefined {
    return this.sql.exec<StoredEvent>("SELECT * FROM events WHERE state = 'open' AND kind != 'digest' AND telegram_message_id IS NOT NULL ORDER BY last_alert_at DESC, rowid DESC LIMIT 1").toArray()[0];
  }

  /** The newest open event that a delivery on this route (for example imessage.send) reached, other than a digest. */
  latestOpenDelivered(route: string): StoredEvent | undefined {
    return this.sql.exec<StoredEvent>("SELECT e.* FROM events e JOIN deliveries d ON d.event_id = e.id WHERE e.state = 'open' AND e.kind != 'digest' AND d.route = ? AND d.status = 'sent' ORDER BY d.at DESC, d.rowid DESC LIMIT 1", route).toArray()[0];
  }

  /** The events a delivery on this route reached, newest delivery first, other than digests. Used to match a tapback to the alert it landed on. */
  recentDelivered(route: string, limit: number): StoredEvent[] {
    return this.sql.exec<StoredEvent>("SELECT e.* FROM events e JOIN deliveries d ON d.event_id = e.id WHERE e.kind != 'digest' AND d.route = ? AND d.status = 'sent' GROUP BY e.id ORDER BY MAX(d.at) DESC LIMIT ?", route, limit).toArray();
  }

  insertEvent(event: NormalizedEvent, id: string, at: string, flapKey: string | null = null): StoredEvent {
    const stored: StoredEvent = {
      id, source: event.source, host: event.host, component: event.component, class: event.class,
      tier: event.tier, kind: event.kind, title: event.title, description: event.description,
      assessment: event.assessment, owner: event.owner ?? null, next_step: event.next_step ?? null,
      fingerprint: event.fingerprint, evidence_tail: event.evidence_tail ?? null,
      origin: event.origin ?? null, reproduce: event.reproduce ?? null, runbook: event.runbook ?? null,
      scope: event.scope, project: event.project ?? null, repo: event.repo ?? null, body: event.body ?? null,
      thread_key: event.thread_key ?? null, link: event.link ?? null, category: event.category ?? null, held: 0, digested_at: null,
      related: event.related === undefined ? null : JSON.stringify(event.related),
      mail: event.mail === undefined ? null : JSON.stringify(event.mail),
      first_seen: event.first_seen, last_seen: event.last_seen, count: event.count,
      state: "open", acked_at: null, acked_via: null, flap_key: flapKey, snoozed_until: null, resolved_at: null, resolution: null, resolved_by: null,
      last_alert_at: at, telegram_message_id: null, created_at: at, redacted: event.redacted,
    };
    const columns = Object.keys(stored) as (keyof StoredEvent)[];
    this.sql.exec(`INSERT INTO events (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, ...columns.map((column) => stored[column] ?? null));
    return stored;
  }

  mergeEvent(event: StoredEvent): void {
    this.sql.exec("UPDATE events SET first_seen = ?, last_seen = ?, count = ?, redacted = ? WHERE id = ?", event.first_seen, event.last_seen, event.count, event.redacted, event.id);
  }

  saveLifecycle(event: StoredEvent): void {
    this.sql.exec("UPDATE events SET state = ?, acked_at = ?, acked_via = ?, snoozed_until = ?, resolved_at = ?, resolution = ?, resolved_by = ? WHERE id = ?",
      event.state, event.acked_at, event.acked_via, event.snoozed_until, event.resolved_at, event.resolution, event.resolved_by, event.id);
  }

  setMessageId(id: string, messageId: number, alertedAt: string): void {
    this.sql.exec("UPDATE events SET telegram_message_id = ?, last_alert_at = ? WHERE id = ?", messageId, alertedAt, id);
  }

  delivery(eventId: string, route: string, status: string, detail: string, at: string): void {
    this.sql.exec("INSERT INTO deliveries (id, event_id, route, status, detail, at) VALUES (?, ?, ?, ?, ?, ?)", crypto.randomUUID(), eventId, route, status, detail, at);
  }

  history(source: string, fingerprint: string, excludeId: string, limit: number): HistoryEntry[] {
    return this.sql.exec<HistoryEntry>("SELECT id, state, tier, count, created_at, resolved_at, resolution FROM events WHERE source = ? AND fingerprint = ? AND id != ? ORDER BY created_at DESC, id DESC LIMIT ?", source, fingerprint, excludeId, limit).toArray();
  }

  recentDeliveries(eventId: string, limit: number): DeliveryEntry[] {
    return this.sql.exec<DeliveryEntry>("SELECT route, status, detail, at FROM deliveries WHERE event_id = ? ORDER BY at DESC, rowid DESC LIMIT ?", eventId, limit).toArray();
  }

  insertInvestigation(investigation: Investigation): void {
    this.sql.exec("INSERT INTO investigations (id, event_id, state, requested_by, requested_at, agent, model, claimed_at, updated_at, summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      investigation.id, investigation.event_id, investigation.state, investigation.requested_by, investigation.requested_at, investigation.agent, investigation.model, investigation.claimed_at, investigation.updated_at, investigation.summary);
  }

  saveInvestigation(investigation: Investigation): void {
    this.sql.exec("UPDATE investigations SET state = ?, agent = ?, model = ?, claimed_at = ?, updated_at = ?, summary = ? WHERE id = ?",
      investigation.state, investigation.agent, investigation.model, investigation.claimed_at, investigation.updated_at, investigation.summary, investigation.id);
  }

  investigation(id: string): Investigation | undefined {
    return this.sql.exec<Investigation>("SELECT * FROM investigations WHERE id = ?", id).toArray()[0];
  }

  investigationsFor(eventId: string): Investigation[] {
    return this.sql.exec<Investigation>("SELECT * FROM investigations WHERE event_id = ? ORDER BY requested_at DESC, id DESC", eventId).toArray();
  }

  activeInvestigation(eventId: string): Investigation | undefined {
    return this.sql.exec<Investigation>("SELECT * FROM investigations WHERE event_id = ? AND state IN ('requested', 'claimed', 'working') ORDER BY requested_at DESC LIMIT 1", eventId).toArray()[0];
  }

  latestInvestigation(eventId: string): Investigation | undefined {
    return this.sql.exec<Investigation>("SELECT * FROM investigations WHERE event_id = ? ORDER BY requested_at DESC, id DESC LIMIT 1", eventId).toArray()[0];
  }

  listInvestigations(states: InvestigationState[], limit: number): Investigation[] {
    const where = states.length ? ` WHERE state IN (${states.map(() => "?").join(", ")})` : "";
    return this.sql.exec<Investigation>(`SELECT * FROM investigations${where} ORDER BY requested_at ASC, id ASC LIMIT ?`, ...states, limit).toArray();
  }

  cancelActiveInvestigations(eventId: string, at: string): void {
    this.sql.exec("UPDATE investigations SET state = 'cancelled', updated_at = ? WHERE event_id = ? AND state IN ('requested', 'claimed', 'working')", at, eventId);
  }

  insertDecision(decision: Decision): void {
    const columns = Object.keys(decision) as (keyof Decision)[];
    this.sql.exec(`INSERT INTO decisions (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, ...columns.map((column) => decision[column] ?? null));
  }

  decision(id: string): Decision | undefined {
    return this.sql.exec<Decision>("SELECT * FROM decisions WHERE id = ?", id).toArray()[0];
  }

  decisionByRef(source: string, externalRef: string): Decision | undefined {
    return this.sql.exec<Decision>("SELECT * FROM decisions WHERE source = ? AND external_ref = ?", source, externalRef).toArray()[0];
  }

  decisionByMessage(messageId: number): Decision | undefined {
    return this.sql.exec<Decision>("SELECT * FROM decisions WHERE telegram_message_id = ? ORDER BY created_at DESC LIMIT 1", messageId).toArray()[0];
  }

  saveDecision(decision: Decision): void {
    this.sql.exec(`UPDATE decisions SET state = ?, option_id = ?, answer_text = ?, answered_by = ?, answered_at = ?, escalated_at = ?, escalation_count = ?,
      callback_state = ?, callback_attempts = ?, callback_next_at = ?, telegram_message_id = ?, last_alert_at = ?, ladder_at = ?, ladder_rung = ? WHERE id = ?`,
      decision.state, decision.option_id, decision.answer_text, decision.answered_by, decision.answered_at, decision.escalated_at, decision.escalation_count,
      decision.callback_state, decision.callback_attempts, decision.callback_next_at, decision.telegram_message_id, decision.last_alert_at, decision.ladder_at, decision.ladder_rung, decision.id);
  }

  listDecisions(state: DecisionState | undefined, source: string | undefined, limit: number): Decision[] {
    const conditions: string[] = [];
    const values: (string | number)[] = [];
    if (state !== undefined) {
      conditions.push("state = ?");
      values.push(state);
    }
    if (source !== undefined) {
      conditions.push("source = ?");
      values.push(source);
    }
    values.push(limit);
    return this.sql.exec<Decision>(`SELECT * FROM decisions${conditions.length ? ` WHERE ${conditions.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ?`, ...values).toArray();
  }

  /** How many of this source's decisions went to Telegram since the given time. */
  announcedDecisionsSince(source: string, since: string): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM decisions WHERE source = ? AND (telegram_message_id IS NOT NULL OR only_channel IS NOT NULL) AND created_at >= ?", source, since).toArray()[0]?.n ?? 0;
  }

  /** Whether this source already has an open decision with the same title and description. */
  hasOpenTwin(source: string, title: string, description: string | null): boolean {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM decisions WHERE state = 'open' AND source = ? AND title = ? AND description IS ?", source, title, description).toArray()[0]!.n > 0;
  }

  /** Open questions the iMessage step has already asked, newest first. A plain number or word from the owner answers the newest of these. */
  messagedDecisions(): Decision[] {
    return this.sql.exec<Decision>("SELECT * FROM decisions WHERE state = 'open' AND ladder_rung >= 1 ORDER BY created_at DESC LIMIT 10").toArray();
  }

  pendingDecisions(): Decision[] {
    return this.sql.exec<Decision>("SELECT * FROM decisions WHERE state = 'open' OR callback_state = 'pending'").toArray();
  }

  decisionLog(decisionId: string, route: string, status: string, detail: string, at: string): void {
    this.sql.exec("INSERT INTO decision_log (id, decision_id, route, status, detail, at) VALUES (?, ?, ?, ?, ?, ?)", crypto.randomUUID(), decisionId, route, status, detail, at);
  }

  recentDecisionLog(decisionId: string, limit: number): { route: string; status: string; detail: string; at: string }[] {
    return this.sql.exec<{ route: string; status: string; detail: string; at: string }>("SELECT route, status, detail, at FROM decision_log WHERE decision_id = ? ORDER BY at DESC, rowid DESC LIMIT ?", decisionId, limit).toArray();
  }

  enqueue(eventId: string | null, payload: unknown, at: string): void {
    this.sql.exec("INSERT INTO outbox (id, event_id, payload, state, attempts, next_at, created_at) VALUES (?, ?, ?, 'pending', 0, ?, ?)", crypto.randomUUID(), eventId, JSON.stringify(payload), at, at);
  }

  dueOutbox(now: string): OutboxRow[] {
    return this.sql.exec<OutboxRow>("SELECT * FROM outbox WHERE state = 'pending' AND next_at <= ? ORDER BY created_at, rowid", now).toArray();
  }

  addPushSub(sub: { endpoint: string; p256dh: string; auth: string }, at: string): void {
    this.sql.exec("INSERT INTO push_subs (endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth", sub.endpoint, sub.p256dh, sub.auth, at);
    this.sql.exec("DELETE FROM push_subs WHERE endpoint NOT IN (SELECT endpoint FROM push_subs ORDER BY created_at DESC, rowid DESC LIMIT 20)");
  }

  removePushSub(endpoint: string): void {
    this.sql.exec("DELETE FROM push_subs WHERE endpoint = ?", endpoint);
  }

  pushSubs(): { endpoint: string; p256dh: string; auth: string }[] {
    return this.sql.exec<{ endpoint: string; p256dh: string; auth: string }>("SELECT endpoint, p256dh, auth FROM push_subs ORDER BY created_at").toArray();
  }

  outboxCounts(): { pending: number; failed: number } {
    const rows = this.sql.exec<{ state: string; n: number }>("SELECT state, COUNT(*) AS n FROM outbox WHERE state IN ('pending', 'failed') GROUP BY state").toArray();
    return { pending: rows.find((row) => row.state === "pending")?.n ?? 0, failed: rows.find((row) => row.state === "failed")?.n ?? 0 };
  }

  openDecisionCount(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM decisions WHERE state = 'open'").toArray()[0]?.n ?? 0;
  }

  daySummary(since: string): { answered: number; acked: number; failed: number } {
    const count = (query: string): number => this.sql.exec<{ n: number }>(query, since).toArray()[0]?.n ?? 0;
    return {
      answered: count("SELECT COUNT(*) AS n FROM decisions WHERE state = 'answered' AND answered_at >= ?"),
      acked: count("SELECT COUNT(*) AS n FROM events WHERE acked_at >= ?"),
      failed: count("SELECT COUNT(*) AS n FROM deliveries WHERE status = 'failed' AND at >= ?"),
    };
  }

  oldestOpenDecision(): string | undefined {
    return this.sql.exec<{ at: string | null }>("SELECT MIN(created_at) AS at FROM decisions WHERE state = 'open'").toArray()[0]?.at ?? undefined;
  }

  nextOutbox(): string | undefined {
    return this.sql.exec<{ next_at: string }>("SELECT MIN(next_at) AS next_at FROM outbox WHERE state = 'pending'").toArray()[0]?.next_at ?? undefined;
  }

  saveOutbox(row: OutboxRow): void {
    this.sql.exec("UPDATE outbox SET state = ?, attempts = ?, next_at = ? WHERE id = ?", row.state, row.attempts, row.next_at, row.id);
  }

  /** The saved routing config, or undefined before the first one is written. */
  routingConfig(): RoutingConfig | undefined {
    const channels = this.sql.exec<{ id: string; name: string; kind: string; audience: string; enabled: number; config: string }>("SELECT * FROM channels ORDER BY position").toArray();
    if (channels.length === 0) return undefined;
    const routes = this.sql.exec<{ id: string; name: string; hold: number; steps: string; fallback: string; repeat: string | null; escalate: string | null }>("SELECT * FROM routes ORDER BY position").toArray();
    const rules = this.sql.exec<{ id: string; name: string; enabled: number; match: string; route: string; options: string }>("SELECT * FROM rules ORDER BY position").toArray();
    return {
      default_route: this.meta("default_route") ?? "log-only",
      channels: channels.map((row) => ({ id: row.id, name: row.name, kind: row.kind as RoutingConfig["channels"][number]["kind"], audience: row.kind === "discord" ? "shared" : "owner", enabled: row.enabled === 1, config: JSON.parse(row.config) as Record<string, unknown> })),
      routes: routes.map((row) => ({ id: row.id, name: row.name, hold: row.hold === 1, steps: JSON.parse(row.steps) as RoutingConfig["routes"][number]["steps"], fallback: JSON.parse(row.fallback) as RoutingConfig["routes"][number]["steps"], ...(row.repeat === null ? {} : { repeat: JSON.parse(row.repeat) as NonNullable<RoutingConfig["routes"][number]["repeat"]> }), ...(row.escalate === null ? {} : { escalate: JSON.parse(row.escalate) as NonNullable<RoutingConfig["routes"][number]["escalate"]> }) })),
      rules: rules.map((row) => ({ id: row.id, name: row.name, enabled: row.enabled === 1, match: JSON.parse(row.match) as RoutingConfig["rules"][number]["match"], route: row.route, options: JSON.parse(row.options) as RoutingConfig["rules"][number]["options"] })),
    };
  }

  /** Replaces the routing tables with a validated config. */
  replaceRouting(config: RoutingConfig): void {
    this.sql.exec("DELETE FROM rules");
    this.sql.exec("DELETE FROM routes");
    this.sql.exec("DELETE FROM channels");
    config.channels.forEach((channel, position) => this.sql.exec("INSERT INTO channels (id, position, name, kind, audience, enabled, config) VALUES (?, ?, ?, ?, ?, ?, ?)", channel.id, position, channel.name, channel.kind, channel.audience, channel.enabled ? 1 : 0, JSON.stringify(channel.config)));
    config.routes.forEach((route, position) => this.sql.exec("INSERT INTO routes (id, position, name, hold, steps, fallback, repeat, escalate) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", route.id, position, route.name, route.hold ? 1 : 0, JSON.stringify(route.steps), JSON.stringify(route.fallback), route.repeat === undefined ? null : JSON.stringify(route.repeat), route.escalate === undefined ? null : JSON.stringify(route.escalate)));
    config.rules.forEach((rule, position) => this.sql.exec("INSERT INTO rules (id, position, name, enabled, match, route, options) VALUES (?, ?, ?, ?, ?, ?, ?)", rule.id, position, rule.name, rule.enabled ? 1 : 0, JSON.stringify(rule.match), rule.route, JSON.stringify(rule.options)));
    this.setMeta("default_route", config.default_route);
  }

  /** Records a snapshot as the newest version and makes it current. Versions after the current one (an undone branch) are dropped; only the newest 50 are kept. */
  addRoutingVersion(at: string, label: string, snapshot: RoutingConfig): number {
    this.sql.exec("DELETE FROM routing_versions WHERE id > ?", Number(this.meta("routing_version") ?? 0));
    this.sql.exec("INSERT INTO routing_versions (at, label, snapshot) VALUES (?, ?, ?)", at, label, JSON.stringify(snapshot));
    const version = this.sql.exec<{ id: number }>("SELECT MAX(id) AS id FROM routing_versions").toArray()[0]?.id ?? 1;
    this.sql.exec("DELETE FROM routing_versions WHERE id <= ?", version - 50);
    this.setMeta("routing_version", String(version));
    return version;
  }

  currentRoutingVersion(): number | undefined {
    const value = this.meta("routing_version");
    return value === undefined ? undefined : Number(value);
  }

  setCurrentRoutingVersion(id: number): void {
    this.setMeta("routing_version", String(id));
  }

  /** The nearest saved version before or after another one. */
  neighborRoutingVersion(id: number, direction: "before" | "after"): number | undefined {
    const query = direction === "before" ? "SELECT MAX(id) AS id FROM routing_versions WHERE id < ?" : "SELECT MIN(id) AS id FROM routing_versions WHERE id > ?";
    return this.sql.exec<{ id: number | null }>(query, id).toArray()[0]?.id ?? undefined;
  }

  routingVersions(limit: number): { id: number; at: string; label: string }[] {
    return this.sql.exec<{ id: number; at: string; label: string }>("SELECT id, at, label FROM routing_versions ORDER BY id DESC LIMIT ?", limit).toArray();
  }

  routingVersion(id: number): RoutingConfig | undefined {
    const row = this.sql.exec<{ snapshot: string }>("SELECT snapshot FROM routing_versions WHERE id = ?", id).toArray()[0];
    return row === undefined ? undefined : (JSON.parse(row.snapshot) as RoutingConfig);
  }

  /** Records a connection or a full heartbeat from a local agent. Connecting clears the disconnect time. A status of undefined keeps the saved one. */
  agentSeen(machine: string, now: string, info: { os?: string | undefined; version?: string | undefined; toasts?: boolean | undefined; status?: string | undefined }, connected: boolean): void {
    const row = this.sql.exec<AgentRow>("SELECT * FROM agents WHERE machine = ?", machine).toArray()[0];
    const toasts = info.toasts === undefined ? row?.toasts ?? 1 : Number(info.toasts);
    if (row === undefined) {
      this.sql.exec("INSERT INTO agents (machine, os, version, toasts, first_seen, connected_at, last_seen, disconnected_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)", machine, info.os ?? "", info.version ?? "", toasts, now, connected ? now : null, now, info.status ?? null);
      return;
    }
    this.sql.exec("UPDATE agents SET os = ?, version = ?, toasts = ?, last_seen = ?, connected_at = ?, disconnected_at = ?, status = ? WHERE machine = ?", info.os || row.os, info.version || row.version, toasts, now, connected ? now : row.connected_at, connected ? null : row.disconnected_at, info.status ?? row.status, machine);
  }

  agentStatusText(machine: string): string | null {
    return this.sql.exec<{ status: string | null }>("SELECT status FROM agents WHERE machine = ?", machine).toArray()[0]?.status ?? null;
  }

  agentGone(machine: string, now: string): void {
    this.sql.exec("UPDATE agents SET disconnected_at = ? WHERE machine = ?", now, machine);
  }

  agents(): AgentRow[] {
    return this.sql.exec<AgentRow>("SELECT * FROM agents ORDER BY machine").toArray();
  }

  /** Starts, or restarts, the unacknowledged-event reminders for an event. */
  setReminder(eventId: string, nextAt: string, everyMin: number, times: number): void {
    this.sql.exec("INSERT INTO reminders (event_id, next_at, sent, every_min, times, rung) VALUES (?, ?, 0, ?, ?, 0) ON CONFLICT(event_id) DO UPDATE SET next_at = excluded.next_at, sent = 0, every_min = excluded.every_min, times = excluded.times, rung = 0", eventId, nextAt, everyMin, times);
  }

  dueReminders(now: string, limit = 100): ReminderRow[] {
    return this.sql.exec<ReminderRow>("SELECT * FROM reminders WHERE next_at <= ? ORDER BY next_at LIMIT ?", now, limit).toArray();
  }

  reminder(eventId: string): ReminderRow | undefined {
    return this.sql.exec<ReminderRow>("SELECT * FROM reminders WHERE event_id = ?", eventId).toArray()[0];
  }

  /** Moves a reminder on: how many repeats and ladder rungs have gone out, and when the next one is due. */
  advanceReminder(eventId: string, sent: number, nextAt: string, rung = 0): void {
    this.sql.exec("UPDATE reminders SET sent = ?, next_at = ?, rung = ? WHERE event_id = ?", sent, nextAt, rung, eventId);
  }

  /** Pushes a reminder's due time out without counting a send, for a reminder held back by quiet hours. */
  deferReminder(eventId: string, nextAt: string): void {
    this.sql.exec("UPDATE reminders SET next_at = ? WHERE event_id = ?", nextAt, eventId);
  }

  dropReminder(eventId: string): void {
    this.sql.exec("DELETE FROM reminders WHERE event_id = ?", eventId);
  }

  nextReminder(): string | undefined {
    return this.sql.exec<{ next_at: string | null }>("SELECT MIN(next_at) AS next_at FROM reminders").toArray()[0]?.next_at ?? undefined;
  }

  meta(key: string): string | undefined {
    return this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value;
  }

  setMeta(key: string, value: string): void {
    this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  /** Events waiting for the weekly digest: digest-kind events and events a route held. Owner-scope events never join, since the digest is posted to a shared channel. */
  undigestedEvents(): StoredEvent[] {
    return this.sql.exec<StoredEvent>("SELECT * FROM events WHERE (kind = 'digest' OR held = 1) AND scope != 'owner' AND digested_at IS NULL ORDER BY created_at, id").toArray();
  }

  ownerDigestEvents(since: string, minTier: number): OwnerDigestEvent[] {
    return this.sql.exec<OwnerDigestEvent>(
      `SELECT e.id, e.source, e.title, e.tier, e.count FROM events e
       WHERE e.scope = 'owner' AND e.kind != 'digest' AND e.tier >= ? AND e.created_at >= ?
         AND e.state NOT IN ('acked', 'resolved') AND e.digested_at IS NULL AND e.telegram_message_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.event_id = e.id AND d.status = 'sent'
           AND d.route IN ('telegram.send', 'telegram.edit', 'telegram.status', 'push.send', 'imessage.send', 'email.send', 'toast.send', 'discord.dm', 'teams.send'))
       ORDER BY e.source, e.title, e.id`, minTier, since).toArray();
  }

  ownerDigestPending(): boolean {
    return this.sql.exec("SELECT 1 FROM outbox WHERE state = 'pending' AND json_type(payload, '$.owner_digest_ids') = 'array' LIMIT 1").toArray().length > 0;
  }

  hold(id: string): void {
    this.sql.exec("UPDATE events SET held = 1 WHERE id = ?", id);
  }

  markDigested(ids: string[], at: string): void {
    this.sql.exec("UPDATE events SET digested_at = ? WHERE id IN (SELECT value FROM json_each(?))", at, JSON.stringify(ids));
  }

  listEvents(filter: EventFilter): StoredEvent[] {
    const conditions: string[] = [];
    const values: (string | number)[] = [];
    if (filter.source !== undefined) {
      conditions.push("source = ?");
      values.push(filter.source);
    }
    if (filter.since !== undefined) {
      conditions.push("last_seen >= ?");
      values.push(filter.since);
    }
    if (filter.state !== undefined) {
      conditions.push("state = ?");
      values.push(filter.state);
    }
    if (filter.tiers.length) {
      conditions.push(`tier IN (${filter.tiers.map(() => "?").join(", ")})`);
      values.push(...filter.tiers);
    }
    values.push(filter.limit);
    return this.sql.exec<StoredEvent>(`SELECT * FROM events${conditions.length ? ` WHERE ${conditions.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ?`, ...values).toArray();
  }

  integrationRows(): IntegrationRow[] {
    return this.sql.exec<IntegrationRow>("SELECT * FROM integrations ORDER BY position, id").toArray();
  }

  integration(id: string): IntegrationRow | undefined {
    return this.sql.exec<IntegrationRow>("SELECT * FROM integrations WHERE id = ?", id).toArray()[0];
  }

  defaultSenderMode(): IntegrationMode {
    return integrationModeSchema.safeParse(this.meta("default_sender_mode")).data ?? DEFAULT_SENDER_MODE;
  }

  senderIntegration(sender: string): Pick<IntegrationRow, "id" | "mode" | "updated_at"> | undefined {
    return this.sql.exec<Pick<IntegrationRow, "id" | "mode" | "updated_at">>("SELECT id, mode, updated_at FROM integrations WHERE id = ?", sender).toArray()[0] ??
      this.sql.exec<Pick<IntegrationRow, "id" | "mode" | "updated_at">>("SELECT id, mode, updated_at FROM integrations WHERE source = ? ORDER BY position, id LIMIT 1", sender).toArray()[0];
  }

  /** Inserts or replaces each row by id, keeping the position of a row that already exists. Returns how many were new. */
  upsertIntegrations(rows: Integration[], now: string): number {
    let created = 0;
    let next = (this.sql.exec<{ top: number | null }>("SELECT MAX(position) AS top FROM integrations").toArray()[0]?.top ?? -1) + 1;
    for (const row of rows) {
      const existing = this.integration(row.id);
      const position = existing?.position ?? next++;
      if (existing === undefined) created++;
      this.sql.exec("INSERT OR REPLACE INTO integrations (id, position, name, layer, mode, source, owner_chat, machine, path, note, updated_at, expect_every_min, grace_min, watch_tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", row.id, position, row.name, row.layer, row.mode, row.source, row.owner_chat, row.machine, row.path, row.note, now, row.expect_every_min, row.grace_min, row.watch_tier);
    }
    return created;
  }

  deleteIntegration(id: string): boolean {
    const found = this.integration(id) !== undefined;
    if (found) this.sql.exec("DELETE FROM integrations WHERE id = ?", id);
    return found;
  }

  /** The newest event time and the number of event rows seen in the last seven days, per source. */
  sourceActivity(since: string): Record<string, { last_event_at: string | null; events_7d: number }> {
    const rows = this.sql.exec<{ source: string; last: string | null; recent: number }>("SELECT source, MAX(last_seen) AS last, SUM(CASE WHEN last_seen >= ? THEN 1 ELSE 0 END) AS recent FROM events GROUP BY source", since).toArray();
    return Object.fromEntries(rows.map((row) => [row.source, { last_event_at: row.last, events_7d: Number(row.recent ?? 0) }]));
  }

  unregisteredSourceActivity(weekAgo: string, monthAgo: string, internalSource: string): { source: string; events_7d: number; last_event_at: string }[] {
    return this.sql.exec<{ source: string; events_7d: number; last_event_at: string }>(
      `SELECT source, SUM(CASE WHEN last_seen >= ? THEN 1 ELSE 0 END) AS events_7d, MAX(last_seen) AS last_event_at
       FROM events WHERE last_seen >= ? AND source != ?
         AND source NOT IN (SELECT id FROM integrations UNION ALL SELECT source FROM integrations WHERE source IS NOT NULL)
       GROUP BY source ORDER BY events_7d DESC, source LIMIT 100`, weekAgo, monthAgo, internalSource).toArray();
  }
}
