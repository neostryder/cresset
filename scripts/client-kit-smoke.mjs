// Live smoke test for the client kit: sends one tier 4 event through the Node client, then the same
// fingerprint through the Python client, and checks that both reached Cresset and merged into one event.
// It reads the config named by CRESSET_CONFIG (default ~/.cresset/cresset.json), uses the send-scope token
// of the sender named by CRESSET_SMOKE_SENDER (default client-kit-smoke), and deletes nothing.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildEvent, deliver, loadConfig, senderConfig } from "../clients/cresset-notify.mjs";

const name = process.env.CRESSET_SMOKE_SENDER || "client-kit-smoke";
const here = dirname(fileURLToPath(import.meta.url));
const fingerprint = `client-kit-smoke-${randomUUID()}`;
const fields = { host: "smoke-host", component: "client-kit-smoke", class: "smoke", severity: 4, title: "Client kit smoke test", description: "A test event from the Cresset client kit smoke script.", fingerprint };
let failed = false;
const check = (label, pass, detail = {}) => {
  console.log(JSON.stringify({ check: label, pass, ...detail }));
  if (!pass) failed = true;
};

const sender = senderConfig(loadConfig(), name);
if (sender.mode !== "cresset") sender.mode = "cresset";
const first = await deliver(sender, "event", buildEvent(fields, sender));
check("node client delivered to Cresset", first.delivered === true && first.cresset?.ok === true && !first.spooled, { id: first.cresset?.id, status: first.cresset?.status, ms: first.cresset?.ms });

const python = ["python3", "python"].find((cmd) => spawnSync(cmd, ["-c", "pass"], { windowsHide: true }).status === 0);
if (python) {
  const run = spawnSync(python, [join(here, "..", "clients", "cresset_notify.py"), "send", "--sender", name, "--title", fields.title, "--description", fields.description, "--severity", "4", "--host", fields.host, "--component", fields.component, "--class", fields.class, "--fingerprint", fingerprint], { encoding: "utf8", windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
  let second = {};
  try {
    second = JSON.parse(run.stdout);
  } catch {}
  check("python client delivered and merged into the same event", second.delivered === true && second.cresset?.ok === true && second.cresset?.id === first.cresset?.id && second.cresset?.deduped === true, { id: second.cresset?.id, deduped: second.cresset?.deduped, ms: second.cresset?.ms });
} else console.log(JSON.stringify({ check: "python client", skipped: "python not found" }));

process.exit(failed ? 1 : 0);
