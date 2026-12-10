import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { classifyKey, cleanName, discordNameFor, Names } from "../src/names.mjs";

test("a phone number in any common spelling becomes one stored key", () => {
  assert.deepEqual(classifyKey("5550100023"), { kind: "phone", key: "+15550100023" });
  assert.deepEqual(classifyKey("(555) 010-0023"), { kind: "phone", key: "+15550100023" });
  assert.deepEqual(classifyKey("+1 555 010 0023"), { kind: "phone", key: "+15550100023" });
  assert.deepEqual(classifyKey("+44 20 7946 0958"), { kind: "phone", key: "+442079460958" });
});

test("an email is lowercased and kept as an iMessage address", () => {
  assert.deepEqual(classifyKey("Person@Example.com"), { kind: "email", key: "person@example.com" });
});

test("a Discord id, mention, or username is a Discord key", () => {
  assert.deepEqual(classifyKey("100000000000000001"), { kind: "discord", key: "100000000000000001" });
  assert.deepEqual(classifyKey("<@!100000000000000001>"), { kind: "discord", key: "100000000000000001" });
  assert.deepEqual(classifyKey("memberone"), { kind: "discord", key: "memberone" });
  assert.deepEqual(classifyKey("@memberone"), { kind: "discord", key: "memberone" });
  assert.equal(classifyKey("   "), undefined);
});

test("a short name is tidied, capped, and can ask to clear", () => {
  assert.equal(cleanName("  alice \n"), "alice");
  assert.equal(cleanName("x".repeat(60)).length, 32);
  assert.equal(cleanName("clear"), null);
  assert.equal(cleanName("-"), null);
  assert.equal(cleanName(""), undefined);
});

test("a Discord member is found by id, username, global name, or nickname", () => {
  const map = { "100000000000000001": "alice", memberone: "alice q", "the chief": "guide" };
  assert.equal(discordNameFor(map, { id: "100000000000000001", username: "other" }), "alice");
  assert.equal(discordNameFor(map, { id: "1", username: "memberone" }), "alice q");
  assert.equal(discordNameFor(map, { id: "1", username: "x", nickname: "The Chief" }), "guide");
  assert.equal(discordNameFor(map, { id: "2", username: "nobody" }), undefined);
  assert.equal(discordNameFor(undefined, { id: "2" }), undefined);
});

async function files() {
  const dir = await mkdtemp(join(tmpdir(), "names-"));
  return { dir, membersFile: join(dir, "members.json"), discordFile: join(dir, "discord-names.json") };
}

test("naming a phone replaces the older spelling of the same number in members.json", async () => {
  const { dir, membersFile, discordFile } = await files();
  try {
    await writeFile(membersFile, JSON.stringify({ "+15550100023": "Old", "person@example.com": "alice" }));
    const names = new Names({ membersFile, discordFile });
    const result = await names.set("555 010 0023", "alice");
    assert.equal(result.previous, "Old");
    assert.deepEqual(JSON.parse(await readFile(membersFile, "utf8")), { "person@example.com": "alice", "+15550100023": "alice" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a Discord name is saved, cached, found, and cleared", async () => {
  const { dir, membersFile, discordFile } = await files();
  try {
    const names = new Names({ membersFile, discordFile });
    await names.set("memberone", "alice");
    assert.equal(names.discordName({ id: "1", username: "memberone" }), "alice");
    assert.equal((await names.find("memberone")).name, "alice");
    const cleared = await names.set("memberone", null);
    assert.equal(cleared.previous, "alice");
    assert.equal(names.discordName({ id: "1", username: "memberone" }), undefined);
    assert.deepEqual(JSON.parse(await readFile(discordFile, "utf8")), {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("two writes at once both land", async () => {
  const { dir, membersFile, discordFile } = await files();
  try {
    const names = new Names({ membersFile, discordFile });
    await Promise.all([names.set("a_user", "A"), names.set("b_user", "B"), names.set("5550100100", "C")]);
    assert.deepEqual(JSON.parse(await readFile(discordFile, "utf8")), { a_user: "A", b_user: "B" });
    assert.deepEqual(JSON.parse(await readFile(membersFile, "utf8")), { "+15550100100": "C" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
