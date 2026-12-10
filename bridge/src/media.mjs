import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Makes a file fit where it is going instead of leaving it behind. Discord and iMessage disagree about formats and size: an iPhone's HEVC video does not play in a
 * browser, Discord caps an upload by server level, WebP and Ogg voice notes do not open in iMessage, and an animated emoji is a picture that has to stay moving. Each
 * of those is converted with ffmpeg, and a file is dropped to a note only after a conversion has been tried and failed.
 */

const MB = 1024 * 1024;
export const IMESSAGE_LIMIT = 90 * MB;

const MEDIA_HOST = /^(?:cdn\.discordapp\.com|media\.discordapp\.net|(?:media\d*|c)\.tenor\.com|media\d*\.giphy\.com|(?:media|cdn|static)\.klipy\.com|(?:giant|thumbs)\.gfycat\.com|i\.imgur\.com)$/;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

export async function downloadDiscordMedia(input, { limit = IMESSAGE_LIMIT, fetcher = fetch } = {}) {
  let url = new URL(input);
  const signal = AbortSignal.timeout(60_000);
  for (let hops = 0; ; hops += 1) {
    if (url.protocol !== "https:" || url.port || url.username || url.password || !MEDIA_HOST.test(url.hostname)) throw new Error("media URL is outside the allowed HTTPS hosts");
    const response = await fetcher(url, { redirect: "manual", signal });
    if (REDIRECT_STATUS.has(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location || hops >= 3) throw new Error("media redirect limit reached or location missing");
      url = new URL(location, url);
      continue;
    }
    if (!response.ok || Number(response.headers.get("content-length")) > limit) {
      await response.body?.cancel();
      if (!response.ok) throw new Error(`download answered ${response.status}`);
      throw new Error("media download exceeds the byte limit");
    }
    if (!response.body) throw new Error("media download has no body");
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > limit) throw new Error("media download exceeds the byte limit");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  }
}

/** What a Discord server accepts per uploaded file, by boost level, kept a little under so a retry is not needed. */
export function discordUploadLimit(premiumTier = 0) {
  const mb = { 0: 10, 1: 10, 2: 50, 3: 100 }[premiumTier] ?? 10;
  return Math.floor(mb * MB * 0.95);
}

function run(command, args, timeoutMs = 240_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err = (err + chunk).slice(-600)));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${command} exited ${code}: ${err.trim().split("\n").pop()}`));
    });
  });
}

const extension = (name) => (/\.([A-Za-z0-9]{1,5})$/.exec(String(name ?? ""))?.[1] ?? "").toLowerCase();
const stem = (name) => String(name ?? "file").replace(/\.[A-Za-z0-9]{1,5}$/, "") || "file";
const kind = (file) => {
  const mime = String(file.mime ?? "").toLowerCase();
  const ext = extension(file.name);
  if (mime.startsWith("video/") || ["mov", "mp4", "m4v", "webm", "hevc", "mkv"].includes(ext)) return "video";
  if (mime.startsWith("audio/") || ["caf", "m4a", "mp3", "ogg", "opus", "wav", "aac", "flac"].includes(ext)) return "audio";
  if (mime.startsWith("image/") || ["jpg", "jpeg", "png", "gif", "webp", "avif", "heic", "heif", "bmp", "tif", "tiff"].includes(ext)) return "image";
  return "other";
};

/** Whether the bytes are an animated WebP or an animated PNG, which a plain format swap would flatten to one frame. */
export function isAnimatedImage(data) {
  const head = data.subarray(0, 4096);
  return head.includes("ANIM") || head.includes("acTL");
}

async function convert(file, outName, makeArgs, limit) {
  const dir = await mkdtemp(join(tmpdir(), "bridge-media-"));
  try {
    const input = join(dir, `in.${extension(file.name) || "bin"}`);
    const output = join(dir, outName);
    await writeFile(input, file.data);
    for (const [index, args] of makeArgs.entries()) {
      await run("ffmpeg", ["-y", "-v", "error", "-i", input, ...args(dir), output]);
      const size = (await stat(output)).size;
      if (limit === undefined || size <= limit || index === makeArgs.length - 1) {
        const data = await readFile(output);
        return { data, size };
      }
    }
    throw new Error("no conversion produced a file");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seconds(file) {
  const dir = await mkdtemp(join(tmpdir(), "bridge-probe-"));
  try {
    const input = join(dir, `in.${extension(file.name) || "bin"}`);
    await writeFile(input, file.data);
    const value = Number.parseFloat(await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", input], 30_000));
    return Number.isFinite(value) && value > 0 ? value : 10;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function looksLikeGif(file) {
  return Buffer.isBuffer(file.data) && file.data.subarray(0, 3).toString("latin1") === "GIF";
}

/** H.264 and AAC in an MP4 plays everywhere. The first pass keeps quality; later passes aim a bitrate at the size limit and shrink the picture. */
async function toMp4(file, limit) {
  const duration = await seconds(file);
  const scale = (width) => ["-vf", `scale='min(${width},iw)':-2,format=yuv420p`];
  const common = ["-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", "-map_metadata", "-1"];
  const budget = (fraction) => Math.max(120_000, Math.floor((limit * 8 * fraction) / duration - 96_000));
  const passes = [() => [...scale(1280), ...common, "-crf", "26"]];
  if (limit !== undefined) {
    passes.push(() => [...scale(960), ...common, "-b:v", String(budget(0.9)), "-maxrate", String(budget(0.9)), "-bufsize", String(budget(0.9) * 2)]);
    passes.push(() => [...scale(640), ...common, "-b:v", String(budget(0.7)), "-maxrate", String(budget(0.7)), "-bufsize", String(budget(0.7) * 2)]);
  }
  return convert(file, "out.mp4", passes, limit);
}

async function shrinkImage(file, limit) {
  const jpeg = (width, quality) => () => ["-vf", `scale='min(${width},iw)':-2`, "-frames:v", "1", "-q:v", String(quality)];
  return convert(file, "out.jpg", [jpeg(3000, 4), jpeg(2000, 8), jpeg(1280, 12), jpeg(800, 18)], limit);
}

async function toMp3(file, bitrate = "96k") {
  return convert(file, "out.mp3", [() => ["-vn", "-c:a", "libmp3lame", "-b:a", bitrate]]);
}

async function toGif(file) {
  return convert(file, "out.gif", [() => ["-vf", "split[a][b];[a]palettegen=reserve_transparent=1[p];[b][p]paletteuse", "-loop", "0"]]);
}

/** A short silent clip, such as the video behind a Tenor or Giphy link, as an animated GIF that plays and loops inline in iMessage, trying smaller settings until it is a fair size. */
async function clipToGif(file, limit) {
  const gif = (width, fps) => () => ["-an", "-vf", `fps=${fps},scale='min(${width},iw)':-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=256:stats_mode=diff[p];[b][p]paletteuse=dither=sierra2_4a:diff_mode=rectangle`, "-loop", "0"];
  return convert(file, "out.gif", [gif(480, 15), gif(360, 12), gif(240, 10)], limit);
}

async function toPng(file) {
  return convert(file, "out.png", [() => ["-frames:v", "1"]]);
}

/**
 * A HEIC picture as a PNG that keeps its transparency. A HEIC sticker stores its alpha as a second image next to the color one, which a plain conversion throws away (the
 * background turns black), so the two are merged first. A HEIC with no second image is converted as it is.
 */
export async function heicToPng(data) {
  const dir = await mkdtemp(join(tmpdir(), "bridge-heic-"));
  try {
    const input = join(dir, "in.heic");
    const output = join(dir, "out.png");
    await writeFile(input, data);
    try {
      await run("ffmpeg", ["-y", "-v", "error", "-i", input, "-filter_complex", "[0:v:0][0:v:1]alphamerge", "-frames:v", "1", output]);
    } catch {
      await run("ffmpeg", ["-y", "-v", "error", "-i", input, "-map", "0:v:0", "-frames:v", "1", output]);
    }
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const NETSCAPE = Buffer.from([0x21, 0xff, 0x0b, ...Buffer.from("NETSCAPE2.0", "latin1"), 0x03, 0x01]);

/**
 * A GIF that repeats forever. iMessage hands animated GIFs over without the loop marker, and a GIF with no marker plays once; the marker is added (or a count other than
 * "forever" is reset) without touching the picture data. Anything that is not a GIF comes back unchanged.
 */
export function loopGifForever(data) {
  const head = data.subarray(0, 6).toString("latin1");
  if (data.length < 14 || (head !== "GIF89a" && head !== "GIF87a")) return data;
  const found = data.subarray(0, 8192).indexOf(NETSCAPE);
  if (found >= 0) {
    const at = found + NETSCAPE.length;
    if (data[at] === 0 && data[at + 1] === 0) return data;
    const copy = Buffer.from(data);
    copy[at] = 0;
    copy[at + 1] = 0;
    return copy;
  }
  const packed = data[10];
  const tableEnd = 13 + (packed & 0x80 ? 3 * 2 ** ((packed & 7) + 1) : 0);
  const marker = Buffer.concat([NETSCAPE, Buffer.from([0x00, 0x00, 0x00])]);
  const out = Buffer.concat([data.subarray(0, tableEnd), marker, data.subarray(tableEnd)]);
  // Extensions are not allowed in the 87a version, so the header is raised to 89a.
  if (head === "GIF87a") out[4] = 0x39;
  return out;
}

const LOTTIE_SCRIPT = fileURLToPath(new URL("../tools/lottie_frames.py", import.meta.url));

/**
 * A Lottie sticker (Discord's own animated stickers, which have no picture file) as a looping transparent GIF. rlottie renders the vector animation to PNG frames and ffmpeg
 * joins them. The larger size is tried first; a result over the limit is retried smaller.
 */
export async function lottieToGif(json, { limit = 8 * MB, python = process.env.LOTTIE_PYTHON ?? "python3" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "bridge-lottie-"));
  try {
    const input = join(dir, "sticker.json");
    await writeFile(input, json);
    let best;
    for (const [size, fps] of [[320, 20], [240, 15], [160, 12]]) {
      const frames = join(dir, `frames-${size}`);
      const info = JSON.parse((await run(python, [LOTTIE_SCRIPT, input, frames, String(size), String(fps), "100"], 120_000)).trim().split("\n").pop());
      const output = join(dir, `out-${size}.gif`);
      await run("ffmpeg", ["-y", "-v", "error", "-framerate", String(info.fps), "-i", join(frames, "f%04d.png"), "-vf", "split[a][b];[a]palettegen=reserve_transparent=1[p];[b][p]paletteuse", "-loop", "0", output]);
      best = await readFile(output);
      if (best.length <= limit) break;
    }
    return best;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * A file bound for Discord, fitted to the server's upload limit. HEVC and MOV video becomes an H.264 MP4 that plays in a browser; an oversized video is re-encoded to
 * fit, an oversized picture is scaled down, an oversized GIF becomes a silent looping MP4 that Discord plays inline, and long audio is compressed. Returns the file to
 * upload, unchanged when it already works, or throws when nothing fits.
 */
export async function forDiscord(input, limit) {
  const file = looksLikeGif(input) ? { ...input, data: loopGifForever(input.data) } : input;
  const type = kind(file);
  const size = file.data.length;
  const ext = extension(file.name);
  const mime = String(file.mime ?? "").toLowerCase();
  if (type === "video" && (size > limit || ext === "mov" || ext === "hevc" || mime === "video/quicktime")) {
    const out = await toMp4(file, limit);
    if (out.size > limit) throw new Error("video still too large after compression");
    return { ...file, data: out.data, name: `${stem(file.name)}.mp4`, mime: "video/mp4" };
  }
  if (size <= limit) return file;
  if (type === "image" && (ext === "gif" || mime === "image/gif")) {
    const out = await toMp4(file, limit);
    if (out.size > limit) throw new Error("animation still too large after compression");
    return { ...file, data: out.data, name: `${stem(file.name)}.mp4`, mime: "video/mp4" };
  }
  if (type === "image") {
    const out = await shrinkImage(file, limit);
    if (out.size > limit) throw new Error("picture still too large after scaling");
    return { ...file, data: out.data, name: `${stem(file.name)}.jpg`, mime: "image/jpeg" };
  }
  if (type === "audio") {
    const out = await toMp3(file, "64k");
    if (out.size > limit) throw new Error("audio still too large after compression");
    return { ...file, data: out.data, name: `${stem(file.name)}.mp3`, mime: "audio/mpeg" };
  }
  throw new Error("file is larger than Discord accepts and has no smaller form");
}

/**
 * A file bound for iMessage, in a format iMessage opens. WebP and AVIF pictures become PNG, or GIF when they move; an APNG sticker becomes a GIF; Ogg and Opus voice
 * notes become MP3; WebM video becomes MP4. Anything iMessage already opens passes through untouched, and a conversion that fails leaves the original rather than nothing.
 */
export async function forImessage(file) {
  const type = kind(file);
  const ext = extension(file.name);
  const mime = String(file.mime ?? "").toLowerCase();
  try {
    if (file.lottie) {
      const gif = await lottieToGif(file.data);
      return { ...file, data: gif, name: `${stem(file.name)}.gif`, mime: "image/gif" };
    }
    if (file.asGif && type === "video") {
      const out = await clipToGif(file, 12 * MB);
      if (out.size <= 12 * MB) return { ...file, data: out.data, name: `${stem(file.name)}.gif`, mime: "image/gif" };
    }
    if (type === "image" && (ext === "webp" || ext === "avif" || mime === "image/webp" || mime === "image/avif")) {
      const moving = isAnimatedImage(file.data);
      const out = moving ? await toGif(file) : await toPng(file);
      return { ...file, data: out.data, name: `${stem(file.name)}.${moving ? "gif" : "png"}`, mime: moving ? "image/gif" : "image/png" };
    }
    if (type === "image" && ext === "png" && isAnimatedImage(file.data)) {
      const out = await toGif(file);
      return { ...file, data: out.data, name: `${stem(file.name)}.gif`, mime: "image/gif" };
    }
    if (file.voice && type === "audio") return await voiceForImessage(file);
    if (type === "audio" && (ext === "ogg" || ext === "opus" || mime === "audio/ogg" || mime === "audio/opus" || mime === "audio/webm")) {
      const out = await toMp3(file);
      return { ...file, data: out.data, name: `${stem(file.name)}.mp3`, mime: "audio/mpeg" };
    }
    if (type === "video" && (ext === "webm" || mime === "video/webm" || ext === "mkv")) {
      const out = await toMp4(file);
      return { ...file, data: out.data, name: `${stem(file.name)}.mp4`, mime: "video/mp4" };
    }
  } catch (error) {
    // The raw animation file means nothing to a reader, so a Lottie that cannot be drawn is left to the caller's fallback.
    if (file.lottie) throw error;
    console.error(`could not convert ${file.name} for iMessage, sending it as is: ${error.message}`);
  }
  return file;
}

/**
 * The bars Discord draws under a voice message: up to 256 bytes, each the loudest sample in its slice of the recording, scaled so the loudest slice is full height.
 * `pcm` is signed 16-bit little-endian mono audio. Returned as base64, the form Discord takes.
 */
export function waveformFromPcm(pcm, bins = 256) {
  const count = Math.floor(pcm.length / 2);
  if (count === 0) return Buffer.from([0]).toString("base64");
  const size = Math.min(bins, count);
  const peaks = new Array(size).fill(0);
  for (let index = 0; index < count; index += 1) {
    const bin = Math.min(size - 1, Math.floor((index * size) / count));
    const level = Math.abs(pcm.readInt16LE(index * 2));
    if (level > peaks[bin]) peaks[bin] = level;
  }
  let top = 1;
  for (const peak of peaks) if (peak > top) top = peak;
  return Buffer.from(peaks.map((peak) => Math.round((255 * peak) / top))).toString("base64");
}

/**
 * An iMessage voice note as a Discord voice message: Ogg Opus (the one format Discord's voice player takes), with the length and the waveform Discord shows beside the
 * play button. The iPhone's own file is Opus in a CAF wrapper, which cannot simply be re-wrapped, so it is re-encoded.
 */
export async function voiceForDiscord(file) {
  const ogg = await convert(file, "out.ogg", [() => ["-vn", "-c:a", "libopus", "-b:a", "32k", "-ar", "48000", "-ac", "1", "-application", "voip", "-map_metadata", "-1"]]);
  const pcm = await convert(file, "out.raw", [() => ["-vn", "-f", "s16le", "-ac", "1", "-ar", "8000"]]);
  const duration = await seconds({ name: "voice.ogg", data: ogg.data });
  return { name: "voice-message.ogg", mime: "audio/ogg", data: ogg.data, duration: Math.round(duration * 100) / 100, waveform: waveformFromPcm(pcm.data) };
}

/** A Discord voice message as an iMessage voice note: Opus in a CAF wrapper under the name Messages gives its own recordings, which BlueBubbles sends as an audio message. */
async function voiceForImessage(file) {
  const caf = await convert(file, "out.caf", [() => ["-vn", "-c:a", "libopus", "-b:a", "24k", "-ar", "24000", "-ac", "1", "-map_metadata", "-1"]]);
  return { ...file, data: caf.data, name: "Audio Message.caf", mime: "audio/x-caf", voice: true };
}

/** BlueBubbles hands over a converted file under its old name (a JPEG still called .HEIC, an MP3 still called .caf), so the name and type are corrected from the bytes. */
export function nameFromBytes(file) {
  const head = file.data;
  const jpeg = head[0] === 0xff && head[1] === 0xd8;
  const png = head[0] === 0x89 && head.subarray(1, 4).toString("latin1") === "PNG";
  const mp3 = head.subarray(0, 3).toString("latin1") === "ID3" || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
  const fix = (extensionName, mime) => (extension(file.name) === extensionName ? file : { ...file, name: `${stem(file.name)}.${extensionName}`, mime });
  if (jpeg) return fix("jpg", "image/jpeg");
  if (png) return fix("png", "image/png");
  if (mp3 && kind(file) === "audio") return fix("mp3", "audio/mpeg");
  // BlueBubbles' converted copy of an iPhone voice note is AAC in an MP4 wrapper, labelled MP3.
  const m4a = head.subarray(4, 8).toString("latin1") === "ftyp" && head.subarray(8, 12).toString("latin1") === "M4A ";
  if (m4a && kind(file) === "audio") return fix("m4a", "audio/mp4");
  return file;
}
