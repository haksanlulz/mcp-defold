// On a timeout the runners must stop everything the script started, not only
// the pwsh wrapper: a wedged build leaves bob/java or a headless engine running.
// Windows kills the tree with taskkill; elsewhere the runner must kill the
// process group. A fake `pwsh` on PATH starts a background `sleep`, records its
// pid and waits, so the test can see whether the grandchild outlived the timeout.
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { runPwsh, runPwshUntilMarker } from "../server.js";

const posix = process.platform !== "win32";
const dirs: string[] = [];
const pids: number[] = [];
const savedPath = process.env.PATH;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function fakePwsh(): { dir: string; pidFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "defold-fake-pwsh-"));
  dirs.push(dir);
  const pidFile = join(dir, "grandchild.pid");
  writeFileSync(
    join(dir, "pwsh"),
    `#!/bin/sh\nsleep 300 &\necho $! > "${pidFile}"\nwait\n`,
  );
  chmodSync(join(dir, "pwsh"), 0o755);
  process.env.PATH = `${dir}${delimiter}${savedPath}`;
  return { dir, pidFile };
}

async function grandchildPid(pidFile: string): Promise<number> {
  for (let i = 0; i < 50; i++) {
    try {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      if (pid > 0) return pid;
    } catch {
      // not written yet
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("fake pwsh never wrote its grandchild pid");
}

const settle = () => new Promise((r) => setTimeout(r, 300));

afterEach(() => {
  process.env.PATH = savedPath;
  for (const pid of pids.splice(0)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe.skipIf(!posix)("a runner timeout on POSIX kills what the script started", () => {
  it("runPwsh", async () => {
    const { dir, pidFile } = fakePwsh();
    const run = runPwsh(["-File", "x.ps1"], dir, 500);
    const pid = await grandchildPid(pidFile);
    pids.push(pid);
    await expect(run).rejects.toThrow(/timed out after 500ms/);
    await settle();
    expect(alive(pid)).toBe(false);
  });

  it("runPwshUntilMarker", async () => {
    const { dir, pidFile } = fakePwsh();
    const run = runPwshUntilMarker(["-File", "x.ps1"], dir, {
      success: /LIVE/, failure: /FAIL/, timeoutMs: 500,
    });
    const pid = await grandchildPid(pidFile);
    pids.push(pid);
    await expect(run).rejects.toThrow(/timed out after 500ms/);
    await settle();
    expect(alive(pid)).toBe(false);
  });
});
