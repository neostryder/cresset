import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BlueBubbles, mentionParts } from "../src/bluebubbles.mjs";
import { discordStyled, discordToImessage, imessageMarkdown, imessageToDiscord, mentionSentinel } from "../src/format.mjs";
import { Names } from "../src/names.mjs";
import { mentionAddress, People } from "../src/people.mjs";

const BOB_ID = "111111111111111111";
const ALICE_ID = "222222222222222222";
const members = { "+15550100001": "alice", "+15550100002": "bob", "user@example.com": "Person C", "+15550100003": "Person A Extra" };

test("BlueBubbles works without Access and requires both credentials when enabled", async () => {
  const headers = [];
  const fetcher = async (_url, options) => {
    headers.push(options.headers);
    assert.equal(options.redirect, "manual");
    return Response.json({});
  };
  const config = { url: "https://bluebubbles.example.com", password: "example-password", fetcher };
  await new BlueBubbles({ ...config, url: "http://127.0.0.1:1234" }).json("/test");
  await new BlueBubbles({ ...config, accessId: "", accessSecret: "" }).json("/test");
  assert.throws(() => new BlueBubbles({ ...config, accessId: "example-id" }), /Set both/);
  assert.throws(() => new BlueBubbles({ ...config, accessSecret: "example-secret" }), /Set both/);
  await new BlueBubbles({ ...config, accessId: "example-id", accessSecret: "example-secret" }).json("/test");
  assert.deepEqual(headers, [{}, {}, { "CF-Access-Client-Id": "example-id", "CF-Access-Client-Secret": "example-secret" }]);
});

test("BlueBubbles uses its configured endpoint for attachment requests", async () => {
  let requests = 0;
  const fetcher = async (_url, options) => {
    requests += 1;
    assert.equal(options.redirect, "manual");
    return Response.redirect("https://other.example.com/");
  };
  const bb = new BlueBubbles({ url: "https://bluebubbles.example.com", password: "example-password", fetcher });
  const file = { name: "note.txt", bytes: Buffer.from("example"), mime: "text/plain" };
  await assert.rejects(bb.downloadAttachment("example"), /answered 302/);
  await assert.rejects(bb.sendAttachment("example", file), /answered 302/);
  await assert.rejects(bb.sendReplyAttachment("example", file, "reply-example"), /answered 302/);
  assert.equal(requests, 4);
});

test("an iMessage address is written the way Messages takes a mention", () => {
  assert.equal(mentionAddress("(555) 010-0001"), "+15550100001");
  assert.equal(mentionAddress("+44 20 7946 0958"), "+442079460958");
  assert.equal(mentionAddress("User@Example.com"), "user@example.com");
});

test("an explicit link joins a Discord member to an iMessage address", () => {
  const people = new People({ members, links: { [BOB_ID]: "+15550100002" } });
  assert.deepEqual(people.imessageFor({ id: BOB_ID, username: "bobuser" }), { address: "+15550100002", name: "bob" });
  assert.deepEqual(people.discordFor("(555) 010-0002"), { id: BOB_ID });
  assert.equal(people.imessageFor({ id: ALICE_ID }), undefined);
});

test("explicit links use the linked address even when two addresses share a display name", () => {
  const people = new People({ members: { ...members, "bob@example.com": "bob" }, links: { [BOB_ID]: "bob@example.com" } });
  assert.deepEqual(people.imessageFor({ id: BOB_ID }), { address: "bob@example.com", name: "bob" });
});

test("the same short name on both sides makes one person, and a clash makes nobody", () => {
  const named = new People({ members, discordNames: { [ALICE_ID]: "alice" } });
  assert.deepEqual(named.imessageFor({ id: ALICE_ID }), { address: "+15550100001", name: "alice" });
  assert.deepEqual(named.discordFor("+15550100001"), { id: ALICE_ID });
  // Two addresses under one name are one person; two Discord members under one name are a clash.
  const twoAddresses = new People({ members: { ...members, "alice@example.com": "alice" }, discordNames: { [ALICE_ID]: "alice" } });
  assert.deepEqual(twoAddresses.imessageFor({ id: ALICE_ID }), { address: "+15550100001", name: "alice" });
  assert.equal(new People({ members, discordNames: { [ALICE_ID]: "alice", [BOB_ID]: "alice" } }).discordFor("+15550100001"), undefined);
  const inGroup = new People({ members: { ...members, "alice@example.com": "alice" }, discordNames: { [ALICE_ID]: "alice" }, present: new Set(["alice@example.com"]) });
  assert.deepEqual(inGroup.imessageFor({ id: ALICE_ID }), { address: "alice@example.com", name: "alice" });
  assert.equal(new People({ members, discordNames: { [ALICE_ID]: "alice" }, present: new Set(["not-alice"]) }).imessageFor({ id: ALICE_ID }), undefined);
  const byUsername = new People({ members, discordNames: { ace: "alice" } });
  assert.deepEqual(byUsername.discordFor("+15550100001"), { username: "ace" });
  assert.equal(byUsername.imessageFor({ id: BOB_ID, username: "other", nickname: "ace", globalName: "ace" }), undefined);
});

test("typed names find an iMessage person by full name, or by first name when it is only theirs", () => {
  const typed = new People({ members: { ...members, "+15550100004": "Person B Jones" } }).typedMentions();
  const found = (text) => [...text.matchAll(typed.regex)].map((match) => typed.lookup(match[1])?.name);
  assert.deepEqual(found("hey @alice and @person c!"), ["alice", "Person C"]);
  assert.deepEqual(found("@Person A Extra is coming"), ["Person A Extra"]);
  assert.deepEqual(found("@alice is coming"), ["alice"]);
  assert.deepEqual(found("@Person is ambiguous"), [], "two people share a first word");
  assert.deepEqual(found("mail me at x@alice.com or @aliceal"), []);
  assert.equal(new People({ members: {} }).typedMentions(), undefined);
});

test("discordStyled marks a known member and a typed name as mentions, with their positions", () => {
  const typed = new People({ members }).typedMentions();
  const known = new Map([[BOB_ID, { name: "bob", address: "+15550100002" }]]);
  const out = discordStyled(`hi **${mentionSentinel(BOB_ID)}** and @alice!`, { known, typed });
  assert.equal(out.text, "hi bob and alice!");
  assert.deepEqual(out.mentions, [{ start: 3, length: 3, address: "+15550100002" }, { start: 11, length: 5, address: "+15550100001" }]);
  assert.deepEqual(out.ranges, [{ start: 3, length: 3, styles: ["bold"] }]);
});

test("a message cannot forge a mention with the private marks, and an unknown member keeps its sentinel text", () => {
  const forged = discordStyled("alice says hi", { known: new Map(), typed: undefined });
  assert.equal(forged.text, "alice says hi");
  assert.deepEqual(forged.mentions, []);
  const unknown = discordStyled(`ping ${mentionSentinel(BOB_ID)}`, { known: new Map() });
  assert.ok(unknown.text.includes(BOB_ID));
});

test("discordToImessage moves each mention past the sender line, even for a reply", () => {
  const known = new Map([[BOB_ID, { name: "bob", address: "+15550100002" }]]);
  const plain = discordToImessage({ author: "alice", content: `lunch ${mentionSentinel(BOB_ID)}?`, known });
  assert.equal(plain.text, "alice: lunch bob?");
  assert.deepEqual(plain.mentions, [{ start: 13, length: 3, address: "+15550100002" }]);
  assert.equal(plain.text.slice(13, 16), "bob");
  const reply = discordToImessage({ author: "alice", content: `ok ${mentionSentinel(BOB_ID)}`, known, replyTo: { author: "Person A", content: "lunch?" } });
  const range = reply.mentions[0];
  assert.equal(reply.text.slice(range.start, range.start + range.length), "bob");
  assert.deepEqual(discordToImessage({ author: "alice", content: "no one here" }).mentions, []);
});

test("mentionParts cuts the text at each mention and clips the styling to each part", () => {
  const text = "alice: hey bob lunch?";
  const parts = mentionParts(text, [{ start: 11, length: 3, address: "+15550100002" }], [{ start: 0, length: 5, styles: ["bold"] }, { start: 8, length: 12, styles: ["italic"] }]);
  assert.deepEqual(parts.map((part) => part.text), ["alice: hey ", "bob", " lunch?"]);
  assert.equal(parts.map((part) => part.text).join(""), text);
  assert.deepEqual(parts.map((part) => part.mention), [undefined, "+15550100002", undefined]);
  assert.deepEqual(parts[0].textFormatting, [{ start: 0, length: 5, styles: ["bold"] }, { start: 8, length: 3, styles: ["italic"] }]);
  assert.deepEqual(parts[1].textFormatting, [{ start: 0, length: 3, styles: ["italic"] }]);
  assert.deepEqual(parts[2].textFormatting, [{ start: 0, length: 6, styles: ["italic"] }]);
  assert.ok(parts.every((part) => part.partIndex === 0));
});

test("mentionParts drops a mention that overlaps another or runs off the text, and handles one at either end", () => {
  assert.deepEqual(mentionParts("bob", [{ start: 0, length: 3, address: "a" }]).map((part) => [part.text, part.mention]), [["bob", "a"]]);
  const parts = mentionParts("ab cd", [{ start: 0, length: 2, address: "x" }, { start: 1, length: 3, address: "y" }, { start: 3, length: 9, address: "z" }, { start: 3, length: 2, address: "w" }]);
  assert.deepEqual(parts.map((part) => [part.text, part.mention]), [["ab", "x"], [" ", undefined], ["cd", "w"]]);
  assert.ok(!mentionParts("hello", []).some((part) => part.mention));
});

const mentionRun = (start, length, address) => ({ range: [start, length], attributes: { __kIMMessagePartAttributeName: 0, __kIMMentionConfirmedMention: address } });
const plainRun = (start, length) => ({ range: [start, length], attributes: { __kIMMessagePartAttributeName: 0 } });

test("an iMessage mention of a Discord member becomes a Discord mention and may ping them", () => {
  const people = new People({ members, links: { [BOB_ID]: "+15550100002" } });
  const text = "lunch bob? and Person C";
  const message = { handle: { address: "+15550100001" }, text, attributedBody: [{ string: text, runs: [plainRun(0, 6), mentionRun(6, 3, "+15550100002"), plainRun(9, 6), mentionRun(15, 8, "user@example.com")] }] };
  const out = imessageToDiscord(message, members, { people });
  assert.equal(out.text, `lunch <@${BOB_ID}>? and @Person C`);
  assert.deepEqual(out.pings, [BOB_ID]);
});

test("an iMessage mention of someone with no Discord side reads as their name, and without a people directory nothing changes", () => {
  const people = new People({ members });
  const text = "hi pal";
  const message = { handle: { address: "+15550100001" }, text, attributedBody: [{ string: text, runs: [plainRun(0, 3), mentionRun(3, 3, "+15550100003")] }] };
  const out = imessageToDiscord(message, members, { people });
  assert.equal(out.text, "hi @Person A Extra");
  assert.deepEqual(out.pings, []);
  assert.equal(imessageToDiscord(message, members).text, "hi pal");
  assert.equal(imessageMarkdown(message), undefined);
});

test("a mention keeps the styling around it", () => {
  const people = new People({ members, links: { [BOB_ID]: "+15550100002" } });
  const text = "go bob now";
  const message = { handle: { address: "+15550100001" }, text, attributedBody: [{ string: text, runs: [plainRun(0, 3), mentionRun(3, 3, "+15550100002"), { range: [6, 4], attributes: { __kIMTextBoldAttributeName: 1 } }] }] };
  assert.equal(imessageToDiscord(message, members, { people }).text, `go <@${BOB_ID}> **now**`);
});

test("links are saved and removed in their own file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-links-"));
  const files = { membersFile: join(dir, "members.json"), discordFile: join(dir, "discord-names.json"), linksFile: join(dir, "links.json") };
  await writeFile(files.membersFile, JSON.stringify(members));
  const names = new Names(files);
  assert.deepEqual(await names.setLink(BOB_ID, "+15550100002"), { previous: undefined });
  assert.deepEqual(JSON.parse(await readFile(files.linksFile, "utf8")), { [BOB_ID]: "+15550100002" });
  assert.deepEqual(await names.setLink(BOB_ID, null), { previous: "+15550100002" });
  assert.deepEqual(JSON.parse(await readFile(files.linksFile, "utf8")), {});
  await names.setLink(ALICE_ID, "+15550100001");
  const snapshot = await names.snapshot();
  assert.equal(snapshot.links[ALICE_ID], "+15550100001");
  assert.equal(snapshot.members["user@example.com"], "Person C");
});
