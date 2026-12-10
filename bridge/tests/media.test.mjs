import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { discordUploadLimit, downloadDiscordMedia, forDiscord, forImessage, isAnimatedImage, loopGifForever, nameFromBytes, voiceForDiscord, waveformFromPcm } from "../src/media.mjs";

let hasFfmpeg = true;
try {
  execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
} catch {
  hasFfmpeg = false;
}
const needsFfmpeg = { skip: hasFfmpeg ? false : "ffmpeg is not installed here" };

const dir = mkdtempSync(join(tmpdir(), "bridge-media-test-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
function make(name, args) {
  const path = join(dir, name);
  execFileSync("ffmpeg", ["-y", "-v", "error", ...args, path], { stdio: "ignore" });
  return readFileSync(path);
}
const source = ["-f", "lavfi", "-i", "testsrc=size=320x240:rate=10:duration=2"];

test("media downloads follow only allowed HTTPS redirects", async () => {
  const seen = [];
  const fetcher = async (url, options) => {
    seen.push(url.href);
    assert.equal(options.redirect, "manual");
    return seen.length === 1 ? Response.redirect("https://media.tenor.com/clip.gif") : new Response("gif");
  };
  const start = "https://cdn.discordapp.com/clip.gif";
  assert.equal((await downloadDiscordMedia(start, { fetcher })).toString(), "gif");
  assert.deepEqual(seen, [start, "https://media.tenor.com/clip.gif"]);
  for (const url of ["http://cdn.discordapp.com/a", "https://cdn.discordapp.com:444/a", "https://cdn.discordapp.com.example.org/a", "https://user@cdn.discordapp.com/a", "https://127.0.0.1/a"]) {
    await assert.rejects(downloadDiscordMedia(start, { fetcher: async (next) => {
      assert.equal(next.href, start);
      return Response.redirect(url);
    } }), /allowed HTTPS hosts/);
    await assert.rejects(downloadDiscordMedia(url, { fetcher: () => assert.fail("The download should stop before fetching.") }), /allowed HTTPS hosts/);
  }
  let hops = 0;
  await assert.rejects(downloadDiscordMedia(start, { fetcher: async () => {
    hops += 1;
    return new Response(null, { status: 302, headers: { location: "/again" } });
  } }), /redirect limit/);
  assert.equal(hops, 4);
});

test("media downloads cancel when the header or streamed bytes exceed the budget", async () => {
  const url = "https://media.discordapp.net/test.png";
  for (const length of [undefined, "1", "20"]) {
    let canceled = false;
    const body = new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(3)); },
      cancel() { canceled = true; },
    });
    const headers = length === undefined ? {} : { "content-length": length };
    await assert.rejects(downloadDiscordMedia(url, { limit: 5, fetcher: async () => new Response(body, { headers }) }), /byte limit/);
    assert.equal(canceled, true);
  }
  assert.equal((await downloadDiscordMedia(url, { limit: 5, fetcher: async () => new Response("12345") })).length, 5);
});

test("a Discord server's upload limit follows its boost level", () => {
  assert.ok(discordUploadLimit(0) < 10 * 1024 * 1024);
  assert.ok(discordUploadLimit(2) > discordUploadLimit(1));
  assert.equal(discordUploadLimit(undefined), discordUploadLimit(0));
});

test("converted files are renamed from their bytes", () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
  assert.equal(nameFromBytes({ name: "IMG_1.HEIC", mime: "image/heic", data: jpeg }).name, "IMG_1.jpg");
  assert.equal(nameFromBytes({ name: "IMG_1.jpg", mime: "image/jpeg", data: jpeg }).name, "IMG_1.jpg");
  assert.equal(nameFromBytes({ name: "Audio Message.caf", mime: "audio/x-caf", data: Buffer.from("ID3....") }).name, "Audio Message.mp3");
  assert.equal(nameFromBytes({ name: "note.txt", mime: "text/plain", data: Buffer.from("hello") }).name, "note.txt");
});

test("an iPhone MOV becomes an MP4 that plays in a browser", needsFfmpeg, async () => {
  const data = make("clip.mov", [...source, "-c:v", "libx264", "-pix_fmt", "yuv420p"]);
  const out = await forDiscord({ name: "clip.MOV", mime: "video/quicktime", data }, discordUploadLimit(0));
  assert.equal(out.name, "clip.mp4");
  assert.equal(out.mime, "video/mp4");
  assert.equal(out.data.subarray(4, 8).toString("latin1"), "ftyp");
});

test("a video over the limit is re-encoded to fit", needsFfmpeg, async () => {
  const data = make("big.mp4", [...source, "-vf", "scale=640:480,noise=alls=40:allf=t", "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p"]);
  const limit = Math.floor(data.length / 4);
  const out = await forDiscord({ name: "big.mp4", mime: "video/mp4", data }, limit);
  assert.ok(out.data.length <= limit, `${out.data.length} should fit ${limit}`);
});

test("a picture over the limit is scaled down, and a file with no smaller form is refused", needsFfmpeg, async () => {
  const data = make("big.png", [...source, "-frames:v", "1", "-vf", "scale=1600:1200,noise=alls=80:allf=t"]);
  const out = await forDiscord({ name: "big.png", mime: "image/png", data }, Math.floor(data.length / 3));
  assert.equal(out.mime, "image/jpeg");
  assert.ok(out.data.length <= Math.floor(data.length / 3));
  await assert.rejects(forDiscord({ name: "notes.zip", mime: "application/zip", data: Buffer.alloc(2000) }, 1000));
});

test("an animated GIF over the limit becomes a looping MP4 Discord plays inline", needsFfmpeg, async () => {
  const data = make("move.gif", source);
  const out = await forDiscord({ name: "move.gif", mime: "image/gif", data }, Math.floor(data.length / 2));
  assert.equal(out.mime, "video/mp4");
});

test("a still WebP becomes a PNG and an Ogg voice note becomes an MP3 for iMessage", needsFfmpeg, async () => {
  const webp = make("still.webp", [...source, "-frames:v", "1"]);
  const still = await forImessage({ name: "still.webp", mime: "image/webp", data: webp });
  assert.equal(still.name, "still.png");
  assert.equal(still.data.subarray(1, 4).toString("latin1"), "PNG");
  const ogg = make("voice.ogg", ["-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "libvorbis"]);
  const voice = await forImessage({ name: "voice-message.ogg", mime: "audio/ogg", data: ogg });
  assert.equal(voice.name, "voice-message.mp3");
  assert.equal(voice.mime, "audio/mpeg");
});

test("an animated WebP or APNG stays moving by becoming a GIF for iMessage", needsFfmpeg, async () => {
  const webp = make("move.webp", [...source, "-loop", "0"]);
  assert.equal(isAnimatedImage(webp), true);
  const fromWebp = await forImessage({ name: "move.webp", mime: "image/webp", data: webp });
  assert.equal(fromWebp.mime, "image/gif");
  assert.equal(fromWebp.data.subarray(0, 3).toString("latin1"), "GIF");
  const apng = make("sticker.png", [...source, "-plays", "0", "-f", "apng"]);
  assert.equal(isAnimatedImage(apng), true);
  const fromApng = await forImessage({ name: "sticker.png", mime: "image/png", data: apng });
  assert.equal(fromApng.name, "sticker.gif");
  const flat = make("flat.png", [...source, "-frames:v", "1"]);
  assert.equal(isAnimatedImage(flat), false);
  assert.equal((await forImessage({ name: "flat.png", mime: "image/png", data: flat })).name, "flat.png");
});

test("a file iMessage already opens passes through, and a failed conversion leaves the original", async () => {
  const plain = { name: "photo.jpg", mime: "image/jpeg", data: Buffer.from([0xff, 0xd8, 1, 2, 3]) };
  assert.equal(await forImessage(plain), plain);
  const broken = { name: "voice.ogg", mime: "audio/ogg", data: Buffer.from("not audio") };
  assert.equal(await forImessage(broken), broken);
});

test("the clip behind a GIF link becomes a looping GIF for iMessage", needsFfmpeg, async () => {
  const mp4 = make("tenor.mp4", [...source, "-c:v", "libx264", "-pix_fmt", "yuv420p"]);
  const out = await forImessage({ name: "tenor.mp4", mime: "video/mp4", asGif: true, data: mp4 });
  assert.equal(out.name, "tenor.gif");
  assert.equal(out.mime, "image/gif");
  assert.equal(out.data.subarray(0, 3).toString("latin1"), "GIF");
  const still = await forImessage({ name: "tenor.mp4", mime: "video/mp4", data: mp4 });
  assert.equal(still.name, "tenor.mp4");
});

const spinner = JSON.stringify({ v: "5.5.2", fr: 30, ip: 0, op: 30, w: 100, h: 100, nm: "t", ddd: 0, assets: [], layers: [{ ddd: 0, ind: 1, ty: 4, nm: "s", sr: 1, ks: { o: { a: 0, k: 100 }, r: { a: 1, k: [{ t: 0, s: [0], i: { x: [0.5], y: [1] }, o: { x: [0.5], y: [0] } }, { t: 30, s: [90] }] }, p: { a: 0, k: [50, 50, 0] }, a: { a: 0, k: [0, 0, 0] }, s: { a: 0, k: [100, 100, 100] } }, ao: 0, shapes: [{ ty: "gr", it: [{ ty: "rc", d: 1, s: { a: 0, k: [40, 40] }, p: { a: 0, k: [0, 0] }, r: { a: 0, k: 0 } }, { ty: "fl", c: { a: 0, k: [1, 0, 0, 1] }, o: { a: 0, k: 100 } }, { ty: "tr", p: { a: 0, k: [0, 0] }, a: { a: 0, k: [0, 0] }, s: { a: 0, k: [100, 100] }, r: { a: 0, k: 0 }, o: { a: 0, k: 100 } }] }], ip: 0, op: 30, st: 0, bm: 0 }] });
const lottieReady = spawnSync(process.env.LOTTIE_PYTHON ?? "python3", ["-c", "import rlottie_python"]).status === 0 && spawnSync("ffmpeg", ["-version"]).status === 0;

test("a Lottie sticker becomes a looping GIF for iMessage", { skip: lottieReady ? false : "needs python3 with rlottie-python and ffmpeg" }, async () => {
  const out = await forImessage({ name: "Wave.json", mime: "application/json", lottie: true, data: Buffer.from(spinner) });
  assert.equal(out.name, "Wave.gif");
  assert.equal(out.mime, "image/gif");
  assert.equal(out.data.subarray(0, 3).toString("latin1"), "GIF");
});

test("a Lottie sticker that cannot be drawn throws, so the caller can fall back to its name", async () => {
  await assert.rejects(() => forImessage({ name: "Bad.json", mime: "application/json", lottie: true, data: Buffer.from("not json") }));
});

// A tiny two-color GIF89a header: 1x1, global color table of 2 entries, then the trailer.
const gifBytes = (loop) => Buffer.concat([Buffer.from("GIF89a", "latin1"), Buffer.from([1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255]), loop ?? Buffer.alloc(0), Buffer.from([0x3b])]);

test("a GIF with no loop marker gets one that repeats forever", () => {
  const out = loopGifForever(gifBytes());
  const at = out.indexOf("NETSCAPE2.0");
  // 6 header bytes, 7 for the screen descriptor, 6 for the two-color table, then the 3 bytes that open the extension.
  assert.equal(at, 22);
  assert.deepEqual([...out.subarray(at + 11, at + 16)], [3, 1, 0, 0, 0]);
  assert.equal(out.length, gifBytes().length + 19);
  assert.equal(out.at(-1), 0x3b);
});

test("a GIF that loops a set number of times is reset to forever, and one that already loops forever is untouched", () => {
  const once = Buffer.concat([Buffer.from([0x21, 0xff, 0x0b]), Buffer.from("NETSCAPE2.0", "latin1"), Buffer.from([3, 1, 1, 0, 0])]);
  const forever = Buffer.concat([Buffer.from([0x21, 0xff, 0x0b]), Buffer.from("NETSCAPE2.0", "latin1"), Buffer.from([3, 1, 0, 0, 0])]);
  const fixed = loopGifForever(gifBytes(once));
  assert.deepEqual([...fixed.subarray(fixed.indexOf("NETSCAPE2.0") + 11, fixed.indexOf("NETSCAPE2.0") + 16)], [3, 1, 0, 0, 0]);
  const same = gifBytes(forever);
  assert.equal(loopGifForever(same), same);
});

test("data that is not a GIF is returned as it came", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(loopGifForever(png), png);
});

test("a waveform has one byte per slice, scaled so the loudest slice is full height", () => {
  const pcm = Buffer.alloc(2000 * 2);
  for (let index = 0; index < 2000; index += 1) pcm.writeInt16LE(index < 1000 ? 1000 : 4000, index * 2);
  const bars = Buffer.from(waveformFromPcm(pcm, 4), "base64");
  assert.deepEqual([...bars], [64, 64, 255, 255]);
  assert.equal(Buffer.from(waveformFromPcm(Buffer.alloc(0)), "base64").length, 1);
  assert.equal(Buffer.from(waveformFromPcm(pcm), "base64").length, 256);
});

test("BlueBubbles' AAC copy of a voice note, labelled MP3, is named for what it is", () => {
  const m4a = Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from("ftypM4A "), Buffer.alloc(16)]);
  const fixed = nameFromBytes({ name: "Audio Message.caf", mime: "audio/mp3", data: m4a });
  assert.equal(fixed.name, "Audio Message.m4a");
  assert.equal(fixed.mime, "audio/mp4");
});

test("a recorded voice note becomes an Ogg Opus voice message with a length and a waveform", needsFfmpeg, async () => {
  const source = make("note.ogg", ["-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "libopus", "-ar", "24000", "-ac", "1"]);
  const voice = await voiceForDiscord({ name: "Audio Message.caf", mime: "audio/x-caf", data: source });
  assert.equal(voice.name, "voice-message.ogg");
  assert.equal(voice.data.subarray(0, 4).toString("latin1"), "OggS");
  assert.ok(voice.duration > 1.8 && voice.duration < 2.3, `duration ${voice.duration}`);
  assert.ok(Buffer.from(voice.waveform, "base64").length > 10);
});

// Some ffmpeg builds cannot write Opus into a CAF file; the bridge's image can, and that is where this runs.
const cafOpus = hasFfmpeg && spawnSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=duration=0.2", "-c:a", "libopus", join(dir, "probe.caf")]).status === 0;

test("a Discord voice message becomes an Opus CAF voice note named like Messages' own", { skip: cafOpus ? false : "this ffmpeg cannot write Opus into CAF" }, async () => {
  const ogg = make("voice.ogg", ["-f", "lavfi", "-i", "sine=frequency=330:duration=2", "-c:a", "libopus"]);
  const ready = await forImessage({ name: "voice-message.ogg", mime: "audio/ogg", voice: true, data: ogg });
  assert.equal(ready.name, "Audio Message.caf");
  assert.equal(ready.voice, true);
  assert.equal(ready.data.subarray(0, 4).toString("latin1"), "caff");
});

test("an ordinary Ogg clip still becomes an MP3 and is not marked as a voice note", needsFfmpeg, async () => {
  const ogg = make("clip.ogg", ["-f", "lavfi", "-i", "sine=frequency=330:duration=1", "-c:a", "libopus"]);
  const plain = await forImessage({ name: "clip.ogg", mime: "audio/ogg", data: ogg });
  assert.equal(plain.name, "clip.mp3");
  assert.equal(plain.voice, undefined);
});
