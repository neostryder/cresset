import assert from "node:assert/strict";
import test from "node:test";
import { SocketHealth } from "../src/socketwatch.mjs";

test("startup wait is not counted as a drop gap", () => {
  const health = new SocketHealth({ now: 0 });
  health.connected(2000);
  assert.equal(health.drops, 0);
  assert.equal(health.longestGapMs, 0);
});

test("a drop and reconnect records the gap", () => {
  const health = new SocketHealth({ now: 0 });
  health.connected(1000);
  health.dropped("ping timeout", 61_000);
  health.connected(62_500);
  assert.equal(health.drops, 1);
  assert.equal(health.longestGapMs, 1500);
  assert.equal(health.summary(100_000).lastReason, "ping timeout");
});

test("a repeated drop report during one outage counts once", () => {
  const health = new SocketHealth({ now: 0 });
  health.connected(0);
  health.dropped("transport close", 1000);
  health.dropped("transport error", 2000);
  assert.equal(health.drops, 1);
});

test("stale only after the limit and only while down", () => {
  const health = new SocketHealth({ now: 0, staleMs: 45_000 });
  health.connected(0);
  assert.equal(health.stale(100_000), false);
  health.dropped("x", 10_000);
  assert.equal(health.stale(50_000), false);
  assert.equal(health.stale(60_000), true);
  health.rebuilt(60_000);
  assert.equal(health.stale(61_000), false);
});

test("summary reports the share of time up and resets", () => {
  const health = new SocketHealth({ now: 0 });
  health.connected(0);
  health.dropped("x", 90_000);
  health.connected(100_000);
  const summary = health.summary(100_000);
  assert.equal(summary.downSeconds, 10);
  assert.equal(summary.upPercent, 90);
  health.reset(100_000);
  assert.equal(health.summary(200_000).drops, 0);
});
