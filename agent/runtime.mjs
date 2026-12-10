// Puts the agent's parts together: the spool and its pump, the loopback intake, the investigation runner, and the collectors.
// The connection to the Worker (createAgent in cresset-agent.mjs) reports this runtime's status in each heartbeat.
import { join } from "node:path";
import { createCollectors } from "./collectors.mjs";
import { createForwarder } from "./forwarder.mjs";
import { createIntake, loadSecret } from "./intake.mjs";
import { investigateOnce } from "./runner.mjs";
import { createSpool } from "./spool.mjs";
import { VERSION, createAgent, holdSwitch, investigationsOff, makeLogger, osLabel, resolveToken } from "./cresset-agent.mjs";

/**
 * Builds everything but does not start it. Every outside effect (clock, fetch, token lookup, readers) can be replaced, so the tests run it without a network.
 */
export function createRuntime(config, deps = {}) {
  const d = {
    fetchImpl: globalThis.fetch,
    log: makeLogger(config.dir),
    resolve: (key) => resolveToken({ token_key: key, secret_command: config.secret_command }),
    now: () => Date.now(),
    random: Math.random,
    os: process.platform,
    hold: () => holdSwitch(config.dir),
    investigationsOff: () => investigationsOff(config.dir),
    ...deps,
  };
  const spool = createSpool(join(config.dir, "spool"), { now: d.now });
  const tokens = new Map();
  const keyFor = (identity) => (identity === "agent" ? config.token_key : config.collectors[identity]?.token_key);
  const token = (identity) => {
    const cached = tokens.get(identity);
    if (cached !== undefined) return cached;
    const key = keyFor(identity);
    if (key === undefined) throw new Error(`no token key for ${identity}`);
    const value = d.resolve(key);
    tokens.set(identity, value);
    return value;
  };
  const resetToken = (identity) => tokens.delete(identity);

  const forwarder = createForwarder({ spool, url: config.url, token, resetToken, fetchImpl: d.fetchImpl, log: d.log, held: d.hold, now: d.now, random: d.random, version: VERSION });

  /** The one way an event gets into the spool. Wakes the pump when something was queued. */
  const submit = (identity, event, key = null) => {
    const result = spool.add(identity, event, { key });
    if (result.status === "queued" || result.status === "coalesced") forwarder.wake();
    return result;
  };

  const collectors = createCollectors({ collectors: config.collectors, dir: config.dir, machine: config.machine, os: d.os, submit, tokenCheck: token, log: d.log, now: d.now, random: d.random, ...(d.run === undefined ? {} : { run: d.run }), ...(d.read === undefined ? {} : { read: d.read }) });

  let intake = null;
  let intakePort = null;
  let investigating = false;
  let investigationTimer = null;
  let stopped = false;

  const api = async (method, path, body) => {
    try {
      const response = await d.fetchImpl(new URL(path, config.url), { method, headers: { Authorization: `Bearer ${token("agent")}`, "Content-Type": "application/json", "User-Agent": `cresset-agent/${VERSION}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000) });
      let json = null;
      try {
        json = await response.json();
      } catch {
        // some replies have no body
      }
      return { status: response.status, json };
    } catch {
      return { status: 0, json: null };
    }
  };

  const handler = config.investigations.handler;
  const schedule = () => {
    if (stopped || handler === null) return;
    investigationTimer = setTimeout(async () => {
      if (!d.investigationsOff() && !investigating) {
        investigating = true;
        try {
          await investigateOnce({ api, handler, timeoutS: config.investigations.timeout_s, cwd: config.investigations.cwd, parentEnv: process.env, extraEnv: config.investigations.env, os: d.os, log: d.log });
        } catch (error) {
          d.log(`investigation pass failed (${error?.code ?? "error"})`);
        } finally {
          investigating = false;
        }
      }
      schedule();
    }, Math.round(config.investigations.poll_s * 1000 * (0.9 + d.random() * 0.2)));
  };

  const status = () => ({
    spool: { ...spool.stats(), held: d.hold() },
    intake: { on: intakePort !== null, port: intakePort },
    investigations: { handler: handler !== null && !d.investigationsOff(), running: investigating },
    collectors: collectors.status(),
  });

  return {
    spool,
    submit,
    forwarder,
    collectors,
    status,
    token,
    api,
    get intakePort() {
      return intakePort;
    },
    /** Starts the pump, the intake, the collectors, and the investigation poll. Resolves when they are running. */
    async start() {
      void forwarder.run();
      if (config.intake.enabled) {
        const loaded = loadSecret(config.dir, d.os);
        if (loaded.secret === undefined) d.log(`loopback intake is off: ${loaded.problem}`);
        else {
          intake = createIntake({ secret: loaded.secret, port: config.intake.port, machine: config.machine, submit: (event, key) => submit("agent", event, key), stats: () => spool.stats(), log: d.log, now: d.now });
          try {
            intakePort = await intake.start();
            d.log(`loopback intake listening on 127.0.0.1:${intakePort}`);
          } catch (error) {
            intake = null;
            d.log(`loopback intake could not start (${error?.code ?? "error"})`);
          }
        }
      }
      collectors.start();
      schedule();
    },
    async stop() {
      stopped = true;
      forwarder.stop();
      collectors.stop();
      if (investigationTimer !== null) clearTimeout(investigationTimer);
      if (intake !== null) await intake.stop();
      intakePort = null;
    },
  };
}

/** Runs the whole agent until it is stopped: the runtime plus the WebSocket connection. */
export async function runAgent(config) {
  const runtime = createRuntime(config);
  await runtime.start();
  const agent = createAgent(config, {
    status: () => runtime.status(),
    collector: (name, on) => runtime.collectors.set(name, on),
    os: osLabel(),
  });
  const stop = () => {
    agent.stop();
    void runtime.stop();
  };
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, stop);
  await agent.run();
  await runtime.stop();
}
