import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { ADAPTER_ANSWER_PATH, ADAPTER_MAX_SKEW_SECONDS, ADAPTER_REFUSAL_REASON, ADAPTER_SIGNATURE_FORMAT, ADAPTER_SIGNATURE_HEADER, ADAPTER_TIMESTAMP_FORMAT, ADAPTER_TIMESTAMP_HEADER, adapterActions, discordAnswerSchema } from "../src/adapter-wire.mjs";

const contract = {
  method: "POST",
  content_type: "application/json",
  signing: {
    timestamp_header: ADAPTER_TIMESTAMP_HEADER,
    timestamp_unit: "seconds",
    timestamp_pattern: ADAPTER_TIMESTAMP_FORMAT.source,
    signature_header: ADAPTER_SIGNATURE_HEADER,
    signature_format: "sha256=<lowercase hex HMAC-SHA256>",
    signature_pattern: ADAPTER_SIGNATURE_FORMAT.source,
    signed_bytes: "timestamp + '.' + raw body",
    max_clock_skew_seconds: ADAPTER_MAX_SKEW_SECONDS,
  },
  actions: Object.fromEntries(Object.entries(adapterActions).map(([action, schema]) => [action, z.toJSONSchema(schema)])),
  response: {
    success: "Any 2xx status.",
    refusal: {
      status: "Any non-2xx status.",
      body: z.toJSONSchema(z.object({ reason: z.string().regex(ADAPTER_REFUSAL_REASON).optional() }).passthrough()),
    },
  },
  callback: {
    path: ADAPTER_ANSWER_PATH,
    body: z.toJSONSchema(discordAnswerSchema),
  },
};

const out = JSON.stringify(contract, null, 2) + "\n";
const target = new URL("../docs/adapter-contract.json", import.meta.url);
if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(target, "utf8");
  } catch {}
  if (current !== out) {
    console.error("docs/adapter-contract.json is out of date. Run pnpm contract:build.");
    process.exitCode = 1;
  }
} else {
  mkdirSync(new URL(".", target), { recursive: true });
  writeFileSync(target, out);
}
