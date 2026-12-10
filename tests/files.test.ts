import { beforeEach, describe, expect, it, vi } from "vitest";
import { FILE_MAX_BYTES, FILE_MAX_PER_SOURCE, FILE_TTL_DAYS } from "../src/files";
import type { Env } from "../src/types";
import { ADMIN, useHub } from "./harness";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

const pdf = (size: number): Uint8Array => {
  const bytes = new Uint8Array(size);
  bytes.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
  for (let i = 5; i < size; i++) bytes[i] = i % 251;
  return bytes;
};

describe("public files", () => {
  const h = useHub(Hub);
  let token: string;

  const upload = (name: string, body: Uint8Array | string, bearer: string | null = token) =>
    h.hub.fetch(new Request(`https://cresset.test/v1/files/${name}`, { method: "PUT", body: typeof body === "string" ? body : body.slice().buffer as ArrayBuffer, headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} }));
  const get = (path: string) => h.hub.fetch(new Request(`https://cresset.test${path}`));

  beforeEach(async () => {
    h.boot();
    token = await h.sourceToken("reports");
  });

  it("stores a PDF and serves the same bytes at an unguessable public link", async () => {
    const bytes = pdf(4096);
    const response = await upload("nightly-report.pdf", bytes);
    expect(response.status).toBe(201);
    const made = await response.json<{ id: string; url: string; bytes: number; content_type: string; expires_at: string }>();
    expect(made).toMatchObject({ bytes: 4096, content_type: "application/pdf" });
    expect(made.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(made.url).toBe(`https://cresset.example.com/f/${made.id}/nightly-report.pdf`);
    expect(Date.parse(made.expires_at) - Date.now()).toBe(FILE_TTL_DAYS * 86_400_000);

    const served = await get(`/f/${made.id}/nightly-report.pdf`);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("application/pdf");
    expect(served.headers.get("content-disposition")).toBe('inline; filename="nightly-report.pdf"');
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(served.headers.get("content-security-policy")).toContain("sandbox");
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(bytes);
  });

  it("keeps a file larger than one database row intact", async () => {
    const bytes = pdf(2_500_000);
    const made = await (await upload("big.pdf", bytes)).json<{ id: string }>();
    const rows = h.db.prepare("SELECT COUNT(*) AS n FROM file_chunks WHERE id = ?").get(made.id) as { n: number };
    expect(rows.n).toBe(3);
    expect(new Uint8Array(await (await get(`/f/${made.id}/big.pdf`)).arrayBuffer())).toEqual(bytes);
  });

  it("needs a source token, and an admin token is refused like it is for events", async () => {
    expect((await upload("a.pdf", pdf(100), null)).status).toBe(401);
    expect((await upload("a.pdf", pdf(100), "crs_" + "x".repeat(43))).status).toBe(401);
    expect((await upload("a.pdf", pdf(100), ADMIN)).status).toBe(401);
  });

  it("serves only PDF and image types whose first bytes match, and keeps HTML and text private", async () => {
    for (const [name, body] of [["notes.txt", "hello"], ["page.html", "<html></html>"]] as const) {
      const made = await (await upload(name, body)).json<{ id: string; url: string | null }>();
      expect(made.url).toBeNull();
      expect((await get(`/f/${made.id}/${name}`)).status).toBe(404);
    }
    expect((await upload("fake.pdf", "<script>alert(1)</script>")).status).toBe(415);
    expect((await upload("no-extension", pdf(50))).status).toBe(415);
    expect((await upload("..pdf", pdf(50))).status).toBe(415);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    expect((await upload("shot.png", png)).status).toBe(201);
    expect((await upload("shot.jpg", jpeg)).status).toBe(201);
    expect((await upload("shot.webp", webp)).status).toBe(201);
    expect((await upload("wrong.png", jpeg)).status).toBe(415);
  });

  it("rejects an empty or oversized body", async () => {
    expect((await upload("empty.pdf", new Uint8Array())).status).toBe(400);
    expect((await upload("huge.pdf", pdf(FILE_MAX_BYTES + 1))).status).toBe(413);
    expect((await upload("limit.pdf", pdf(FILE_MAX_BYTES))).status).toBe(201);
  });

  it("stops accepting files from a source that holds too many, and frees room when old ones expire", async () => {
    for (let i = 0; i < FILE_MAX_PER_SOURCE; i++) expect((await upload(`f${i}.pdf`, pdf(20))).status).toBe(201);
    expect(await (await upload("one-more.pdf", pdf(20))).json()).toEqual({ error: "file_limit" });
    h.minutes((FILE_TTL_DAYS * 24 * 60) + 5);
    expect((await upload("after-expiry.pdf", pdf(20))).status).toBe(201);
    expect((h.db.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number }).n).toBe(1);
  });

  it("answers 404 for an unknown, malformed, or expired id without needing a token", async () => {
    const made = await (await upload("old.pdf", pdf(100))).json<{ id: string }>();
    expect((await get(`/f/${"A".repeat(22)}/old.pdf`)).status).toBe(404);
    expect((await get("/f/short/old.pdf")).status).toBe(404);
    expect((await get(`/f/${made.id}/old.pdf`)).status).toBe(200);
    h.minutes(FILE_TTL_DAYS * 24 * 60 + 1);
    expect((await get(`/f/${made.id}/old.pdf`)).status).toBe(404);
  });
});
