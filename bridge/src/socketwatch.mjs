/**
 * Bookkeeping for the BlueBubbles typing socket. The server closes it about once a minute (a ping the server's own transport stops answering, not anything in the
 * network path), so a drop is routine. What matters is how long each gap lasts: a gap of a second misses nothing, a gap of a minute misses typing. This keeps a count of
 * drops, the total and longest time down, and tells the caller when a socket that should have reconnected by itself has been down too long and must be rebuilt.
 */
export class SocketHealth {
  constructor({ now = Date.now(), staleMs = 45_000 } = {}) {
    this.staleMs = staleMs;
    this.since = now;
    this.connects = 0;
    this.drops = 0;
    this.downMs = 0;
    this.longestGapMs = 0;
    this.downAt = now;
    this.lastReason = "";
  }

  connected(now = Date.now()) {
    if (this.downAt !== undefined) {
      const gap = now - this.downAt;
      this.downMs += gap;
      // The wait before the very first connect is startup, not a drop.
      if (this.connects > 0) this.longestGapMs = Math.max(this.longestGapMs, gap);
      this.downAt = undefined;
    }
    this.connects += 1;
  }

  dropped(reason, now = Date.now()) {
    if (this.downAt !== undefined) return;
    this.drops += 1;
    this.downAt = now;
    this.lastReason = String(reason ?? "");
  }

  /** True when the socket has been down longer than socket.io's own reconnection should ever take, so the caller opens a fresh one. */
  stale(now = Date.now()) {
    return this.downAt !== undefined && now - this.downAt > this.staleMs;
  }

  /** Restarts the down clock after the caller rebuilt the socket, so one outage is not rebuilt every tick. */
  rebuilt(now = Date.now()) {
    if (this.downAt !== undefined) this.downAt = now;
  }

  summary(now = Date.now()) {
    const down = this.downMs + (this.downAt === undefined ? 0 : now - this.downAt);
    const total = Math.max(1, now - this.since);
    return { drops: this.drops, connects: this.connects, downSeconds: Math.round(down / 1000), longestGapSeconds: Math.round(this.longestGapMs / 1000), upPercent: Math.round((1000 * (total - down)) / total) / 10, lastReason: this.lastReason };
  }

  /** Starts a fresh reporting period, keeping the connection state. */
  reset(now = Date.now()) {
    this.since = now;
    this.drops = 0;
    this.connects = 0;
    this.downMs = 0;
    this.longestGapMs = 0;
    if (this.downAt !== undefined) this.downAt = now;
  }
}
