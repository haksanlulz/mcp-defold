// Regression tests for defects found by a blind review of the server, its
// runners and its schemas. Each test was written against the unfixed code and
// seen to fail there first.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import net from "node:net";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bridgeCall,
  createServer,
  loadProjects,
  MAX_REPLY_BYTES,
  MAX_SCRIPT_OUTPUT,
  screenshotPath,
  stopMet,
  type Project,
} from "../server.js";
import { rejectOnToolError } from "./tool-result.js";

// A cold pwsh start can exceed vitest's 5s default on its own.
const PWSH_TIMEOUT = 30_000;
const dirs: string[] = [];
const servers: net.Server[] = [];

beforeAll(() => {
  // These tests name their own projects; an inherited default would point
  // every unqualified call at a project that is not registered here.
  vi.stubEnv("MCP_DEFOLD_DEFAULT", undefined as unknown as string);
});

afterAll(() => {
  vi.unstubAllEnvs();
  for (const s of servers) s.close();
  // A script still finishing its last sleep can hold its directory open; it
  // exits on its own, and the directory is in the temp dir.
  for (const d of dirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }); } catch { /* still held */ }
  }
});

type Reply = object | "RESET" | ((sock: net.Socket) => void);

// A bridge that answers each request line with reply(req): an object is sent
// as one JSON line, "RESET" resets the connection, a function takes over.
async function fakeBridge(reply: (req: any) => Reply, port = 0): Promise<{ port: number; reqs: any[]; server: net.Server }> {
  const reqs: any[] = [];
  const server = net.createServer((sock) => {
    sock.on("error", () => {});
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString("utf-8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl));
      buf = "";
      reqs.push(req);
      const r = reply(req);
      if (r === "RESET") sock.resetAndDestroy();
      else if (typeof r === "function") r(sock);
      else sock.end(JSON.stringify(r) + "\n");
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", () => r()));
  return { port: (server.address() as net.AddressInfo).port, reqs, server };
}

// `raw` keeps isError results as results, for the tests that check that shape.
async function connectTo(projects: Record<string, Project>, raw = false): Promise<Client> {
  const client = new Client({ name: "blind-audit", version: "1.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([createServer(projects).connect(st), client.connect(ct)]);
  return raw ? client : rejectOnToolError(client);
}

const game = (port: number, extra: Partial<Project> = {}): Record<string, Project> =>
  ({ game: { root: ".", port, runScript: "r.ps1", ...extra } });

async function deadPort(): Promise<number> {
  const srv = net.createServer();
  const port = await new Promise<number>((r) =>
    srv.listen(0, "127.0.0.1", () => r((srv.address() as net.AddressInfo).port)),
  );
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

function scriptDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "mcpdefold-audit-"));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}

const textOf = (res: any): string => res.content[0].text;

// A run script that waits for the test before printing `body`. The preflight
// dials before the script starts, so it must find nothing listening; the test
// starts its bridge once the script says it has started, then lets it go.
function gatedRunScript(dir: string, body: string): string {
  const started = join(dir, "started").replace(/\\/g, "/");
  const go = join(dir, "go").replace(/\\/g, "/");
  return `Set-Content -Path '${started}' -Value 1\n` +
    // Bounded, so a test that fails before releasing it leaves no script behind.
    `$until = (Get-Date).AddSeconds(20)\n` +
    `while (-not (Test-Path '${go}')) { if ((Get-Date) -gt $until) { exit 9 }; Start-Sleep -Milliseconds 50 }\n` + body;
}

async function waitForFile(path: string, ms = 20_000): Promise<void> {
  const until = Date.now() + ms;
  while (!existsSync(path)) {
    if (Date.now() > until) throw new Error(`${path} never appeared`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("bridge requests and replies", () => {
  it("refuses a request too deeply nested to serialize, without an uncaught exception", async () => {
    const b = await fakeBridge(() => ({ ok: true }));
    const client = await connectTo(game(b.port));
    const deep: Record<string, unknown> = {};
    let cur = deep;
    for (let i = 0; i < 10_000; i++) { cur.a = {}; cur = cur.a as Record<string, unknown>; }
    const t0 = Date.now();
    await expect(
      client.callTool({ name: "defold_bridge", arguments: { cmd: "x", args: deep } }),
    ).rejects.toThrow(/could not be serialized/);
    expect(Date.now() - t0).toBeLessThan(4000); // refused, not timed out
    expect(b.reqs).toEqual([]);
  });

  it("stops reading a reply that grows past the size cap without a newline", async () => {
    const b = await fakeBridge(() => (sock: net.Socket) => {
      const chunk = Buffer.alloc(1 << 20, 0x41);
      const pump = () => { while (!sock.destroyed && sock.write(chunk)) { /* fill */ } };
      sock.on("drain", pump);
      pump();
    });
    await expect(bridgeCall({ cmd: "screen" }, b.port, 8000)).rejects.toThrow(
      new RegExp(`more than ${MAX_REPLY_BYTES} bytes`),
    );
  }, 15_000);
});

describe("acknowledgements the protocol requires", () => {
  it("defold_start reports a bridge that refused the start", async () => {
    const b = await fakeBridge(() => ({ ok: false, error: "refused" }));
    const client = await connectTo(game(b.port));
    await expect(client.callTool({ name: "defold_start", arguments: {} })).rejects.toThrow(/start failed \(refused\)/);
  });

  it("defold_stop reports a bridge that refused to quit", async () => {
    const b = await fakeBridge(() => ({ ok: false, error: "busy saving" }));
    const client = await connectTo(game(b.port));
    await expect(client.callTool({ name: "defold_stop", arguments: {} })).rejects.toThrow(/quit failed \(busy saving\)/);
  }, 15_000);

  it("defold_run fails when the bridge answers the confirming ping with ok:false", async () => {
    const port = await deadPort();
    const dir = scriptDir({});
    writeFileSync(join(dir, "r.ps1"), gatedRunScript(dir, `Write-Output 'bridge LIVE on ${port}'\n`));
    const client = await connectTo(game(port, { root: dir }));
    const run = client.callTool({ name: "defold_run", arguments: {} }).catch((e: Error) => e);
    await waitForFile(join(dir, "started"));
    await fakeBridge(() => ({ ok: false, error: "still loading" }), port);
    writeFileSync(join(dir, "go"), "1");
    expect(String(await run)).toMatch(/still loading/);
  }, PWSH_TIMEOUT);
});

describe("defold_input", () => {
  it("a connection failure mid-batch still names the triggers already applied", async () => {
    const b = await fakeBridge((q) => (q.trigger === "key_e" ? "RESET" : { ok: true }));
    const client = await connectTo(game(b.port));
    await expect(
      client.callTool({ name: "defold_input", arguments: { triggers: ["key_w", "key_e"] } }),
    ).rejects.toThrow(/input 'key_e' failed .*; already applied: key_w/s);
  });

  it("a failure reading the screen after the batch names the triggers applied", async () => {
    const b = await fakeBridge((q) => (q.cmd === "screen" ? "RESET" : { ok: true }));
    const client = await connectTo(game(b.port));
    await expect(
      client.callTool({ name: "defold_input", arguments: { triggers: ["key_w", "key_e"] } }),
    ).rejects.toThrow(/applied: key_w, key_e/);
  });

  it("mode_change needs both fields: mode_before alone never meets it", async () => {
    expect(stopMet(["mode_change"], { mode_before: "combat" }, false)).toBeNull();
    const b = await fakeBridge((q) => (q.cmd === "input" ? { ok: true, mode_before: "combat" } : { frame: "F" }));
    const client = await connectTo(game(b.port));
    const res = await client.callTool({
      name: "defold_input",
      arguments: { triggers: ["key_w", "key_e"], stop_on: ["mode_change"] },
    });
    expect(textOf(res)).toBe("F");
    expect(b.reqs.map((r) => r.trigger ?? r.cmd)).toEqual(["key_w", "key_e", "screen"]);
  });

  it("counts a trigger id's length in characters, the way the schema's maxLength does", async () => {
    const b = await fakeBridge((q) => (q.cmd === "screen" ? { frame: "F" } : { ok: true }));
    const client = await connectTo(game(b.port));
    const emoji = "\u{1F600}";
    await expect(
      client.callTool({ name: "defold_input", arguments: { triggers: [emoji.repeat(64)] } }),
    ).resolves.toBeDefined();
    await expect(
      client.callTool({ name: "defold_input", arguments: { triggers: [emoji.repeat(65)] } }),
    ).rejects.toThrow(/at most 64 characters, got 65/);
  });
});

describe("tail", () => {
  it("a positive tail below one falls back to the default instead of becoming 0", async () => {
    const b = await fakeBridge(() => ({ lines: ["x"] }));
    const client = await connectTo(game(b.port));
    await client.callTool({ name: "defold_log", arguments: { tail: 0.5 } });
    expect(b.reqs).toEqual([{ cmd: "log", tail: 40 }]);
  });
});

describe("defold_stop", () => {
  it("its port probe never overlaps another bridge call of this server", async () => {
    // A connection that arrives while the bridge is still serving a request
    // is a second connection to a one-client bridge.
    let serving = false;
    let overlaps = 0;
    const server = net.createServer((s) => {
      if (serving) overlaps++;
      s.on("error", () => {});
      let buf = "";
      s.on("data", (d) => {
        buf += d;
        if (!buf.includes("\n")) return;
        const q = JSON.parse(buf);
        serving = true;
        setTimeout(() => {
          serving = false;
          s.end(JSON.stringify(q.cmd === "screen" ? { frame: "F" } : { ok: true }) + "\n");
        }, 300);
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const client = await connectTo(game((server.address() as net.AddressInfo).port));
    const stop = client.callTool({ name: "defold_stop", arguments: {} });
    await new Promise((r) => setTimeout(r, 400)); // quit answered; the probe loop is running
    const screens = [1, 2, 3].map(() => client.callTool({ name: "defold_screen", arguments: {} }));
    await Promise.allSettled([stop, ...screens]);
    expect(overlaps).toBe(0);
  }, 20_000);

  it("its five-second wait holds even when a probe's dial never completes", async () => {
    const b = await fakeBridge(() => ({ ok: true }));
    const client = await connectTo(game(b.port));
    const realConnect = net.connect;
    const realCreate = net.createConnection;
    let calls = 0;
    // The first dial is the quit; every dial after it hangs, as one to a
    // port whose SYNs are dropped does.
    const hang = ((...args: any[]) => (calls++ === 0 ? (realCreate as any)(...args) : new net.Socket())) as any;
    const s1 = vi.spyOn(net, "connect").mockImplementation(hang);
    const s2 = vi.spyOn(net, "createConnection").mockImplementation(hang);
    try {
      const t0 = Date.now();
      const res = await client.callTool({ name: "defold_stop", arguments: {} });
      expect(textOf(res)).toMatch(/still listening/);
      expect(Date.now() - t0).toBeLessThan(7000);
    } finally {
      s1.mockRestore();
      s2.mockRestore();
      expect(net.connect).toBe(realConnect);
    }
  }, 20_000);
});

describe("defold_run", () => {
  it("refuses a second launch on a port while the first is still running", async () => {
    const port = await deadPort();
    const dir = scriptDir({});
    const count = join(dir, "count.txt").replace(/\\/g, "/");
    writeFileSync(join(dir, "r.ps1"),
      `Add-Content -Path '${count}' -Value x\nStart-Sleep -Milliseconds 1500\nWrite-Output 'bridge LIVE on ${port}'\n`);
    const client = await connectTo(game(port, { root: dir }));
    const runs = await Promise.allSettled([
      client.callTool({ name: "defold_run", arguments: {} }),
      client.callTool({ name: "defold_run", arguments: {} }),
    ]);
    expect(readFileSync(count, "utf8").trim().split(/\r?\n/)).toHaveLength(1);
    expect(runs.map((r) => String((r as PromiseRejectedResult).reason))).toEqual(
      expect.arrayContaining([expect.stringMatching(/already launching on port/)]),
    );
  }, PWSH_TIMEOUT);

  it("a success marker after an earlier FAIL line in another chunk still launches", async () => {
    const port = await deadPort();
    const dir = scriptDir({});
    writeFileSync(join(dir, "r.ps1"), gatedRunScript(dir,
      `Write-Output 'FAIL: first attempt'\nStart-Sleep -Milliseconds 500\nWrite-Output 'bridge LIVE on ${port}'\n`));
    const client = await connectTo(game(port, { root: dir }));
    const run = client.callTool({ name: "defold_run", arguments: {} });
    await waitForFile(join(dir, "started"));
    await fakeBridge(() => ({ ok: true }), port);
    writeFileSync(join(dir, "go"), "1");
    expect(textOf(await run)).toContain("bridge LIVE on");
  }, PWSH_TIMEOUT);

  it("once launched, the script's pipes do not keep this process alive", async () => {
    const port = await deadPort();
    const dir = scriptDir({});
    // Prints the marker, then holds stdout open, as a backgrounded engine does.
    writeFileSync(join(dir, "r.ps1"), gatedRunScript(dir, `Write-Output 'bridge LIVE on ${port}'\nStart-Sleep -Seconds 4\n`));
    const client = await connectTo(game(port, { root: dir }));
    const pipes = () => process.getActiveResourcesInfo().filter((r) => r === "PipeWrap").length;
    const before = pipes();
    const run = client.callTool({ name: "defold_run", arguments: {} });
    await waitForFile(join(dir, "started"));
    await fakeBridge(() => ({ ok: true }), port);
    writeFileSync(join(dir, "go"), "1");
    await run;
    expect(pipes()).toBeLessThanOrEqual(before);
  }, PWSH_TIMEOUT);
});

describe("script output", () => {
  it("decodes a multibyte character split across two chunks", async () => {
    const dir = scriptDir({
      "t.ps1": "$o=[Console]::OpenStandardOutput()\n" +
        "$o.Write([byte[]](0x63,0x61,0x66,0xC3),0,4);$o.Flush()\n" +
        "Start-Sleep -Milliseconds 300\n" +
        "$o.Write([byte[]](0xA9,0x0A),0,2);$o.Flush()\nexit 0\n",
    });
    const client = await connectTo(game(1, { root: dir, testScript: "t.ps1" }));
    expect(textOf(await client.callTool({ name: "defold_test", arguments: {} }))).toContain("café");
  }, PWSH_TIMEOUT);

  it("keeps only the newest output once a script prints more than the cap", async () => {
    const line = 1024 * 1024 - 1;
    const lines = Math.ceil(MAX_SCRIPT_OUTPUT / line) + 2;
    const dir = scriptDir({
      "t.ps1": `$s = 'x' * ${line}\n1..${lines} | ForEach-Object { [Console]::Out.WriteLine($s) }\n'LAST'\nexit 0\n`,
    });
    const client = await connectTo(game(1, { root: dir, testScript: "t.ps1" }));
    const out = textOf(await client.callTool({ name: "defold_test", arguments: { tail: 1000 } }));
    expect(out.length).toBeLessThanOrEqual(MAX_SCRIPT_OUTPUT + 200);
    expect(out).toMatch(/LAST$/);
  }, 60_000);
});

describe("schemas and registry", () => {
  it("the served schemas refuse what the handlers refuse: empty lists and empty strings", async () => {
    const client = await connectTo(game(1));
    const { tools } = await client.listTools();
    const props = (name: string) => (tools.find((t) => t.name === name)!.inputSchema as any).properties;
    expect(props("defold_input").triggers).toMatchObject({ minItems: 1, items: { minLength: 1 } });
    expect(props("defold_bridge").cmd).toMatchObject({ minLength: 1 });
    for (const t of tools) expect((t.inputSchema as any).properties.project).toMatchObject({ minLength: 1 });
  });

  it("the registry refuses an empty project name, which no call could select", () => {
    const dir = scriptDir({
      "p.json": JSON.stringify({ a: { root: ".", port: 5, runScript: "r" }, "": { root: ".", port: 6, runScript: "r" } }),
    });
    expect(() => loadProjects(join(dir, "p.json"))).toThrow(/empty project name/);
  });

  it("two screenshots of one port in the same millisecond get different files", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_234_567_890);
    try {
      expect(screenshotPath(17890)).not.toBe(screenshotPath(17890));
    } finally {
      now.mockRestore();
    }
  });
});

describe("CI", () => {
  // Every Node the workflow tests on must satisfy the locked test runner's
  // engines range, or that lane runs outside what the runner supports.
  it("tests only on Node versions the locked vitest supports", () => {
    const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    const matrix = /node:\s*\[([^\]]*)\]/.exec(ci)![1].split(",").map((s) => Number(s.trim().replace(/"/g, "")));
    const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
    const range: string = lock.packages["node_modules/vitest"].engines.node;
    // The matrix names a major; setup-node resolves it to that major's newest release.
    const satisfies = (major: number) => range.split("||").some((part) => {
      const m = /(\^|>=)\s*(\d+)\.(\d+)\.(\d+)/.exec(part.trim())!;
      const want = Number(m[2]);
      return m[1] === "^" ? major === want : major >= want;
    });
    expect(matrix.length).toBeGreaterThan(0);
    for (const major of matrix) expect(satisfies(major), `node ${major} vs ${range}`).toBe(true);
  });
});

describe.runIf(process.platform === "win32")("force-stop and screenshot read the bridge address only", () => {
  // The bridge listens on 127.0.0.1. Another process may listen on the same
  // port on another address; the scripts must not pick it.
  async function otherAddressListener(port: number) {
    const child = spawn(process.execPath, ["-e",
      `require('net').createServer().listen(${port}, '0.0.0.0', () => console.log('UP'))`]);
    await new Promise((r) => child.stdout!.once("data", r));
    return child;
  }

  it("defold_stop force and defold_screenshot ignore a listener on 0.0.0.0", async () => {
    const port = await deadPort();
    const child = await otherAddressListener(port);
    try {
      const client = await connectTo(game(port));
      await expect(client.callTool({ name: "defold_stop", arguments: { force: true } }))
        .rejects.toThrow(/nothing is listening on port/);
      await expect(client.callTool({ name: "defold_screenshot", arguments: {} }))
        .rejects.toThrow(/nothing is listening on port/);
    } finally {
      process.kill(child.pid!);
    }
  }, PWSH_TIMEOUT);
});

describe("decided behaviour", () => {
  it("project: null is refused, not read as the default project", async () => {
    const b = await fakeBridge(() => ({ frame: "DEFAULT GAME" }));
    const client = await connectTo(game(b.port));
    await expect(
      client.callTool({ name: "defold_screen", arguments: { project: null } }),
    ).rejects.toThrow(/project must be a string, got null/);
    expect(b.reqs).toEqual([]);
  });

  it("combat_end reads in_combat_before when the bridge reports it", async () => {
    // Combat was already on when the batch began; the first key ends it.
    expect(stopMet(["combat_end"], { in_combat_before: true, in_combat: false }, false)).toBe("combat_end");
    // An explicit false outranks what the batch tracked so far.
    expect(stopMet(["combat_end"], { in_combat_before: false, in_combat: false }, true)).toBeNull();
    // Without the field, the tracked state still decides.
    expect(stopMet(["combat_end"], { in_combat: false }, true)).toBe("combat_end");
    const b = await fakeBridge((q) => (q.cmd === "input" ? { ok: true, in_combat_before: true, in_combat: false } : { frame: "F" }));
    const client = await connectTo(game(b.port));
    const res = await client.callTool({
      name: "defold_input",
      arguments: { triggers: ["final_hit", "move_east"], stop_on: ["combat_end"] },
    });
    expect(textOf(res)).toMatch(/stopped after final_hit \(1 of 2\): combat_end/);
    expect(b.reqs.map((r) => r.trigger ?? r.cmd)).toEqual(["final_hit", "screen"]);
  });
});

describe("tool failures are results, argument errors are protocol errors", () => {
  it("a failure while running the tool comes back as an isError result naming the cause", async () => {
    const port = await deadPort();
    const client = await connectTo(game(port), true);
    const res: any = await client.callTool({ name: "defold_screen", arguments: {} });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain(`bridge unreachable on 127.0.0.1:${port}`);

    const b = await fakeBridge(() => ({ ok: false, error: "refused" }));
    const refused: any = await (await connectTo(game(b.port), true)).callTool({ name: "defold_start", arguments: {} });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/start failed \(refused\)/);
  });

  it("a bad argument, an unknown project and an unknown tool stay protocol errors (invalid params)", async () => {
    const client = await connectTo(game(1), true);
    const calls = [
      { name: "defold_input", arguments: { triggers: [] } },
      { name: "defold_screen", arguments: { project: "nope" } },
      { name: "defold_screen", arguments: { projekt: "game" } },
      { name: "defold_nothing", arguments: {} },
    ];
    for (const call of calls) {
      const err: any = await client.callTool(call).catch((e: unknown) => e);
      expect(err, JSON.stringify(call)).toBeInstanceOf(Error);
      expect(err.code, JSON.stringify(call)).toBe(-32602);
    }
  });
});
