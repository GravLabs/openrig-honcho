// T2 + T2b (ADR-0030 decision 3, R52 fixes): the rig_memory stdio proxy.
// Offline tests over a fake core the proxy spawns through HONCHO_MCP_TEST_CORE
// (honoured only inside the repo's tests/ tree, N-R52-3), plus the real core
// for the kill-switch and Codex argv paths.
import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "../..");
const PROXY = join(REPO, "plugin", "bin", "mcp.ts");
const REAL_CORE = join(REPO, "plugin", "bin", "mcp-core.ts");
// N-R52-3: the override is honoured only under <plugin>/../tests/
const TESTS_DIR = join(REPO, "tests");
const FAKE_IN_TESTS = join(TESTS_DIR, "unit", "mcp-proxy-fake-core.ts");

interface Rpc {
  id?: string | number | null;
  method?: string;
  result?: { tools?: Array<{ name?: string }>; serverInfo?: { version?: string }; content?: Array<{ text?: string }> };
  error?: { code?: number; message?: string };
}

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
  try {
    rmSync(FAKE_IN_TESTS, { force: true });
  } catch {
    // absent
  }
});

const tempDir = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

const FAKE_CORE = `
import { readFileSync, appendFileSync, existsSync, writeFileSync } from "node:fs";
const versionFile = process.env.FAKE_VERSION_FILE ?? "";
const marker = (() => {
  try { return JSON.parse(readFileSync(versionFile, "utf8")).version ?? ""; } catch { return ""; }
})();
const tools = [{ name: "tool-" + marker }];
const crashAfter = Number(process.env.FAKE_CRASH_AFTER ?? "0");
const crashAlways = process.env.FAKE_CRASH_ALWAYS === "1";
const crashMarker = process.env.FAKE_CRASH_MARKER ?? "";
const initLog = process.env.FAKE_INIT_LOG ?? "";
let reqs = 0;
const send = (o: unknown): void => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
const dec = new TextDecoder();
for await (const chunk of process.stdin) {
  buf += dec.decode(chunk, { stream: true });
  let i: number;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim() === "") continue;
    let m: Record<string, any>;
    try { m = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700 } }); continue; }
    if (m.id === undefined || m.id === null) continue;
    reqs++;
    if (process.env.FAKE_DIE_LATER_MS !== undefined && reqs === 1) {
      const marker = process.env.FAKE_DIE_MARKER ?? "";
      if (!existsSync(marker)) writeFileSync(marker, "x"); // the first child lives
      else setTimeout(() => process.exit(1), Number(process.env.FAKE_DIE_LATER_MS));
    }
    if (process.env.FAKE_DIE_FIRST === "1" && reqs === 1 && !existsSync(process.env.FAKE_DIE_MARKER ?? "")) {
      writeFileSync(process.env.FAKE_DIE_MARKER ?? "", "x");
      setTimeout(() => process.exit(1), 800);
    }
    if (process.env.FAKE_HEALTH_SLOW === "1" && m.method === "tools/list") await new Promise((r) => setTimeout(r, 6000));
    if (m.method === "tools/call") {
      if (crashAlways) process.exit(1);
      if (crashAfter > 0 && crashMarker !== "" && !existsSync(crashMarker)) {
        writeFileSync(crashMarker, "x");
        process.exit(1);
      }
    }
    if (m.method === "initialize" && initLog !== "") appendFileSync(initLog, "x\\n");
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: marker } } });
    else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools } });
    else if (m.method === "tools/call") send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "marker=" + marker }], isError: false } });
    else send({ jsonrpc: "2.0", id: m.id, result: {} });
  }
}
`;

interface Harness {
  send: (o: unknown) => void;
  sendRaw: (line: string) => void;
  next: (timeoutMs?: number) => Promise<Rpc>;
  seen: () => string[];
}

function spawnProxy(env: Record<string, string>, args: string[] = []): Harness {
  const proc = Bun.spawn([process.execPath, PROXY, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: process.env.PROXY_STDERR === "1" ? "inherit" : "ignore",
    env: { ...process.env, ...env },
  });
  procs.push(proc);
  const lines: string[] = [];
  const seen: string[] = [];
  const dec = new TextDecoder();
  let buf = "";
  void (async () => {
    for await (const chunk of proc.stdout) {
      buf += dec.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        lines.push(buf.slice(0, i));
        seen.push(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    }
  })();
  const send = (o: unknown): void => {
    proc.stdin.write(JSON.stringify(o) + "\n");
  };
  const sendRaw = (line: string): void => {
    proc.stdin.write(line + "\n");
  };
  const next = async (timeoutMs = 8000): Promise<Rpc> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (lines.length > 0) {
        const frame = JSON.parse(lines.shift() as string) as Rpc;
        // notifications (tools/list_changed) ride between responses; the
        // tests that assert them read seen()
        if (frame.method !== undefined && frame.id === undefined) continue;
        return frame;
      }
      if (Date.now() > deadline) throw new Error("proxy went silent");
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  return { send, sendRaw, next, seen: () => [...seen] };
}

function versionFile(dir: string, version: string): string {
  const f = join(dir, "plugin.json");
  writeFileSync(f, JSON.stringify({ version }));
  return f;
}

function fakeEnv(dir: string, core: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    HONCHO_MCP_TEST_CORE: core,
    FAKE_VERSION_FILE: join(dir, "plugin.json"),
    HONCHO_MCP_VERSION_FILE: join(dir, "plugin.json"),
    HONCHO_STATE_DIR: dir,
    HONCHO_WORKSPACE: "honcho-bridge-scratch-proxy-test",
    ...extra,
  };
}

function swapLog(dir: string): string {
  const f = join(dir, "log", "honcho-bridge-scratch-proxy-test.log");
  return existsSync(f) ? readFileSync(f, "utf8") : "";
}

const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
const INITIALIZED = { jsonrpc: "2.0", method: "notifications/initialized" };
const CALL = (id: number): Record<string, unknown> => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "x" } });

describe("T2/T2b stdio proxy (ADR-0030 d3, R52 fixes)", () => {
  test("passes a full session through with ids unchanged", async () => {
    const dir = tempDir("proxypass-");
    versionFile(dir, "1.0.1");
    writeFileSync(FAKE_IN_TESTS, FAKE_CORE);
    const h = spawnProxy(fakeEnv(dir, FAKE_IN_TESTS));
    h.send(INIT);
    const init = await h.next();
    expect(init.id).toBe(1);
    expect(init.result?.serverInfo?.version).toBe("1.0.1");
    h.send(INITIALIZED);
    h.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const list = await h.next();
    expect(list.id).toBe(2);
    expect(list.result?.tools?.[0]?.name).toBe("tool-1.0.1");
    h.send(CALL(3));
    const call = await h.next();
    expect(call.id).toBe(3);
    expect(call.result?.content?.[0]?.text).toBe("marker=1.0.1");
  });

  test("a version change between calls swaps; the new child serves and the swap log is typed", async () => {
    const dir = tempDir("proxyswap-");
    versionFile(dir, "1.0.1");
    writeFileSync(FAKE_IN_TESTS, FAKE_CORE);
    const h = spawnProxy(fakeEnv(dir, FAKE_IN_TESTS));
    h.send(INIT);
    expect((await h.next()).result?.serverInfo?.version).toBe("1.0.1");
    h.send(INITIALIZED);
    await new Promise((r) => setTimeout(r, 10));
    versionFile(dir, "1.0.2");
    await new Promise((r) => setTimeout(r, 10));
    h.send(CALL(4));
    const call = await h.next();
    expect(call.id).toBe(4);
    expect(call.result?.content?.[0]?.text).toBe("marker=1.0.2");
    const log = swapLog(dir);
    expect(log).toContain('"event":"swap"');
    expect(log).toContain('"swap_from":"1.0.1"');
    expect(log).toContain('"swap_to":"1.0.2"');
  });

  test("an in-flight request finishes on the old child during a swap", async () => {
    const dir = tempDir("proxyinflight-");
    versionFile(dir, "1.0.1");
    writeFileSync(
      FAKE_IN_TESTS,
      FAKE_CORE.replace(
        'if (m.method === "tools/call") {',
        'if (m.method === "tools/call" && reqs === 2) await new Promise((r) => setTimeout(r, 300));\n    if (m.method === "tools/call") {',
      ),
    );
    const h = spawnProxy(fakeEnv(dir, FAKE_IN_TESTS));
    h.send(INIT);
    await h.next();
    h.send(INITIALIZED);
    h.send(CALL(6));
    await new Promise((r) => setTimeout(r, 50));
    versionFile(dir, "1.0.2");
    await new Promise((r) => setTimeout(r, 10));
    h.send(CALL(7));
    const a = await h.next();
    const b = await h.next();
    expect(a.id).toBe(6);
    expect(a.result?.content?.[0]?.text).toBe("marker=1.0.1");
    expect(b.id).toBe(7);
    expect(b.result?.content?.[0]?.text).toBe("marker=1.0.2");
  });

  test("tools/list_changed is sent only when the new child's tool list differs", async () => {
    const dir = tempDir("proxytools-");
    versionFile(dir, "1.0.1");
    writeFileSync(FAKE_IN_TESTS, FAKE_CORE);
    const h = spawnProxy(fakeEnv(dir, FAKE_IN_TESTS));
    h.send(INIT);
    await h.next();
    h.send(INITIALIZED);
    h.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await h.next();
    await new Promise((r) => setTimeout(r, 10));
    versionFile(dir, "1.0.2");
    await new Promise((r) => setTimeout(r, 10));
    h.send(CALL(3));
    await h.next();
    const deadline = Date.now() + 2000;
    let changed: Rpc | null = null;
    while (Date.now() < deadline) {
      const found = h.seen().find((l) => l.includes("tools/list_changed"));
      if (found !== undefined) {
        changed = JSON.parse(found) as Rpc;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(changed?.method).toBe("notifications/tools/list_changed");
  });

  test("a child crash restarts once, then the proxy answers with an error, never hangs", async () => {
    const dir = tempDir("proxycrash-");
    versionFile(dir, "1.0.1");
    const initLog = join(dir, "init.log");
    writeFileSync(FAKE_IN_TESTS, FAKE_CORE);
    const h = spawnProxy(
      fakeEnv(dir, FAKE_IN_TESTS, { FAKE_CRASH_ALWAYS: "1", FAKE_INIT_LOG: initLog }),
    );
    h.send(INIT);
    expect((await h.next()).id).toBe(1);
    h.send(INITIALIZED);
    h.send(CALL(8));
    await new Promise((r) => setTimeout(r, 300));
    h.send(CALL(9));
    const a = await h.next();
    const b = await h.next();
    const errs = [a, b].filter((r) => r.error !== undefined);
    expect(errs.length).toBe(2);
    expect(errs[0]?.error?.code).toBe(-32603);
    expect(readFileSync(initLog, "utf8").trim().split("\n").length).toBe(2);
  });

  test("F-R52-1: a crash answers its in-flight request, the restart serves on, and a later swap does not hang", async () => {
    const dir = tempDir("proxyg3-");
    versionFile(dir, "1.0.1");
    const crashMarker = join(dir, "crashed");
    writeFileSync(FAKE_IN_TESTS, FAKE_CORE);
    const h = spawnProxy(
      fakeEnv(dir, FAKE_IN_TESTS, { FAKE_CRASH_AFTER: "1", FAKE_CRASH_MARKER: crashMarker }),
    );
    h.send(INIT);
    expect((await h.next()).id).toBe(1);
    h.send(INITIALIZED);
    h.send(CALL(2)); // the child dies before answering this one
    const dropped = await h.next();
    expect(dropped.id).toBe(2);
    expect(dropped.error?.code).toBe(-32603);
    h.send(CALL(3)); // served by the restarted child
    const after = await h.next();
    expect(after.id).toBe(3);
    expect(after.result?.content?.[0]?.text).toBe("marker=1.0.1");
    versionFile(dir, "1.0.2");
    await new Promise((r) => setTimeout(r, 10));
    h.send(CALL(4)); // the swap must not wait on a dead child's in-flight count
    const swapped = await h.next();
    expect(swapped.id).toBe(4);
    expect(swapped.result?.content?.[0]?.text).toBe("marker=1.0.2");
  });

  test("G15: a half-written core at swap time keeps the old child serving and logs swap_failed", async () => {
    const dir = tempDir("proxyg15-");
    versionFile(dir, "1.0.1");
    writeFileSync(FAKE_IN_TESTS, FAKE_CORE);
    const h = spawnProxy(fakeEnv(dir, FAKE_IN_TESTS));
    h.send(INIT);
    expect((await h.next()).result?.serverInfo?.version).toBe("1.0.1");
    h.send(INITIALIZED);
    await new Promise((r) => setTimeout(r, 10));
    versionFile(dir, "1.0.2");
    writeFileSync(FAKE_IN_TESTS, "this is not typescript ((( "); // half-written core
    await new Promise((r) => setTimeout(r, 10));
    h.send(CALL(2));
    const call = await h.next(12000);
    expect(call.id).toBe(2);
    expect(call.result?.content?.[0]?.text).toBe("marker=1.0.1"); // the OLD child still serves
    const log = swapLog(dir);
    expect(log).toContain('"event":"swap_failed"');
    expect(log).toContain('"swap_from":"1.0.1"');
    expect(log).toContain('"swap_to":"1.0.2"');
  }, 20_000);

  test("G11: a missing plugin.json means no swap; recovery once the copy completes", async () => {
    const dir = tempDir("proxyg11-");
    versionFile(dir, "1.0.1");
    writeFileSync(FAKE_IN_TESTS, FAKE_CORE);
    const h = spawnProxy(fakeEnv(dir, FAKE_IN_TESTS));
    h.send(INIT);
    await h.next();
    h.send(INITIALIZED);
    rmSync(join(dir, "plugin.json"));
    await new Promise((r) => setTimeout(r, 10));
    h.send(CALL(2));
    const call = await h.next();
    expect(call.result?.content?.[0]?.text).toBe("marker=1.0.1");
    expect(swapLog(dir)).not.toContain('"event":"swap"');
    versionFile(dir, "1.0.3");
    await new Promise((r) => setTimeout(r, 10));
    h.send(CALL(3));
    const recovered = await h.next();
    expect(recovered.result?.content?.[0]?.text).toBe("marker=1.0.3");
    expect(swapLog(dir)).toContain('"swap_to":"1.0.3"');
  });

  test("N-R52-2: a second initialize from the host is answered normally", async () => {
    const dir = tempDir("proxyinit2-");
    versionFile(dir, "1.0.1");
    writeFileSync(FAKE_IN_TESTS, FAKE_CORE);
    const h = spawnProxy(fakeEnv(dir, FAKE_IN_TESTS));
    h.send(INIT);
    expect((await h.next()).id).toBe(1);
    h.send(INITIALIZED);
    h.send({ jsonrpc: "2.0", id: 5, method: "initialize", params: {} });
    const second = await h.next();
    expect(second.id).toBe(5);
    expect(second.result?.serverInfo?.version).toBe("1.0.1");
  });

  test("N-R52-3: the test-core override is honoured only inside the repo's tests/ tree", async () => {
    const dir = tempDir("proxyoverride-");
    versionFile(dir, "1.0.1");
    writeFileSync(FAKE_IN_TESTS, FAKE_CORE);
    const inside = spawnProxy(fakeEnv(dir, FAKE_IN_TESTS));
    inside.send(INIT);
    expect((await inside.next()).result?.serverInfo?.version).toBe("1.0.1");
    inside.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect((await inside.next()).result?.tools?.[0]?.name).toBe("tool-1.0.1");
    // outside tests/: ignored, the real core runs (kill switch: empty tools)
    const outside = spawnProxy(fakeEnv(dir, join(tmpdir(), "elsewhere-core.ts"), { HONCHO_WORKSPACE: "" }));
    outside.send(INIT);
    await outside.next();
    outside.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect((await outside.next()).result?.tools).toEqual([]);
  });

  test("the real core keeps the kill-switch behaviour: empty tool list", async () => {
    const dir = tempDir("proxykill-");
    const proc = Bun.spawn([process.execPath, PROXY], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, HONCHO_STATE_DIR: dir, HONCHO_WORKSPACE: "" },
    });
    procs.push(proc);
    const lines: string[] = [];
    void (async () => {
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of proc.stdout) {
        buf += dec.decode(chunk, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          lines.push(buf.slice(0, i));
          buf = buf.slice(i + 1);
        }
      }
    })();
    proc.stdin.write(JSON.stringify(INIT) + "\n");
    proc.stdin.write(JSON.stringify(INITIALIZED) + "\n");
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    const deadline = Date.now() + 5000;
    while (lines.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    console.error("KILL LINES", JSON.stringify(lines));
    const list = JSON.parse(lines[1] as string) as Rpc;
    expect(list.id).toBe(2);
    expect(list.result?.tools).toEqual([]);
  });

  test("Codex argv reaches the core through the proxy", async () => {
    const dir = tempDir("proxycodex-");
    versionFile(dir, "1.0.1");
    const settings = join(dir, "settings.json");
    writeFileSync(settings, JSON.stringify({}));
    writeFileSync(FAKE_IN_TESTS, FAKE_CORE);
    const h = spawnProxy(fakeEnv(dir, FAKE_IN_TESTS), ["--harness", "codex", "--settings", settings]);
    h.send(INIT);
    const init = await h.next();
    expect(init.id).toBe(1);
    expect(init.result?.serverInfo?.version).toBe("1.0.1");
  });

  test("F-R52b-1: invalid JSON gets its -32700 back before and after a swap", async () => {
    const dir = tempDir("proxy32700-");
    versionFile(dir, "1.0.1");
    writeFileSync(FAKE_IN_TESTS, FAKE_CORE);
    const h = spawnProxy(fakeEnv(dir, FAKE_IN_TESTS));
    h.send(INIT);
    expect((await h.next()).id).toBe(1);
    h.send(INITIALIZED);
    h.sendRaw("not json at all");
    const bad = await h.next();
    expect(bad.id).toBeNull();
    expect(bad.error?.code).toBe(-32700);
    versionFile(dir, "1.0.2");
    await new Promise((r) => setTimeout(r, 10));
    h.send(CALL(2));
    expect((await h.next()).result?.content?.[0]?.text).toBe("marker=1.0.2");
    h.sendRaw("still not json");
    const bad2 = await h.next();
    expect(bad2.id).toBeNull();
    expect(bad2.error?.code).toBe(-32700);
  }, 20_000);

  test("F-R52b-2: the old child dying mid-health-check leaves the live child serving", async () => {
    const dir = tempDir("proxydie-");
    versionFile(dir, "1.0.1");
    writeFileSync(FAKE_IN_TESTS, FAKE_CORE);
    const h = spawnProxy(
      fakeEnv(dir, FAKE_IN_TESTS, {
        FAKE_DIE_FIRST: "1",
        FAKE_DIE_MARKER: join(dir, "died"),
        FAKE_HEALTH_SLOW: "1",
      }),
    );
    h.send(INIT);
    expect((await h.next()).id).toBe(1);
    h.send(INITIALIZED);
    versionFile(dir, "1.0.2");
    await new Promise((r) => setTimeout(r, 10));
    h.send(CALL(2)); // swap attempt: old child dies mid-wait, health times out
    const call = await h.next(15000);
    expect(call.error).toBeUndefined();
    expect(call.result?.content?.[0]?.text).toBe("marker=1.0.2");
    const log = swapLog(dir);
    expect(log).toContain('"event":"swap_failed"');
  }, 30_000);

  test("N-R52b-1: a symlink inside tests/ pointing outside is ignored", async () => {
    const dir = tempDir("proxysym-");
    versionFile(dir, "1.0.1");
    writeFileSync(join(dir, "outside-core.ts"), FAKE_CORE);
    const link = join(TESTS_DIR, "unit", "mcp-proxy-symlink-core.ts");
    rmSync(link, { force: true });
    symlinkSync(join(dir, "outside-core.ts"), link);
    dirs.push(link);
    const h = spawnProxy(fakeEnv(dir, link, { HONCHO_WORKSPACE: "" }));
    h.send(INIT);
    await h.next();
    h.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect((await h.next()).result?.tools).toEqual([]); // the real core ran
  });

  test("N-R52b-3: a successful swap does not delay the next version change", async () => {
    const dir = tempDir("proxyfast-");
    versionFile(dir, "1.0.1");
    writeFileSync(FAKE_IN_TESTS, FAKE_CORE);
    const h = spawnProxy(fakeEnv(dir, FAKE_IN_TESTS));
    h.send(INIT);
    await h.next();
    h.send(INITIALIZED);
    versionFile(dir, "1.0.2");
    await new Promise((r) => setTimeout(r, 10));
    h.send(CALL(2));
    expect((await h.next()).result?.content?.[0]?.text).toBe("marker=1.0.2");
    versionFile(dir, "1.0.3"); // same tick as the next request: no minute wait
    h.send(CALL(3));
    expect((await h.next()).result?.content?.[0]?.text).toBe("marker=1.0.3");
    const log = swapLog(dir);
    expect(log.split('"event":"swap"').length - 1).toBe(2);
  }, 20_000);

  test("N-R52b-2: a same-tick version change is not missed", async () => {
    const dir = tempDir("proxytick-");
    versionFile(dir, "1.0.1");
    writeFileSync(FAKE_IN_TESTS, FAKE_CORE);
    const h = spawnProxy(fakeEnv(dir, FAKE_IN_TESTS));
    h.send(INIT);
    await h.next();
    h.send(INITIALIZED);
    versionFile(dir, "1.0.2");
    versionFile(dir, "1.0.3"); // same millisecond, same size
    h.send(CALL(2));
    expect((await h.next()).result?.content?.[0]?.text).toBe("marker=1.0.3");
  });

  test("F-R52c-1: a promoted child that dies is restarted, no deadError", async () => {
    const dir = tempDir("proxyg24-");
    versionFile(dir, "1.0.1");
    const initLog = join(dir, "init.log");
    writeFileSync(FAKE_IN_TESTS, FAKE_CORE);
    const h = spawnProxy(
      fakeEnv(dir, FAKE_IN_TESTS, {
        FAKE_DIE_LATER_MS: "300",
        FAKE_DIE_MARKER: join(dir, "first"),
        FAKE_INIT_LOG: initLog,
      }),
    );
    h.send(INIT);
    expect((await h.next()).id).toBe(1);
    h.send(INITIALIZED);
    versionFile(dir, "1.0.2");
    await new Promise((r) => setTimeout(r, 10));
    h.send(CALL(2)); // swap: child2 promoted, dies 300 ms later
    expect((await h.next()).result?.content?.[0]?.text).toBe("marker=1.0.2");
    await new Promise((r) => setTimeout(r, 500)); // child2 dead, proxy restarted it
    h.send(CALL(3));
    const after = await h.next();
    expect(after.error).toBeUndefined();
    expect(after.result?.content?.[0]?.text).toBe("marker=1.0.2");
    expect(h.seen().some((l) => l.includes("-32603"))).toBe(false);
    // child1, the promoted child2 and the restart each saw the handshake
    expect(readFileSync(initLog, "utf8").trim().split("\n").length).toBe(3);
  }, 20_000);

  test("the real core file is the moved original (behaviour unchanged)", () => {
    expect(existsSync(REAL_CORE)).toBe(true);
    const text = readFileSync(REAL_CORE, "utf8");
    expect(text).toContain("runStdio");
    expect(text).toContain("resolveHarness");
  });
});