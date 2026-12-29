import { decisionOptions, optionLabel } from "./decision";
import type { Decision, Investigation, StoredEvent } from "./types";
import { TIER_NAMES } from "./tier";

export type TelegramResult = {
  status: "sent" | "failed";
  detail: string;
  messageId?: number;
  code: number;
};

export function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function fit(value: string, limit: number): string {
  const escaped = escapeHtml(value);
  if (escaped.length <= limit) return escaped;
  let result = "";
  for (const character of value) {
    const next = escapeHtml(character);
    if (result.length + next.length + 3 > limit) break;
    result += next;
  }
  return `${result}...`;
}

export type MessageEvent = StoredEvent & { investigation?: Investigation | undefined };

function stateLine(event: MessageEvent): string | undefined {
  switch (event.state) {
    case "investigating": {
      const agent = event.investigation?.agent;
      return `State: investigating${agent ? ` (${escapeHtml(agent)})` : ""}`;
    }
    case "snoozed":
      return `State: snoozed until ${escapeHtml(event.snoozed_until ?? "later")}`;
    case "resolved":
      return `RESOLVED: ${escapeHtml(event.resolved_at ?? "")}${event.resolution ? ` ${fit(event.resolution, 400)}` : ""}`;
    default:
      return event.investigation?.state === "requested" ? "Investigation: requested, waiting for a runner" : undefined;
  }
}

function keyboard(event: MessageEvent): { text: string; callback_data: string }[][] {
  const ack = { text: "Ack", callback_data: `ack:${event.id}` };
  const snooze = { text: "Snooze 4h", callback_data: `snz:${event.id}` };
  const investigate = { text: "Investigate", callback_data: `inv:${event.id}` };
  const requested = event.investigation?.state === "requested";
  switch (event.state) {
    case "open": return [requested ? [ack, snooze] : [ack, snooze, investigate]];
    case "acked": case "snoozed": return requested ? [] : [[investigate]];
    default: return [];
  }
}

/** A notice reads as a message: the title, then the body with its line breaks, then any link. No host, component, or count lines. */
function formatNotice(event: MessageEvent): { text: string; parse_mode: "HTML"; reply_markup: { inline_keyboard: { text: string; callback_data: string }[][] } } {
  const lines = [`<b>${fit(event.title, 480)}</b>`, "", fit(event.body ?? event.description, 3200)];
  if (event.link) lines.push("", fit(event.link, 500));
  if (event.acked_at) lines.push("", `ACKED: ${escapeHtml(event.acked_at)}`);
  const state = stateLine(event);
  if (state) lines.push(state);
  return { text: lines.join("\n"), parse_mode: "HTML", reply_markup: { inline_keyboard: event.state === "open" ? [[{ text: "Ack", callback_data: `ack:${event.id}` }]] : [] } };
}

export function formatMessage(event: MessageEvent): { text: string; parse_mode: "HTML"; reply_markup: { inline_keyboard: { text: string; callback_data: string }[][] } } {
  if (event.kind === "notice") return formatNotice(event);
  const lines = [
    `<b>${TIER_NAMES[event.tier].toUpperCase()}</b>`,
    `<b>${fit(event.title, 480)}</b>`,
    `Host: ${fit(event.host, 240)}`,
    `Component: ${fit(event.component, 160)}`,
    `Count: ${event.count}`,
    fit(event.description, 1200),
    `Assessment: ${event.assessment}`,
  ];
  if (event.owner) lines.push(`Owner: ${fit(event.owner, 160)}`);
  if (event.next_step) lines.push(`Next step: ${fit(event.next_step, 600)}`);
  if (event.origin) lines.push(`Origin: ${fit(event.origin, 300)}`);
  if (event.acked_at) lines.push(`ACKED: ${escapeHtml(event.acked_at)}`);
  const state = stateLine(event);
  if (state) lines.push(state);
  lines.push(`ID: <code>${escapeHtml(event.id)}</code>`);
  let text = lines.join("\n");
  if (event.evidence_tail) {
    const budget = 4096 - text.length - "\n<pre></pre>".length;
    text += `\n<pre>${fit(event.evidence_tail, budget)}</pre>`;
  }
  return {
    text,
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: keyboard(event) },
  };
}

export async function telegramCall(token: string, method: string, body: Record<string, unknown>, fetcher: typeof fetch = fetch): Promise<TelegramResult> {
  try {
    const response = await fetcher(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (method === "editMessageText" && response.status === 400) {
      const error = await response.json().catch(() => null) as { ok?: unknown; error_code?: unknown; description?: unknown } | null;
      if (error?.ok === false && error.error_code === 400 && typeof error.description === "string"
        && /^Bad Request: message is not modified(?::|$)/.test(error.description)) {
        return { status: "sent", detail: "unchanged", code: 200 };
      }
    }
    if (!response.ok) return { status: "failed", detail: `http_${response.status}`, code: response.status };
    const data: unknown = await response.json();
    if (typeof data !== "object" || data === null || !("ok" in data)) {
      return { status: "failed", detail: "invalid_response", code: 502 };
    }
    if (data.ok !== true) {
      const code = "error_code" in data && typeof data.error_code === "number" ? data.error_code : 502;
      return { status: "failed", detail: `api_${code}`, code };
    }
    const result = "result" in data ? data.result : undefined;
    if (method === "sendMessage") {
      if (typeof result !== "object" || result === null || !("message_id" in result) || typeof result.message_id !== "number" || !Number.isSafeInteger(result.message_id) || result.message_id <= 0) {
        return { status: "failed", detail: "invalid_response", code: 502 };
      }
      return { status: "sent", detail: "ok", messageId: result.message_id, code: 200 };
    }
    return { status: "sent", detail: "ok", code: 200 };
  } catch (error) {
    return { status: "failed", detail: error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : "network", code: 502 };
  }
}

export function sendMessage(token: string, chatId: string, event: MessageEvent, silent: boolean, fetcher: typeof fetch = fetch): Promise<TelegramResult> {
  return telegramCall(token, "sendMessage", { chat_id: chatId, ...formatMessage(event), disable_notification: silent }, fetcher);
}

export function editMessageText(token: string, chatId: string, event: MessageEvent, fetcher: typeof fetch = fetch): Promise<TelegramResult> {
  return telegramCall(token, "editMessageText", { chat_id: chatId, message_id: event.telegram_message_id, ...formatMessage(event) }, fetcher);
}

type Button = { text: string; callback_data: string };

function decisionKeyboard(decision: Decision): Button[][] {
  if (decision.state !== "open") return [];
  const options = decisionOptions(decision);
  const rows = options.map((option, index) => [{ text: option.label, callback_data: `dec:${decision.id}:${index}` }]);
  return [...rows, [{ text: "Dismiss", callback_data: `dsm:${decision.id}` }]];
}

function decisionState(decision: Decision): string | undefined {
  const who = decision.answered_by ? ` via ${escapeHtml(decision.answered_by)}` : "";
  switch (decision.state) {
    case "answered": {
      const label = optionLabel(decision);
      const text = decision.answer_text ? ` ${fit(decision.answer_text, 400)}` : "";
      return `ANSWERED${who}: ${label ? fit(label, 120) : "in your own words"}${text}`;
    }
    case "defaulted": return `DECIDED BY DEFAULT: ${fit(optionLabel(decision) ?? "", 120)}`;
    case "dismissed": return `DISMISSED${who}`;
    default:
      return decision.escalated_at ? `OVERDUE: no answer since ${escapeHtml(decision.expires_at)}` : undefined;
  }
}

export function formatDecision(decision: Decision): { text: string; parse_mode: "HTML"; reply_markup: { inline_keyboard: Button[][] } } {
  const options = decisionOptions(decision);
  const lines = [
    `<b>${decision.escalated_at && decision.state === "open" ? "DECISION OVERDUE" : "DECISION NEEDED"}</b>`,
    `<b>${fit(decision.title, 480)}</b>`,
    `Project: ${fit(decision.project, 160)}`,
    `From: ${fit(decision.source, 120)}`,
  ];
  if (decision.description) lines.push(fit(decision.description, 1200));
  lines.push(...options.map((option, index) => `${index + 1}. ${fit(option.label, 200)}`));
  if (decision.source_url) lines.push(`Link: ${fit(decision.source_url, 500)}`);
  if (decision.state === "open") {
    lines.push(`Decide by: ${escapeHtml(decision.expires_at)}`);
    if (decision.default_option && decision.default_at) lines.push(`Default if unanswered by ${escapeHtml(decision.default_at)}: ${fit(options.find((option) => option.id === decision.default_option)?.label ?? "", 120)}`);
    if (decision.allow_text) lines.push("Reply to this message to answer in your own words.");
    lines.push("React with a thumbs up to pick the first option, or a thumbs down to pick the second.");
  }
  const state = decisionState(decision);
  if (state) lines.push(state);
  lines.push(`ID: <code>${escapeHtml(decision.id)}</code>`);
  return { text: lines.join("\n"), parse_mode: "HTML", reply_markup: { inline_keyboard: decisionKeyboard(decision) } };
}

export function sendDecision(token: string, chatId: string, decision: Decision, fetcher: typeof fetch = fetch): Promise<TelegramResult> {
  return telegramCall(token, "sendMessage", { chat_id: chatId, ...formatDecision(decision), disable_notification: false }, fetcher);
}

export function editDecision(token: string, chatId: string, decision: Decision, fetcher: typeof fetch = fetch): Promise<TelegramResult> {
  return telegramCall(token, "editMessageText", { chat_id: chatId, message_id: decision.telegram_message_id, ...formatDecision(decision) }, fetcher);
}

export function sendStatus(token: string, chatId: string, text: string, replyTo: number | null, silent: boolean, fetcher: typeof fetch = fetch): Promise<TelegramResult> {
  return telegramCall(token, "sendMessage", { chat_id: chatId, text: text.slice(0, 4096), disable_notification: silent, ...(replyTo === null ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }) }, fetcher);
}

export function answerCallbackQuery(token: string, callbackId: string, fetcher: typeof fetch = fetch): Promise<TelegramResult> {
  return telegramCall(token, "answerCallbackQuery", { callback_query_id: callbackId }, fetcher);
}

export function setWebhook(token: string, secret: string, url: string, fetcher: typeof fetch = fetch): Promise<TelegramResult> {
  return telegramCall(token, "setWebhook", { url, secret_token: secret, allowed_updates: ["callback_query", "message", "message_reaction"] }, fetcher);
}
