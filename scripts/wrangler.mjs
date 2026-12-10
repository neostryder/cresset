import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function option(args, names) {
  let value;
  for (let i = 0; i < args.length && args[i] !== "--"; i += 1) {
    const equal = args[i].indexOf("=");
    const name = equal === -1 ? args[i] : args[i].slice(0, equal);
    if (!names.includes(name)) continue;
    value = equal === -1 ? args[++i] : args[i].slice(equal + 1);
    if (!value || value.startsWith("-")) throw new Error(`${name} needs a value.`);
  }
  return value;
}

export function selectConfig(args, directory = root) {
  const explicit = option(args, ["--config", "-c"]);
  if (explicit) return { config: explicit, args };
  const config = existsSync(path.join(directory, "wrangler.local.jsonc")) ? "wrangler.local.jsonc" : "wrangler.jsonc";
  return { config, args: ["--config", config, ...args] };
}

export function checkDeployConfig(filename, environment) {
  const require = createRequire(import.meta.url);
  const { experimental_readRawConfig } = require("wrangler");
  let raw;
  try {
    ({ rawConfig: raw } = experimental_readRawConfig({ config: filename }));
  } catch {
    throw new Error("Wrangler could not read the selected deploy config. Check the file path and config syntax.");
  }
  const selected = raw.env?.[environment] ?? raw;
  const routes = selected.routes ?? (selected.route ? [selected.route] : raw.routes ?? [raw.route]);
  const placeholders = {
    CF_ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com",
    CF_ACCESS_AUD: "0".repeat(64),
    PUBLIC_ORIGIN: "https://cresset.example.com",
    VAPID_SUBJECT: "mailto:admin@example.com",
  };
  const fields = Object.keys(placeholders).filter((name) => selected.vars?.[name] === placeholders[name]);
  if (routes.some((route) => (route?.pattern ?? route) === "cresset.example.com")) fields.unshift("routes");
  if (fields.length > 0) throw new Error(`Deploy config contains example values (${fields.join(", ")}). Set real values in wrangler.local.jsonc or pass --config. See INTEGRATION.md.`);
}

function main(args) {
  const cwd = path.resolve(root, option(args, ["--cwd"]) ?? ".");
  const selected = selectConfig(args, cwd);
  if (args[0] === "deploy" && !args.some((arg) => arg === "--help" || arg === "-h")) {
    checkDeployConfig(path.resolve(cwd, selected.config), option(args, ["--env", "-e"]) ?? process.env.CLOUDFLARE_ENV);
  }
  const require = createRequire(import.meta.url);
  const packagePath = require.resolve("wrangler/package.json");
  const bin = path.join(path.dirname(packagePath), require(packagePath).bin.wrangler);
  const child = spawn(process.execPath, [bin, ...selected.args], { stdio: "inherit", cwd: root, windowsHide: true });
  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exitCode = code ?? 1;
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
