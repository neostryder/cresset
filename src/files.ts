/** Public files a sender hands to Cresset so a post can link to them: a nightly PDF, a screenshot. Stored in the Hub's own database. */

export const FILE_MAX_BYTES = 5 * 1024 * 1024;
/** One database row holds at most this much, which stays well under the platform's row size limit. */
export const FILE_CHUNK_BYTES = 1024 * 1024;
export const FILE_TTL_DAYS = 30;
export const FILE_MAX_PER_SOURCE = 60;

const TYPES: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", html: "text/html", txt: "text/plain" };

/** HTML and text are report bodies for a mail delivery. They are stored for the email channel only and are never served at a public link. */
const PRIVATE_TYPES: readonly string[] = ["text/html", "text/plain"];

/** Whether a file of this media type may be fetched at /f/. A sender can also mark any file private when it uploads it, such as a report's PDF. */
export function servable(type: string): boolean {
  return !PRIVATE_TYPES.includes(type);
}

export const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** The media type for a file name, from its extension, or undefined when the extension is not one Cresset serves. */
export function fileType(name: string): string | undefined {
  if (!FILE_NAME.test(name)) return undefined;
  const dot = name.lastIndexOf(".");
  return dot < 0 ? undefined : TYPES[name.slice(dot + 1).toLowerCase()];
}

/** Whether the first bytes match the media type, so a renamed page or script is never served as a PDF or an image. */
export function looksLike(type: string, bytes: Uint8Array): boolean {
  const starts = (...head: number[]): boolean => head.every((value, index) => bytes[index] === value);
  if (type === "application/pdf") return starts(0x25, 0x50, 0x44, 0x46, 0x2d);
  if (type === "image/png") return starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  if (type === "image/jpeg") return starts(0xff, 0xd8, 0xff);
  if (type === "image/webp") return starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
  if (type === "text/html") {
    const head = new TextDecoder().decode(bytes.slice(0, 256)).trimStart();
    return head.startsWith("<");
  }
  if (type === "text/plain") return !bytes.slice(0, 1024).includes(0);
  return false;
}

/** Standard base64 of a byte array, built in slices so a 5 MiB attachment does not overflow the argument limit. */
export function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) text += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(text);
}

/** An unguessable id: 16 random bytes, URL-safe. */
export function newFileId(): string {
  const raw = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const FILE_ID = /^[A-Za-z0-9_-]{22}$/;

export function splitChunks(bytes: Uint8Array): ArrayBuffer[] {
  const chunks: ArrayBuffer[] = [];
  for (let offset = 0; offset < bytes.length; offset += FILE_CHUNK_BYTES) chunks.push(bytes.slice(offset, offset + FILE_CHUNK_BYTES).buffer as ArrayBuffer);
  return chunks;
}

export function joinChunks(chunks: (ArrayBuffer | Uint8Array)[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    const part = new Uint8Array(chunk);
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A response header value safe for a quoted file name, since names are already limited to letters, digits, dot, dash, and underscore. */
export function fileHeaders(type: string, name: string, bytes: number): Record<string, string> {
  return {
    "Content-Type": type,
    "Content-Length": String(bytes),
    "Content-Disposition": `inline; filename="${name}"`,
    "Cache-Control": "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "X-Robots-Tag": "noindex",
  };
}
