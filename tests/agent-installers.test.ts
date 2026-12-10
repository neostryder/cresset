import { spawnSync } from "node:child_process";
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

const scratch = process.env.CRESSET_INSTALLER_TEST_SCRATCH;
const shell = process.env.CRESSET_INSTALLER_TEST_SH || "sh";
const pwsh = process.env.CRESSET_INSTALLER_TEST_PWSH || "pwsh";
const windows = process.platform === "win32";
const shellAvailable = spawnSync(shell, ["-c", "command -v node && command -v mktemp && command -v id"], { timeout: 5000 }).status === 0;
const pwshAvailable = windows && spawnSync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", "exit [int]($PSVersionTable.PSVersion.Major -lt 7)"], { timeout: 5000 }).status === 0;
const manifest = ".install-manifest";
const roots: string[] = [];
const oldUrl = "https://cresset.example.com";

afterEach(() => {
  if (!scratch) for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.length = 0;
});

const psHarness = `
  function New-ScheduledTaskAction {}
  function New-ScheduledTaskTrigger {}
  function New-ScheduledTaskPrincipal {}
  function New-ScheduledTaskSettingsSet {}
  function Register-ScheduledTask { Add-Content -LiteralPath $env:CRESSET_TEST_SERVICE_LOG -Value 'register' }
  function Unregister-ScheduledTask {}
  function Stop-ScheduledTask {}
  function Start-ScheduledTask {}
  function Get-CimInstance {}
  & ./agent/install.ps1 -Action $env:CRESSET_TEST_ACTION -Machine example -Url $env:CRESSET_TEST_URL -TokenKey CRESSET_TEST_AGENT_TOKEN
`;

function fixture(platform: "linux" | "macos" | "windows") {
  const root = mkdtempSync(join(scratch || tmpdir(), `installer-${platform}-`));
  roots.push(root);
  const home = join(root, "test home é");
  const bin = join(root, "stub commands");
  const serviceLog = join(home, "service-calls.log");
  const appData = join(home, "roaming data");
  const localData = join(home, "local data");
  const xdg = join(home, "config data");
  const macDir = join(home, "Library", "Application Support", "cresset-agent");
  const config = platform === "macos" ? macDir : join(platform === "windows" ? appData : xdg, "cresset-agent");
  const program = platform === "macos" ? macDir : platform === "windows"
    ? join(localData, "cresset-agent") : join(home, ".local", "share", "cresset-agent");
  mkdirSync(home);
  mkdirSync(bin);
  let executableNames: string[];
  if (platform === "windows") {
    executableNames = readdirSync("agent").filter((name) => /\.(mjs|ps1)$/.test(name) && name !== "install.ps1");
  } else {
    executableNames = readdirSync("agent").filter((name) => name.endsWith(".mjs"));
    const stub = platform === "linux" ? "systemctl" : "launchctl";
    writeFileSync(join(bin, stub), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$CRESSET_TEST_SERVICE_LOG\"\n", { mode: 0o755 });
  }
  const shellPath = (path: string) => windows ? path.replaceAll("\\", "/") : path;
  const env = {
    ...process.env,
    APPDATA: appData,
    LOCALAPPDATA: localData,
    HOME: shellPath(home),
    XDG_CONFIG_HOME: shellPath(xdg),
    CRESSET_TEST_SERVICE_LOG: shellPath(serviceLog),
    CRESSET_TEST_AGENT_TOKEN: "example-token",
  };
  const pathVar = Object.keys(env).find((key) => key.toLowerCase() === "path") || "PATH";
  const childEnv: NodeJS.ProcessEnv = env;
  childEnv[pathVar] = `${bin}${windows ? ";" : ":"}${process.env[pathVar] ?? ""}`;

  function run(action: "install" | "uninstall", url = oldUrl) {
    const options = { env, encoding: "utf8", timeout: 30_000 } as const;
    if (platform === "windows") {
      return spawnSync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", psHarness], {
        ...options,
        env: { ...env, CRESSET_TEST_ACTION: action, CRESSET_TEST_URL: url },
      });
    }
    const args = [`agent/install-${platform}.sh`, action];
    if (action === "install") args.push("--machine", "example", "--url", url, "--token-key", "CRESSET_TEST_AGENT_TOKEN");
    return spawnSync(shell, args, options);
  }

  function snapshot() {
    function entries(dir: string): unknown[] {
      return readdirSync(dir).sort().map((name) => {
        const path = join(dir, name);
        const info = lstatSync(path);
        const content = info.isSymbolicLink() ? readlinkSync(path) : info.isDirectory() ? entries(path) : readFileSync(path);
        return [relative(home, path), info.mode, content];
      });
    }
    return entries(home);
  }

  return { root, home, config, program, executableNames, run, snapshot };
}

function assertSuccess(result: ReturnType<ReturnType<typeof fixture>["run"]>) {
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr + result.stdout).toBe(0);
}

for (const platform of ["linux", "macos", "windows"] as const) {
  const skipReason = platform === "windows"
    ? pwshAvailable ? "" : "PowerShell 7 and Windows are required for runtime coverage"
    : shellAvailable ? "" : "POSIX sh with Node, mktemp, and id is unavailable";
  describe.skipIf(Boolean(skipReason))(`${platform} installer${skipReason ? ` (${skipReason})` : ""}`, () => {
    test("a rejected first install still leaves the new files and config for diagnosis", () => {
      const f = fixture(platform);
      const result = f.run("install", "invalid-url");
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/the agent could not read its config or token/i);
      expect(existsSync(join(f.program, "cresset-agent.mjs"))).toBe(true);
      expect(existsSync(join(f.config, "intake.secret"))).toBe(true);
      expect(JSON.parse(readFileSync(join(f.config, "config.json"), "utf8")).url).toBe("invalid-url");
      expect(existsSync(join(f.home, "service-calls.log"))).toBe(false);
      expect(readdirSync(f.program).some((name) => name.startsWith(".cresset-"))).toBe(false);
      expect(readdirSync(join(f.config, "..")).some((name) => name.startsWith(".cresset-"))).toBe(false);
    });

    test("a rejected reinstall keeps the whole existing installation and switches", () => {
      const f = fixture(platform);
      assertSuccess(f.run("install"));
      for (const name of ["off", "hold", "no-investigations", "collectors.json", "agent.log"]) {
        writeFileSync(join(f.config, name), `existing ${name}\n`);
      }
      appendFileSync(join(f.program, "cresset-agent.mjs"), "\n// Existing program copy.\n");
      const before = f.snapshot();

      const result = f.run("install", "invalid-url");
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/the agent could not read its config or token/i);
      expect(result.stderr).toContain("url is not a valid address");
      expect(f.snapshot()).toEqual(before);
    }, 60_000);

    test("a successful reinstall publishes the new files and preserves other switches", () => {
      const f = fixture(platform);
      assertSuccess(f.run("install"));
      const configPath = join(f.config, "config.json");
      const secretPath = join(f.config, "intake.secret");
      const secret = readFileSync(secretPath);
      writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), intake: { enabled: false } }));
      writeFileSync(join(f.config, "off"), "");
      writeFileSync(join(f.config, "hold"), "hold");
      appendFileSync(join(f.program, "cresset-agent.mjs"), "\n// Existing program copy.\n");

      const newUrl = "https://agent.example.com";
      assertSuccess(f.run("install", newUrl));
      expect(JSON.parse(readFileSync(configPath, "utf8"))).toMatchObject({ url: newUrl, intake: { enabled: false } });
      expect(readFileSync(join(f.program, "cresset-agent.mjs"), "utf8")).toBe(readFileSync("agent/cresset-agent.mjs", "utf8"));
      expect(readFileSync(secretPath)).toEqual(secret);
      expect(existsSync(join(f.config, "off"))).toBe(false);
      expect(readFileSync(join(f.config, "hold"), "utf8")).toBe("hold");
      if (!windows) {
        expect(lstatSync(f.config).mode & 0o777).toBe(0o700);
        expect(lstatSync(configPath).mode & 0o777).toBe(0o600);
        expect(lstatSync(secretPath).mode & 0o777).toBe(0o600);
      }
    }, 60_000);

    test("uninstall removes recorded files and retains other files and directories", () => {
      const f = fixture(platform);
      assertSuccess(f.run("install"));
      const record = join(f.program, manifest);
      expect(readFileSync(record, "utf8").trim().split(/\r?\n/).sort()).toEqual(f.executableNames.sort());
      const oldModule = join(f.program, "retired.mjs");
      const operator = join(f.program, "operator-handler.mjs");
      const nested = join(f.program, "nested", "notes.mjs");
      const outside = join(f.program, "..", "outside.mjs");
      writeFileSync(oldModule, "owned by an earlier copy");
      writeFileSync(operator, "operator handler");
      mkdirSync(join(f.program, "nested"));
      writeFileSync(nested, "operator notes");
      writeFileSync(outside, "outside file");
      appendFileSync(record, `retired.mjs\n../outside.mjs\n${outside}\nnested/notes.mjs\n`);

      const result = f.run("uninstall");
      assertSuccess(result);
      expect(existsSync(record)).toBe(false);
      expect(existsSync(oldModule)).toBe(false);
      for (const name of f.executableNames) expect(existsSync(join(f.program, name))).toBe(false);
      expect(readFileSync(operator, "utf8")).toBe("operator handler");
      expect(readFileSync(nested, "utf8")).toBe("operator notes");
      expect(readFileSync(outside, "utf8")).toBe("outside file");
      expect(existsSync(join(f.config, "config.json"))).toBe(true);
      expect(result.stdout).toContain(`Left ${readdirSync(f.program).length} entries`);
    }, 60_000);

    test("uninstall leaves a recorded filename that has become a link, and its target", (context) => {
      const f = fixture(platform);
      assertSuccess(f.run("install"));
      const target = join(f.root, "target.mjs");
      const linked = join(f.program, "cresset-agent.mjs");
      writeFileSync(target, "outside file");
      rmSync(linked);
      try {
        symlinkSync(target, linked, "file");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(code ?? "")) throw error;
        return context.skip(`File symlinks are unavailable (${code})`);
      }

      assertSuccess(f.run("uninstall"));
      expect(lstatSync(linked).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("outside file");
      for (const name of f.executableNames) if (name !== "cresset-agent.mjs") expect(existsSync(join(f.program, name))).toBe(false);
    }, 60_000);

    test("legacy uninstall removes only files shipped by the current installer", () => {
      const f = fixture(platform);
      mkdirSync(f.program, { recursive: true });
      for (const name of f.executableNames) writeFileSync(join(f.program, name), "legacy program");
      const operator = join(f.program, "operator-handler.mjs");
      writeFileSync(operator, "operator handler");

      assertSuccess(f.run("uninstall"));
      expect(readdirSync(f.program)).toEqual(["operator-handler.mjs"]);
      expect(readFileSync(operator, "utf8")).toBe("operator handler");
    });

    test("uninstall removes an empty program folder", () => {
      const f = fixture(platform);
      mkdirSync(f.program, { recursive: true });
      writeFileSync(join(f.program, manifest), "cresset-agent.mjs\n");
      writeFileSync(join(f.program, "cresset-agent.mjs"), "installed program");

      const result = f.run("uninstall");
      assertSuccess(result);
      expect(existsSync(f.program)).toBe(false);
      expect(result.stdout).not.toContain("Left ");
    });

    test("uninstall leaves a symlinked program folder and every file in its target", (context) => {
      const f = fixture(platform);
      const target = join(f.root, "outside directory");
      mkdirSync(target);
      writeFileSync(join(target, manifest), "cresset-agent.mjs\n");
      writeFileSync(join(target, "cresset-agent.mjs"), "outside program");
      mkdirSync(join(f.program, ".."), { recursive: true });
      try {
        symlinkSync(target, f.program, "dir");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(code ?? "")) throw error;
        return context.skip(`Directory symlinks are unavailable (${code})`);
      }

      assertSuccess(f.run("uninstall"));
      expect(lstatSync(f.program).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(target, manifest), "utf8")).toBe("cresset-agent.mjs\n");
      expect(readFileSync(join(target, "cresset-agent.mjs"), "utf8")).toBe("outside program");
    });
  });
}

test("the PowerShell installer writes and atomically publishes a manifest and never recursively removes the program folder", () => {
  const script = readFileSync("agent/install.ps1", "utf8");
  expect(script).toContain("$manifest = '.install-manifest'");
  expect(script).toContain("[System.IO.File]::WriteAllLines($candidateManifest");
  expect(script).toContain("[System.IO.File]::Move($candidateManifest, (Join-Path $home1 $manifest), $true)");
  expect(script).not.toMatch(/Remove-Item\b(?:[^\r\n]*-Recurse[^\r\n]*\$home1|[^\r\n]*\$home1[^\r\n]*-Recurse)/i);
  expect(script).not.toMatch(/Directory\]::Delete\(\s*\$home1\s*,\s*\$true\s*\)/i);
});
