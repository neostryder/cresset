// The both-mode diff report: compares what each sender delivered the old way with what Cresset received.
// Pure functions only, so the tests can drive them with fixtures.

const UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000 };

export class DiffUsageError extends Error {}

/** Turns "24h", "7d", "90m", or an ISO time into a start time. */
export function parseSince(value, now = new Date()) {
  const text = value ?? "24h";
  const match = /^(\d+)([mhd])$/.exec(text);
  if (match) return new Date(now.getTime() - Number(match[1]) * UNITS[match[2]]);
  const at = new Date(text);
  if (Number.isNaN(at.getTime())) throw new DiffUsageError("--since must look like 24h, 7d, 90m, or an ISO time");
  return at;
}

/** Reads one JSON line per both-mode delivery. A line that does not parse is skipped, never fatal. */
export function parseCompareLog(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (record && typeof record === "object" && record.sender && record.ts) out.push(record);
    } catch {
      // a torn line is ignored
    }
  }
  return out;
}

/**
 * Compares each both-mode delivery with what Cresset stored. records come from the kit's compare logs;
 * eventsBySender maps a sender to the events Cresset holds for it: the listing for each Cresset source it posts under
 * (the host-specific source, such as claude-alpha-hooks for the claude-hooks sender) plus every event a record's id names.
 * A repeat that Cresset merged into an existing event shares that event's id, so it matches like any other delivery.
 * excludeTitles drops records and events whose title contains a marker (smoke tests); onlySenders limits the report.
 * A notice is "missing" when Cresset should have it and does not, "direct_failed" when only Cresset got it,
 * "lost" when neither did, and "extra" when Cresset holds an event that no delivery record explains.
 */
export function diffReport({ records, eventsBySender, since, now = new Date(), graceMinutes = 30, excludeTitles = [], onlySenders = [] }) {
  const excluded = (title) => excludeTitles.some((marker) => String(title ?? "").toLowerCase().includes(marker.toLowerCase()));
  const wanted = (sender) => onlySenders.length === 0 || onlySenders.includes(sender);
  const inWindow = records.filter((record) => record.kind !== "ask" && new Date(record.ts) >= since && wanted(record.sender) && !excluded(record.title));
  const senders = [...new Set([...inWindow.map((record) => record.sender), ...Object.keys(eventsBySender).filter(wanted)])].sort();
  const report = [];
  for (const sender of senders) {
    const mine = inWindow.filter((record) => record.sender === sender);
    const events = (eventsBySender[sender] ?? []).filter((event) => !excluded(event.title));
    const byId = new Map(events.map((event) => [event.id, event]));
    const referenced = new Set();
    const row = { sender, records: mine.length, matched: 0, recovered: 0, pending: 0, missing: [], direct_failed: [], lost: [], extra: [] };
    for (const record of mine) {
      // A sender with no old path configured has nothing to compare against, so its direct side cannot fail.
      const directOk = Boolean(record.direct?.ok) || record.direct?.configured === false;
      const cresset = record.cresset ?? {};
      const brief = { ts: record.ts, title: record.title };
      if (cresset.ok) {
        referenced.add(cresset.id);
        if (cresset.id !== undefined && !byId.has(cresset.id)) {
          row.missing.push({ ...brief, reason: "Cresset acknowledged it but holds no event with that id" });
        } else if (!directOk) {
          row.direct_failed.push({ ...brief, reason: "the old path failed and only Cresset delivered it" });
        } else {
          row.matched++;
        }
        continue;
      }
      const later = events.find((event) => event.title === record.title && new Date(event.last_seen) >= new Date(record.ts));
      if (later !== undefined) {
        referenced.add(later.id);
        row.recovered++;
      } else if (!directOk) {
        row.lost.push({ ...brief, reason: "neither path delivered it" });
      } else if (record.spooled && now.getTime() - new Date(record.ts).getTime() < graceMinutes * 60_000) {
        row.pending++;
      } else {
        row.missing.push({ ...brief, reason: record.spooled ? "still in the retry spool past the grace period" : "Cresset never received it" });
      }
    }
    for (const event of events) {
      if (!referenced.has(event.id)) row.extra.push({ ts: event.last_seen, title: event.title, id: event.id, reason: "Cresset holds an event with no delivery record" });
    }
    report.push(row);
  }
  const flagged = report.reduce((n, row) => n + row.missing.length + row.direct_failed.length + row.lost.length + row.extra.length, 0);
  return { since: since.toISOString(), until: now.toISOString(), senders: report, flagged, clean: flagged === 0 };
}

export function formatDiff(result) {
  const lines = [`Both-mode comparison from ${result.since} to ${result.until}`];
  if (result.senders.length === 0) lines.push("No both-mode deliveries or Cresset events in this window.");
  for (const row of result.senders) {
    lines.push(`${row.sender}: ${row.records} sent, ${row.matched} matched, ${row.recovered} recovered through the spool, ${row.pending} pending, ${row.missing.length} missing, ${row.direct_failed.length} only in Cresset, ${row.lost.length} lost, ${row.extra.length} extra`);
    for (const group of ["missing", "direct_failed", "lost", "extra"]) for (const item of row[group]) lines.push(`  ${group}: ${item.ts} ${item.title} (${item.reason})`);
  }
  lines.push(result.clean ? "Clean: every direct delivery has its Cresset event and nothing is extra." : `${result.flagged} item${result.flagged === 1 ? "" : "s"} flagged.`);
  return lines.join("\n");
}
