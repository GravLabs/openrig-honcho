// F3b (R55b): the fast-tier log fields reach the REAL log line, end to end.
// Every pin spawns the real bin and reads the real log file it wrote - never
// a helper, never a hand-built object (the rule for every field this release
// added). Temp dirs and the fake Honcho only.
import { describe, expect, test } from "bun:test";
import { makeTempDir } from "../support/tempdir.ts";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startFakeHoncho, type FakeHoncho } from "../support/fake-honcho.ts";
import { openFast, addMessages } from "../../plugin/src/fastindex.ts";

const WS = "ws";
const PEER = "build";

const runBin = async (bin: string, stdin: unknown, env: Record<string, string>): Promise<number> => {
  const proc = Bun.spawn([process.execPath, bin], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
  proc.stdin.write(JSON.stringify(stdin));
  proc.stdin.end();
  const [code] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return code;
};

const logLines = (dir: string): Record<string, unknown>[] =>
  readFileSync(join(dir, "log", `${WS}.log`), "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);

describe("F3b end-to-end log pins", () => {
  test("(a) user-prompt and Stop bins write fast_ok and fast_ms after a real send", async () => {
    const fake: FakeHoncho = await startFakeHoncho();
    const dir = makeTempDir("fastlog-");
    const env = {
      HONCHO_URL: fake.url,
      HONCHO_WORKSPACE: WS,
      HONCHO_PEER: PEER,
      HONCHO_STATE_DIR: dir,
      HONCHO_API_KEY: "k",
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
    };
    const c1 = await runBin(join(import.meta.dir, "../../plugin/bin/user-prompt.ts"), { prompt: "the proxy swap landed", session_id: "c1" }, env);
    expect(c1).toBe(0);
    const c2 = await runBin(join(import.meta.dir, "../../plugin/bin/stop.ts"), { last_assistant_message: "done, gate green", session_id: "c1" }, env);
    expect(c2).toBe(0);
    const lines = logLines(dir);
    const up = lines.find((l) => l.hook === "user-prompt" && l.event === "sent");
    const st = lines.find((l) => l.hook === "stop" && l.event === "sent");
    expect(up).toBeDefined();
    expect(st).toBeDefined();
    expect(up?.fast_ok).toBe(1);
    expect(typeof up?.fast_ms).toBe("number");
    expect(st?.fast_ok).toBe(1);
    expect(typeof st?.fast_ms).toBe("number");
  });

  test("(b) an unwritable fast dir gives a line with fast_skip", async () => {
    const fake: FakeHoncho = await startFakeHoncho();
    const dir = makeTempDir("fastlog-");
    // the workspace dir unwritable: the fast mkdir fails, the log still writes
    mkdirSync(join(dir, WS), { recursive: true });
    chmodSync(join(dir, WS), 0o500);
    const env = {
      HONCHO_URL: fake.url,
      HONCHO_WORKSPACE: WS,
      HONCHO_PEER: PEER,
      HONCHO_STATE_DIR: dir,
      HONCHO_API_KEY: "k",
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
    };
    const c = await runBin(join(import.meta.dir, "../../plugin/bin/user-prompt.ts"), { prompt: "unwritable message", session_id: "c1" }, env);
    expect(c).toBe(0);
    chmodSync(join(dir, WS), 0o700);
    const lines = logLines(dir);
    const up = lines.find((l) => l.hook === "user-prompt" && l.event === "sent");
    expect(up).toBeDefined();
    expect(up?.fast_skip).toBe("open");
    expect(up?.fast_ok).toBeUndefined();
  });

  test("(c) the real detached runner's kwsync line carries fast_pruned after a prune", async () => {
    const fake: FakeHoncho = await startFakeHoncho();
    const dir = makeTempDir("fastlog-");
    const h = openFast(dir, WS)!;
    const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
    addMessages(h, [
      { client_id: "old-1", seat: PEER, sender: PEER, session: "s", mission: "general", kind: "prompt", created_at: old, text: "ancient message" },
      { client_id: "new-1", seat: PEER, sender: PEER, session: "s", mission: "general", kind: "prompt", created_at: new Date().toISOString(), text: "fresh message" },
    ]);
    h.close();
    const env = {
      HONCHO_URL: fake.url,
      HONCHO_WORKSPACE: WS,
      HONCHO_PEER: PEER,
      HONCHO_STATE_DIR: dir,
      HONCHO_API_KEY: "k",
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
    };
    const c = await runBin(join(import.meta.dir, "../../plugin/bin/kwsync-run.ts"), {}, env);
    expect(c).toBe(0);
    const lines = logLines(dir);
    const kw = lines.find((l) => l.hook === "kwsync" && l.event === "done");
    expect(kw).toBeDefined();
    expect(kw?.fast_pruned).toBe(1);
  });

  test("(d) status shows non-zero writes and skips from those lines", async () => {
    const fake: FakeHoncho = await startFakeHoncho();
    const dir = makeTempDir("fastlog-");
    const env = {
      HONCHO_URL: fake.url,
      HONCHO_WORKSPACE: WS,
      HONCHO_PEER: PEER,
      HONCHO_STATE_DIR: dir,
      HONCHO_API_KEY: "k",
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
    };
    await runBin(join(import.meta.dir, "../../plugin/bin/user-prompt.ts"), { prompt: "first message", session_id: "c1" }, env);
    // a writer holds the file: the second run's fast open fails on busy
    const { Database } = await import("bun:sqlite");
    const blocker = new Database(join(dir, WS, "fast", "messages.db"));
    blocker.exec("BEGIN EXCLUSIVE;");
    await runBin(join(import.meta.dir, "../../plugin/bin/user-prompt.ts"), { prompt: "second message", session_id: "c1" }, env);
    blocker.exec("ROLLBACK;");
    blocker.close();
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../../plugin/bin/status.ts"), "--json"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const st = JSON.parse(out) as { fast: { writes_24h: number; skips_24h: number; rows: number } };
    expect(st.fast.writes_24h).toBe(1);
    expect(st.fast.skips_24h).toBe(1);
    expect(st.fast.rows).toBe(1);
  });
});