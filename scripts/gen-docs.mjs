// Embeds INTEGRATION.md in the Worker bundle: run `pnpm docs:build` after editing it.
import { readFileSync, writeFileSync } from "node:fs";

const source = readFileSync(new URL("../INTEGRATION.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const out = `// Generated from INTEGRATION.md by scripts/gen-docs.mjs. Do not edit by hand.\nexport const INTEGRATION_MD = ${JSON.stringify(source)};\n`;
const target = new URL("../src/integration-doc.ts", import.meta.url);
const check = process.argv.includes("--check");
if (check) {
  let current = "";
  try {
    current = readFileSync(target, "utf8");
  } catch {}
  if (current !== out) {
    console.error("src/integration-doc.ts is out of date; run pnpm docs:build");
    process.exitCode = 1;
  }
} else {
  writeFileSync(target, out);
}
