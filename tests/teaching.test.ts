import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

function files(dir: string): string[] {
  return readdirSync(join(root, dir)).flatMap((name) => (statSync(join(root, dir, name)).isDirectory() ? files(join(dir, name)) : [join(dir, name)]));
}

describe("generated teaching files", () => {
  it("match INTEGRATION.md and the client files, so one guide is the source of truth", () => {
    const run = spawnSync(process.execPath, [join(root, "scripts", "gen-teaching.mjs"), "--check"], { encoding: "utf8", windowsHide: true });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  it("give each location a skill or note with the shared kit section", () => {
    const guide = read("INTEGRATION.md");
    const kit = /## The client kit\n[\s\S]*?(?=\n## )/.exec(guide)?.[0] ?? "";
    expect(kit.length).toBeGreaterThan(2000);
    for (const path of ["teaching/claude/cresset-notify/SKILL.md", "teaching/hermes/cresset/SKILL.md", "teaching/codex/CRESSET.md"]) expect(read(path), path).toContain(kit);
    expect(read("teaching/claude/cresset-notify/SKILL.md")).toMatch(/^---\nname: cresset-notify\ndescription: ".+"\n---\n/);
    expect(read("teaching/hermes/cresset/SKILL.md")).toMatch(/^---\nname: cresset\ndescription: ".+"\nversion: 1\.0\.0\nmetadata:\n {2}hermes:\n/);
    expect(read("teaching/codex/CRESSET.md")).toContain('notify = ["node"');
  });

  it("bundle the client files beside each skill", () => {
    for (const dir of ["teaching/claude/cresset-notify/scripts", "teaching/hermes/cresset/scripts"]) {
      for (const file of ["cresset-notify.sh", "cresset-notify.mjs", "cresset_notify.py"]) expect(read(join(dir, file))).toBe(read(join("clients", file)));
    }
  });
});

describe("public-repo hygiene for the kit", () => {
  const tracked = [...files("clients"), ...files("teaching"), "INTEGRATION.md", "scripts/client-kit-smoke.mjs", "scripts/gen-teaching.mjs"];
  it("holds no personal paths, machine addresses, or token values", () => {
    for (const path of tracked) {
      const text = read(path);
      expect(text, path).not.toMatch(/C:[\\/]+Users[\\/]+[A-Za-z0-9_-]+/i);
      expect(text, path).not.toMatch(/\b192\.168\.\d+\.\d+\b/);
      expect(text, path).not.toMatch(/\bcr[sa]_[A-Za-z0-9_-]{20,}/);
      expect(text, path).not.toMatch(/https?:\/\/[a-z0-9.-]+\.tools\b/i);
    }
  });
  it("uses plain ASCII in the guide and the generated text", () => {
    for (const path of ["INTEGRATION.md", ...files("teaching").filter((p) => p.endsWith(".md") || p.endsWith(".txt"))]) expect(read(path), path).not.toMatch(/[^\x00-\x7f]/);
  });
});
