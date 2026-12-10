// Generates the per-location teaching files from INTEGRATION.md, so one guide stays the source of truth.
// Run `pnpm teaching:build` after editing INTEGRATION.md or teaching/parts/. `--check` fails if the output is stale.
// Output under teaching/: a Claude skill, a Hermes skill, and a Codex note. The skills bundle the client files in scripts/.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const guide = readFileSync(join(root, "INTEGRATION.md"), "utf8").replace(/\r\n/g, "\n");
const part = (name) => readFileSync(join(root, "teaching", "parts", `${name}.txt`), "utf8").trim();

/** The text of a `## ` section, heading included, up to the next `## ` heading. */
function section(title) {
  const start = guide.indexOf(`\n## ${title}\n`);
  if (start < 0) throw new Error(`INTEGRATION.md has no section "${title}"`);
  const from = start + 1;
  const next = guide.indexOf("\n## ", from + 4);
  return guide.slice(from, next < 0 ? guide.length : next).trim();
}

/** The text of a `### ` subsection inside a `## ` section, heading included. */
function subsection(parent, title) {
  const body = section(parent);
  const start = body.indexOf(`### ${title}\n`);
  if (start < 0) throw new Error(`section "${parent}" has no subsection "${title}"`);
  const next = body.indexOf("\n### ", start + 4);
  return body.slice(start, next < 0 ? body.length : next).trim();
}

const frontmatter = (fields) => `---\n${fields.join("\n")}\n---\n\n`;
const yamlString = (text) => JSON.stringify(text);
const join2 = (blocks) => `${blocks.join("\n\n")}\n`;

const outputs = new Map();

outputs.set(
  "claude/cresset-notify/SKILL.md",
  frontmatter(["name: cresset-notify", `description: ${yamlString(part("claude-description"))}`]) +
    join2(["# cresset-notify", part("claude-intro"), section("Agent quick start"), section("The client kit"), subsection("Wiring each location", "Claude Code").replace(/^### /, "## "), subsection("Wiring each location", "Scripts and other tools").replace(/^### /, "## "), section("Limits and guarantees")]),
);

outputs.set(
  "hermes/cresset/SKILL.md",
  frontmatter(["name: cresset", `description: ${yamlString(part("hermes-description"))}`, "version: 1.0.0", "metadata:", "  hermes:", "    tags: [cresset, notifications, alerts, watchdogs]"]) +
    join2(["# cresset", part("hermes-intro"), section("Agent quick start"), section("The client kit"), subsection("Wiring each location", "Hermes").replace(/^### /, "## "), subsection("Wiring each location", "Scripts and other tools").replace(/^### /, "## "), section("Limits and guarantees")]),
);

outputs.set(
  "codex/CRESSET.md",
  join2(["# Cresset", part("codex-intro"), section("Agent quick start"), section("The client kit"), subsection("Wiring each location", "Codex").replace(/^### /, "## "), subsection("Wiring each location", "Scripts and other tools").replace(/^### /, "## "), section("Limits and guarantees")]),
);

const bundled = ["cresset-notify.sh", "cresset-notify.mjs", "cresset_notify.py"];
const bundles = ["claude/cresset-notify", "hermes/cresset"];
const check = process.argv.includes("--check");
const stale = [];

for (const [path, text] of outputs) {
  if (text.split("\n").some((line) => /[^\x00-\x7f]/.test(line))) throw new Error(`${path} would contain non-ASCII text`);
  const target = join(root, "teaching", path);
  const current = existsSync(target) ? readFileSync(target, "utf8") : "";
  if (current !== text) {
    stale.push(path);
    if (!check) {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text);
    }
  }
}
for (const dir of bundles) {
  for (const file of bundled) {
    const source = join(root, "clients", file);
    const target = join(root, "teaching", dir, "scripts", file);
    if (!existsSync(target) || readFileSync(target, "utf8") !== readFileSync(source, "utf8")) {
      stale.push(`${dir}/scripts/${file}`);
      if (!check) {
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(source, target);
      }
    }
  }
}
if (check && stale.length > 0) {
  console.error(`teaching files are out of date; run pnpm teaching:build (${stale.join(", ")})`);
  process.exitCode = 1;
} else if (!check) {
  console.log(`teaching: ${stale.length} file(s) written, ${readdirSync(join(root, "teaching")).length} entries`);
}
