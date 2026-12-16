/**
 * mcp-defold server — drives Defold games through an in-game debug bridge,
 * so an MCP client can build, launch, play, and read a running game.
 * index.ts is the stdio entry point.
 *
 * Register projects in projects.json (copy projects.example.json). Each
 * project ships two things on its side:
 *   - an in-game bridge: newline-delimited JSON over localhost TCP that
 *     answers ping/screen/state/input/start/log/quit (see PROTOCOL.md and
 *     example/bridge.lua)
 *   - a run script that builds with the bridge enabled, launches the engine
 *     detached, and prints "bridge LIVE on <port>" to stdout
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import net from "node:net";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

const BRIDGE_HOST = "127.0.0.1";

// --- project registry -------------------------------------------------------
// projects.json maps a name to { root, port, runScript, testScript? }.
// Ports must be distinct so two projects can be bridged at once.
export type Project = {
  root: string;
  port: number;
  runScript: string;
  testScript?: string;
};

export function loadProjects(regPath?: string): Record<string, Project> {
  const here = dirname(fileURLToPath(import.meta.url));
  const path = regPath ?? process.env.MCP_DEFOLD_PROJECTS ?? join(here, "projects.json");
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch {
    throw new Error(
      `no project registry at ${path}: copy projects.example.json to projects.json and register your game`,
    );
  }
  let parsed: Record<string, Project>;
  try {
    parsed = JSON.parse(raw);
  } catch (e: any) {
    throw new Error(`project registry ${path} is not valid JSON: ${e.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).length === 0) {
    throw new Error(`project registry ${path} is empty`);
  }
  const ports = new Set<number>();
  for (const [name, p] of Object.entries(parsed)) {
    if (!name) {
      // An explicit project:"" is refused, so this entry could only ever be
      // reached as the default.
      throw new Error(`project registry ${path} has an empty project name`);
    }
    if (!p || typeof p !== "object" || Array.isArray(p)) {
      throw new Error(`project '${name}' must be an object with root, port, and runScript`);
    }
    if (typeof p.root !== "string" || !p.root || typeof p.runScript !== "string" || !p.runScript ||
        !Number.isInteger(p.port) || p.port < 1 || p.port > 65535) {
      throw new Error(`project '${name}' needs root, port, and runScript (port must be 1-65535)`);
    }
    if (p.testScript !== undefined && (typeof p.testScript !== "string" || !p.testScript)) {
      throw new Error(`project '${name}' testScript must be a non-empty string if set`);
    }
    if (ports.has(p.port)) {
      throw new Error(`project '${name}' reuses port ${p.port}; each project needs its own`);
    }
    ports.add(p.port);
  }
  return parsed;
}

// --- bridge TCP ---------------------------------------------------------------

type BridgeReq = Record<string, unknown> & { cmd: string };

// One in-flight call per port. The documented bridge accepts at most one
// client per frame behind listen(1), while MCP clients issue tool calls in
// parallel: two concurrent calls survive on the backlog, a third is refused
// and surfaces as "bridge unreachable ... Launch with defold_run", an error
// naming exactly the wrong fix.
//
// What this does NOT buy is atomicity per TOOL. The mutex is per CALL, and
// defold_input makes one call per trigger plus one for the screen, so a
// defold_screen issued alongside it can still land between two presses. That
// is not fixable by holding the mutex across a tool: the tool's own bridgeCalls
// would queue behind their own holder and deadlock.
const inFlight = new Map<number, Promise<void>>();

// A bridge failure keeps what the socket saw apart from the advice written for
// an ordinary call. defold_run's preflight nests the observation inside its
// own refusal, where that advice ("use defold_run") would name the call being
// refused. The message is the two joined, so callers see no change.
export class BridgeError extends Error {
  readonly observed: string;
  constructor(observed: string, advice = "") {
    super(advice ? `${observed} ${advice}` : observed);
    this.observed = observed;
  }
}

// A call that spent its whole budget waiting for the slot and never dialed.
// Its own type, not merely its own wording: a caller that has to tell "the
// port is empty" from "the port is busy" should not be matching message text.
export class BridgeQueueTimeout extends BridgeError {}

// The dial COMPLETED and something accepted it, then went quiet -- a wedged
// engine still holding the socket. Its own type for the same reason as the one
// above: whether the port is occupied is a control-flow question, not a
// string-matching one.
export class BridgeSocketTimeout extends BridgeError {}

// The dial itself failed: nothing accepted the connection (refused, or no
// route). The one failure that says the port is empty. Every other failure
// happens after something accepted the dial, so it says the port is held.
export class BridgeUnreachable extends BridgeError {}

// The most a bridge reply may carry before its newline. A composed frame or a
// log tail is kilobytes; this is far above any real one and far below memory.
export const MAX_REPLY_BYTES = 16 * 1024 * 1024;

export function bridgeCall(req: BridgeReq, port: number, timeoutMs = 8000): Promise<any> {
  const queuedAt = Date.now();
  const prev = inFlight.get(port) ?? Promise.resolve();

  // The next caller waits for MY socket work to finish, not merely for my
  // promise to settle -- a call that gave up on the queue must not leave the
  // one behind it free to dial while this one is still tearing down.
  let release!: () => void;
  const tail = prev.then(() => new Promise<void>((r) => (release = r)));
  inFlight.set(port, tail);
  void tail.then(() => {
    if (inFlight.get(port) === tail) inFlight.delete(port); // don't grow per port
  });

  return new Promise((resolve, reject) => {
    // The deadline starts HERE, not at connect, and fires while still queued:
    // a caller told 8000ms must not wait 8000ms behind a wedged call and only
    // then begin its own 8000ms. It gets the answer at the time it asked for.
    let expired = false;
    const deadline = setTimeout(() => {
      expired = true;
      reject(new BridgeQueueTimeout(
        `bridge timeout after ${timeoutMs}ms on ${BRIDGE_HOST}:${port} (still queued behind an earlier call)`,
      ));
    }, timeoutMs);
    const run = () => {
      if (expired) return release(); // caller is gone; never dial on its behalf
      // The wait is over, so this deadline has done its job -- clear it before
      // dialing. It and the socket timer expire at the same instant and this
      // one was armed first, so leaving it armed hands "still queued behind an
      // earlier call" to a call that never queued: the ordinary case, and the
      // wrong cause. The socket gets what is LEFT of the budget but reports
      // the budget the caller asked for, which is the only number a caller can
      // recognise.
      clearTimeout(deadline);
      const left = Math.max(timeoutMs - (Date.now() - queuedAt), 1);
      bridgeSocketCall(req, port, left, timeoutMs).then(
        (v) => { release(); resolve(v); },
        (e) => { release(); reject(e); },
      );
    };
    void prev.then(run, run);
  });
}

// Whether anything accepts a dial on the port, taking the same per-port slot
// as bridgeCall: the protocol promises the bridge one connection at a time,
// and a raw probe alongside a queued call broke that. Bounded by timeoutMs
// whether the wait is in the queue or in the dial; a probe that runs out of
// time proves nothing free, so it reads as held.
function portAccepts(port: number, timeoutMs: number): Promise<boolean> {
  const prev = inFlight.get(port) ?? Promise.resolve();
  let release!: () => void;
  const tail = prev.then(() => new Promise<void>((r) => (release = r)));
  inFlight.set(port, tail);
  void tail.then(() => {
    if (inFlight.get(port) === tail) inFlight.delete(port);
  });
  return new Promise((resolve) => {
    let done = false;
    let released = false;
    let sock: net.Socket | undefined;
    const free = () => {
      if (released) return;
      released = true;
      sock?.destroy?.();
      release();
    };
    const settle = (held: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(held);
    };
    const timer = setTimeout(() => {
      settle(true);
      if (sock) free(); // still dialing: give the slot back now
    }, timeoutMs);
    const run = () => {
      if (done) return free(); // timed out in the queue; never dial
      sock = net.connect({ host: BRIDGE_HOST, port });
      sock.once("connect", () => { free(); settle(true); });
      sock.once("error", () => { free(); settle(false); });
    };
    void prev.then(run, run);
  });
}

// A reply that says the command did not happen. PROTOCOL.md has ping, input,
// start and quit answer {"ok": true}; a bridge answering with an error or
// ok:false refused it.
function refusal(r: any): string | null {
  if (r?.error) return String(r.error);
  if (r?.ok === false) return "ok=false";
  return null;
}

// Ports with a defold_run between its preflight and its confirming ping. Two
// launches at once both found the port empty and both ran the script.
const launching = new Set<number>();

// `timeoutMs` is what is left of the caller's budget; `budgetMs` is what the
// caller asked for. They differ once a call has waited in the queue, and the
// message quotes the budget: a caller who set 1000ms cannot match a timeout
// reported as 890ms against anything it knows.
function bridgeSocketCall(req: BridgeReq, port: number, timeoutMs: number, budgetMs = timeoutMs): Promise<any> {
  return new Promise((resolve, reject) => {
    // Serialize before dialing. A request JSON.stringify cannot handle (nested
    // deeper than the stack) used to throw inside the socket's connect handler,
    // where nothing catches it: an uncaught exception for the whole process.
    let wire: string;
    try {
      wire = JSON.stringify(req) + "\n";
    } catch (e: any) {
      reject(new Error(`bridge request could not be serialized: ${e.message}`));
      return;
    }
    const sock = net.createConnection({ host: BRIDGE_HOST, port });
    const chunks: Buffer[] = [];
    let received = 0;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new BridgeSocketTimeout(`bridge timeout after ${budgetMs}ms on ${BRIDGE_HOST}:${port}`, "(is the game running? use defold_run)")));
    }, timeoutMs);
    let connected = false;
    sock.on("connect", () => {
      connected = true;
      sock.write(wire);
    });
    sock.on("data", (d) => {
      // A socket emits Buffers unless setEncoding() was called, which this one
      // never does -- so `d` is a Buffer at runtime. @types/node 26 types the
      // union honestly rather than assuming, so narrow instead of asserting:
      // a cast would be a lie the day someone adds an encoding.
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(d, "utf-8");
      chunks.push(buf);
      received += buf.length;
      if (!buf.includes(0x0a)) {
        // The deadline bounds time, not bytes: a bridge streaming without a
        // newline would otherwise be buffered until memory runs out.
        if (received > MAX_REPLY_BYTES) {
          finish(() => reject(new BridgeError(
            `bridge on ${BRIDGE_HOST}:${port} sent more than ${MAX_REPLY_BYTES} bytes without ending its reply line`,
          )));
        }
        return; // wait for the newline byte; decode once, chunk-split-safe
      }
      const line = Buffer.concat(chunks).toString("utf-8").split("\n", 1)[0];
      finish(() => {
        let reply: unknown;
        try {
          reply = JSON.parse(line);
        } catch {
          reject(new Error(`bridge sent non-JSON: ${line.slice(0, 200)}`));
          return;
        }
        // A reply is one JSON OBJECT per line (PROTOCOL.md). `null`, a number,
        // a string and an array all parse, and every consumer indexes what it
        // gets -- r.frame, r.lines -- so a bridge answering `null` handed the
        // caller Node's "Cannot read properties of null (reading 'frame')",
        // blaming nothing. Checked here rather than at the four call sites,
        // where only defold_bridge's `r?.frame` ever guarded it.
        if (reply === null || typeof reply !== "object" || Array.isArray(reply)) {
          reject(new Error(`bridge sent a non-object reply: ${line.slice(0, 200)}`));
          return;
        }
        resolve(reply);
      });
    });
    sock.on("close", () => {
      const got = Buffer.concat(chunks).toString("utf-8");
      finish(() => reject(new Error(`bridge closed before completing a reply (got: ${got.slice(0, 200)})`)));
    });
    sock.on("error", (e) => {
      // Before connect: nothing accepted the dial, so the port is empty.
      // After connect: something accepted it and then reset. The port is
      // held, so "launch with defold_run" would send the caller straight
      // into the preflight's refusal.
      finish(() => reject(connected
        ? new BridgeError(`bridge connection on ${BRIDGE_HOST}:${port} was reset before a reply (${e.message}).`, "Something holds the port, so defold_run will refuse; its refusal says how to clear it.")
        : new BridgeUnreachable(`bridge unreachable on ${BRIDGE_HOST}:${port} (${e.message}).`, "Launch with defold_run.")));
    });
  });
}

// --- script runner ------------------------------------------------------------

// Kill the whole process tree: child.kill() stops only the pwsh wrapper and
// orphans whatever it spawned (bob/java, a headless engine). Windows walks the
// tree with taskkill. Elsewhere the runners start pwsh as the leader of its own
// process group (PWSH_SPAWN), so a signal to the negative pid reaches every
// process the script started.
const PWSH_SPAWN = { detached: process.platform !== "win32" };

function killTree(child: ReturnType<typeof spawn>) {
  if (process.platform === "win32" && child.pid) {
    const tk = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
    tk.on("error", () => child.kill()); // taskkill missing/failed -> fall back
    tk.unref();
  } else if (child.pid) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill(); // the group is gone or was never formed
    }
  } else {
    child.kill();
  }
}

// A missing cwd makes spawn fail with the SAME `spawn pwsh ENOENT` as a
// missing pwsh binary. Check the project root on disk first so the two cases
// get distinct, actionable messages instead of one opaque ENOENT.
function ensureRoot(cwd: string) {
  if (!existsSync(cwd)) {
    throw new Error(
      `Defold project root ${cwd} not found: check the path in projects.json`,
    );
  }
}

// Turn a spawn 'error' into something a caller can act on. With the root
// verified by ensureRoot, an ENOENT here means pwsh itself is not on PATH.
export function translateSpawnError(e: NodeJS.ErrnoException): Error {
  if (e.code === "ENOENT") {
    return new Error(
      "PowerShell 7 (pwsh) not found on PATH: install it or check PATH",
    );
  }
  return new Error(`failed to launch pwsh: ${e.message}`);
}

// The most script output a runner keeps, in characters. Every caller reads a
// tail (2000 characters, or `tail` lines), and a verbose or runaway script can
// print for minutes; past this the oldest output is dropped, whole lines first.
export const MAX_SCRIPT_OUTPUT = 4 * 1024 * 1024;

// Collects a child's stdout and stderr. Each stream gets its own UTF-8
// decoder, so a character split across two chunks is not mangled into two
// replacement characters.
function outputCollector() {
  let out = "";
  const decoders = new Map<unknown, StringDecoder>();
  const append = (stream: unknown, d: Buffer | string) => {
    let dec = decoders.get(stream);
    if (!dec) decoders.set(stream, (dec = new StringDecoder("utf8")));
    out += typeof d === "string" ? d : dec.write(d);
    if (out.length > MAX_SCRIPT_OUTPUT) {
      const cut = out.length - MAX_SCRIPT_OUTPUT;
      const nl = out.indexOf("\n", cut);
      out = out.slice(nl >= 0 && nl - cut < 64 * 1024 ? nl + 1 : cut);
    }
  };
  return {
    on(stream: NodeJS.ReadableStream | null | undefined, extra?: () => void) {
      stream?.on("data", (d: Buffer | string) => { append(stream, d); extra?.(); });
    },
    get text() { return out; },
  };
}

export function runPwsh(args: string[], cwd: string, timeoutMs: number): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    ensureRoot(cwd);
    const child = spawn("pwsh", ["-NoProfile", ...args], { cwd, ...PWSH_SPAWN });
    const out = outputCollector();
    const timer = setTimeout(() => {
      killTree(child);
      reject(new Error(`pwsh timed out after ${timeoutMs}ms; partial output:\n${out.text.slice(-2000)}`));
    }, timeoutMs);
    out.on(child.stdout);
    out.on(child.stderr);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, out: out.text });
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(translateSpawnError(e));
    });
  });
}

// The outcome of a marker scan. `code` is null while the process is still
// running (the success marker decided it) and the exit code otherwise.
type MarkerRun = { ok: boolean; out: string; code: number | null };

export type MarkerVerdict = "ok" | "fail" | "none";

// The whole decision runPwshUntilMarker makes, as a pure function of the
// output so far. Success outranks failure: a script that printed FAIL for one
// step and then got the bridge up has launched the game. "none" means neither
// marker has appeared yet -- and at exit, that the script died saying neither.
export function markerVerdict(out: string, success: RegExp, failure: RegExp): MarkerVerdict {
  if (success.test(out)) return "ok";
  if (failure.test(out)) return "fail";
  return "none";
}

// Run a script that launches a LONG-LIVED detached process and reports its
// result on stdout, then exits. Can't wait for "close": the windowed engine
// the script backgrounds inherits the stdout pipe handle on Windows, so the
// pipe never closes. Resolve on the stdout marker instead, and unref the
// child and its stdio pipes so the still-open pipes can't pin the event loop
// (unref on the child alone leaves the three pipe handles holding it).
//
// Success settles as soon as it appears. Failure does not: success outranks
// it (markerVerdict), and a later chunk may still carry the success marker,
// so a FAIL line is read as final only once the script has exited.
export function runPwshUntilMarker(
  args: string[],
  cwd: string,
  opts: { success: RegExp; failure: RegExp; timeoutMs: number },
): Promise<MarkerRun> {
  return new Promise((resolve, reject) => {
    ensureRoot(cwd);
    const child = spawn("pwsh", ["-NoProfile", ...args], { cwd, ...PWSH_SPAWN });
    const out = outputCollector();
    let settled = false;
    const finish = (result: MarkerRun | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.unref();
      for (const pipe of [child.stdin, child.stdout, child.stderr]) {
        (pipe as { unref?: () => void } | null)?.unref?.();
      }
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const timer = setTimeout(() => {
      killTree(child); // timeout means a wedged build, not a launched game
      finish(new Error(`script timed out after ${opts.timeoutMs}ms; partial output:\n${out.text.slice(-2000)}`));
    }, opts.timeoutMs);
    const verdict = () => markerVerdict(out.text, opts.success, opts.failure);
    const scan = () => {
      // Still running, so there is no exit code to report yet.
      if (verdict() === "ok") finish({ ok: true, out: out.text, code: null });
    };
    out.on(child.stdout, scan);
    out.on(child.stderr, scan);
    // Exited: a failure marker, or neither. bob and java exit codes say what
    // went wrong on a build failure, so carry the code out rather than dropping it.
    const exited = (code: number | null) =>
      setTimeout(() => finish({ ok: verdict() === "ok", out: out.text, code: code ?? -1 }), 50);
    child.on("exit", exited);
    child.on("close", exited); // whichever comes first; finish runs once
    child.on("error", (e) => finish(translateSpawnError(e)));
  });
}

// One file per capture. A timestamp alone repeats within a millisecond, and
// two captures of one port would then write and read the same PNG.
export function screenshotPath(port: number): string {
  return join(tmpdir(), "mcp-defold", `port${port}-${Date.now()}-${randomUUID()}.png`);
}

function text(s: string) {
  return { content: [{ type: "text" as const, text: s }] };
}

// A `frame` that is not a string is not a frame. `r.frame ?? JSON.stringify(r)`
// fell back only on null and undefined, so a bridge answering {"frame": 42}
// put a number into the result's `text` -- and the CLIENT's schema check then
// rejected the whole call with "Invalid tools/call result", an error naming
// neither the bridge, nor the field, nor the game. Falling back to the JSON is
// what the caller can actually read. One helper for all three frame-reading
// tools, so defold_screen and defold_bridge cannot drift apart on it again.
function frameOrJson(r: any): string {
  return typeof r?.frame === "string" ? r.frame : JSON.stringify(r, null, 2);
}

// The same rule one field over, for defold_log: `lines` is a list of strings
// or it is not log lines. Its fallback is frameOrJson's, so a reply that is
// not a log reads the same from defold_log and from defold_bridge.
function linesOrJson(r: any): string {
  const lines = r?.lines;
  if (Array.isArray(lines) && lines.every((l) => typeof l === "string")) return lines.join("\n");
  return JSON.stringify(r, null, 2);
}

// Shared by defold_log and defold_test: a caller-supplied line count, or the
// tool's own default when nothing was passed.
//
// Coercing was the same defect as coercing a trigger or a cmd, one argument
// over: Number(true) is 1, Number([5]) is 5 and Number(" 7 ") is 7, so a
// wrong-shaped argument silently chose a window instead of erroring -- and a
// one-line window on defold_test is the harm its `tail` exists to prevent,
// the failing assertion scrolled out of the tail. A number that is merely
// useless (0, -1, NaN, or a fraction below one) still falls back; a wrong
// TYPE does not. A fraction below one must not truncate to 0: slice(-0) is
// the whole output, and the bridge would be asked for a zero-line tail.
function tailLines(v: unknown, fallback: number): number {
  if (typeof v !== "number") {
    if (v === undefined || v === null) return fallback;
    throw new ArgumentError(`tail must be a number, got ${Array.isArray(v) ? "an array" : typeof v}`);
  }
  return Number.isFinite(v) && v >= 1 ? Math.trunc(v) : fallback;
}

// --- argument validation -------------------------------------------------------

// A call whose arguments are wrong: a protocol error (invalid params), never a
// tool result. Every other failure is the tool failing while it ran, and goes
// back as a result with isError: true (see the tools/call handler).
export class ArgumentError extends Error {}
// The low-level Server hands a handler whatever the client sent; it does not
// check it against the declared inputSchema. These are that check. None of it
// is reachable from a well-behaved client, which is exactly why the failure
// would otherwise be blamed on the game.

// A field that is merged into a bridge request. `typeof [] === "object"`, and
// spreading an array turns it into {"0": ...}, so exclude arrays explicitly.
function objectArg(v: unknown, label: string): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) {
    throw new ArgumentError(`${label} must be an object, got ${Array.isArray(v) ? "an array" : typeof v}`);
  }
  return v as Record<string, unknown>;
}

// The bridge command goes to the game verbatim, exactly as trigger ids do, and
// this tool has the widest input surface of the nine. Coercing it sent the
// command '[object Object]' (or '7') and the game's "unknown command" came
// back blaming the bridge for a mistake the client made.
function commandArg(v: unknown): string {
  if (typeof v !== "string" || !v) {
    const got = Array.isArray(v) ? "an array" : v === "" ? "an empty string" : typeof v;
    throw new ArgumentError(`defold_bridge needs a 'cmd' string, got ${got}`);
  }
  return v;
}

// A flag that changes WHAT gets launched, so reading it for truthiness is not
// a cosmetic laxity: the string "false" is truthy, and a skip_build read that
// way relaunches the last build, leaving an agent to drive a game that does
// not contain the change it just made -- with nothing in the output saying so.
function boolArg(v: unknown, label: string): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v !== "boolean") {
    throw new ArgumentError(`${label} must be true or false, got ${Array.isArray(v) ? "an array" : typeof v}`);
  }
  return v;
}

// The argument that decides WHICH game gets driven, and the last one left
// unchecked. `(args.project as string) || DEFAULT` is not a coercion but it is
// not a check either: every falsy non-string -- 0, false, "" -- fell through to
// the default project, so a client that named a game wrong drove a different
// one with nothing in the output saying so. A wrong TYPE is an error; absent
// is still the default.
//
// The empty string is a NAMED project, not an absent one: a caller that built
// the name from a variable and got "" asked for a game, and answering it with
// the default is the same silent substitution by another route. Its two
// sibling validators, commandArg and triggerList, both reject it; this one now
// matches them.
//
// null is refused too, though the other validators read it as absent: a
// client that sends project: null meant some game, and the schema says string.
function projectArg(v: unknown, fallback: string): string {
  if (v === undefined) return fallback;
  if (typeof v !== "string") {
    const got = v === null ? "null" : Array.isArray(v) ? "an array" : typeof v;
    throw new ArgumentError(`project must be a string, got ${got}`);
  }
  if (!v) {
    throw new ArgumentError("project must be a non-empty string");
  }
  return v;
}

// Trigger ids go to the game verbatim. Coercing them meant a client mistake
// arrived as the trigger '[object Object]' and came back as a bridge error.
// Each trigger is one bridge call, so the list is capped (MCP security audit 2026-11-25): one call
// could otherwise press keys for hours. An id is a game action name, never long.
export const MAX_TRIGGERS = 100;
export const MAX_TRIGGER_ID = 64;
function triggerList(v: unknown): string[] {
  if (!Array.isArray(v) || v.length === 0) {
    throw new ArgumentError("triggers must be a non-empty array of trigger id strings");
  }
  if (v.length > MAX_TRIGGERS) {
    throw new ArgumentError(`triggers takes at most ${MAX_TRIGGERS} triggers per call, got ${v.length}`);
  }
  v.forEach((t, i) => {
    if (typeof t !== "string" || !t) {
      throw new ArgumentError(`triggers[${i}] must be a non-empty string, got ${typeof t}`);
    }
    // Characters, as the schema's maxLength counts them, not UTF-16 units.
    const chars = [...t].length;
    if (chars > MAX_TRIGGER_ID) {
      throw new ArgumentError(`triggers[${i}] must be at most ${MAX_TRIGGER_ID} characters, got ${chars}`);
    }
  });
  return v as string[];
}

// Conditions defold_input can stop a batch on, read from the bridge's per-key
// reply (mode_before / mode / down / turn / scene / in_combat / in_combat_before). A bridge that
// does not report a field never meets the condition that reads it.
export const STOP_CONDITIONS = ["down", "mode_change", "player_turn", "scene", "combat_end"] as const;

function stopList(v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new ArgumentError("stop_on must be an array of condition names");
  for (const c of v) {
    if (typeof c !== "string" || !(STOP_CONDITIONS as readonly string[]).includes(c)) {
      throw new ArgumentError(`stop_on '${String(c)}' is not a condition; use: ${STOP_CONDITIONS.join(", ")}`);
    }
  }
  return v as string[];
}

// Both fields reported and different. A reply with mode_before and no mode
// says nothing about the mode after the key.
function modeChanged(r: any): boolean {
  return r?.mode_before !== undefined && r?.mode !== undefined && r.mode !== r.mode_before;
}

// combat_end needs to know combat was on before the key. A bridge that reports
// in_combat_before says so per key; without it, wasInCombat is what the batch
// has tracked from earlier replies (false at the start of a batch, so a batch
// whose first key ends a fight already under way cannot see it).
export function stopMet(conds: string[], r: any, wasInCombat: boolean): string | null {
  const before = typeof r?.in_combat_before === "boolean" ? r.in_combat_before : wasInCombat;
  for (const c of conds) {
    if (c === "down" && r?.down === true) return c;
    if (c === "mode_change" && modeChanged(r)) return c;
    if (c === "player_turn" && r?.turn === "player") return c;
    if (c === "scene" && r?.scene === true) return c;
    if (c === "combat_end" && before && r?.in_combat === false) return c;
  }
  return null;
}

// --- server ---------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Unknown-argument guard. The low-level SDK Server hands the arguments object
// to the handler without validating it against inputSchema, so every schema's
// additionalProperties:false is advisory: a caller who typed `found_afer` got
// a full-history answer they believed was date-limited, and nothing said so.
// Same helper, same wording, in every one of the operator's TypeScript servers.

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = row;
  }
  return prev[b.length];
}

/** The closest accepted argument name, if it is close enough to be a typo. */
function nearestArg(key: string, accepted: string[]): string | null {
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const candidate of accepted) {
    const d = editDistance(key.toLowerCase(), candidate.toLowerCase());
    if (d < bestDistance) {
      bestDistance = d;
      best = candidate;
    }
  }
  // Scale with the length of what was typed: one edit is a typo in a short name,
  // three is still a typo in a long one, and neither makes "bogus_param" a
  // misspelling of "limit".
  return bestDistance <= Math.max(1, Math.floor(key.length / 3)) ? best : null;
}

/** Reject arguments the tool does not declare, naming the likely intended one. */
function validateArgs(toolName: string, accepted: string[], args: Record<string, unknown>): void {
  const unknown = Object.keys(args).filter((k) => !accepted.includes(k));
  if (unknown.length === 0) return;
  const described = unknown.map((k) => {
    const near = nearestArg(k, accepted);
    return near ? `"${k}" (did you mean "${near}"?)` : `"${k}"`;
  });
  throw new ArgumentError(
    `${toolName} does not accept ${described.join(", ")}. ` +
      `Accepted arguments: ${accepted.join(", ")}. Nothing was queried.`,
  );
}

/** Declared argument names of a tool, from the same list ListTools serves. */
function acceptedArgsOf(tools: ReadonlyArray<{ name: string; inputSchema?: unknown }>, name: string): string[] | null {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return null;
  const props = (tool.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return Object.keys(props ?? {});
}

// MCP security audit 2026-11-25: every tool declares its hints; withAnnotations
// refuses to list a tool that has none, so a new tool cannot ship unclassified.
// All local: nothing here reaches the network. defold_stop ends a running game
// and defold_bridge can run any command the game's bridge accepts, so both are
// declared destructive.
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const ACT = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
const TOOL_ANNOTATIONS: Record<string, typeof READ> = {
  defold_run: ACT,
  defold_stop: DESTRUCTIVE,
  defold_start: ACT,
  defold_input: ACT,
  defold_screen: READ,
  defold_screenshot: READ,
  defold_state: READ,
  defold_log: READ,
  defold_bridge: DESTRUCTIVE,
  defold_test: ACT,
};

function withAnnotations<T extends { name: string }>(tools: T[]): (T & { annotations: (typeof TOOL_ANNOTATIONS)[string] })[] {
  return tools.map((t) => {
    const annotations = TOOL_ANNOTATIONS[t.name];
    if (!annotations) throw new Error(`tool ${t.name} has no annotations: add it to TOOL_ANNOTATIONS`);
    return { ...t, annotations };
  });
}

export function createServer(projects?: Record<string, Project>) {
  // Pin the source path and the default NAME for this server's lifetime.
  // Each tool resolves against one freshly loaded, fully validated snapshot;
  // a bad edit must fail before any socket or script runs, never use stale data.
  const registryPath = process.env.MCP_DEFOLD_PROJECTS ?? join(dirname(fileURLToPath(import.meta.url)), "projects.json");
  let defaultProject = process.env.MCP_DEFOLD_DEFAULT;
  if (defaultProject === undefined) {
    try {
      defaultProject = Object.keys(projects ?? loadProjects(registryPath))[0];
    } catch {
      // Keep initialize/tools/list available. The next tool call reports the
      // registry error, or recovers if the file has since been repaired.
    }
  }

  function resolveProject(args: Record<string, unknown>): Project {
    const registry = projects ?? loadProjects(registryPath);
    defaultProject ??= Object.keys(registry)[0];
    const name = projectArg(args.project, defaultProject ?? "");
    // Object.prototype keys ('toString', 'constructor', 'hasOwnProperty',
    // '__proto__') are truthy on any plain object, and a registry is one --
    // JSON.parse'd, or a caller's literal. A bare index handed back an
    // inherited function, the guard below never fired, and the caller got
    // Node's 'The "options" or "port" or "path" argument must be specified'
    // out of net.createConnection instead of the message it is here to give.
    const p = Object.prototype.hasOwnProperty.call(registry, name) ? registry[name] : undefined;
    if (!p) {
      throw new ArgumentError(
        `unknown project '${name}'. Registered: ${Object.keys(registry).join(", ")}`,
      );
    }
    return p;
  }

  const server = new Server(
    { name: "mcp-defold", version: "1.0.0" },
    {
      capabilities: { tools: {} },
      instructions:
        "Projects come from the local registry file projects.json (template: projects.example.json); pass `project` to target one. " +
        "Call defold_start before playing a game: tests passing do not show the game runs. " +
        "defold_start takes `options` as an object, passed through to the game's start request (for example {options: {mode: \"casual\"}}). " +
        "A project needs its own in-game bridge (example/bridge.lua, PROTOCOL.md).",
    },
  );

  const PROJECT_PROP = {
    project: {
      type: "string",
      minLength: 1,
      description: "Registered project to target. Registry changes apply on the next call; the default project name is pinned at startup (or the first valid registry).",
    },
  };

  const TOOLS = [
      {
        name: "defold_run",
        description:
          "Build the target project with the debug bridge enabled and launch it (windowed, detached). Returns when the bridge answers (~30-90s with a build). Pass skip_build=true to relaunch the last build fast. If a bridged game is already running, stop it first with defold_stop.",
        inputSchema: {
          type: "object",
          properties: {
            ...PROJECT_PROP,
            skip_build: { type: "boolean", description: "Skip the build; launch the existing build output (default false)" },
          },
        },
      },
      {
        name: "defold_stop",
        description:
          "Quit the running bridged game cleanly (sends the bridge quit command), then wait for the port to be free, and say if it is still held. force=true kills the Defold engine listening on the project's port by its PID (Windows), for a game whose bridge no longer answers; anything that is not a Defold engine is refused.",
        inputSchema: {
          type: "object",
          properties: {
            ...PROJECT_PROP,
            force: { type: "boolean", description: "Kill the engine on the port by PID instead of asking it to quit (default false)" },
          },
        },
      },
      {
        name: "defold_start",
        description:
          "Begin a run, skipping the game's front-end (title menu / character creation) via the bridge `start` command, which GUI input can't reach. `options` is passed through to the game's bridge; what it accepts is per-game (a new-game seed, a character build, a scenario id).",
        inputSchema: {
          type: "object",
          properties: {
            ...PROJECT_PROP,
            options: { type: "object", description: "Game-defined start options, merged into the bridge start request" },
          },
        },
      },
      {
        name: "defold_input",
        description:
          "Press one or more input triggers in the running game, in order, then return the screen. Trigger ids are the game's action ids from its input bindings (e.g. key_w, key_e, key_space). NOTE: bridge input drives the in-game controller, not the GUI front-end; use defold_start to get past menus first.",
        inputSchema: {
          type: "object",
          properties: {
            ...PROJECT_PROP,
            triggers: {
              type: "array",
              items: { type: "string", minLength: 1, maxLength: MAX_TRIGGER_ID },
              minItems: 1,
              maxItems: MAX_TRIGGERS,
              description: `Trigger ids pressed in order, e.g. ["key_w","key_w","key_e"]; at most ${MAX_TRIGGERS} per call`,
            },
            stop_on: {
              type: "array",
              items: { type: "string", enum: ["down", "mode_change", "player_turn", "scene", "combat_end"] },
              description: "Stop the batch after the first key that meets any of these (read from the game's per-key reply); the result says which key and why",
            },
          },
          required: ["triggers"],
        },
      },
      {
        name: "defold_screen",
        description:
          "The running game's current screen as a composed text frame: whatever view the game's bridge composes (an ASCII map + HUD for a glyph game, a score readout for an arcade game).",
        inputSchema: { type: "object", properties: { ...PROJECT_PROP } },
      },
      {
        name: "defold_screenshot",
        description:
          "A picture of the running game's real window (PNG), captured without bringing it to the front. Use it for anything the composed text frame of defold_screen cannot show: fonts, colours, layout, sprites. Windows only. The game redraws on input, so a state changed through defold_bridge may need a key press first.",
        inputSchema: { type: "object", properties: { ...PROJECT_PROP } },
      },
      {
        name: "defold_state",
        description: "Compact state of the running game as JSON. Fields are game-defined (position, health, score, flags, whatever the bridge reports).",
        inputSchema: { type: "object", properties: { ...PROJECT_PROP } },
      },
      {
        name: "defold_log",
        description: "Tail of the running game's mirrored debug log.",
        inputSchema: {
          type: "object",
          properties: {
            ...PROJECT_PROP,
            tail: { type: "number", description: "Lines from the end (default 40)" },
          },
        },
      },
      {
        name: "defold_bridge",
        description:
          "Raw bridge command passthrough for anything the named tools don't cover. cmd = the bridge command string; args = an object merged into the request. Returns the frame (if any) or the JSON response.",
        inputSchema: {
          type: "object",
          properties: {
            ...PROJECT_PROP,
            cmd: { type: "string", minLength: 1, description: "Bridge command (e.g. 'ping', 'screen', 'advance')" },
            args: { type: "object", description: "Extra fields merged into the request" },
          },
          required: ["cmd"],
        },
      },
      {
        name: "defold_test",
        description:
          "Run the project's headless test suite (if a testScript is registered). Returns the tail of the output when the suite passes; a non-zero exit is a tool ERROR carrying the exit code and the same tail. Widen `tail` when the failing assertion is further up than the default window. Can take minutes.",
        inputSchema: {
          type: "object",
          properties: {
            ...PROJECT_PROP,
            tail: { type: "number", description: "Lines from the end of the output (default 12)" },
          },
        },
      },
  ];
  // App standard MCP-3: every schema says additionalProperties: false, which validateArgs already enforces.
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: withAnnotations(TOOLS).map((t) => ({ ...t, inputSchema: { ...t.inputSchema, additionalProperties: false } })),
  }));

  // MCP separates the two kinds of failure: a request the server cannot take
  // (an unknown tool, bad arguments) is a protocol error, and a tool that
  // failed while running is a result with isError: true, which the client
  // shows to the model as the tool's answer.
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    try {
      return await callTool(req.params.name, req.params.arguments ?? {});
    } catch (e) {
      if (e instanceof ArgumentError) throw new McpError(ErrorCode.InvalidParams, e.message);
      return {
        content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }],
        isError: true,
      };
    }
  });

  async function callTool(name: string, args: Record<string, unknown>) {
    const accepted = acceptedArgsOf(TOOLS, name);
    if (!accepted) throw new ArgumentError(`Unknown tool: ${name}`);
    validateArgs(name, accepted, args);
    // Refuse oversized batches before resolveProject reads the registry.
    const inputTriggers = name === "defold_input" ? triggerList(args.triggers) : undefined;
    const p = resolveProject(args);
    switch (name) {
      case "defold_run": {
        // Before the preflight: a call that cannot run should not dial a port.
        const skipBuild = boolArg(args.skip_build, "skip_build");
        // A launch in progress has not bound the port yet, so the preflight
        // below would find it empty and start a second build and engine.
        if (launching.has(p.port)) {
          throw new Error(`defold_run is already launching on port ${p.port}; wait for that call to finish`);
        }
        launching.add(p.port);
        try {
          // Preflight: if a bridged game already answers on this port, refuse.
          // Launching a second instance would leave us silently driving the
          // stale one (the new engine can't bind the port the old one holds).
          let alreadyLive = false;
          let queued = false;
          let silentHolder: string | undefined; // why the ping failed, when something holds the port
          try {
            await bridgeCall({ cmd: "ping" }, p.port, 2000);
            alreadyLive = true;
          } catch (e) {
            // A ping that never left the queue is not evidence of an empty port.
            // It means another bridge call is holding the slot, and a call only
            // holds the slot by having connected -- something accepted its dial.
            // Reading that as "safe to launch" put a second engine on top of a
            // running game, which is the one thing this preflight exists to stop.
            //
            // A socket timeout is the same evidence one step further along: the
            // dial COMPLETED, something on this port accepted it and then said
            // nothing -- a wedged engine still holding the socket. A port a
            // process is holding is not a port a second engine can bind, so this
            // has to refuse the launch rather than invite one that ends up
            // driving the old instance.
            //
            // Non-JSON, a reply that is not an object, and a hang-up or reset
            // before a reply are the same evidence again: each proves something
            // accepted the connection. So the rule is the dial, not the reply:
            // only BridgeUnreachable (nothing accepted it) reads as an empty port.
            if (e instanceof BridgeQueueTimeout) {
              // Never dialed, so nothing failed to answer THIS ping. Another call
              // of this server holds the slot, so something accepted its dial.
              // Whether that is a live game or a wedged one is not known until
              // that call finishes, so the refusal claims neither.
              alreadyLive = true;
              queued = true;
            } else if (!(e instanceof BridgeUnreachable)) {
              alreadyLive = true;
              // What the socket saw, without the advice written for an ordinary
              // call: the timeout's "use defold_run" would name the call this
              // refusal is refusing.
              silentHolder = e instanceof BridgeError ? e.observed : (e as Error).message;
            }
          }
          if (alreadyLive && silentHolder === undefined) {
            throw new Error(queued
              ? `something is already running on port ${p.port}: another bridge call of this server is still connected to it, so this ping never dialed. Let that call finish, then call defold_run again; if the port is still held, that refusal says how to clear it (defold_stop now would queue behind the same call)`
              : `a bridged game is already running on port ${p.port}; stop it with defold_stop first`);
          }
          if (alreadyLive) {
            // The holder gave no bridge reply, so the plain advice is a closed
            // loop: defold_stop is itself a bridge call, and a wedged engine never
            // acts on it. Name the step after that, with the port to look up. The
            // holder may be a wedged engine or another program (an HTTP reply is
            // plainly not the game), so ending it is conditional on which.
            throw new Error(
              `something is already running on port ${p.port} but did not answer a ping (${silentHolder}). ` +
              `Try defold_stop first. defold_stop sends the bridge quit command, which only a bridge that answers acts on. ` +
              `If it fails too, find the process listening on port ${p.port} ` +
              `(Windows: Get-NetTCPConnection -LocalPort ${p.port} -State Listen | Select-Object OwningProcess; ` +
              `elsewhere: lsof -nP -iTCP:${p.port} -sTCP:LISTEN). ` +
              `If it is this project's game, it is wedged: end the process listening on port ${p.port}. ` +
              `If it is another program, the port is taken: end that program or give this project another port in projects.json. ` +
              `Then call defold_run again.`,
            );
          }
          const a = [p.runScript];
          if (skipBuild) a.push("-SkipBuild");
          const r = await runPwshUntilMarker(a, p.root, {
            success: /bridge LIVE on /,
            failure: /^FAIL:/m,
            timeoutMs: 180_000,
          });
          if (!r.ok) {
            throw new Error(
              `run failed${r.code === null ? "" : ` (exit ${r.code})`}:\n${r.out.slice(-2000)}`,
            );
          }
          // The marker is the run script's CLAIM that the bridge is up. Confirm
          // it here, so "returns when the bridge answers" is true of this server
          // rather than true of a script this server does not control. Without
          // it, a script that prints the marker early -- or an engine that binds
          // the port and dies -- reports a successful launch, and the failure
          // resurfaces later as a bridge error from whichever tool is called next.
          let confirm: any;
          try {
            confirm = await bridgeCall({ cmd: "ping" }, p.port);
          } catch (e: any) {
            // A ping that never left the queue is the same observation the
            // preflight above reads as "a bridge is answering": the slot is only
            // held by a call that connected. Reporting it as "no bridge answered"
            // would make one observation mean opposite things thirty lines apart,
            // and would fail a launch that worked -- whose retry the preflight
            // then refuses with "already running".
            if (!(e instanceof BridgeQueueTimeout)) {
              throw new Error(
                `defold_run: the run script printed the bridge marker, but no bridge answered on port ${p.port}. ` +
                `Cause: ${e.message}\nScript output:\n${r.out.slice(-2000)}`,
              );
            }
          }
          const no = refusal(confirm);
          if (no !== null) {
            throw new Error(
              `defold_run: the run script printed the bridge marker, but the bridge on port ${p.port} refused ping (${no}).\n` +
              `Script output:\n${r.out.slice(-2000)}`,
            );
          }
          return text(r.out.trim());
        } finally {
          launching.delete(p.port);
        }
      }
      case "defold_stop": {
        const force = boolArg(args.force, "force");
        if (force) {
          if (process.platform !== "win32") throw new Error("defold_stop force needs Windows");
          const here = dirname(fileURLToPath(import.meta.url));
          const k = await runPwsh(["-File", join(here, "stop.ps1"), "-Port", String(p.port)], tmpdir(), 30_000);
          const killed = /^KILLED (\d+) (\S+)/m.exec(k.out);
          if (k.code !== 0 || !killed) {
            const fail = /FAIL: (.+)/.exec(k.out);
            throw new Error(fail ? fail[1].trim() : `force stop failed (exit ${k.code}): ${k.out.slice(-500)}`);
          }
          return text(`killed ${killed[2]} (pid ${killed[1]}); port ${p.port} is free`);
        }
        const r = await bridgeCall({ cmd: "quit" }, p.port);
        const no = refusal(r);
        if (no !== null) throw new Error(`quit failed (${no}): ${JSON.stringify(r)}`);
        // Wait for the engine to let go of the port, so a defold_run straight
        // after does not find it still held (bridge backlog 13).
        const deadline = Date.now() + 5_000;
        let free = false;
        while (Date.now() < deadline) {
          const held = await portAccepts(p.port, Math.max(deadline - Date.now(), 1));
          if (!held) { free = true; break; }
          await new Promise((res) => setTimeout(res, 200));
        }
        return text(free
          ? `${JSON.stringify(r)}\nport ${p.port} is free`
          : `${JSON.stringify(r)}\nthe game answered quit but is still listening on port ${p.port} after 5s; defold_stop {force: true} kills it by PID`);
      }
      case "defold_start": {
        const extra = objectArg(args.options, "options");
        const r = await bridgeCall({ ...extra, cmd: "start" }, p.port);
        const no = refusal(r);
        if (no !== null) throw new Error(`start failed (${no}): ${JSON.stringify(r)}`);
        return text(JSON.stringify(r));
      }
      case "defold_input": {
        const triggers = inputTriggers!;
        const conds = stopList(args.stop_on);
        const applied: string[] = [];
        const report: string[] = [];
        let stopped = "";
        let inCombat = false;
        for (let i = 0; i < triggers.length; i++) {
          const t = triggers[i];
          const already = applied.length ? `; already applied: ${applied.join(", ")}` : "";
          let r: any;
          try {
            r = await bridgeCall({ cmd: "input", trigger: t }, p.port);
          } catch (e: any) {
            // A connection that fails mid-batch still has to say which keys
            // went through, or a retry repeats them.
            throw new Error(`input '${t}' failed (${e.message})${already}`);
          }
          const no = refusal(r);
          if (no !== null) throw new Error(`input '${t}' failed (${no})${already}`);
          applied.push(t);
          // A per-key line only when the game reports something worth reading.
          if (modeChanged(r)) {
            report.push(`${t}: ${r.mode_before} -> ${r.mode}`);
          }
          if (r?.handled === false) report.push(`${t}: not handled`);
          const met = stopMet(conds, r, inCombat);
          if (r?.in_combat !== undefined) inCombat = r.in_combat === true;
          if (met) { stopped = `stopped after ${t} (${i + 1} of ${triggers.length}): ${met}`; break; }
        }
        let screen: any;
        try {
          screen = await bridgeCall({ cmd: "screen" }, p.port);
        } catch (e: any) {
          throw new Error(`screen after input failed (${e.message}); applied: ${applied.join(", ")}`);
        }
        const head = [...report, ...(stopped ? [stopped] : [])];
        return text((head.length ? `[${head.join("; ")}]\n` : "") + frameOrJson(screen));
      }
      case "defold_screen": {
        const r = await bridgeCall({ cmd: "screen" }, p.port);
        return text(frameOrJson(r));
      }
      case "defold_screenshot": {
        if (process.platform !== "win32") {
          throw new Error("defold_screenshot needs Windows (it captures the window with PrintWindow)");
        }
        const here = dirname(fileURLToPath(import.meta.url));
        const out = screenshotPath(p.port);
        const r = await runPwsh(
          ["-File", join(here, "screenshot.ps1"), "-Port", String(p.port), "-Out", out],
          tmpdir(), 30_000,
        );
        const shot = /^SHOT (.+) (\d+)x(\d+)\s*$/m.exec(r.out);
        if (r.code !== 0 || !shot) {
          const fail = /FAIL: (.+)/.exec(r.out);
          throw new Error(fail ? fail[1].trim() : `screenshot failed (exit ${r.code}): ${r.out.slice(-500)}`);
        }
        const data = readFileSync(shot[1]).toString("base64");
        return {
          content: [
            { type: "image" as const, data, mimeType: "image/png" },
            { type: "text" as const, text: `${shot[1]} (${shot[2]}x${shot[3]})` },
          ],
        };
      }
      case "defold_state": {
        const r = await bridgeCall({ cmd: "state" }, p.port);
        return text(JSON.stringify(r, null, 2));
      }
      case "defold_log": {
        const tail = tailLines(args.tail, 40);
        const r = await bridgeCall({ cmd: "log", tail }, p.port);
        return text(linesOrJson(r));
      }
      case "defold_bridge": {
        const cmd = commandArg(args.cmd);
        const extra = objectArg(args.args, "args");
        const r = await bridgeCall({ ...extra, cmd }, p.port);
        return text(frameOrJson(r));
      }
      case "defold_test": {
        if (!p.testScript) throw new Error(`project has no testScript configured`);
        const lines = tailLines(args.tail, 12);
        const r = await runPwsh([p.testScript], p.root, 360_000);
        const tail = r.out.split(/\r?\n/).filter((l) => l.trim()).slice(-lines).join("\n");
        // A failing suite is a failed tool call. Returning it as a normal result
        // made "the suite ran" and "the suite passed" the same answer, and the
        // one tool whose job is that distinction is the worst place to lose it.
        if (r.code !== 0) throw new Error(`test suite failed: exit ${r.code}\n${tail}`);
        return text(`exit ${r.code}\n${tail}`);
      }
      default:
        throw new ArgumentError(`Unknown tool: ${name}`);
    }
  }

  return server;
}
