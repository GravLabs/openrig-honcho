// K2 (v0.6.8, ADR-0028 d2 + amendment 1 C + the detached-runner fix): the
// wiring pins - the REAL stop and session-start bins against the fake Honcho.
// The sync runs DETACHED: the hook spawns kwsync-run.ts and exits at once,
// so the hook's own line never carries a kw field; the child logs ONE line
// (hook kwsync) with kw_synced when rows were added and kw_sync_skip when the
// step skipped. Offline only: temp dirs, fake server, no network.
import { describe, expect, test } from "bun:test";
import { makeTempDir } from "../support/tempdir.ts";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startFakeHoncho, type FakeHoncho } from "../support/fake-honcho.ts";

const WS = "ws";
const REPO = join(import.meta.dir, "..", "..");
const STOP_BIN = join(REPO, "plugin/bin/stop.ts");
const SS_BIN = join(REPO, "plugin/bin/session-start.ts");

const run = async (
  bin: string,
  env: Record<string, string>,
  stdin: unknown,
  args: readonly string[] = [],
): Promise<{ code: number; out: string; err: string }> => {
  const proc = Bun.spawn([process.execPath, bin, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  proc.stdin.write(JSON.stringify(stdin));
  proc.stdin.end();
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, out, err };
};

const mk = async (leader = false) => {
  const fake: FakeHoncho = await startFakeHoncho();
  const dir = makeTempDir("k2hook-");
  const env: Record<string, string> = {
    HOME: dir,
    HONCHO_STATE_DIR: dir,
    HONCHO_URL: fake.url,
    HONCHO_WORKSPACE: WS,
    HONCHO_PEER: "build",
    ...(leader ? { HONCHO_LEADER_PEER: "arch" } : {}),
  };
  return {
    fake,
    dir,
    env,
    lines: (): Record<string, unknown>[] => {
      try {
        return readFileSync(join(dir, "log", `${WS}.log`), "utf8")
          .split("\n")
          .filter((l: string) => l.trim() !== "")
          .map((l: string) => JSON.parse(l) as Record<string, unknown>);
      } catch {
        return [];
      }
    },
    kwsyncLines: (): Record<string, unknown>[] =>
      lines0(dir).filter((o) => o.hook === "kwsync"),
    cleanup: async () => {
      await fake.stop();
    },
  };
};

const lines0 = (dir: string): Record<string, unknown>[] => {
  try {
    return readFileSync(join(dir, "log", `${WS}.log`), "utf8")
      .split("\n")
      .filter((l: string) => l.trim() !== "")
      .map((l: string) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
};

/** Poll until fn() is true, or give up after ms. */
const waitFor = async (fn: () => boolean, ms = 5000): Promise<boolean> => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await Bun.sleep(50);
  }
  return fn();
};

const seedOne = (fake: FakeHoncho): void => {
  fake.addConclusion(WS, {
    content: "the keyword index sync pin conclusion",
    observer_id: "build",
    observed_id: "build",
    created_at: new Date().toISOString(),
  });
};

const STOP_STDIN = { last_assistant_message: "ship it", session_id: "k2-stop-1" };

describe("K2 wiring: the stop hook spawns the sync detached", () => {
  test("W1 the hook exits at once with no kw field; the child logs kw_synced and the index exists", async () => {
    const t = await mk();
    try {
      seedOne(t.fake);
      const r = await run(STOP_BIN, t.env, STOP_STDIN);
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
      expect(r.out).toBe("");
      const lines = t.lines();
      expect(lines.length).toBe(1);
      expect(lines[0]).toMatchObject({ hook: "stop", event: "sent", ok: true });
      expect("kw_synced" in (lines[0] as object)).toBe(false);
      expect("kw_sync_skip" in (lines[0] as object)).toBe(false);
      expect(await waitFor(() => t.kwsyncLines().length >= 1)).toBe(true);
      const kw = t.kwsyncLines()[0] as { kw_synced?: number; hook: string };
      expect(kw.hook).toBe("kwsync");
      expect(typeof kw.kw_synced).toBe("number");
      expect(kw.kw_synced as number).toBeGreaterThanOrEqual(1);
      expect(existsSync(join(t.dir, WS, "kwindex", "build.db"))).toBe(true);
    } finally {
      await t.cleanup();
    }
  });

  test("W1b nothing synced: neither the hook line nor the child line carries a kw field", async () => {
    const t = await mk();
    try {
      const r = await run(STOP_BIN, t.env, STOP_STDIN);
      expect(r.code).toBe(0);
      const lines = t.lines();
      expect(lines.length).toBe(1);
      expect("kw_synced" in (lines[0] as object)).toBe(false);
      expect("kw_sync_skip" in (lines[0] as object)).toBe(false);
      expect(await waitFor(() => t.kwsyncLines().length >= 1)).toBe(true);
      const kw = t.kwsyncLines()[0] as object;
      expect("kw_synced" in kw).toBe(false);
      expect("kw_sync_skip" in kw).toBe(false);
    } finally {
      await t.cleanup();
    }
  });

  test("W2 HONCHO_KEYWORD=off: no spawn at all - no index file and no child line", async () => {
    const t = await mk();
    try {
      seedOne(t.fake);
      const r = await run(STOP_BIN, { ...t.env, HONCHO_KEYWORD: "off" }, STOP_STDIN);
      expect(r.code).toBe(0);
      await Bun.sleep(500); // long enough for a spawn to have logged
      expect(existsSync(join(t.dir, WS, "kwindex"))).toBe(false);
      expect(t.kwsyncLines().length).toBe(0);
      const lines = t.lines();
      expect(lines.length).toBe(1);
      expect("kw_synced" in (lines[0] as object)).toBe(false);
      expect("kw_sync_skip" in (lines[0] as object)).toBe(false);
    } finally {
      await t.cleanup();
    }
  });

  test("W5 a held lock: the child skips with kw_sync_skip locked; the hook line stays clean", async () => {
    const t = await mk();
    try {
      seedOne(t.fake);
      const dir = join(t.dir, WS, "kwindex");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "lock"), "999999 2026-12-24T00:00:00.000Z\n");
      const r = await run(STOP_BIN, t.env, STOP_STDIN);
      expect(r.code).toBe(0);
      const lines = t.lines();
      expect(lines.length).toBe(1);
      expect(lines[0]).toMatchObject({ hook: "stop", event: "sent" });
      expect("kw_sync_skip" in (lines[0] as object)).toBe(false);
      expect(await waitFor(() => t.kwsyncLines().length >= 1)).toBe(true);
      expect((t.kwsyncLines()[0] as { kw_sync_skip?: string }).kw_sync_skip).toBe("locked");
      expect("kw_synced" in (t.kwsyncLines()[0] as object)).toBe(false);
    } finally {
      await t.cleanup();
    }
  });

  test("W4 the hook exits before the child finishes: a delayed page never holds the hook", async () => {
    const t = await mk();
    try {
      seedOne(t.fake);
      t.fake.slowPattern("conclusions", 1500); // the child's page fetch is slow
      const t0 = Date.now();
      const r = await run(STOP_BIN, t.env, STOP_STDIN);
      const hookMs = Date.now() - t0;
      expect(r.code).toBe(0);
      expect(hookMs).toBeLessThan(1000); // the hook is gone before the 1.5 s page
      expect(await waitFor(() => t.kwsyncLines().length >= 1, 15000)).toBe(true);
      expect((t.kwsyncLines()[0] as { kw_synced?: number }).kw_synced as number).toBeGreaterThanOrEqual(1);
    } finally {
      await t.cleanup();
    }
  }, 30_000);

  test("W4b a Codex-shaped spawn finds its config through the settings file", async () => {
    const t = await mk();
    try {
      seedOne(t.fake);
      const settings = join(t.dir, "codex-settings.json");
      writeFileSync(
        settings,
        JSON.stringify({
          HONCHO_URL: t.env.HONCHO_URL,
          HONCHO_WORKSPACE: WS,
          HONCHO_PEER: "build",
          HONCHO_STATE_DIR: t.dir,
        }),
      );
      chmodSync(settings, 0o600);
      const r = await run(
        STOP_BIN,
        { HOME: t.dir, HONCHO_STATE_DIR: t.dir }, // NO HONCHO_* in the environment
        { turn_id: "k2-turn-1", last_assistant_message: "ship it", session_id: "k2-stop-codex" },
        ["--harness", "codex", "--settings", settings],
      );
      expect(r.code).toBe(0);
      expect(await waitFor(() => t.kwsyncLines().length >= 1)).toBe(true);
      expect((t.kwsyncLines()[0] as { kw_synced?: number }).kw_synced as number).toBeGreaterThanOrEqual(1);
      expect(existsSync(join(t.dir, WS, "kwindex", "build.db"))).toBe(true);
    } finally {
      await t.cleanup();
    }
  });
});

describe("K2 wiring: the session-start hook spawns the sync detached", () => {
  test("W3 the child logs kw_synced after the digest; stdout stays a single doc", async () => {
    const t = await mk();
    try {
      seedOne(t.fake);
      const r = await run(SS_BIN, t.env, { session_id: "k2-ss-1", source: "startup" });
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
      if (r.out !== "") expect(() => JSON.parse(r.out)).not.toThrow(); // at most one JSON doc
      const lines = t.lines();
      expect(lines.length).toBe(1);
      expect(lines[0]).toMatchObject({ hook: "session-start" });
      expect("kw_synced" in (lines[0] as object)).toBe(false);
      expect(await waitFor(() => t.kwsyncLines().length >= 1)).toBe(true);
      expect((t.kwsyncLines()[0] as { kw_synced?: number }).kw_synced as number).toBeGreaterThanOrEqual(1);
      expect(existsSync(join(t.dir, WS, "kwindex", "build.db"))).toBe(true);
    } finally {
      await t.cleanup();
    }
  });

  test("W3b nothing synced and off: no kw field anywhere, and off creates no index", async () => {
    // two fresh fixtures: the on-run below creates the index dir, so the
    // off-run must not share it (its assertion is that NOTHING was created)
    const t = await mk();
    const t2 = await mk();
    try {
      const r = await run(SS_BIN, t.env, { session_id: "k2-ss-2", source: "startup" });
      expect(r.code).toBe(0);
      const lines = t.lines();
      expect(lines.length).toBe(1);
      expect("kw_synced" in (lines[0] as object)).toBe(false);
      expect("kw_sync_skip" in (lines[0] as object)).toBe(false);
      expect(await waitFor(() => t.kwsyncLines().length >= 1)).toBe(true);
      const kw = t.kwsyncLines()[0] as object;
      expect("kw_synced" in kw).toBe(false);
      expect("kw_sync_skip" in kw).toBe(false);
      const r2 = await run(SS_BIN, { ...t2.env, HONCHO_KEYWORD: "off" }, { session_id: "k2-ss-3", source: "startup" });
      expect(r2.code).toBe(0);
      await Bun.sleep(500);
      expect(existsSync(join(t2.dir, WS, "kwindex"))).toBe(false);
      expect(t2.kwsyncLines().length).toBe(0);
      const lines2 = t2.lines();
      expect(lines2.length).toBe(1);
      expect("kw_synced" in (lines2[0] as object)).toBe(false);
      expect("kw_sync_skip" in (lines2[0] as object)).toBe(false);
    } finally {
      await t.cleanup();
      await t2.cleanup();
    }
  });
});