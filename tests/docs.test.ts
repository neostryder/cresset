import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/docs-page";
import { mcpInstructions, TOOL_SCOPES } from "../src/mcp";

const root = process.cwd();
const doc = String(readFileSync(join(root, "INTEGRATION.md")));
const headings = ["What Cresset is", "Local configuration", "Agent quick start", "Connect", "Token scopes", "Tools", "Routing proposals", "More channels", "Public files", "The desktop agent", "Examples", "The command line", "The integrations registry", "Automation", "Sender modes: direct, both, cresset", "The client kit", "Wiring each location", "Limits and guarantees"];

describe("INTEGRATION.md", () => {
  it("has the sections in order", () => {
    expect([...doc.matchAll(/^## (.+)$/gm)].map((match) => match[1])).toEqual(headings);
  });

  it("keeps the agent quick start short and plain, and uses ASCII only", () => {
    const quick = /## Agent quick start\n\n([\s\S]*?)\n\n## /.exec(doc)?.[1] ?? "";
    const words = quick.split(/\s+/).length;
    expect(words).toBeGreaterThanOrEqual(120);
    expect(words).toBeLessThanOrEqual(200);
    expect(quick).not.toMatch(/```|\|/);
    expect(mcpInstructions(doc)).toBe(quick);
    expect(/[^\x00-\x7f]/.test(doc)).toBe(false);
  });

  it("matches the generated module", () => {
    expect(() => execFileSync(process.execPath, ["scripts/gen-docs.mjs", "--check"], { cwd: root, stdio: "pipe", windowsHide: true })).not.toThrow();
  });

  it("lists all registered MCP tools and their scopes", () => {
    const tools = doc.split("\n## Tools\n")[1] ?? "";
    const rows = [...tools.matchAll(/^\| (cresset_\w+) \| ([a-z, ]+) \|/gm)];
    expect(Object.fromEntries(rows.map((match) => [match[1], match[2]?.split(", ")]))).toEqual(TOOL_SCOPES);
  });

  it("keeps relay setup opt-in and documents how an existing bridge stops before replacement", () => {
    const bridge = readFileSync(join(root, "bridge/README.md"), "utf8");
    const sample = readFileSync(join(root, "bridge/.env.example"), "utf8");
    expect(bridge).not.toMatch(/cresset/i);
    expect(sample).not.toMatch(/^CRESSET_|^LOTTIE_PYTHON=/m);
    expect(bridge).toContain("docker compose stop family-bridge");
    expect(bridge).toContain("WEBHOOK_NAME=Family Bridge");
    expect(bridge).toContain("INTEGRATION.md#optional-bridge-reporting");
    expect(doc).toContain("### Optional bridge reporting");
  });

  it("renders without letting markup through", () => {
    const html = renderMarkdown(doc);
    expect(html).toContain("<table>");
    expect(html).not.toContain("<script");
    expect(renderMarkdown("<script>alert(1)</script> `<b>`")).not.toContain("<script>");
  });
});
