import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { memberName } from "../src/format.mjs";
import { Identity } from "../src/identity.mjs";
import { Names } from "../src/names.mjs";
import { People } from "../src/people.mjs";

const USER = "111111111111111111";
const OTHER = "222222222222222222";
const ADDRESS = "+15555550100";

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "bridge-identity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const names = new Names({ membersFile: join(dir, "members.json"), discordFile: join(dir, "discord-names.json"), linksFile: join(dir, "links.json") });
  let now = 1_000_000;
  const identity = new Identity(names, { now: () => now });
  const replies = [];
  const link = (options = {}) => identity.link({ actor: USER, member: USER, username: "member", manage: false, phone: ADDRESS, shown: "Member", name: null, reply: async (text) => replies.push(text), ...options });
  const name = (who, wanted, manage = false) => identity.name({ actor: USER, username: "member", manage, who, wanted });
  const confirm = (prompt, options = {}) => identity.confirm({ text: /`([^`]+)`/.exec(prompt)[1], guid: "message-id", dateCreated: now, handle: { address: ADDRESS }, ...options });
  return { names, link, name, confirm, replies, advance: (ms) => { now += ms; } };
}

test("moderators can link, rename, and unlink other participants", async (t) => {
  const { names, link, name } = await setup(t);
  assert.match(await link({ member: OTHER }), /Manage Channels/);
  assert.match(await link({ member: OTHER, phone: "clear" }), /Manage Channels/);
  assert.match(await name(OTHER, "Changed"), /Manage Channels/);
  assert.match(await name(ADDRESS, "clear"), /Manage Channels/);
  await link({ member: OTHER, manage: true });
  assert.deepEqual((await names.snapshot()).links, { [OTHER]: ADDRESS });
  assert.match(await name(OTHER, "Changed", true), /now shown as Changed/);
  assert.match(await name(OTHER, "?"), /shown as Changed/);
  await link({ member: OTHER, phone: "clear", manage: true });
  assert.deepEqual((await names.snapshot()).links, {});
});

test("self-service waits for a fresh message from the exact requested address", async (t) => {
  const { names, link, name, confirm, replies, advance } = await setup(t);
  const prompt = await link({ name: "New name" });
  assert.match(prompt, /within 10 minutes/);
  assert.deepEqual((await names.snapshot()).links, {});
  assert.equal(await confirm(prompt, { isFromMe: true }), false);
  assert.equal(await confirm(prompt, { handle: { address: "+445555550100" } }), true);
  assert.equal(await confirm(prompt, { dateCreated: 999_999 }), true);
  assert.deepEqual((await names.snapshot()).links, {});
  assert.equal(await confirm(prompt), true);
  assert.equal(await confirm(prompt), true);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /is linked/);
  assert.equal(names.discordName({ id: USER }), "New name");
  assert.match(await name(ADDRESS, "Own address"), /now shown as Own address/);
  assert.equal(memberName(ADDRESS, (await names.snapshot()).members), "Own address");
  await link({ phone: "clear" });
  assert.deepEqual((await names.snapshot()).links, {});
  const expired = await link({ manage: true });
  advance(600_000);
  await confirm(expired);
  assert.deepEqual((await names.snapshot()).links, {});
});

test("self-service display names cannot create a mention or override someone else's link", async (t) => {
  const { names, link, name, confirm, replies } = await setup(t);
  await names.set(ADDRESS, "Other name");
  await names.setLink(OTHER, ADDRESS);
  assert.match(await name("member", "Other name"), /now shown as Other name/);
  assert.equal(names.discordName({ id: USER }), "Other name");
  assert.equal(new People(await names.snapshot()).imessageFor({ id: USER }), undefined);
  await confirm(await link());
  assert.match(replies[0], /already has a link/);
  assert.deepEqual((await names.snapshot()).links, { [OTHER]: ADDRESS });
  assert.match(await name(`<@${USER}>`, "clear"), /Removed Other name/);
  assert.equal(names.discordName({ id: USER }), undefined);
});

test("self-service cannot take over a moderator's name-based mapping", async (t) => {
  const { names, link, confirm, replies } = await setup(t);
  await names.set(ADDRESS, "Other name");
  await names.set(OTHER, "Other name");
  await confirm(await link());
  assert.match(replies[0], /already matches another member/);
  assert.deepEqual((await names.snapshot()).links, {});
});
