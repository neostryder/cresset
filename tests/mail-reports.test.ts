import { beforeEach, describe, expect, it, vi } from "vitest";
import { reportIssue, reportRequest } from "../src/email";
import { toBase64 } from "../src/files";
import { outboundPayload } from "../src/outbound";
import type { Env } from "../src/types";
import { storedEvent } from "./fixtures";
import { ADMIN, secrets, useHub } from "./harness";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected readonly ctx: DurableObjectState, protected readonly env: Env) {}
  },
}));

const { Hub } = await import("../src/hub");

const REPORTS = "reports@example.com";
const HTML = "<!doctype html><html><body><h1>Nightly</h1><p>Report body</p></body></html>";
const TEXT = "Nightly Report body";
const pdf = (size: number): Uint8Array => {
  const bytes = new Uint8Array(size);
  bytes.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
  for (let i = 5; i < size; i++) bytes[i] = i % 251;
  return bytes;
};

describe("report mail", () => {
  const h = useHub(Hub);
  let token: string;

  const put = (name: string, body: Uint8Array | string, bearer: string | null = token, query = "") =>
    h.hub.fetch(new Request(`https://cresset.test/v1/files/${name}${query}`, { method: "PUT", body: typeof body === "string" ? body : body.slice().buffer as ArrayBuffer, headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} }));
  const get = (path: string) => h.hub.fetch(new Request(`https://cresset.test${path}`));
  const upload = async (name: string, body: Uint8Array | string, query = "", bearer: string | null = token): Promise<{ id: string; url: string | null; private: boolean }> =>
    (await put(name, body, bearer, query)).json();
  const post = (mail: Record<string, unknown>, bearer = token, extra: Record<string, unknown> = {}) =>
    h.request("/v1/events", "POST", bearer, { host: "charlie", component: "alert-email", class: "info", severity: "info", title: "Report", description: "Nightly report", kind: "notice", scope: "owner", mail, ...extra });
  const reportRoute = () => h.saveConfig((config) => ({ ...config, rules: [{ id: "reports", name: "Reports", enabled: true, match: { source: "notifier-email" }, route: "email-low", options: { mute: "respect", quiet: "respect" } }, ...config.rules] }));
  const mails = () => h.calls("https://api.forwardemail.net/").map(([, init]) => JSON.parse(String(init?.body)) as { to: string; from: string; subject: string; text?: string; html?: string; attachments?: { filename: string; content: string; encoding: string; contentType: string }[] });

  beforeEach(async () => {
    h.boot({ ...secrets, EMAIL_REPORTS_TO: REPORTS } as Partial<Env>);
    await h.request("/v1/automation", "POST", ADMIN, { owner_digest: { enabled: false } });
    token = await h.sourceToken("notifier-email");
  });

  describe("private files", () => {
    it("keeps an HTML body and a text body private: stored, given an id, and never served", async () => {
      const html = await upload("report.html", HTML);
      expect(html).toMatchObject({ url: null, private: true });
      expect(html.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect((await get(`/f/${html.id}/report.html`)).status).toBe(404);
      const text = await upload("report.txt", TEXT);
      expect(text).toMatchObject({ url: null, private: true });
      expect((await get(`/f/${text.id}/report.txt`)).status).toBe(404);
    });

    it("lets a sender mark a PDF private, while an unmarked PDF is still served", async () => {
      const hidden = await upload("hidden.pdf", pdf(2048), "?private=1");
      expect(hidden).toMatchObject({ url: null, private: true });
      expect((await get(`/f/${hidden.id}/hidden.pdf`)).status).toBe(404);
      const open = await upload("open.pdf", pdf(2048));
      expect(open.private).toBe(false);
      expect((await get(`/f/${open.id}/open.pdf`)).status).toBe(200);
    });

    it("refuses an HTML or text file that does not look like one", async () => {
      expect((await put("fake.html", pdf(64))).status).toBe(415);
      expect((await put("fake.txt", new Uint8Array([65, 0, 66]))).status).toBe(415);
    });
  });

  describe("event ingest", () => {
    it("accepts a report whose files are the sender's own, and stores the mail with the event", async () => {
      const html = await upload("report.html", HTML);
      const text = await upload("report.txt", TEXT);
      const response = await post({ html: html.id, text: text.id, subject: "[Hermes cron] INFO: Nightly" });
      expect(response.status).toBe(201);
      const row = h.db.prepare("SELECT mail FROM events").get() as { mail: string };
      expect(JSON.parse(row.mail)).toEqual({ html: html.id, text: text.id, subject: "[Hermes cron] INFO: Nightly" });
    });

    it("rejects mail with an unknown file, a file of another source, or the wrong kind of file", async () => {
      const html = await upload("report.html", HTML);
      expect(await (await post({ html: "A".repeat(22) })).json()).toEqual({ error: "mail_file_missing" });
      const other = await h.sourceToken("someone-else");
      expect(await (await post({ html: html.id }, other)).json()).toEqual({ error: "mail_file_missing" });
      expect(await (await post({ text: html.id })).json()).toEqual({ error: "mail_file_type" });
      expect((await post({ attachments: [html.id] })).status).toBe(400);
    });

    it("never merges two reports with the same fingerprint, because a merge would drop the second one's mail", async () => {
      const first = await upload("a.html", HTML);
      const second = await upload("b.html", HTML.replace("Nightly", "Morning"));
      const a = await (await post({ html: first.id }, token, { fingerprint: "same" })).json<{ id: string; deduped: boolean }>();
      const b = await (await post({ html: second.id }, token, { fingerprint: "same" })).json<{ id: string; deduped: boolean }>();
      expect(a.deduped).toBe(false);
      expect(b.deduped).toBe(false);
      expect(a.id).not.toBe(b.id);
      expect(h.events("notifier-email").length).toBe(2);
    });
  });

  describe("delivery", () => {
    it("mails the report as written: its subject, both bodies, and the attachment, to the reports address", async () => {
      await reportRoute();
      const html = await upload("report.html", HTML);
      const text = await upload("report.txt", TEXT);
      const attachment = pdf(300_000);
      const file = await upload("Nightly-2026-11-29.pdf", attachment, "?private=1");
      expect((await post({ html: html.id, text: text.id, attachments: [file.id], subject: "[Hermes cron] INFO: Nightly" })).status).toBe(201);
      await h.hub.alarm();
      const sent = mails();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ to: REPORTS, from: "alerts@example.com", subject: "[Hermes cron] INFO: Nightly", html: HTML, text: TEXT });
      expect(sent[0]?.to).not.toBe(secrets.EMAIL_TO);
      expect(sent[0]?.attachments).toEqual([{ filename: "Nightly-2026-11-29.pdf", content: toBase64(attachment), encoding: "base64", contentType: "application/pdf" }]);
      expect(h.upstream.mock.calls.some(([url]) => String(url).startsWith("https://api.telegram.org/"))).toBe(false);
    });

    it("falls back to Telegram, and mails nothing, when the reports address is not set", async () => {
      h.boot({ ...secrets } as Partial<Env>);
      await reportRoute();
      const html = await upload("report.html", HTML);
      await post({ html: html.id, text: (await upload("report.txt", TEXT)).id });
      await h.hub.alarm();
      expect(mails()).toHaveLength(0);
      expect(h.deliveries("fallback")).toEqual([{ status: "sent", detail: "telegram" }]);
    });

    it("sends an ordinary email event to the owner address, exactly as before", async () => {
      await reportRoute();
      expect((await h.request("/v1/events", "POST", token, { host: "charlie", component: "alert-email", class: "info", severity: "info", title: "Plain notice", description: "No mail here", scope: "owner" })).status).toBe(201);
      await h.hub.alarm();
      expect(mails()[0]).toMatchObject({ to: secrets.EMAIL_TO, subject: expect.stringContaining("Plain notice") });
      expect(mails()[0]?.html).toBeUndefined();
    });
  });

  describe("report request", () => {
    const env = { ...secrets, EMAIL_REPORTS_TO: REPORTS };

    it("needs the reports address on top of the usual email setup", () => {
      expect(reportIssue(env)).toBeUndefined();
      expect(reportIssue({ ...secrets })).toBe("reports_not_configured");
      expect(reportIssue({ ...env, EMAIL_REPORTS_TO: "a@example.com, b@example.com" })).toBe("bad_address");
      expect(reportIssue({ ...env, FORWARDEMAIL_API_TOKEN: undefined })).toBe("not_configured");
    });

    it("leaves out the fields a report does not have", async () => {
      const payload = outboundPayload("email", "email-me", await storedEvent());
      const request = reportRequest(env, payload, { text: "Plain only", attachments: [] });
      expect(JSON.parse(String(request.body))).toEqual({ from: "alerts@example.com", to: REPORTS, subject: payload.title, text: "Plain only" });
    });

    it("puts the mail on the payload only for an email delivery of an event that carries it", async () => {
      const event = await storedEvent({ mail: JSON.stringify({ html: "A".repeat(22), attachments: ["B".repeat(22)], subject: "S" }) });
      expect(outboundPayload("email", "email-me", event).mail).toEqual({ html: "A".repeat(22), attachments: ["B".repeat(22)], subject: "S" });
      expect(outboundPayload("imessage", "imessage-me", event).mail).toBeUndefined();
      expect(outboundPayload("email", "email-me", await storedEvent({ mail: "{not json" })).mail).toBeUndefined();
    });
  });

  it("keeps the admin token away from file uploads", async () => {
    expect((await put("report.html", HTML, ADMIN)).status).toBe(401);
  });
});
