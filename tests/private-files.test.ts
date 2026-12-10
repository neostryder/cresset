import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("keeps the local Wrangler override and bridge runtime data out of the Git index", () => {
  const tracked = execFileSync("git", ["ls-files", "-z", "--", ":(top)wrangler.local.jsonc", ":(top)bridge/data"], { encoding: "utf8", windowsHide: true });
  expect(tracked.split("\0").filter(Boolean)).toEqual([]);
});
