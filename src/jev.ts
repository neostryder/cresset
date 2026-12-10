import { z } from "zod";
import { redactText } from "./redact";
import type { Decision, DecisionOption } from "./types";

export const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const JEV_MODEL = "jev-preview";
export const JEV_CONFIDENCE = 0.8;

const answerSchema = z.object({
  answers: z.object({
    pick: z.object({ choice: z.string().max(16) }),
    sure: z.object({ noul: z.number().min(0).max(1) }),
  }),
});

export type Classified = { option?: DecisionOption; detail: string; status: "sent" | "failed" };

export function classifyRequest(decision: Decision, options: DecisionOption[], reply: string): Record<string, unknown> {
  const criteria: Record<string, string> = {};
  options.forEach((option, index) => {
    criteria[String(index + 1)] = `The reply chooses option ${index + 1}: ${redactText(option.label).slice(0, 200)}`;
  });
  criteria.none = "The reply does not clearly choose one option, asks a question, sets a condition, or chooses several.";
  return {
    model: JEV_MODEL,
    state: {
      decision: { project: decision.project, title: redactText(decision.title), description: decision.description === null ? null : redactText(decision.description).slice(0, 1200) },
      options: options.map((option, index) => ({ number: index + 1, label: redactText(option.label).slice(0, 200) })),
      reply: redactText(reply).slice(0, 1000),
    },
    questions: {
      pick: { type: "choice", instructions: "Which option does the owner's reply choose for this decision request?", criteria },
      sure: {
        type: "noul",
        instructions: "Does the reply clearly accept exactly one of the numbered options with no condition and no extra request?",
        criteria: { true: "The reply plainly selects exactly one option as written.", false: "The reply is ambiguous, conditional, or asks for something else." },
      },
    },
  };
}

const alertAnswerSchema = z.object({
  answers: z.object({
    pick: z.object({ choice: z.enum(["ack", "detail", "none"]) }),
    sure: z.object({ noul: z.number().min(0).max(1) }),
  }),
});

export type AlertRead = { intent?: "ack" | "detail"; detail: string; status: "sent" | "failed" };

/** What the owner's free-form reply asks of one alert: acknowledge it, tell more, or neither. The alert text is redacted first, like every other Jev call. */
export function alertReplyRequest(alert: { title: string; description: string; tier: number }, reply: string): Record<string, unknown> {
  return {
    model: JEV_MODEL,
    state: {
      alert: { title: redactText(alert.title).slice(0, 200), description: redactText(alert.description).slice(0, 800), tier: alert.tier },
      reply: redactText(reply).slice(0, 400),
    },
    questions: {
      pick: {
        type: "choice",
        instructions: "The owner answered an alert message with a short reply. What does the reply ask Cresset to do with that alert?",
        criteria: {
          ack: "The reply says the owner has seen the alert, is handling it, has handled it, or wants it to stop nagging.",
          detail: "The reply asks what happened, asks for more information about the alert, or asks for it to be explained.",
          none: "The reply is about something else, makes a new request, sets a condition, asks for a delay, or is unclear.",
        },
      },
      sure: {
        type: "noul",
        instructions: "Is it clear that the reply is only about this alert and asks for exactly one of the two actions, with no condition and no extra request?",
        criteria: { true: "The reply plainly acknowledges the alert or plainly asks about it, and nothing else.", false: "The reply is ambiguous, conditional, mixed, or about something other than this alert." },
      },
    },
  };
}

export async function classifyAlertReply(key: string | undefined, alert: { title: string; description: string; tier: number }, reply: string, fetcher: typeof fetch = fetch): Promise<AlertRead> {
  if (!key) return { detail: "no_key", status: "failed" };
  try {
    const response = await fetcher(JEV_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(alertReplyRequest(alert, reply)),
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return { detail: `http_${response.status}`, status: "failed" };
    const parsed = alertAnswerSchema.safeParse(await response.json());
    if (!parsed.success) return { detail: "bad_answer", status: "failed" };
    const { pick, sure } = parsed.data.answers;
    if (pick.choice === "none") return { detail: "no_match", status: "sent" };
    if (sure.noul < JEV_CONFIDENCE) return { detail: "unsure", status: "sent" };
    return { intent: pick.choice, detail: pick.choice, status: "sent" };
  } catch {
    return { detail: "unreachable", status: "failed" };
  }
}

export async function classifyReply(key: string | undefined, decision: Decision, options: DecisionOption[], reply: string, fetcher: typeof fetch = fetch): Promise<Classified> {
  if (!key) return { detail: "no_key", status: "failed" };
  try {
    const response = await fetcher(JEV_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(classifyRequest(decision, options, reply)),
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return { detail: `http_${response.status}`, status: "failed" };
    const parsed = answerSchema.safeParse(await response.json());
    if (!parsed.success) return { detail: "bad_answer", status: "failed" };
    const { pick, sure } = parsed.data.answers;
    const option = /^\d+$/.test(pick.choice) ? options[Number(pick.choice) - 1] : undefined;
    if (!option) return { detail: "no_match", status: "sent" };
    if (sure.noul < JEV_CONFIDENCE) return { detail: "unsure", status: "sent" };
    return { option, detail: `option_${pick.choice}`, status: "sent" };
  } catch {
    return { detail: "unreachable", status: "failed" };
  }
}
