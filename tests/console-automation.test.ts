import { describe, expect, it } from "vitest";
import { AUTOMATION_SCRIPT } from "../src/console-automation";
import { AUTOMATION_STRINGS } from "../src/automation-strings";
import { CONSOLE_STRINGS } from "../src/console-strings";
import { DEFAULT_AUTOMATION } from "../src/automation";
import { consolePage } from "../src/console";

const strings: Record<string, string> = { ...CONSOLE_STRINGS, ...AUTOMATION_STRINGS };

describe("automation page", () => {
  const page = consolePage("nonce", "automation");

  it("is served as its own view with a navigation link", () => {
    expect(page).toContain('id="view-automation"');
    expect(page).toContain('href="/console/automation" data-view="automation" aria-current="page"');
    expect(consolePage("nonce", "inbox")).toContain('href="/console/automation" data-view="automation">');
  });

  it("ships scripts that parse", () => {
    const scripts = [...page.matchAll(/<script nonce="nonce">([\s\S]*?)<\/script>/g)].map((match) => match[1] ?? "");
    expect(scripts.length).toBeGreaterThan(0);
    for (const source of scripts) expect(() => new Function(source)).not.toThrow();
  });

  it("has a string for every fixed key the page script reads", () => {
    const keys = new Set([...page.matchAll(/\bT\.([a-z][a-z0-9_]*)/g)].map((match) => match[1] ?? ""));
    const missing = [...keys].filter((key) => strings[key] === undefined && !/^(auto_days)$/.test(key));
    expect(missing).toEqual([]);
  });

  it("has a title, an intro, an off line, and a label for every setting it draws", () => {
    for (const [section, values] of Object.entries(DEFAULT_AUTOMATION)) {
      for (const suffix of ["title", "intro", "off"]) expect(strings[`auto_${section}_${suffix}`] ?? strings[`auto_${section}_${suffix}`], `${section} ${suffix}`).toBeDefined();
      for (const key of Object.keys(values)) if (key !== "off") expect(strings[`auto_${section}_${key}`], `${section}.${key}`).toBeDefined();
    }
    expect(AUTOMATION_SCRIPT).toContain("autoSave");
  });

  it("keeps the page text plain ASCII with no em dashes", () => {
    for (const [key, text] of Object.entries(AUTOMATION_STRINGS)) expect(/[^\x20-\x7e]/.test(text), key).toBe(false);
  });
});
