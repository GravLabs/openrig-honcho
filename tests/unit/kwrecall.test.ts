// K4 (v0.6.8, ADR-0028 amendment 1 A/F): the keyword fusion in RECALL's own
// path - keyword-first on the two sender pairs, fused before the existing
// filters, kw_hits on the rendered block. The recall bin spawned for real
// against a local fake; offline only, temp state dirs.
import { describe, expect, test } from "bun:test";
import { makeTempDir } from "../support/tempdir.ts";
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { addRows, openIndex } from "../../plugin/src/kwindex.ts";

const REPO = join(import.meta.dir, "..", "..");
const BIN = join(REPO, "plugin/bin/recall.ts");

interface FakeOpts {
  slow?: boolean;
  empty?: boolean; // the sender pairs and the self pair answer []
}

function makeFake(opts: FakeOpts = {}) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req: Request) {
      const body = (await req.json().catch(() => null)) as { filters?: Record<string, string> } | null;
      if (opts.slow === true) await Bun.sleep(4000);
      const filters = body?.filters ?? {};
      const observer = filters.observer ?? "unknown";
      const observed = filters.observed ?? "";
      if (opts.empty === true) return Response.json([]);
      return Response.json([
        {
          id: `concl-${observer}-${observed}`,
          content: `fact from ${observer} about ${observed}`,
          observer_id: observer,
          observed_id: observed,
          created_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
        },
      ]);
    },
  });
  return { port: server.port as number, stop: (): void => void server.stop(true) };
}

const envFor = (stateDir: string, port: number, extra: Record<string, string> = {}) => ({
  HOME: stateDir,
  HONCHO_STATE_DIR: stateDir,
  HONCHO_URL: `http://127.0.0.1:${port}/v3`,
  HONCHO_WORKSPACE: "ws",
  HONCHO_PEER: "build",
  HONCHO_RECALL_NOVELTY: "off",
  ...extra,
});

const peerPrompt = (body: string): string =>
  [
    "From: dev-x@ws",
    "To: build@ws",
    "Sent: 10-30 09:00Z",
    "---",
    body,
    "---",
    '↩ Reply: rig send dev-x@ws "..."',
  ].join("\n");

const runBin = async (
  env: Record<string, string>,
  stdin: unknown,
): Promise<{ code: number; out: string; err: string }> => {
  const proc = Bun.spawn([process.execPath, BIN], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
  proc.stdin.write(JSON.stringify(stdin));
  proc.stdin.end();
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, out, err };
};

const logLines = (stateDir: string): Record<string, unknown>[] => {
  const file = join(stateDir, "log", "ws.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l: string) => l.trim() !== "")
    .map((l: string) => JSON.parse(l) as Record<string, unknown>);
};

const seed = (dir: string, pair: string, rows: { id: string; content: string }[]): void => {
  const h = openIndex(dir, "ws", "build");
  expect(h).not.toBeNull();
  addRows(h as NonNullable<typeof h>, pair, rows.map((r) => ({ ...r, created_at: "2026-12-21T00:00:00.000Z" })));
  (h as NonNullable<typeof h>).close();
};

const STDIN = (body: string, session = "k4-s1") => ({
  prompt: peerPrompt(body),
  session_id: session,
  transcript_path: "",
  source: "startup",
});

describe("K4 recall fusion", () => {
  test("R1 a keyword-only item reaches the block and the line counts it", async () => {
    const fake = makeFake();
    const dir = makeTempDir("kwrecall-");
    try {
      seed(dir, "build>dev-x", [{ id: "kw-1", content: "the deploy landed on the bridge" }]);
      const r = await runBin(envFor(dir, fake.port), STDIN("did the deploy land?"));
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
      expect(r.out).toContain("the deploy landed on the bridge");
      const ls = logLines(dir);
      expect(ls.length).toBe(1);
      expect((ls[0] as { kw_hits?: number }).kw_hits).toBe(1);
      const raw = JSON.stringify(ls[0]);
      expect(raw).not.toContain("did the deploy land"); // no question text
      expect(raw).not.toContain("the deploy landed"); // no content
    } finally {
      fake.stop();
    }
  });

  test("R2 shown-once: the same session does not see the keyword item twice", async () => {
    const fake = makeFake();
    const dir = makeTempDir("kwrecall-");
    try {
      seed(dir, "build>dev-x", [{ id: "kw-1", content: "the deploy landed on the bridge" }]);
      const first = await runBin(envFor(dir, fake.port), STDIN("did the deploy land?"));
      expect(first.out).toContain("the deploy landed on the bridge");
      const second = await runBin(
        envFor(dir, fake.port),
        STDIN("and the rollback?", "k4-s1"),
      );
      expect(second.out).not.toContain("the deploy landed on the bridge");
      const ls = logLines(dir);
      expect(ls.length).toBe(2);
      expect("kw_hits" in (ls[1] as object)).toBe(false); // nothing rendered, nothing counted
    } finally {
      fake.stop();
    }
  });

  test("R3 the 2-item rule still applies: one keyword item alone renders nothing", async () => {
    const fake = makeFake({ empty: true });
    const dir = makeTempDir("kwrecall-");
    try {
      seed(dir, "build>dev-x", [{ id: "kw-1", content: "the deploy landed on the bridge" }]);
      // the minimum block is the novelty path's rule: switch it on here
      const r = await runBin(envFor(dir, fake.port, { HONCHO_RECALL_NOVELTY: "on" }), STDIN("did the deploy land?"));
      expect(r.code).toBe(0);
      expect(r.out).toBe("");
      const ls = logLines(dir);
      expect(ls.length).toBe(1);
      expect((ls[0] as { event?: string }).event).toBe("empty");
      expect("kw_hits" in (ls[0] as object)).toBe(false);
    } finally {
      fake.stop();
    }
  });

  test("R4 the cap still applies: ten keyword items render within the 1,500-character cap", async () => {
    const fake = makeFake({ empty: true });
    const dir = makeTempDir("kwrecall-");
    try {
      seed(
        dir,
        "build>dev-x",
        Array.from({ length: 10 }, (_, i) => ({
          id: `kw-${i}`,
          content: `deploy note number ${i} about the bridge and the rollback plan`,
        })),
      );
      const r = await runBin(envFor(dir, fake.port), STDIN("did the deploy land?"));
      expect(r.code).toBe(0);
      expect(r.out).not.toBe("");
      // the cap bounds the rendered item text; the block stays under it
      expect(r.out.length).toBeLessThanOrEqual(1600);
      const ls = logLines(dir);
      expect((ls[0] as { kw_hits?: number }).kw_hits as number).toBeGreaterThan(0);
    } finally {
      fake.stop();
    }
  });

  test("R5 slow Honcho + the wall: the keyword list still renders", async () => {
    const fake = makeFake({ slow: true });
    const dir = makeTempDir("kwrecall-");
    try {
      seed(dir, "build>dev-x", [{ id: "kw-1", content: "the deploy landed on the bridge" }]);
      const r = await runBin(envFor(dir, fake.port), STDIN("did the deploy land?"));
      expect(r.code).toBe(0);
      expect(r.out).toContain("the deploy landed on the bridge");
      const ls = logLines(dir);
      expect(ls.length).toBe(1);
      expect((ls[0] as { error_class?: string }).error_class).toBe("timeout");
      expect((ls[0] as { kw_hits?: number }).kw_hits).toBe(1);
    } finally {
      fake.stop();
    }
  });

  test("R6 off, missing, corrupt or locked: today's output exactly", async () => {
    for (const shape of ["off", "missing", "corrupt", "locked"] as const) {
      const fake = makeFake();
      const dir = makeTempDir("kwrecall-");
      try {
        if (shape !== "missing") {
          seed(dir, "build>dev-x", [{ id: "kw-1", content: "the deploy landed on the bridge" }]);
        }
        if (shape === "corrupt") {
          // WAL sidecars are part of the db: a corrupt main file with a live
          // -wal still reads back, so corrupt the whole trio
          writeFileSync(join(dir, "ws", "kwindex", "build.db"), "not a database");
          rmSync(join(dir, "ws", "kwindex", "build.db-wal"), { force: true });
          rmSync(join(dir, "ws", "kwindex", "build.db-shm"), { force: true });
        }
        if (shape === "locked") {
          mkdirSync(join(dir, "ws", "kwindex"), { recursive: true });
          writeFileSync(join(dir, "ws", "kwindex", "lock"), "999999 2026-12-24T00:00:00.000Z\n");
        }
        const extra: Record<string, string> = shape === "off" ? { HONCHO_KEYWORD: "off" } : {};
        const r = await runBin(envFor(dir, fake.port, extra), STDIN("did the deploy land?"));
        expect(r.code).toBe(0);
        expect(r.out).not.toContain("the deploy landed on the bridge");
        const ls = logLines(dir);
        expect(ls.length).toBe(1);
        expect("kw_hits" in (ls[0] as object)).toBe(false);
        expect((ls[0] as { event?: string }).event).toBe("injected");
      } finally {
        fake.stop();
      }
    }
  });
});