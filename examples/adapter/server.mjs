import { createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const TIMESTAMP_HEADER = "x-cresset-timestamp";
const SIGNATURE_HEADER = "x-cresset-signature";
const FRESHNESS_MS = 5 * 60_000;
const MAX_BODY = 64 * 1024;
const ACTIONS = new Set(["post", "dm", "decision", "decision_update"]);

/** @param {string} secret @param {string} timestamp @param {string | Buffer} body */
function signatureFor(secret, timestamp, body) {
  return createHmac("sha256", secret).update(timestamp + ".").update(body).digest("hex");
}

/** @param {string} secret @param {() => number} now */
export function createVerifier(secret, now = Date.now) {
  if (!secret) throw new Error("The signing secret is required.");
  const seen = new Map();

  /** @param {string | Buffer} body @param {unknown} timestamp @param {unknown} signature */
  return (body, timestamp, signature) => {
    if (typeof timestamp !== "string" || !/^\d{9,12}$/.test(timestamp) ||
        typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature)) return "bad_signature";
    const time = now();
    const sent = Number(timestamp) * 1000;
    if (Math.abs(time - sent) > FRESHNESS_MS) return "stale_timestamp";
    const supplied = Buffer.from(signature.slice(7), "hex");
    const expected = Buffer.from(signatureFor(secret, timestamp, body), "hex");
    if (!timingSafeEqual(supplied, expected)) return "bad_signature";

    for (const [key, expiry] of seen) if (expiry < time) seen.delete(key);
    if (seen.has(signature)) return "replay";
    seen.set(signature, sent + FRESHNESS_MS);
    return undefined;
  };
}

/** @param {string} hubUrl @param {string} secret @param {object} answer @param {{ fetcher?: typeof fetch, now?: () => number }} options */
export async function reportAnswer(hubUrl, secret, answer, { fetcher = fetch, now = Date.now } = {}) {
  if (!secret) throw new Error("The signing secret is required.");
  const timestamp = String(Math.floor(now() / 1000));
  const body = JSON.stringify(answer);
  return fetcher(new URL("/v1/in/discord", hubUrl), {
    method: "POST",
    headers: { "content-type": "application/json", [TIMESTAMP_HEADER]: timestamp, [SIGNATURE_HEADER]: "sha256=" + signatureFor(secret, timestamp, body) },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  });
}

/** @param {Record<string, unknown>} action */
function render(action) {
  const heading = "[" + action.action + "] " + action.title;
  if (action.action === "decision") {
    const options = Array.isArray(action.options) ? action.options.map((option) => option.id + ": " + option.label).join("\n") : "";
    return [heading, action.description, options, action.source_url, "Decision ID: " + action.decision_id].filter(Boolean).join("\n");
  }
  if (action.action === "decision_update") {
    return [heading, action.state, action.option_label ?? action.answer_text, "Decision ID: " + action.decision_id].filter(Boolean).join("\n");
  }
  return [heading, action.body, action.link].filter(Boolean).join("\n");
}

/** @param {{ secret: string, webhookUrl?: string, fetcher?: typeof fetch, log?: (line: string) => void, now?: () => number }} options */
export function createAdapter({ secret, webhookUrl, fetcher = fetch, log = console.log, now = Date.now }) {
  const verify = createVerifier(secret, now);
  return createServer(async (request, response) => {
    /** @param {number} status @param {string} reason */
    const refuse = (status, reason) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ reason }));
    if (request.method !== "POST" || request.url !== "/") return refuse(404, "not_found");

    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > MAX_BODY) break;
        chunks.push(chunk);
      }
    } catch {
      return refuse(400, "invalid_body");
    }
    if (size > MAX_BODY) {
      request.resume();
      return refuse(413, "body_too_large");
    }

    const raw = Buffer.concat(chunks);
    const issue = verify(raw, request.headers[TIMESTAMP_HEADER], request.headers[SIGNATURE_HEADER]);
    if (issue !== undefined) return refuse(issue === "replay" ? 409 : 401, issue);

    let action;
    try {
      action = JSON.parse(raw.toString("utf8"));
    } catch {
      return refuse(400, "invalid_json");
    }
    if (!action || typeof action !== "object" || !ACTIONS.has(action.action) || typeof action.title !== "string") return refuse(400, "unsupported_action");

    log(JSON.stringify({ action: action.action, event_id: action.event_id, decision_id: action.decision_id, title: action.title }));
    if (webhookUrl) {
      try {
        const result = await fetcher(webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: render(action) }),
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
        });
        if (!result.ok) return refuse(502, "webhook_failed");
      } catch {
        return refuse(502, "webhook_failed");
      }
    }
    response.writeHead(204).end();
  });
}

async function main() {
  const [configFile, command, decisionId, optionId, ...remaining] = process.argv.slice(2);
  const config = configFile === undefined ? {} : JSON.parse(await readFile(configFile, "utf8"));
  const secret = process.env.DISCORD_ADAPTER_SECRET;
  if (!secret) {
    console.error("Set DISCORD_ADAPTER_SECRET before running the adapter.");
    process.exitCode = 1;
    return;
  }

  if (command === "answer" && decisionId && optionId && remaining.length === 0) {
    const response = await reportAnswer(config.hub_url, secret, { decision_id: decisionId, option_id: optionId });
    if (!response.ok || (await response.json()).ok !== true) throw new Error("The decision answer was refused.");
    console.log(JSON.stringify({ ok: true }));
    return;
  }
  if (command !== undefined) throw new Error("Expected answer followed by a decision ID and option ID.");

  const webhookUrl = process.env.ADAPTER_WEBHOOK_URL;
  const server = createAdapter({ secret, ...(webhookUrl ? { webhookUrl } : {}) });
  server.on("error", () => {
    console.error("The adapter could not start its listener.");
    process.exitCode = 1;
  });
  server.listen(config.port ?? 8788, config.host ?? "127.0.0.1", () => {
    console.log(JSON.stringify({ listening: server.address() }));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("The adapter could not read its configuration or complete the request.");
    process.exitCode = 1;
  });
}
