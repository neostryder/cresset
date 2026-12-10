/** What one raised alert costs the alarm in subrequests: the send, a fallback, a status note, and one push. */
export const WATCH_COST = 4;
/** Failed deliveries are counted over this window, and the alert closes once none has failed for the shorter one. */
export const DELIVERY_WINDOW_MIN = 30;
export const DELIVERY_RECOVER_MIN = 10;
/** While an agent or delivery alert is open, the alarm looks again this often so its recovery is noticed. */
export const WATCH_RECHECK_MIN = 10;

/** The moment a sender counts as quiet: the last time it was heard (or, if never, when it was registered) plus its interval and grace. */
export function quietDeadline(heard: string | null, registered: string, expectEveryMin: number, graceMin: number): number {
  return Date.parse(heard ?? registered) + (expectEveryMin + graceMin) * 60_000;
}

/** "45 minutes", "3 hours", or "2 days": how long ago something was, in words. */
export function agoWords(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 120) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hours`;
  return `${Math.round(hours / 24)} days`;
}

export function quietTitle(name: string): string {
  return `${name} has stopped reporting`.slice(0, 120);
}

export function quietDescription(name: string, expectEveryMin: number, graceMin: number, heard: string | null, nowMs: number): string {
  const schedule = `It should report every ${agoWords(expectEveryMin * 60_000)}, with ${agoWords(graceMin * 60_000)} of grace.`;
  if (heard === null) return `Cresset has not heard from ${name} since it was registered. ${schedule} This alert closes on its own when ${name} reports for the first time.`.slice(0, 1000);
  return `Cresset last heard from ${name} ${agoWords(nowMs - Date.parse(heard))} ago, at ${heard}. ${schedule} This alert closes on its own when ${name} reports again.`.slice(0, 1000);
}

export function backTitle(name: string): string {
  return `${name} is reporting again`.slice(0, 120);
}

export function agentDescription(machine: string, seen: string, nowMs: number): string {
  return `The desktop agent on ${machine} has sent no heartbeat for ${agoWords(nowMs - Date.parse(seen))}. It was last seen at ${seen}. Toasts, mark-read, and the console's agent controls for ${machine} are off until the agent reconnects. This alert closes on its own when it does.`.slice(0, 1000);
}

export function deliveryDescription(failures: { route: string; n: number }[], windowMin: number): string {
  const list = failures.map((row) => `${row.route} (${row.n})`).join(", ");
  return `Sends failed for several different events in the last ${windowMin} minutes: ${list}. Every event is still stored and listed in the console. This alert closes on its own after ${DELIVERY_RECOVER_MIN} minutes with no failed sends.`.slice(0, 1000);
}

export function canaryTitle(channel: string): string {
  return `Daily test through ${channel} failed`.slice(0, 120);
}

export function canaryDescription(channel: string, detail: string): string {
  return `Today's low-tier test message through ${channel} did not arrive (${detail}). Until this is fixed, alerts routed through ${channel} might not reach you. This alert closes on its own when the next daily test passes, or when the channel's Test button succeeds and the next daily test runs.`.slice(0, 1000);
}
