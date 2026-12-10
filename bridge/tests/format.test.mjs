import assert from "node:assert/strict";
import { test } from "node:test";
import { addressKey, balloonSibling, customEmojiFile, directMediaLinks, discordEmojiToTapback, discordReaction, isSingleEmoji, loneCustomEmoji, replyQuote, discordToImessage, discordText, discordStyled, effectFromContent, effectLabel, imessageMarkdown, imessageToDiscord, isPlainMessage, Links, mediaNote, memberName, plainMarkdown, parseTapback, Reactors, Recent, tapbackTarget } from "../src/format.mjs";
import { Queue } from "../src/support.mjs";

const members = { "+1 (555) 010-0001": "Person A", "user@example.com": "Person B" };

test("addresses compare by last ten digits or lowercase email", () => {
  assert.equal(addressKey("+15550100001"), "5550100001");
  assert.equal(addressKey("(555) 010-0001"), "5550100001");
  assert.equal(addressKey("User@Example.com"), "user@example.com");
  assert.equal(addressKey(null), "");
});

test("member names come from the file, with a last-four fallback", () => {
  assert.equal(memberName("+15550100001", members), "Person A");
  assert.equal(memberName("USER@example.com", members), "Person B");
  assert.equal(memberName("+15555559999", members), "iMessage ...9999");
  assert.equal(memberName("", members), "Someone");
});

test("a Discord message leads with its author", () => {
  const { text } = discordToImessage({ author: "alice", content: "Dinner at <:pizza:123456789012345678> 7?" });
  assert.equal(text, "alice: Dinner at :pizza: 7?");
});

test("a bare Discord image link becomes an attachment", () => {
  const url = "https://cdn.discordapp.com/attachments/1/2/photo.png";
  const { text, files } = directMediaLinks(url);
  assert.equal(text, "");
  assert.deepEqual(files, [{ url, name: "photo.png", mime: "image/png", bytes: 0 }]);
  assert.equal(discordToImessage({ author: "alice", content: text, attachments: files }).text, "alice:");
});

test("a Discord media link leaves surrounding words in place", () => {
  const url = "https://media.discordapp.net/attachments/1/2/photo.JPEG";
  const files = [{ url, name: "photo.JPEG", mime: "image/jpeg", bytes: 0 }];
  assert.deepEqual(directMediaLinks(`Look at ${url} before dinner.`), { text: "Look at before dinner.", files });
  assert.deepEqual(directMediaLinks(`Look at [this photo](${url}).`), { text: "Look at this photo.", files });
});

test("two direct media links become two attachments", () => {
  const gif = "https://cdn.discordapp.com/attachments/1/2/dance.gif";
  const video = "https://media.discordapp.net/attachments/1/3/dance.webm";
  assert.deepEqual(directMediaLinks(`${gif}\n${video}`), {
    text: "",
    files: [{ url: gif, name: "dance.gif", mime: "image/gif", bytes: 0 }, { url: video, name: "dance.webm", mime: "video/webm", bytes: 0 }],
  });
});

test("non-media and GIF-site links stay in the text", () => {
  const text = "https://cdn.discordapp.com/attachments/1/2/file.txt?name=photo.png https://cdn.discordapp.com.example.com/photo.png https://media.tenor.com/dance.gif";
  assert.deepEqual(directMediaLinks(text), { text, files: [] });
});

test("a Discord CDN link keeps its query string for download", () => {
  const url = "https://cdn.discordapp.com/attachments/1/2/clip.mov?ex=7fffffff&is=7ffffffe&hm=00";
  assert.deepEqual(directMediaLinks(`<${url}>`), { text: "", files: [{ url, name: "clip.mov", mime: "video/quicktime", bytes: 0 }] });
});

test("an expired-looking Discord CDN link is still detected", () => {
  const url = "https://cdn.discordapp.com/attachments/1/2/photo.webp?ex=00000001&is=00000000&hm=00";
  assert.deepEqual(directMediaLinks(url), { text: "", files: [{ url, name: "photo.webp", mime: "image/webp", bytes: 0 }] });
});

test("a reply names who and what it answers", () => {
  const { text } = discordToImessage({ author: "bob", content: "Yes", replyTo: { author: "alice", content: "Coming\nsaturday?" } });
  assert.equal(text, 'bob (replying to alice: "Coming saturday?"): Yes');
});

test("attachments and stickers still produce a line", () => {
  assert.equal(discordToImessage({ author: "bob", content: "", attachments: [{ url: "u", name: "a.png", mime: "image/png", bytes: 1 }] }).text, "bob:");
  assert.equal(discordToImessage({ author: "bob", content: "", stickers: ["Wave"] }).text, "bob: [sticker: Wave]");
  assert.equal(discordToImessage({ author: "bob", content: "" }).text, "");
});

test("only a person's own message crosses from iMessage", () => {
  assert.equal(isPlainMessage({ isFromMe: false, associatedMessageType: 0, itemType: 0 }), true);
  assert.equal(isPlainMessage({ isFromMe: true }), false);
  assert.equal(isPlainMessage({ isFromMe: false, associatedMessageType: 2000 }), false);
  assert.equal(isPlainMessage({ isFromMe: false, associatedMessageType: "love" }), false);
  assert.equal(isPlainMessage({ isFromMe: false, itemType: 1 }), false);
  assert.equal(isPlainMessage({ isFromMe: false, groupActionType: 1 }), false);
});

test("an iMessage becomes a webhook post named for the sender", () => {
  const out = imessageToDiscord({ handle: { address: "+15550100001" }, text: "￼See you there", subject: "", attachments: [{ guid: "att-1", transferName: "IMG_1.jpeg", mimeType: "image/jpeg", totalBytes: 10 }] }, members);
  assert.equal(out.username, "Person A (iMessage)");
  assert.equal(out.text, "See you there");
  assert.deepEqual(out.attachments, [{ guid: "att-1", name: "IMG_1.jpeg", mime: "image/jpeg", bytes: 10, sticker: false, voice: false }]);
});

test("tapbacks are read from BlueBubbles words and from Apple's numbers", () => {
  assert.deepEqual(parseTapback({ isFromMe: false, associatedMessageType: "like" }), { emoji: "👍", removed: false });
  assert.deepEqual(parseTapback({ isFromMe: false, associatedMessageType: "-love" }), { emoji: "❤️", removed: true });
  assert.deepEqual(parseTapback({ isFromMe: false, associatedMessageType: 2003 }), { emoji: "😂", removed: false });
  assert.deepEqual(parseTapback({ isFromMe: false, associatedMessageType: 3005 }), { emoji: "❓", removed: true });
  assert.deepEqual(parseTapback({ isFromMe: false, associatedMessageType: 2006, associatedMessageEmoji: "🎉" }), { emoji: "🎉", removed: false });
  assert.equal(parseTapback({ isFromMe: true, associatedMessageType: "like" }), undefined);
  assert.equal(parseTapback({ isFromMe: false, associatedMessageType: 0 }), undefined);
  assert.equal(parseTapback({ isFromMe: false }), undefined);
  assert.equal(parseTapback({ isFromMe: false, associatedMessageType: "sticker" }), undefined);
});

test("a tapback names the message it is about", () => {
  assert.equal(tapbackTarget({ associatedMessageGuid: "p:0/ABC-123" }), "ABC-123");
  assert.equal(tapbackTarget({ associatedMessageGuid: "bp:XYZ" }), "XYZ");
  assert.equal(tapbackTarget({ associatedMessageGuid: "ABC" }), "ABC");
  assert.equal(tapbackTarget({}), undefined);
});

const linkBalloon = { guid: "balloon", isFromMe: true, balloonBundleId: "com.apple.messages.URLBalloonProvider", dateCreated: 180_000 };
const linkLabel = { guid: "label", isFromMe: true, dateCreated: 174_000 };

test("a link balloon finds the known text message sent six seconds earlier", () => {
  const links = new Links(10, [["9", "label"]]);
  assert.equal(balloonSibling(linkBalloon, [linkLabel], links), "label");
  assert.equal(balloonSibling(linkBalloon, [{ ...linkLabel, dateCreated: 60_000 }], links), "label");
});

test("a link balloon cannot match a message more than two minutes earlier", () => {
  const links = new Links(10, [["9", "label"]]);
  assert.equal(balloonSibling(linkBalloon, [{ ...linkLabel, dateCreated: 59_999 }], links), undefined);
});

test("a link balloon cannot match a message from another sender", () => {
  const links = new Links(10, [["9", "label"]]);
  assert.equal(balloonSibling(linkBalloon, [{ ...linkLabel, isFromMe: false }], links), undefined);
});

test("a target without a balloon has no balloon sibling", () => {
  const links = new Links(10, [["9", "label"]]);
  assert.equal(balloonSibling({ ...linkBalloon, balloonBundleId: undefined }, [linkLabel], links), undefined);
});

test("a link balloon picks the closest of two known messages", () => {
  const links = new Links(10, [["9", "label"], ["8", "older"]]);
  const older = { ...linkLabel, guid: "older", dateCreated: 170_000 };
  assert.equal(balloonSibling(linkBalloon, [older, linkLabel], links), "label");
});

test("a link balloon ignores a closer message missing from the link map", () => {
  const links = new Links(10, [["9", "label"]]);
  const unknown = { ...linkLabel, guid: "unknown", dateCreated: 179_000 };
  assert.equal(balloonSibling(linkBalloon, [linkLabel, unknown], links), "label");
});

test("only the six tapback emoji have a match on Discord's side", () => {
  assert.equal(discordEmojiToTapback("👍"), "like");
  assert.equal(discordEmojiToTapback("👎"), "dislike");
  assert.equal(discordEmojiToTapback("❤️"), "love");
  assert.equal(discordEmojiToTapback("😂"), "laugh");
  assert.equal(discordEmojiToTapback("‼️"), "emphasize");
  assert.equal(discordEmojiToTapback("❓"), "question");
  assert.equal(discordEmojiToTapback("🎉"), undefined);
  assert.equal(discordEmojiToTapback("cool_fox"), undefined);
  assert.equal(discordEmojiToTapback(null), undefined);
});

test("every heart, laugh and thumb variant maps to its tapback, and custom emoji map by name", () => {
  for (const heart of ["💙", "💜", "🧡", "🩷", "😍"]) assert.equal(discordEmojiToTapback(heart), "love");
  assert.equal(discordEmojiToTapback("👍🏽"), "like");
  assert.equal(discordEmojiToTapback("🔥"), "like");
  assert.equal(discordEmojiToTapback("😆"), "laugh");
  assert.equal(discordEmojiToTapback("🤔"), "question");
  assert.equal(discordEmojiToTapback("Heart", { custom: true }), "love");
  assert.equal(discordEmojiToTapback("glaugh", { custom: true }), "laugh");
  assert.equal(discordEmojiToTapback("thumbsup", { custom: true }), "like");
  assert.equal(discordEmojiToTapback("ender_dragon", { custom: true }), undefined);
  assert.equal(discordEmojiToTapback("Heart"), undefined);
});

test("any single Unicode emoji crosses as a free-choice tapback, the six stay classic, and a custom emoji maps by name", () => {
  assert.deepEqual(discordReaction("😈"), { key: "😈", send: "😈" });
  assert.deepEqual(discordReaction("🔥"), { key: "🔥", send: "🔥", fallback: "like" });
  assert.deepEqual(discordReaction("💜"), { key: "💜", send: "💜", fallback: "love" });
  assert.deepEqual(discordReaction("👍🏽"), { key: "👍🏽", send: "👍🏽", fallback: "like" });
  assert.deepEqual(discordReaction("👍"), { key: "like", send: "like" });
  assert.deepEqual(discordReaction("❤️"), { key: "love", send: "love" });
  assert.deepEqual(discordReaction("‼️"), { key: "emphasize", send: "emphasize" });
  assert.deepEqual(discordReaction("glaugh", { custom: true }), { key: "laugh", send: "laugh" });
  assert.equal(discordReaction("ender_dragon", { custom: true }), undefined);
  assert.equal(discordReaction("not an emoji"), undefined);
  assert.equal(discordReaction(null), undefined);
});

test("a custom emoji becomes a picture file, a GIF with a still fallback when it moves", () => {
  assert.deepEqual(customEmojiFile({ id: "123456", name: "blob", animated: false }), { url: "https://cdn.discordapp.com/emojis/123456.png?size=128", name: "blob.png", mime: "image/png", bytes: 0 });
  const moving = customEmojiFile({ id: "123456", name: "party", animated: true });
  assert.equal(moving.url, "https://cdn.discordapp.com/emojis/123456.gif?size=128");
  assert.equal(moving.mime, "image/gif");
  assert.equal(moving.still.url, "https://cdn.discordapp.com/emojis/123456.png?size=128");
});

test("one emoji means exactly one grapheme with a pictograph in it", () => {
  for (const emoji of ["😈", "👩‍💻", "🇺🇸", "1️⃣", "❤️"]) assert.equal(isSingleEmoji(emoji), true, emoji);
  for (const text of ["", "ab", "😈😈", "hello 😈", "like"]) assert.equal(isSingleEmoji(text), false, text);
});

test("a free-choice tapback without the emoji field is read from its plain-text form", () => {
  assert.deepEqual(parseTapback({ isFromMe: false, associatedMessageType: 2006, text: "Reacted 😈 to “Test”" }), { emoji: "😈", removed: false });
  assert.deepEqual(parseTapback({ isFromMe: false, associatedMessageType: 3006, text: "Removed 😈 from “Test”" }), { emoji: "😈", removed: true });
  assert.deepEqual(parseTapback({ isFromMe: false, associatedMessageType: 2006, text: "Reacted to something" }), { emoji: "🙂", removed: false });
});

test("one Discord message can be several iMessages, and a picture's tapback and reaction land on the picture", () => {
  const links = new Links();
  links.add("9", "label");
  links.add("9", "picture", true);
  assert.equal(links.discordFor("label"), "9");
  assert.equal(links.discordFor("picture"), "9");
  assert.equal(links.guidFor("9"), "picture");
  const reloaded = new Links(10, JSON.parse(JSON.stringify(links)));
  assert.equal(reloaded.guidFor("9"), "picture");
  assert.equal(reloaded.discordFor("label"), "9");
});

test("links pair a Discord message with an iMessage, both ways, and forget the oldest", () => {
  const links = new Links(2);
  links.add("1", "a");
  links.add("2", "b");
  assert.equal(links.guidFor("1"), "a");
  assert.equal(links.discordFor("b"), "2");
  links.add("3", "c");
  assert.equal(links.guidFor("1"), undefined);
  assert.equal(links.discordFor("a"), undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(links)), [["2", "b"], ["3", "c"]]);
  assert.equal(new Links(5, JSON.parse(JSON.stringify(links))).guidFor("3"), "c");
});

test("a reaction stays until the last person on iMessage takes theirs back", () => {
  const reactors = new Reactors();
  assert.equal(reactors.add("1|👍", "alice"), 1);
  assert.equal(reactors.add("1|👍", "bob"), 2);
  assert.equal(reactors.remove("1|👍", "alice"), 1);
  assert.equal(reactors.remove("1|👍", "bob"), 0);
  assert.equal(reactors.remove("1|👍", "bob"), 0);
  assert.deepEqual(JSON.parse(JSON.stringify(reactors)), []);
});

test("recent keys are remembered once and bounded", () => {
  const recent = new Recent(3);
  for (const key of ["a", "b", "c", "d"]) recent.add(key);
  assert.equal(recent.has("a"), false);
  assert.equal(recent.has("d"), true);
  assert.deepEqual(JSON.parse(JSON.stringify(recent)), ["b", "c", "d"]);
});

test("the queue retries a job and keeps order", async () => {
  const order = [];
  let failures = 2;
  const queue = new Queue({ waits: [0], sleep: async () => {} });
  const first = queue.push("one", async () => {
    if (failures-- > 0) throw new Error("boom");
    order.push("one");
  });
  const second = queue.push("two", async () => order.push("two"));
  await Promise.all([first, second]);
  assert.deepEqual(order, ["one", "two"]);
});

test("the queue keeps retrying an unreachable end and reports once", async () => {
  let stuck = 0;
  let failures = 6;
  const queue = new Queue({ waits: [0], reportAfterMs: 0, sleep: async () => {}, onStuck: () => (stuck += 1) });
  assert.equal(await queue.push("later", async () => { if (failures-- > 0) throw new Error("down"); }), true);
  assert.equal(stuck, 1);
});

test("the queue drops a message the other end rejects outright, then moves on", async () => {
  let gaveUp;
  const queue = new Queue({ waits: [0], sleep: async () => {}, onGiveUp: (label) => (gaveUp = label) });
  const bad = queue.push("bad", async () => { throw Object.assign(new Error("rejected"), { status: 400 }); });
  const after = queue.push("good", async () => {});
  assert.deepEqual(await Promise.all([bad, after]), [false, true]);
  assert.equal(gaveUp, "bad");
});

test("an iMessage reply opens with a gray line naming who and what it answers", () => {
  assert.equal(replyQuote({ author: "alice", text: "Dinner at 7?" }), "-# ↩ Replying to alice: “Dinner at 7?”");
  assert.equal(replyQuote({ author: "alice", text: "Dinner", url: "https://discord.com/channels/1/2/3" }), "-# ↩ Replying to [alice](<https://discord.com/channels/1/2/3>): “Dinner”");
  assert.equal(replyQuote({ author: "Kris", text: "" }), "-# ↩ Replying to Kris:");
});

test("a custom emoji sent alone crosses as a picture, and only then", () => {
  assert.deepEqual(loneCustomEmoji("<a:hide:767572988676669461>"), [{ url: "https://cdn.discordapp.com/emojis/767572988676669461.gif?size=128", name: "hide.gif", mime: "image/gif", bytes: 0, still: { url: "https://cdn.discordapp.com/emojis/767572988676669461.png?size=128", name: "hide.png", mime: "image/png" } }]);
  assert.equal(loneCustomEmoji("<:pizza:123456789012345678> <:fox:123456789012345679>").length, 2);
  assert.deepEqual(loneCustomEmoji("Tempted <:pizza:123456789012345678>"), []);
  assert.deepEqual(loneCustomEmoji("no emoji"), []);
});

test("Discord markdown reads as plain text in iMessage", () => {
  assert.equal(plainMarkdown("this is **bold** and *italic* and __under__ and ~~gone~~"), "this is bold and italic and under and gone");
  assert.equal(plainMarkdown("***both*** and `code` and ||secret||"), "both and code and (spoiler) secret");
  assert.equal(plainMarkdown("```js\nlet a = 1;\n```"), "let a = 1;\n");
  assert.equal(plainMarkdown("# Heading\n-# small\n> quoted\nplain"), "Heading\nsmall\nquoted\nplain");
  assert.equal(plainMarkdown("[the plan](https://example.com/p) and <https://example.com/q>"), "the plan (https://example.com/p) and https://example.com/q");
  // marks inside words and arithmetic are not formatting
  assert.equal(plainMarkdown("snake_case_name and 2*3*4 and a * b"), "snake_case_name and 2*3*4 and a * b");
  assert.equal(discordText("fine <:fox:123456789012345678> **yes**"), "fine :fox: yes");
});

test("a chat that carries no media is told what was sent and where to see it", () => {
  assert.equal(mediaNote([{ name: "IMG_1.HEIC", mime: "image/heic" }], "Discord"), "[sent a picture - view it in Discord]");
  assert.equal(mediaNote([{ name: "a.mov", mime: "video/quicktime" }, { name: "b.mov", mime: "video/quicktime" }], "iMessage"), "[sent 2 videos - view it in iMessage]");
  assert.equal(mediaNote([{ name: "a.png", mime: "image/png" }, { name: "b.pdf", mime: "application/pdf" }], "Discord"), "[sent 2 attachments - view it in Discord]");
  assert.equal(mediaNote([], "Discord"), "");
  const result = discordToImessage({ author: "bob", content: "", notes: [mediaNote([{ name: "x.png", mime: "image/png" }], "Discord")] });
  assert.equal(result.text, "bob: [sent a picture - view it in Discord]");
});

import { editedText, isEdited, isRetracted, Texts } from "../src/format.mjs";

test("an edited Discord message keeps the sender line and drops to nothing when empty", () => {
  assert.equal(editedText("alice", "fixed words"), "alice: fixed words");
  assert.equal(editedText("alice", "   "), "");
});

test("unsent and edited iMessages are told apart", () => {
  assert.equal(isRetracted({ dateEdited: 5, partCount: 0, text: null }), true);
  assert.equal(isRetracted({ dateRetracted: 7, text: "hi" }), true);
  assert.equal(isRetracted({ dateEdited: 5, partCount: 1, text: "new" }), false);
  assert.equal(isEdited({ dateEdited: 5, partCount: 1, text: "new" }), true);
  assert.equal(isEdited({ dateEdited: 5, partCount: 0, text: "" }), false);
  assert.equal(isEdited({ dateEdited: 5, partCount: 1, text: "mine", isFromMe: true }), false);
  assert.equal(isEdited({ partCount: 1, text: "plain" }), false);
});

test("one Discord message finds every iMessage it became, and Texts forgets the oldest", () => {
  const links = new Links();
  links.add("9", "g1");
  links.add("9", "g2");
  links.add("8", "g3");
  assert.deepEqual(links.guidsFor("9"), ["g1", "g2"]);
  const texts = new Texts(2);
  texts.set("1", { raw: "a" });
  texts.set("2", { raw: "b" });
  texts.set("3", { raw: "c" });
  assert.equal(texts.get("1"), undefined);
  assert.equal(new Texts(2, texts.toJSON()).get("3").raw, "c");
  texts.delete("3");
  assert.equal(texts.get("3"), undefined);
});

test("discordStyled finds each style span in the plain text", () => {
  const { text, ranges } = discordStyled("a **bold** b *it* c __u__ d ~~s~~ e ***both***");
  assert.equal(text, "a bold b it c u d s e both");
  const span = (word) => ({ start: text.indexOf(word), length: word.length });
  assert.deepEqual(ranges, [
    { ...span("bold"), styles: ["bold"] },
    { ...span("it"), styles: ["italic"] },
    { ...span("u"), styles: ["underline"] },
    { ...span("s"), styles: ["strikethrough"] },
    { ...span("both"), styles: ["bold", "italic"] },
  ]);
});

test("discordStyled handles nesting, code, and unstyled text", () => {
  const nested = discordStyled("**bold _and italic_**");
  assert.equal(nested.text, "bold and italic");
  assert.deepEqual(nested.ranges, [{ start: 0, length: 15, styles: ["bold"] }, { start: 5, length: 10, styles: ["italic"] }]);
  assert.deepEqual(discordStyled("`code` and snake_case_name and 2*3*4").ranges, []);
  assert.equal(discordStyled("`code` and snake_case_name and 2*3*4").text, "code and snake_case_name and 2*3*4");
  assert.deepEqual(discordStyled("plain words").ranges, []);
  assert.equal(discordText("this is **bold** and ~~gone~~"), "this is bold and gone");
});

test("discordStyled ignores private-use characters already in the text", () => {
  assert.deepEqual(discordStyled("ab").ranges, []);
  assert.equal(discordStyled("ab").text, "ab");
});

test("discordToImessage shifts the styled ranges past the sender line", () => {
  const result = discordToImessage({ author: "alice", content: "see **this** now" });
  assert.equal(result.text, "alice: see this now");
  assert.deepEqual(result.formatting, [{ start: 0, length: 5, styles: ["bold"] }, { start: 11, length: 4, styles: ["bold"] }]);
  assert.equal(result.text.slice(11, 15), "this");
  assert.deepEqual(discordToImessage({ author: "alice", content: "" }).formatting, []);
  assert.deepEqual(discordToImessage({ author: "bob", content: "", stickers: ["Wave"] }).formatting, [{ start: 0, length: 3, styles: ["bold"] }]);
});

const run = (start, length, attributes) => ({ range: [start, length], attributes: { __kIMMessagePartAttributeName: 0, ...attributes } });

test("imessageMarkdown turns styled runs into Discord markdown", () => {
  const text = "Format probe: bold italic both under strike plain";
  const message = {
    text,
    attributedBody: [{ string: text, runs: [
      run(0, 14, {}),
      run(14, 4, { __kIMTextBoldAttributeName: 1 }),
      run(18, 1, {}),
      run(19, 6, { __kIMTextItalicAttributeName: 1 }),
      run(25, 1, {}),
      run(26, 4, { __kIMTextItalicAttributeName: 1, __kIMTextBoldAttributeName: 1 }),
      run(30, 1, {}),
      run(31, 5, { __kIMTextUnderlineAttributeName: 1 }),
      run(36, 1, {}),
      run(37, 6, { __kIMTextStrikethroughAttributeName: 1 }),
      run(43, 6, {}),
    ] }],
  };
  assert.equal(imessageMarkdown(message), "Format probe: **bold** *italic* ***both*** __under__ ~~strike~~ plain");
  assert.equal(imessageToDiscord({ ...message, handle: { address: "mary@example.com" } }, members).text, "Format probe: **bold** *italic* ***both*** __under__ ~~strike~~ plain");
});

test("imessageMarkdown keeps edge spaces outside the marks and merges neighbors", () => {
  const text = "a bold  b";
  const message = { text, attributedBody: [{ string: text, runs: [run(0, 1, {}), run(1, 3, { __kIMTextBoldAttributeName: 1 }), run(4, 3, { __kIMTextBoldAttributeName: 1 }), run(7, 2, {})] }] };
  assert.equal(imessageMarkdown(message), "a **bold**  b");
});

test("imessageMarkdown leaves plain or unreadable messages alone", () => {
  assert.equal(imessageMarkdown({ text: "hi" }), undefined);
  assert.equal(imessageMarkdown({ text: "hi", attributedBody: null }), undefined);
  assert.equal(imessageMarkdown({ text: "hi", attributedBody: [{ string: "hi", runs: [run(0, 2, {})] }] }), undefined);
  assert.equal(imessageMarkdown({ text: "hi", attributedBody: [{ string: "other", runs: [run(0, 2, { __kIMTextBoldAttributeName: 1 })] }] }), undefined);
  assert.equal(imessageToDiscord({ text: "hi", handle: { address: "mary@example.com" } }, members).text, "hi");
});

test("effectFromContent reads a whole-message spoiler or a leading tag as an iMessage effect", () => {
  assert.deepEqual(effectFromContent("||the secret||"), { effect: "com.apple.MobileSMS.expressivesend.invisibleink", content: "the secret" });
  assert.deepEqual(effectFromContent("[slam] big news"), { effect: "com.apple.MobileSMS.expressivesend.impact", content: "big news" });
  assert.deepEqual(effectFromContent("[Confetti] party"), { effect: "com.apple.messages.effect.CKConfettiEffect", content: "party" });
  assert.equal(effectFromContent("[shooting star] wish").effect, "com.apple.messages.effect.CKShootingStarEffect");
  assert.equal(effectFromContent("||a|| and ||b||").effect, undefined);
  assert.equal(effectFromContent("[slam]").effect, undefined);
  assert.equal(effectFromContent("plain [slam] text").effect, undefined);
});

test("discordToImessage carries the effect and drops the tag from the words", () => {
  const result = discordToImessage({ author: "alice", content: "[loud] **look**" });
  assert.equal(result.text, "alice: look");
  assert.equal(result.effect, "com.apple.MobileSMS.expressivesend.loud");
  assert.deepEqual(result.formatting, [{ start: 0, length: 5, styles: ["bold"] }, { start: 7, length: 4, styles: ["bold"] }]);
  assert.equal(discordToImessage({ author: "alice", content: "hi" }).effect, undefined);
});

test("effectLabel names iMessage effects", () => {
  assert.equal(effectLabel("com.apple.MobileSMS.expressivesend.impact"), "Slam");
  assert.equal(effectLabel("com.apple.messages.effect.CKHappyBirthdayEffect"), "Balloons");
  assert.equal(effectLabel("com.apple.messages.effect.CKHeartEffect"), "Love");
  assert.equal(effectLabel(null), undefined);
});

test("imessageToDiscord hides invisible ink and names other effects", () => {
  const base = { text: "secret", handle: { address: "mary@example.com" } };
  assert.equal(imessageToDiscord({ ...base, expressiveSendStyleId: "com.apple.MobileSMS.expressivesend.invisibleink" }, members).text, "||secret||");
  assert.equal(imessageToDiscord({ ...base, expressiveSendStyleId: "com.apple.MobileSMS.expressivesend.impact" }, members).text, "secret\n-# sent with Slam effect");
  assert.equal(imessageToDiscord({ ...base, expressiveSendStyleId: null }, members).text, "secret");
});
