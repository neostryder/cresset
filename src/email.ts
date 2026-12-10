import { emailSubject, plainMessage, postWith } from "./outbound";
import type { Fetcher, OutboundPayload, SendResult } from "./outbound";

export const FORWARDEMAIL_URL = "https://api.forwardemail.net/v1/emails";

/** The Worker secrets the email channel needs. Both addresses are settings, never repo text. */
export type EmailEnv = {
  FORWARDEMAIL_API_TOKEN?: string | undefined;
  EMAIL_FROM?: string | undefined;
  EMAIL_TO?: string | undefined;
  EMAIL_REPORTS_TO?: string | undefined;
};

/** A report ready to send: the bodies as text, and each attachment as base64. */
export type LoadedMail = { html?: string; text?: string; attachments: { filename: string; content: string; contentType: string }[]; subject?: string };

const ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

export function emailIssue(env: EmailEnv): string | undefined {
  if (!env.FORWARDEMAIL_API_TOKEN || !env.EMAIL_FROM || !env.EMAIL_TO) return "not_configured";
  return ADDRESS.test(env.EMAIL_FROM) && ADDRESS.test(env.EMAIL_TO) ? undefined : "bad_address";
}

/** The first reason a report cannot be mailed: the usual email setup plus the reports address. */
export function reportIssue(env: EmailEnv): string | undefined {
  const base = emailIssue(env);
  if (base !== undefined) return base;
  if (!env.EMAIL_REPORTS_TO) return "reports_not_configured";
  return ADDRESS.test(env.EMAIL_REPORTS_TO) ? undefined : "bad_address";
}

export function emailReady(env: EmailEnv): boolean {
  return emailIssue(env) === undefined;
}

/** ForwardEmail takes the API token as the user name of HTTP basic auth, with an empty password. */
export function emailRequest(env: EmailEnv, payload: OutboundPayload): RequestInit {
  const auth = btoa(`${env.FORWARDEMAIL_API_TOKEN ?? ""}:`);
  return {
    headers: { "content-type": "application/json", authorization: `Basic ${auth}` },
    body: JSON.stringify({
      from: env.EMAIL_FROM, to: env.EMAIL_TO,
      subject: payload.owner_digest_ids === undefined ? emailSubject(payload) : payload.title,
      text: payload.owner_digest_ids === undefined ? plainMessage(payload, 8000) : [payload.body, payload.link].join("\n\n"),
    }),
  };
}

/** A report as the sender wrote it: its own subject, its HTML and text bodies, and its attachments, sent to the reports address. */
export function reportRequest(env: EmailEnv, payload: OutboundPayload, mail: LoadedMail): RequestInit {
  const auth = btoa(`${env.FORWARDEMAIL_API_TOKEN ?? ""}:`);
  return {
    headers: { "content-type": "application/json", authorization: `Basic ${auth}` },
    body: JSON.stringify({
      from: env.EMAIL_FROM, to: env.EMAIL_REPORTS_TO,
      subject: mail.subject ?? payload.title,
      ...(mail.text === undefined ? {} : { text: mail.text }),
      ...(mail.html === undefined ? {} : { html: mail.html }),
      ...(mail.attachments.length === 0 ? {} : { attachments: mail.attachments.map((file) => ({ filename: file.filename, content: file.content, encoding: "base64", contentType: file.contentType })) }),
    }),
  };
}

export async function sendEmail(env: EmailEnv, payload: OutboundPayload, fetcher: Fetcher = fetch, mail?: LoadedMail): Promise<SendResult> {
  if (mail !== undefined) {
    const reportProblem = reportIssue(env);
    if (reportProblem !== undefined) return { ok: false, detail: reportProblem };
    return postWith(FORWARDEMAIL_URL, reportRequest(env, payload, mail), 30_000, fetcher);
  }
  const issue = emailIssue(env);
  if (issue !== undefined) return { ok: false, detail: issue };
  return postWith(FORWARDEMAIL_URL, emailRequest(env, payload), 15_000, fetcher);
}
