import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createAdapter, createVerifier, reportAnswer } from "../examples/adapter/server.mjs";
import { adapterActions, discordAnswerSchema } from "../src/adapter-wire.mjs";
import { signCallback } from "../src/decision";
import { decisionDmPayload, decisionUpdatePayload } from "../src/decision-delivery";
import { dmPayload, outboxPayload } from "../src/route";
import type { Decision } from "../src/types";
import { decisionInput, storedEvent } from "./fixtures";

const SECRET = "test-secret-placeholder";
const NOW = Date.parse("2026-12-01T12:00:00Z");
const TIMESTAMP = String(NOW / 1000);
const BODY = '{"title":"Example \u00e9"}';

describe("reference adapter signatures", () => {
  it("accepts the Hub's signature over the exact UTF-8 body", async () => {
    const verify = createVerifier(SECRET, () => NOW);
    const signature = await signCallback(SECRET, TIMESTAMP, BODY);
    expect(verify(Buffer.from(BODY), TIMESTAMP, signature)).toBeUndefined();
  });

  it("rejects malformed signatures, a different key, and a modified body", async () => {
    const verify = createVerifier(SECRET, () => NOW);
    const signature = await signCallback(SECRET, TIMESTAMP, BODY);
    expect(verify(BODY, TIMESTAMP, "sha256=1234")).toBe("bad_signature");
    expect(verify(BODY, TIMESTAMP, await signCallback("different-placeholder", TIMESTAMP, BODY))).toBe("bad_signature");
    expect(verify(BODY + " ", TIMESTAMP, signature)).toBe("bad_signature");
  });

  it.each([-301, 301])("rejects a signature with a timestamp %d seconds away", async (offset) => {
    const verify = createVerifier(SECRET, () => NOW);
    const timestamp = String(NOW / 1000 + offset);
    expect(verify(BODY, timestamp, await signCallback(SECRET, timestamp, BODY))).toBe("stale_timestamp");
  });

  it("rejects a replay and accepts the same body when the Hub signs it with a fresh timestamp", async () => {
    const verify = createVerifier(SECRET, () => NOW);
    const signature = await signCallback(SECRET, TIMESTAMP, BODY);
    expect(verify(BODY, TIMESTAMP, signature)).toBeUndefined();
    expect(verify(BODY, TIMESTAMP, signature)).toBe("replay");
    const retry = String(NOW / 1000 + 1);
    expect(verify(BODY, retry, await signCallback(SECRET, retry, BODY))).toBeUndefined();
  });

  it("posts a decision answer with the same signature as the Hub signer", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ ok: true }));
    const answer = discordAnswerSchema.parse({ decision_id: "b77f1f3d-cf22-4aae-a990-e405004d0e22", text: "Un autre avis \u00e0 v\u00e9rifier" });
    const result = await reportAnswer("https://hub.example.com", SECRET, answer, { fetcher, now: () => NOW });
    expect(await result.json()).toEqual({ ok: true });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe("https://hub.example.com/v1/in/discord");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("manual");
    expect(init?.body).toBe(JSON.stringify(answer));
    expect(init?.headers).toMatchObject({
      "content-type": "application/json",
      "x-cresset-timestamp": TIMESTAMP,
      "x-cresset-signature": await signCallback(SECRET, TIMESTAMP, String(init?.body)),
    });
  });
});

it("logs all Hub adapter actions, forwards text, and returns short refusal reasons", async () => {
  const event = await storedEvent();
  const decision = {
    ...decisionInput, id: event.id, source: event.source, options: JSON.stringify(decisionInput.options), source_url: null, allow_text: 1, urgent: 0,
    expires_at: "2026-12-02T12:00:00Z", state: "answered", option_id: "accept", answer_text: null, answered_by: "console",
  } as Decision;
  const actions = [
    adapterActions.post.parse(outboxPayload(event, ["operations"])),
    adapterActions.dm.parse(dmPayload(event, "on-call")),
    adapterActions.decision.parse(decisionDmPayload(decision, "on-call")),
    adapterActions.decision_update.parse(decisionUpdatePayload(decision, "on-call")),
  ];
  const webhookUrl = "https://webhook.example.com/incoming";
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 204 }));
  const log = vi.fn<(line: string) => void>();
  const server = createAdapter({ secret: SECRET, webhookUrl, fetcher, log, now: () => NOW });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const send = async (action: object, timestamp = TIMESTAMP) => {
      const body = JSON.stringify(action);
      return fetch(url, {
        method: "POST",
        headers: { "x-cresset-timestamp": timestamp, "x-cresset-signature": await signCallback(SECRET, timestamp, body) },
        body,
      });
    };
    for (const action of actions) expect((await send(action)).status).toBe(204);
    expect(log.mock.calls.map(([line]) => JSON.parse(line).action)).toEqual(["post", "dm", "decision", "decision_update"]);
    expect(fetcher.mock.calls.map(([target, init]) => [target, JSON.parse(String(init?.body)).text])).toEqual([
      [webhookUrl, expect.stringContaining("[post] Database unavailable")],
      [webhookUrl, expect.stringContaining("[dm] Database unavailable")],
      [webhookUrl, expect.stringContaining("accept: Accept the report")],
      [webhookUrl, expect.stringContaining("Accept the report")],
    ]);
    const replay = await send(actions[0]!);
    expect(replay.status).toBe(409);
    expect(await replay.json()).toEqual({ reason: "replay" });
    expect(log).toHaveBeenCalledTimes(4);
    expect(fetcher).toHaveBeenCalledTimes(4);

    fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const refused = await send(actions[0]!, String(Number(TIMESTAMP) + 1));
    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({ reason: "webhook_failed" });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
