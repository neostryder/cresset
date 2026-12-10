import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { checkDeployConfig, selectConfig } from "../scripts/wrangler.mjs";

let dir;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "wrangler-config-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("selects the tracked config for dev, or the local config when present", () => {
  expect(selectConfig(["dev"], dir).args).toEqual(["--config", "wrangler.jsonc", "dev"]);
  writeFileSync(join(dir, "wrangler.local.jsonc"), "{}");
  expect(selectConfig(["dev"], dir).args).toEqual(["--config", "wrangler.local.jsonc", "dev"]);
});

it.each([["--config", "staging.jsonc"], ["--config=staging.jsonc"], ["-c", "staging.jsonc"], ["-c=staging.jsonc"]])("passes through the explicit config %s", (...option) => {
  writeFileSync(join(dir, "wrangler.local.jsonc"), "{}");
  const args = ["deploy", ...option];
  expect(selectConfig(args, dir)).toEqual({ config: "staging.jsonc", args });
});

it("rejects the tracked examples and placeholders in selected JSONC and TOML configs", () => {
  expect(() => checkDeployConfig("wrangler.jsonc", undefined)).toThrow(/routes, CF_ACCESS_TEAM_DOMAIN, CF_ACCESS_AUD, PUBLIC_ORIGIN, VAPID_SUBJECT/);
  const stages = join(dir, "stages.jsonc");
  writeFileSync(stages, `{ // An example in a comment is harmless. PUBLIC_ORIGIN=https://cresset.example.com
    "env": {
      "staging": { "route": "staging.example.org", "vars": { "PUBLIC_ORIGIN": "https://staging.example.org" } },
      "production": { "route": "production.example.org", "vars": { "PUBLIC_ORIGIN": "https://cresset.example.com" } },
    },
  }`);
  expect(() => checkDeployConfig(stages, "staging")).not.toThrow();
  expect(() => checkDeployConfig(stages, "production")).toThrow(/example values \(PUBLIC_ORIGIN\)/);
  const toml = join(dir, "stages.toml");
  writeFileSync(toml, 'route = "cresset.example.com"\n');
  expect(() => checkDeployConfig(toml, undefined)).toThrow(/example values \(routes\)/);
  expect(() => checkDeployConfig(join(dir, "bad.jsonc"), undefined)).toThrow(/could not read/);
});
