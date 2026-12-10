import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DiscordSync, ImessageSync } from "../src/sync.mjs";
import { findWebhook, Queue, Reporter, State } from "../src/support.mjs";

test("webhook startup reuses the owned webhook and reads a custom avatar only for creation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-avatar-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const avatar = join(dir, "avatar.png");
  const calls = [];
  const owned = { owner: { id: "bot" }, name: "Existing" };
  const channel = {
    fetchWebhooks: async () => new Map([["other", { name: "Existing", owner: { id: "another" } }], ["owned", owned]]),
    createWebhook: async (request) => calls.push(request),
  };
  assert.equal(await findWebhook(channel, "bot", "Existing", avatar), owned);
  assert.equal(calls.length, 0);
  await findWebhook(channel, "bot", "New");
  assert.equal(calls[0].avatar, undefined);
  await writeFile(avatar, "test image");
  await findWebhook(channel, "bot", "New", avatar);
  assert.equal(calls[1].avatar.toString(), "test image");
});

test("outage reporting is opt-in and preserves the configured fingerprint and host", async () => {
  const sent = [];
  const fetcher = async (url, options) => {
    sent.push([url.pathname, JSON.parse(options.body)]);
    return new Response(null, { status: 201 });
  };
  await new Reporter({ fetcher }).problem("down", "Down", "Test outage");
  await new Reporter({ url: "https://relay.example.com", fetcher }).problem("down", "Down", "Test outage");
  assert.equal(sent.length, 0);
  await new Reporter({ url: "https://relay.example.com", token: "test-token", host: "legacy-host", component: "legacy-bridge", fetcher }).problem("down", "Down", "Test outage");
  assert.deepEqual(sent, [["/v1/events", { class: "down", title: "Down", description: "Test outage", severity: "warning", fingerprint: "legacy-bridge:down", host: "legacy-host", component: "legacy-bridge" }]]);
});

const memoryState = (data = {}) => ({ data, saves: 0, async save() { this.saves += 1; } });
const quickQueue = (extra = {}) => new Queue({ waits: [0], sleep: () => new Promise((resolve) => setTimeout(resolve, 2)), ...extra });

function discordHarness({ state = memoryState({ lastDiscordId: "100" }), failFor = () => false } = {}) {
  const sent = [];
  const sync = new DiscordSync({
    state,
    queue: quickQueue(),
    accept: (message) => message.person !== false,
    pageSize: 2,
    send: { prepare: async (message) => async () => { if (failFor(message)) throw new Error("iMessage down"); sent.push(message.id); } },
  });
  return { sync, sent, state };
}

test("a Discord outage is caught up in full, in order, in pages", async () => {
  const { sync, sent, state } = discordHarness();
  const missed = ["105", "101", "104", "102", "103"].map((id) => ({ id }));
  const calls = [];
  await sync.catchUp(async (after, limit) => {
    calls.push(after);
    return missed.filter((m) => BigInt(m.id) > BigInt(after)).sort((a, b) => Number(BigInt(a.id) - BigInt(b.id))).slice(0, limit);
  });
  await sync.queue.tail;
  assert.deepEqual(sent, ["101", "102", "103", "104", "105"]);
  assert.deepEqual(calls, ["100", "102", "104"]);
  assert.equal(state.data.lastDiscordId, "105");
});

test("a message already sent, or queued, crosses once", async () => {
  const { sync, sent } = discordHarness();
  sync.forward({ id: "101" });
  sync.forward({ id: "101" });
  await sync.queue.tail;
  sync.forward({ id: "101" });
  await sync.queue.tail;
  assert.deepEqual(sent, ["101"]);
});

test("the saved position moves only after the group has the message", async () => {
  let down = true;
  const { sync, sent, state } = discordHarness({ failFor: () => down });
  sync.forward({ id: "101" });
  sync.forward({ id: "102" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(state.data.lastDiscordId, "100");
  assert.deepEqual(sent, []);
  down = false;
  await sync.queue.tail;
  assert.deepEqual(sent, ["101", "102"]);
  assert.equal(state.data.lastDiscordId, "102");
});

test("a restart re-fetches whatever was queued but never sent", async () => {
  let down = true;
  const first = discordHarness({ state: memoryState({ lastDiscordId: "100" }), failFor: () => down });
  first.sync.forward({ id: "101" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const saved = structuredClone({ lastDiscordId: first.state.data.lastDiscordId });
  down = false;
  await first.sync.queue.tail;
  const second = discordHarness({ state: memoryState(saved) });
  await second.sync.catchUp(async () => [{ id: "101" }]);
  await second.sync.queue.tail;
  assert.deepEqual(second.sent, ["101"]);
});

test("people messages only", async () => {
  const { sync, sent } = discordHarness();
  sync.forward({ id: "101", person: false });
  sync.forward({ id: "102" });
  await sync.queue.tail;
  assert.deepEqual(sent, ["102"]);
});

function imessageHarness({ messages, failPost = () => false, state = memoryState({ lastImessageMs: 1000 }), pageSize = 2 } = {}) {
  const posted = [];
  const bb = { async messagesAfter(_chat, after, limit) { return messages.filter((m) => m.dateCreated >= after).sort((a, b) => a.dateCreated - b.dateCreated).slice(0, limit); } };
  const sync = new ImessageSync({ state, queue: quickQueue(), bb, chatGuid: "chat", members: async () => ({}), pageSize, post: async (message) => { if (failPost(message)) throw new Error("Discord down"); posted.push(message.guid); } });
  return { sync, posted, state };
}

const text = (guid, dateCreated, extra = {}) => ({ guid, dateCreated, isFromMe: false, text: guid, ...extra });

test("an iMessage outage is caught up in full, tapbacks included, skipping the bridge's own sends and unknown record types", async () => {
  const { sync, posted, state } = imessageHarness({
    messages: [text("a", 1100), text("b", 1200, { isFromMe: true }), text("c", 1300), text("d", 1400, { associatedMessageType: "love" }), text("e", 1500), text("g", 1550, { associatedMessageType: "sticker" }), text("f", 1600)],
  });
  await sync.poll();
  await sync.queue.tail;
  assert.deepEqual(posted, ["a", "c", "d", "e", "f"]);
  assert.equal(state.data.lastImessageMs, 1600);
});

test("a Discord outage holds iMessages and delivers them in order afterward, once", async () => {
  let down = true;
  const { sync, posted, state } = imessageHarness({ messages: [text("a", 1100), text("b", 1200)], failPost: () => down });
  await sync.poll();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await sync.poll();
  assert.equal(state.data.lastImessageMs, 1000);
  down = false;
  await sync.queue.tail;
  await sync.poll();
  await sync.queue.tail;
  assert.deepEqual(posted, ["a", "b"]);
  assert.equal(state.data.lastImessageMs, 1200);
});

test("a message sharing the saved timestamp is not posted twice", async () => {
  const { sync, posted } = imessageHarness({ messages: [text("a", 1100)] });
  await sync.poll();
  await sync.queue.tail;
  await sync.poll();
  await sync.queue.tail;
  assert.deepEqual(posted, ["a"]);
});

test("the state file survives a round trip", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "bridge-"));
  try {
    const one = new State(join(dir, "state.json"));
    one.data = { lastDiscordId: "7", lastImessageMs: 9 };
    await one.save();
    const two = new State(join(dir, "state.json"));
    assert.deepEqual(await two.load(), { lastDiscordId: "7", lastImessageMs: 9 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("recheck queues each unrelayed edit once, behind the poll, and skips what needs nothing", async () => {
  const state = memoryState({ lastImessageMs: 1000 });
  const page = [{ guid: "a", dateCreated: 1100, dateEdited: 1200 }, { guid: "b", dateCreated: 1110 }];
  const applied = [];
  const changes = { needs: (message) => Boolean(message.dateEdited) && !applied.includes(message.guid), apply: async (message) => { applied.push(message.guid); } };
  const bb = { messagesAfter: async () => page };
  const sync = new ImessageSync({ state, queue: quickQueue(), bb, chatGuid: "chat", members: async () => ({}), post: async () => {}, changes });
  await sync.recheck();
  await sync.recheck();
  await sync.queue.tail;
  assert.deepEqual(applied, ["a"]);
  await sync.recheck();
  await sync.queue.tail;
  assert.deepEqual(applied, ["a"]);
});

test("recheck does nothing without a changes handler", async () => {
  const sync = new ImessageSync({ state: memoryState(), queue: quickQueue(), bb: { messagesAfter: async () => assert.fail("should not fetch") }, chatGuid: "chat", members: async () => ({}), post: async () => {} });
  await sync.recheck();
});
