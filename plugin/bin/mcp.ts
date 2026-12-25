// Thin stdio proxy for the rig_memory server (ADR-0030 decision 3): spawns
// mcp-core.ts (today's server, behaviour unchanged) as a child and forwards
// JSON-RPC lines both ways. Between calls - never mid-request - it compares
// the installed plugin version with the version the child started with and,
// when they differ, swaps the child: in-flight requests finish on the old
// child, the new child gets the replayed initialize handshake (its initialize
// response is discarded), the old child's stdin is closed and it exits, and
// one swap line is logged (hook "mcp", event "swap", from/to versions). When
// the new child's tools/list differs from the old one the proxy sends
// notifications/tools/list_changed to the host. A child that dies is restarted
// once with the replayed handshake; a second death within 60 s leaves the
// proxy answering pending and new requests with a JSON-RPC error instead of
// hanging. Responses are never dropped or duplicated; request ids pass
// through unchanged. The installer and .mcp.json keep pointing here.
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { logEvent, type LogTarget } from "../src/log.ts";
import { loadConfig } from "../src/env.ts";

const PLUGIN_DIR = join(import.meta.dir, "..");
const DEFAULT_VERSION_FILE = join(PLUGIN_DIR, ".claude-plugin", "plugin.json");
const DEAD_ERROR_CODE = -32603;
const DEAD_ERROR_MESSAGE = "rig_memory server child died";

interface Rpc {
  id?: string | number | null;
  method?: string;
  result?: unknown;
}

function isRequest(m: Rpc): boolean {
  return m.method !== undefined && m.id !== undefined && m.id !== null;
}

function isResponse(m: Rpc): boolean {
  // a -32700 error answer carries id null; it is still a response
  return m.id !== undefined && m.method === undefined;
}

interface ChildProc {
  proc: ReturnType<typeof Bun.spawn>;
  version: string;
  alive: boolean;
  /** a swap health-check child: its deaths are the check's business, not the
   * proxy's crash counter (G15) */
  probing?: boolean;
}

export interface ProxyOpts {
  /** plugin.json to read the installed version from (test override) */
  versionFile?: string;
  /** where host-bound lines go (default: process stdout) */
  onStdout?: (line: string) => void;
  /** where the swap line is logged; null disables logging (default: derived from env) */
  logTarget?: LogTarget | null;
}

export interface ProxyHandles {
  /** start the child and the stdin loop; resolves when the host closes stdin */
  start(): Promise<void>;
}

function defaultLogTarget(): LogTarget | null {
  // T4 (v0.7.1): the seat comes from OPENRIG_SESSION_NAME through loadConfig,
  // not from HONCHO_PEER alone - pilots leave the latter unset, so the swap
  // line carried an empty peer. loadConfig is side-effect free here.
  const lc = loadConfig(process.env);
  if (lc.enabled) {
    return { stateDir: lc.stateDir, workspace: lc.workspace, peer: lc.peer };
  }
  const stateDirRaw = (process.env.HONCHO_STATE_DIR ?? "").trim();
  const home = (process.env.HOME ?? "").trim();
  let stateDir = "";
  if (stateDirRaw.startsWith("/")) stateDir = stateDirRaw;
  else if (home !== "") stateDir = join(home, ".openrig-honcho");
  else return null;
  return {
    stateDir,
    workspace: (process.env.HONCHO_WORKSPACE ?? "").trim() || "mcp-proxy",
    peer: (process.env.HONCHO_PEER ?? "").trim(),
  };
}

export function createProxy(opts: ProxyOpts = {}): ProxyHandles {
  const versionFile =
    opts.versionFile ?? (process.env.HONCHO_MCP_VERSION_FILE ?? DEFAULT_VERSION_FILE);
  const out = opts.onStdout ?? ((line: string) => void process.stdout.write(line + "\n"));
  const logTarget = opts.logTarget === undefined ? defaultLogTarget() : opts.logTarget;

  // N-R52b-2: the file is tiny and the swap check runs per request, so it is
  // read every time - a same-tick, same-size rewrite must not be missed
  const installedVersion = (): string => {
    try {
      const v = (JSON.parse(readFileSync(versionFile, "utf8")) as { version?: unknown }).version;
      return typeof v === "string" ? v : "";
    } catch {
      return "";
    }
  };

  // N-R52-3: the test-core override is honoured only when it resolves inside
  // the repo's tests/ tree (a release folder does not contain one)
  const testsDir = resolve(join(PLUGIN_DIR, "..", "tests"));
  const testCoreRaw = process.env.HONCHO_MCP_TEST_CORE;
  let testCore: string | undefined;
  if (testCoreRaw !== undefined) {
    try {
      if (resolve(realpathSync(testCoreRaw)).startsWith(testsDir + "/")) testCore = testCoreRaw;
    } catch {
      testCore = undefined;
    }
  }

  let child: ChildProc | null = null;
  const inFlight = new Set<string | number>();
  let handshakeInit: string | null = null;
  let handshakeInitId: string | number | null = null;
  let pendingInitId: string | number | null = null; // the initialize awaiting its answer
  let discardPending = false; // a replayed initialize is out: drop its answer
  let handshakeNotif: string | null = null;
  let lastToolsList: string | null = null;
  let lastToolsListId: string | number | null = null;
  let compareId: string | number | null = null;
  let compareOld: string | null = null;
  let healthInitResolve: (() => void) | null = null;
  let healthToolsResolve: (() => void) | null = null;
  let healthToolsId: string | number | null = null;
  let deaths = 0;
  let lastDeathAt = 0;
  let dead = false;
  let stopped = false;
  let seq = 0;
  let swapPromise: Promise<void> | null = null;
  let lastSwapFailAt = 0;

  const write = (line: string): void => {
    out(line);
  };
  const toChild = (c: ChildProc, line: string): void => {
    try {
      c.proc.stdin.write(line + "\n");
    } catch {
      // a dying child: the caller's error path covers the request
    }
  };
  const deadError = (id: string | number): string =>
    JSON.stringify({ jsonrpc: "2.0", id, error: { code: DEAD_ERROR_CODE, message: DEAD_ERROR_MESSAGE } });

  // N-R52-1: the versions ride typed fields, never a string in notes
  const logSwap = (from: string, to: string): void => {
    if (logTarget === null) return;
    try {
      logEvent(logTarget, { hook: "mcp", event: "swap", ok: true, ms: 0, swap_from: from, swap_to: to });
    } catch {
      // logging never fails the proxy
    }
  };
  const logSwapFailed = (from: string, to: string): void => {
    if (logTarget === null) return;
    try {
      logEvent(logTarget, { hook: "mcp", event: "swap_failed", ok: false, ms: 0, swap_from: from, swap_to: to });
    } catch {
      // logging never fails the proxy
    }
  };

  const failPending = (): void => {
    for (const id of [...inFlight]) {
      inFlight.delete(id);
      write(deadError(id));
    }
  };

  const replay = (c: ChildProc): void => {
    if (handshakeInit !== null) {
      toChild(c, handshakeInit);
      discardPending = true; // the new child's answer is discarded
    }
    if (handshakeNotif !== null) toChild(c, handshakeNotif);
  };

  const retire = (c: ChildProc): void => {
    c.alive = false;
    try {
      c.proc.stdin.end();
    } catch {
      // already gone
    }
  };

  const spawnChild = (): ChildProc => {
    const version = installedVersion();
    // ADR-0030 d4: the child names its own version back through status
    const env = { ...process.env, HONCHO_MCP_SERVER_VERSION: version };
    const proc =
      testCore !== undefined
        ? Bun.spawn([process.execPath, testCore, ...process.argv.slice(2)], {
            stdin: "pipe",
            stdout: "pipe",
            stderr: "ignore",
            env,
          })
        : Bun.spawn([process.execPath, join(import.meta.dir, "mcp-core.ts"), ...process.argv.slice(2)], {
            stdin: "pipe",
            stdout: "pipe",
            stderr: "ignore",
            env,
          });
    const c: ChildProc = { proc, version, alive: true };
    void proc.exited.then((code) => {
      if (!c.alive || stopped) return; // retired by a swap, or the proxy is stopping
      c.alive = false;
      if (c.probing === true) return; // the health check owns this death
      // F-R52-1: the dead child's in-flight requests are answered NOW, before
      // the restart - a later swap must never wait on a count that can never
      // drain, and the host never waits for a response that was dropped
      failPending();
      const now = Date.now();
      deaths = now - lastDeathAt < 60_000 ? deaths + 1 : 1;
      lastDeathAt = now;
      if (deaths >= 2) {
        dead = true;
        return;
      }
      // restart once, with the replayed handshake
      const nc = spawnChild();
      child = nc;
      replay(nc);
    });
    void readLines(
      c.proc.stdout,
      (line) => handleChildLine(c, line),
      () => {
        // S1 F-SEC1-7: class only, never content
        if (logTarget !== null) {
          try {
            logEvent(logTarget, { hook: "mcp", event: "line_dropped", ok: false, ms: 0, error_class: "too_long" });
          } catch {
            // logging never fails the proxy
          }
        }
      },
    );
    return c;
  };

  const doSwap = async (): Promise<void> => {
    if (dead || child === null) return;
    const v = installedVersion();
    // G11/G15: swap only on a version that parses as X.Y.Z and differs; a
    // missing or garbled plugin.json means "no swap yet"
    if (!/^\d+\.\d+\.\d+$/.test(v) || v === child.version) return;
    // N-R52b-3: the once-a-minute limit applies only after a FAILED swap
    const nowMs = Date.now();
    if (lastSwapFailAt !== 0 && nowMs - lastSwapFailAt < 60_000) return;
    // never mid-request: let in-flight requests finish on the old child
    while (inFlight.size > 0 && !stopped) await new Promise((r) => setTimeout(r, 5));
    if (stopped || dead) return;
    const old = child;
    const nc = spawnChild();
    nc.probing = true;
    // G15: the new child must prove itself - a successful initialize answer
    // and a tools/list answer within 5 s - BEFORE the old child is retired
    const initOk = new Promise<void>((res) => {
      healthInitResolve = res;
    });
    healthToolsId = `proxy-health-${++seq}`;
    const toolsOk = new Promise<void>((res) => {
      healthToolsResolve = res;
    });
    replay(nc);
    toChild(nc, JSON.stringify({ jsonrpc: "2.0", id: healthToolsId, method: "tools/list" }));
    const outcome = await Promise.race([
      Promise.all([initOk, toolsOk]).then(() => "ok" as const),
      new Promise<"timeout">((res) => setTimeout(() => res("timeout"), 5_000)),
    ]);
    healthInitResolve = null;
    healthToolsResolve = null;
    healthToolsId = null;
    if (outcome !== "ok") {
      // the new child never proved itself: kill it and keep serving with
      // whatever child is current and alive (F-R52b-2: never restore the
      // captured reference - the old child may have died and been restarted)
      nc.alive = false;
      try {
        nc.proc.kill();
      } catch {
        // already gone
      }
      if (child === nc) child = old.alive ? old : null;
      lastSwapFailAt = nowMs;
      logSwapFailed(old.version, v);
      return;
    }
    // F-R52c-1: the promoted child is no longer a probe - its later deaths
    // are the proxy's crash counter's business again
    nc.probing = false;
    child = nc;
    // compare the new child's tool list with the old one
    compareOld = lastToolsList;
    compareId = `proxy-tools-${++seq}`;
    toChild(nc, JSON.stringify({ jsonrpc: "2.0", id: compareId, method: "tools/list" }));
    retire(old);
    lastSwapFailAt = 0; // a successful swap lifts the retry limit
    logSwap(old.version, v);
  };

  const ensureSwap = (): Promise<void> => {
    if (swapPromise === null) {
      swapPromise = doSwap().finally(() => {
        swapPromise = null;
      });
    }
    return swapPromise;
  };

  const handleChildLine = (c: ChildProc, line: string): void => {
    let m: Rpc;
    try {
      m = JSON.parse(line) as Rpc;
    } catch {
      return; // not JSON: nothing to route
    }
    if (isResponse(m)) {
      const id = m.id as string | number;
      if (id === pendingInitId) {
        // N-R52-2: the initialize the host is waiting on - answered normally,
        // including a SECOND initialize from the host
        pendingInitId = null;
        inFlight.delete(id);
        write(line);
        return;
      }
      if (discardPending && id === handshakeInitId) {
        // F-R52b-1: only a PENDING replayed handshake is discarded - a null
        // id (-32700) must never match here before the first swap
        discardPending = false;
        if (healthInitResolve !== null) healthInitResolve();
        return;
      }
      if (healthToolsId !== null && id === healthToolsId) {
        healthToolsId = null;
        if (healthToolsResolve !== null) healthToolsResolve();
        return;
      }
      if (compareId !== null && id === compareId) {
        const now = JSON.stringify(m.result ?? null);
        compareId = null;
        const changed = compareOld !== null && compareOld !== now;
        lastToolsList = now;
        compareOld = null;
        if (changed) write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
        return;
      }
      if (lastToolsListId !== null && id === lastToolsListId) {
        lastToolsList = JSON.stringify(m.result ?? null);
        lastToolsListId = null;
      }
      inFlight.delete(id);
      write(line);
      return;
    }
    if (m.method === undefined) return;
    if (isRequest(m)) {
      inFlight.add(m.id as string | number);
      write(line);
      return;
    }
    write(line); // a notification from the child
  };

  const handleHostLine = async (line: string): Promise<void> => {
    if (line.trim() === "") return;
    let m: Rpc;
    try {
      m = JSON.parse(line) as Rpc;
    } catch {
      // not JSON: the child answers it with -32700, so hand it over untouched
      if (child === null) child = spawnChild();
      toChild(child, line);
      return;
    }
    if (!isRequest(m)) {
      // a notification or a response from the host: forward as-is
      if (m.method === "notifications/initialized" || m.method === "initialized") handshakeNotif = line;
      if (child !== null && child.alive) toChild(child, line);
      return;
    }
    const id = m.id as string | number;
    if (m.method === "initialize") {
      handshakeInit = line;
      handshakeInitId = id;
      pendingInitId = id;
    }
    if (m.method === "tools/list") lastToolsListId = id;
    if (m.method === "notifications/initialized" || m.method === "initialized") handshakeNotif = line;
    if (dead) {
      write(deadError(id));
      return;
    }
    await ensureSwap();
    if (dead) {
      write(deadError(id));
      return;
    }
    if (child === null) child = spawnChild();
    inFlight.add(id);
    toChild(child, line);
    // F-R52-1: a child that died between the check and the write must not
    // leave the request waiting forever
    if (!child.alive) {
      inFlight.delete(id);
      write(deadError(id));
    }
  };

  return {
    async start(): Promise<void> {
      const pending: Promise<void>[] = [];
      // one chain, in line order: a request handler awaits the swap check,
      // and an unawaited line must not jump ahead of it
      let tail: Promise<void> = Promise.resolve();
      const feed = (line: string): void => {
        const p = tail.then(() => handleHostLine(line));
        pending.push(p);
        tail = p.catch(() => undefined);
      };
      // the child starts with the proxy, not with the first request: the
      // server's startup behaviour (config log line, empty tools on a kill
      // switch) must not depend on the host saying anything first
      child = spawnChild();
      let buf = "";
      const dec = new TextDecoder();
      for await (const chunk of process.stdin) {
        buf += dec.decode(chunk, { stream: true });
        // S1 F-SEC1-7: a host line over the cap is answered with an error and
        // dropped; the buffer never grows past it
        if (buf.length > MAX_LINE) {
          buf = "";
          out(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "line too long" } }));
          continue;
        }
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          feed(line);
        }
      }
      // a truncated trailing line at EOF is dropped, never answered (T8 pin)
      // let every request in flight finish before the child goes away
      await Promise.allSettled([...pending]);
      stopped = true;
      if (child !== null) {
        retire(child);
        await child.proc.exited; // the child flushes its answers and its log line
      }
    },
  };
}

// S1 F-SEC1-7: neither direction of the proxy buffers a line past this
const MAX_LINE = 16 * 1024 * 1024;

function readLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
  onTooLong: () => void,
): Promise<void> {
  const dec = new TextDecoder();
  let buf = "";
  return (async () => {
    for await (const chunk of stream) {
      buf += dec.decode(chunk, { stream: true });
      // an over-long child line is dropped and logged as class only
      if (buf.length > MAX_LINE) {
        buf = "";
        onTooLong();
        continue;
      }
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        onLine(line);
      }
    }
    if (buf.trim() !== "") onLine(buf);
  })();
}

if (import.meta.main) {
  void createProxy().start().then(() => process.exit(0));
}