// S1 (v0.7.2 hardening, SEC1): five end-to-end pins, each proving the fix
// and failing on v0.7.1. Temp dirs and the fake core only.
import { describe, expect, test, afterEach } from "bun:test";
import { makeTempDir } from "../support/tempdir.ts";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openFast, addMessages, query } from "../../plugin/src/fastindex.ts";
import { openIndex, addRows, query as queryKw } from "../../plugin/src/kwindex.ts";
import { logConfigProblem } from "../../plugin/src/log.ts";
import { startFakeHoncho, type FakeHoncho } from "../support/fake-honcho.ts";
import { Database } from "bun:sqlite";

const REPO = join(import.meta.dir, "../..");
const PROXY = join(REPO, "plugin", "bin", "mcp.ts");
const FAKE_CORE = join(import.meta.dir, "mcp-sec1-fake-core.ts");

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
});

const mode = (p: string): number => statSync(p).mode & 0o777;

describe("S1b open rule (R57)", () => {
  const seedKw = (dir: string): void => {
    const k = openIndex(dir, "ws", "build")!;
    addRows(k, "build>dev-x", [{ id: "kw-1", content: "the deploy landed on the bridge", created_at: new Date().toISOString() }]);
    k.close();
  };

  test("W2: a concurrent reader does not make openIndex rename the live index", () => {
    const dir = makeTempDir("sec1b-");
    seedKw(dir);
    const dbPath = join(dir, "ws", "kwindex", "build.db");
    const before = readFileSync(dbPath);
    const reader = new Database(dbPath, { readonly: true });
    reader.exec("BEGIN;");
    reader.query("SELECT count(*) AS n FROM c").get();
    const k = openIndex(dir, "ws", "build");
    // null or a handle: either way the live file survives unrenamed
    reader.exec("ROLLBACK;");
    reader.close();
    k?.close();
    expect(readFileSync(dbPath)).toEqual(before);
    expect(readdirSync(join(dir, "ws", "kwindex")).filter((f) => f.includes(".corrupt-")).length).toBe(0);
  });

  test("W3: an exclusive holder does not make openIndex rename the live index", () => {
    const dir = makeTempDir("sec1b-");
    seedKw(dir);
    const dbPath = join(dir, "ws", "kwindex", "build.db");
    const before = readFileSync(dbPath);
    const holder = new Database(dbPath);
    holder.exec("BEGIN EXCLUSIVE;");
    const k = openIndex(dir, "ws", "build");
    // null (busy through retries) or a handle: either way the live file and
    // its rows survive and nothing is renamed
    k?.close();
    holder.exec("ROLLBACK;");
    holder.close();
    expect(readFileSync(dbPath)).toEqual(before);
    expect(readdirSync(join(dir, "ws", "kwindex")).filter((f) => f.includes(".corrupt-")).length).toBe(0);
  });

  test("EACCES and busy-through-retries leave the file in place", () => {
    const dir = makeTempDir("sec1b-");
    seedKw(dir);
    const dbPath = join(dir, "ws", "kwindex", "build.db");
    chmodSync(dbPath, 0o000);
    expect(openIndex(dir, "ws", "build")).toBeNull();
    expect(existsSync(dbPath)).toBe(true);
    chmodSync(dbPath, 0o600);
    const holder = new Database(dbPath);
    holder.exec("BEGIN EXCLUSIVE;");
    openIndex(dir, "ws", "build");
    holder.exec("ROLLBACK;");
    holder.close();
    expect(existsSync(dbPath)).toBe(true);
    expect(readdirSync(join(dir, "ws", "kwindex")).filter((f) => f.includes(".corrupt-")).length).toBe(0);
  });
});

describe("S1 security hardening", () => {
  test("F-SEC1-1: db, -wal and -shm are all 0600 after a real write (fast and kw)", () => {
    const dir = makeTempDir("sec1-");
    const h = openFast(dir, "ws")!;
    addMessages(h, [
      { client_id: "c-1", seat: "build", sender: "build", session: "s", mission: "general", kind: "prompt", created_at: new Date().toISOString(), text: "a message" },
    ]);
    expect(mode(join(dir, "ws", "fast", "messages.db"))).toBe(0o600);
    expect(mode(join(dir, "ws", "fast", "messages.db-wal"))).toBe(0o600);
    expect(mode(join(dir, "ws", "fast", "messages.db-shm"))).toBe(0o600);
    h.close();
    const k = openIndex(dir, "ws", "build")!;
    addRows(k, "build@ws", [{ id: "d-00000001", created_at: new Date().toISOString(), content: "a conclusion" }]);
    expect(mode(join(dir, "ws", "kwindex", "build.db"))).toBe(0o600);
    expect(mode(join(dir, "ws", "kwindex", "build.db-wal"))).toBe(0o600);
    expect(mode(join(dir, "ws", "kwindex", "build.db-shm"))).toBe(0o600);
    k.close();
  });

  test("F-SEC1-2: a symlinked db is refused and the target is untouched", () => {
    const dir = makeTempDir("sec1-");
    mkdirSync(join(dir, "ws", "fast"), { recursive: true });
    const target = join(dir, "target.db");
    writeFileSync(target, "precious");
    chmodSync(target, 0o644);
    symlinkSync(target, join(dir, "ws", "fast", "messages.db"));
    expect(openFast(dir, "ws")).toBeNull();
    expect(readFileSync(target, "utf8")).toBe("precious");
    expect(mode(target)).toBe(0o644);
    // same for the keyword index
    mkdirSync(join(dir, "ws", "kwindex"), { recursive: true });
    const target2 = join(dir, "target2.db");
    writeFileSync(target2, "precious2");
    symlinkSync(target2, join(dir, "ws", "kwindex", "build.db"));
    expect(openIndex(dir, "ws", "build")).toBeNull();
    expect(readFileSync(target2, "utf8")).toBe("precious2");
  });

  test("F-SEC1-3: a 1 MB query returns without throwing (fast and kw)", () => {
    const dir = makeTempDir("sec1-");
    const h = openFast(dir, "ws")!;
    addMessages(h, [
      { client_id: "c-1", seat: "build", sender: "build", session: "s", mission: "general", kind: "prompt", created_at: new Date().toISOString(), text: "the proxy swap landed" },
    ]);
    const big = ("word" + Math.random().toString(36).slice(2) + " ").repeat(200_000).slice(0, 1_000_000);
    const t0 = Date.now();
    const hits = query(h, big, 10);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(Array.isArray(hits)).toBe(true);
    h.close();
    const k = openIndex(dir, "ws", "build")!;
    addRows(k, "build@ws", [{ id: "d-00000001", created_at: new Date().toISOString(), content: "the proxy swap landed" }]);
    const t1 = Date.now();
    const hits2 = queryKw(k, "build@ws", big, 10);
    expect(Date.now() - t1).toBeLessThan(2000);
    expect(Array.isArray(hits2)).toBe(true);
    k.close();
  });

  test("F-SEC1-5: _config.log dir 0700 and file 0600 on create and on reuse", () => {
    const dir = makeTempDir("sec1-");
    const env = { HONCHO_STATE_DIR: dir, HOME: "" };
    logConfigProblem(env, "mcp", "HONCHO_URL is required");
    expect(mode(join(dir, "log"))).toBe(0o700);
    expect(mode(join(dir, "log", "_config.log"))).toBe(0o600);
    // reuse: a second call keeps both modes
    logConfigProblem({ ...env, HONCHO_URL: "" }, "mcp", "HONCHO_WORKSPACE is required");
    expect(mode(join(dir, "log"))).toBe(0o700);
    expect(mode(join(dir, "log", "_config.log"))).toBe(0o600);
  });

  test("F-SEC1-7: an over-long host line gets an error and is dropped; an over-long child line is dropped as class only", async () => {
    const fake: FakeHoncho = await startFakeHoncho();
    const dir = makeTempDir("sec1-");
    const versionFile = join(dir, "version.json");
    writeFileSync(versionFile, JSON.stringify({ version: "0.0.1" }));
    const env: Record<string, string> = {
      HONCHO_STATE_DIR: dir,
      HONCHO_WORKSPACE: "ws",
      HONCHO_URL: fake.url,
      HONCHO_API_KEY: "k",
      HONCHO_MCP_VERSION_FILE: versionFile,
      HONCHO_MCP_TEST_CORE: FAKE_CORE,
    };
    const proc = Bun.spawn([process.execPath, PROXY], { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...process.env, ...env } });
    procs.push(proc);
    const dec = new TextDecoder();
    let buf = "";
    const frames: Array<Record<string, unknown>> = [];
    void (async () => {
      for await (const chunk of proc.stdout) {
        buf += dec.decode(chunk, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (line.trim() === "") continue;
          frames.push(JSON.parse(line) as Record<string, unknown>);
        }
      }
    })();
    const send = (o: unknown): void => proc.stdin.write(JSON.stringify(o) + "\n");
    // host side: a 17 MB line is answered with an error and dropped
    proc.stdin.write("y".repeat(17 * 1024 * 1024) + "\n");
    await new Promise((r) => setTimeout(r, 300));
    expect(frames.some((f) => f.id === null && f.error !== undefined)).toBe(true);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    // wait for the initialize answer (the child's over-long first line is
    // dropped between)
    const t0 = Date.now();
    while (!frames.some((f) => f.id === 1) && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 50));
    expect(frames.some((f) => f.id === 1)).toBe(true);
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const t1 = Date.now();
    while (!frames.some((f) => f.id === 2) && Date.now() - t1 < 5000) await new Promise((r) => setTimeout(r, 50));
    expect(frames.some((f) => f.id === 2)).toBe(true);
    // the child's over-long line was dropped and logged as class only
    const log = readFileSync(join(dir, "log", "ws.log"), "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const dropped = log.find((l) => l.event === "line_dropped");
    expect(dropped).toBeDefined();
    expect(dropped?.error_class).toBe("too_long");
  });
});