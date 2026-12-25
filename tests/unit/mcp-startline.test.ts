// T4 (v0.7.1): the swap attribution. Real proxy, real core, real log file:
// with HONCHO_PEER unset and OPENRIG_SESSION_NAME naming the seat, the proxy's
// swap line and the core's start line both carry the seat, and the start line
// carries the server version. Kill switch stays silent.
import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeHoncho, type FakeHoncho } from "../support/fake-honcho.ts";

const REPO = join(import.meta.dir, "../..");
const PROXY = join(REPO, "plugin", "bin", "mcp.ts");

const dirs: string[] = [];
const procs: Array<ReturnType<typeof Bun.spawn>> = [];
afterEach(() => {
  for (const p of procs) {
    try {
      p.stdin.end();
    } catch {
      // already closed
    }
    try {
      p.kill();
    } catch {
      // already gone
    }
  }
  procs.length = 0;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

const tempDir = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

interface Harness {
  send: (o: unknown) => void;
  next: (timeoutMs?: number) => Promise<Record<string, unknown>>;
}

const spawnProxy = (env: Record<string, string>): Harness => {
  const proc = Bun.spawn([process.execPath, PROXY], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    env: { ...process.env, ...env },
  });
  procs.push(proc);
  const dec = new TextDecoder();
  let buf = "";
  const pending: Array<(r: Record<string, unknown>) => void> = [];
  void (async () => {
    for await (const chunk of proc.stdout) {
      buf += dec.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim() === "") continue;
        const obj = JSON.parse(line) as Record<string, unknown>;
        const w = pending.shift();
        if (w !== undefined) w(obj);
      }
    }
  })();
  const send = (o: unknown): void => {
    proc.stdin.write(JSON.stringify(o) + "\n");
  };
  const next = (timeoutMs = 5000): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      pending.push((r) => {
        clearTimeout(t);
        resolve(r);
      });
    });
  return { send, next };
};

const logLines = (dir: string): Record<string, unknown>[] => {
  const p = join(dir, "log", "ws.log");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
};

describe("T4 swap attribution", () => {
  test("(a)+(b) swap line and start line carry the seat; start line carries the version", async () => {
    const fake: FakeHoncho = await startFakeHoncho();
    const dir = tempDir("t4-");
    const versionFile = join(dir, "version.json");
    writeFileSync(versionFile, JSON.stringify({ version: "0.0.1" }));
    const env: Record<string, string> = {
      HONCHO_STATE_DIR: dir,
      HONCHO_WORKSPACE: "ws",
      HONCHO_URL: fake.url,
      HONCHO_API_KEY: "k",
      OPENRIG_SESSION_NAME: "seatx@ws",
      HONCHO_MCP_VERSION_FILE: versionFile,
    };
    env.HONCHO_PEER = ""; // unset shape: the seat comes from the session name
    const h = spawnProxy(env);
    h.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await h.next();
    h.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    await h.next();
    // (b) the start line on a plain first start
    let lines = logLines(dir);
    const start1 = lines.find((l) => l.event === "start");
    expect(start1).toBeDefined();
    expect(start1?.peer).toBe("seatx");
    expect(start1?.server_version).toBe("0.0.1");
    // (a) flip the version, make a call: the swap line and the new child's
    // start line both carry the seat
    writeFileSync(versionFile, JSON.stringify({ version: "0.0.2" }));
    h.send({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
    await h.next();
    lines = logLines(dir);
    const swap = lines.find((l) => l.event === "swap");
    expect(swap).toBeDefined();
    expect(swap?.peer).toBe("seatx");
    expect(swap?.swap_to).toBe("0.0.2");
    const starts = lines.filter((l) => l.event === "start");
    expect(starts.length).toBe(2);
    expect(starts[1]?.peer).toBe("seatx");
    expect(starts[1]?.server_version).toBe("0.0.2");
  });

  test("(c) kill switch: no start line and no config-log noise", async () => {
    const fake: FakeHoncho = await startFakeHoncho();
    const dir = tempDir("t4-");
    const versionFile = join(dir, "version.json");
    writeFileSync(versionFile, JSON.stringify({ version: "0.0.1" }));
    const env: Record<string, string> = {
      HONCHO_STATE_DIR: dir,
      HONCHO_WORKSPACE: "ws",
      HONCHO_URL: fake.url,
      HONCHO_API_KEY: "k",
      OPENRIG_SESSION_NAME: "seatx@ws",
      HONCHO_ENABLED: "false",
      HONCHO_MCP_VERSION_FILE: versionFile,
    };
    const h = spawnProxy(env);
    h.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await h.next();
    h.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    await h.next();
    expect(logLines(dir).filter((l) => l.event === "start").length).toBe(0);
    expect(existsSync(join(dir, "log", "_config.log"))).toBe(false);
  });
});