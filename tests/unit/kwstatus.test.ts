// K6 (v0.6.8, ADR-0028 amendment 1 C): the keyword index health in `status`
// (text and --json) and in the daily memory report. Offline only: temp state
// dirs, fake server, no network. Nothing here shows memory content.
import { describe, expect, test } from "bun:test";
import { makeTempDir } from "../support/tempdir.ts";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addRows, openIndex, setCursor as setCursorKw, setMeta } from "../../plugin/src/kwindex.ts";
import { renderReport } from "../../plugin/src/report.ts";
import { startFakeHoncho, type FakeHoncho } from "../support/fake-honcho.ts";

const WS = "ws";
const SELF = "build";
const REPO = join(import.meta.dir, "..", "..");
const STATUS_BIN = join(REPO, "plugin/bin/status.ts");

const runStatus = async (
  env: Record<string, string>,
  args: readonly string[] = [],
): Promise<{ code: number; out: string }> => {
  const proc = Bun.spawn([process.execPath, STATUS_BIN, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  return { code, out };
};

const mk = async (over: { keyword?: boolean } = {}) => {
  const fake: FakeHoncho = await startFakeHoncho();
  const dir = makeTempDir("kwstatus-");
  const env: Record<string, string> = {
    HOME: dir,
    HONCHO_STATE_DIR: dir,
    HONCHO_URL: fake.url,
    HONCHO_WORKSPACE: WS,
    HONCHO_PEER: SELF,
    ...(over.keyword === false ? { HONCHO_KEYWORD: "off" } : {}),
  };
  return {
    fake,
    dir,
    env,
    seed: (rows: { id: string; created_at: string }[], cursor?: string): void => {
      const h = openIndex(dir, WS, SELF);
      expect(h).not.toBeNull();
      addRows(h as NonNullable<typeof h>, `${SELF}>${SELF}`, rows.map((r) => ({ ...r, content: `content ${r.id}` })));
      if (cursor !== undefined) setMeta(h as NonNullable<typeof h>, "last_reconcile", cursor);
      (h as NonNullable<typeof h>).close();
    },
    setCursorMoved: (at: string): void => {
      const h = openIndex(dir, WS, SELF);
      expect(h).not.toBeNull();
      setMeta(h as NonNullable<typeof h>, `cursor_moved:${SELF}`, at);
      (h as NonNullable<typeof h>).close();
    },
    setCursor: (at: string): void => {
      const h = openIndex(dir, WS, SELF);
      expect(h).not.toBeNull();
      setCursorKw(h as NonNullable<typeof h>, SELF, at); // the real one: stamps cursor_moved
      (h as NonNullable<typeof h>).close();
    },
    logLine: (o: Record<string, unknown>): void => {
      const dir2 = join(dir, "log");
      mkdirSync(dir2, { recursive: true });
      writeFileSync(join(dir2, `${WS}.log`), `${JSON.stringify(o)}\n`, { flag: "a" });
    },
    cleanup: async () => {
      await fake.stop();
    },
  };
};

const NOW = new Date().toISOString();

describe("K6 keyword health in status", () => {
  test("S1 no index: reported, never created by status", async () => {
    const t = await mk();
    try {
      const r = await runStatus(t.env, ["--json"]);
      const j = JSON.parse(r.out) as { keyword: { exists: boolean; readable: boolean; rows: number; on: boolean } };
      expect(j.keyword.on).toBe(true);
      expect(j.keyword.exists).toBe(false);
      expect(j.keyword.readable).toBe(false);
      expect(j.keyword.rows).toBe(0);
      expect(existsSync(join(t.dir, WS, "kwindex"))).toBe(false); // status never creates it
      const text = await runStatus(t.env);
      expect(text.out).toContain("keyword index: on but no index file yet");
    } finally {
      await t.cleanup();
    }
  });

  test("S2 a healthy index: rows, pairs, size, sync and lag all shown", async () => {
    const t = await mk();
    try {
      t.fake.addConclusion(WS, { content: "x", observer_id: SELF, observed_id: SELF, created_at: NOW });
      t.seed([{ id: "a", created_at: NOW }]);
      t.setCursor(NOW);
      t.logLine({ ts: NOW, hook: "kwsync", peer: SELF, event: "done", ok: true, ms: 3, kw_synced: 1 });
      const r = await runStatus(t.env, ["--json"]);
      const j = JSON.parse(r.out) as {
        keyword: { exists: boolean; readable: boolean; rows: number; pairs: number; size_mb: number; last_sync: string | null; lag: Record<string, string>; problem: string | null };
      };
      expect(j.keyword.exists).toBe(true);
      expect(j.keyword.readable).toBe(true);
      expect(j.keyword.rows).toBe(1);
      expect(j.keyword.pairs).toBe(1);
      expect(j.keyword.size_mb).toBeGreaterThanOrEqual(0); // a small fixture index rounds to 0.0 MB
      expect(j.keyword.last_sync).toBe(NOW);
      expect(j.keyword.problem).toBeNull();
      expect(j.keyword.lag[SELF]).toBe("0");
      const text = await runStatus(t.env);
      expect(text.out).toContain("keyword index: ok - rows 1, pairs 1");
    } finally {
      await t.cleanup();
    }
  });

  test("S3 a lagging index is a problem", async () => {
    const t = await mk();
    try {
      t.fake.addConclusion(WS, { content: "x", observer_id: SELF, observed_id: SELF, created_at: NOW });
      t.seed([{ id: "a", created_at: NOW }]);
      t.setCursor(new Date(Date.now() - 48 * 3_600_000).toISOString());
      t.setCursorMoved(new Date(Date.now() - 25 * 3_600_000).toISOString());
      t.logLine({ ts: NOW, hook: "kwsync", peer: SELF, event: "done", ok: true, ms: 3, kw_synced: 1 });
      const r = await runStatus(t.env, ["--json"]);
      const j = JSON.parse(r.out) as { keyword: { problem: string | null; lag: Record<string, string> }; healthy: boolean };
      expect(j.keyword.problem).toContain("lag over 24 h");
      expect(j.keyword.lag[SELF]).toBe("48h");
      expect(j.healthy).toBe(false);
    } finally {
      await t.cleanup();
    }
  });

  test("S4 a corrupt index is a problem and never renamed by status", async () => {
    const t = await mk();
    try {
      mkdirSync(join(t.dir, WS, "kwindex"), { recursive: true });
      writeFileSync(join(t.dir, WS, "kwindex", `${SELF}.db`), "not a database");
      const r = await runStatus(t.env, ["--json"]);
      const j = JSON.parse(r.out) as { keyword: { readable: boolean; problem: string | null; rebuilt_at: string | null } };
      expect(j.keyword.readable).toBe(false);
      expect(j.keyword.problem).toBe("index unreadable");
      expect(j.keyword.rebuilt_at).toBeNull();
      // status never heals: the file is still the corrupt one
      expect((await Bun.file(join(t.dir, WS, "kwindex", `${SELF}.db`)).text()).slice(0, 3)).toBe("not");
    } finally {
      await t.cleanup();
    }
  });

  test("S5 the switch off: one line, and status creates nothing", async () => {
    const t = await mk({ keyword: false });
    try {
      const r = await runStatus(t.env, ["--json"]);
      const j = JSON.parse(r.out) as { keyword: { on: boolean; exists: boolean } };
      expect(j.keyword.on).toBe(false);
      expect(j.keyword.exists).toBe(false);
      const text = await runStatus(t.env);
      expect(text.out).toContain("keyword index: off");
      expect(existsSync(join(t.dir, WS, "kwindex"))).toBe(false);
    } finally {
      await t.cleanup();
    }
  });

  test("S7 a large lag with a cursor that moved within 24 h is filling, not a problem", async () => {
    const t = await mk();
    try {
      t.fake.addConclusion(WS, { content: "x", observer_id: SELF, observed_id: SELF, created_at: NOW });
      t.seed([{ id: "a", created_at: NOW }]);
      t.setCursor(new Date(Date.now() - 48 * 3_600_000).toISOString());
      // setCursor stamped cursor_moved = now: the cursor is moving
      t.logLine({ ts: NOW, hook: "kwsync", peer: SELF, event: "done", ok: true, ms: 3, kw_synced: 1 });
      const r = await runStatus(t.env, ["--json"]);
      const j = JSON.parse(r.out) as { keyword: { problem: string | null; lag: Record<string, string> }; healthy: boolean };
      expect(j.keyword.lag[SELF]).toBe("48h");
      expect(j.keyword.problem).toBeNull();
      // the bin's json healthy also folds in hooks.present, which the temp
      // env lacks - the keyword verdict is what this pin is about
      const text = await runStatus(t.env);
      expect(text.out).toContain("keyword index: filling - rows 1");
    } finally {
      await t.cleanup();
    }
  });

  test("S6 the report section: counts only, never memory text", async () => {
    const t = await mk();
    try {
      t.seed([{ id: "a", created_at: NOW }]);
      const logLines: unknown[] = [
        { ts: NOW, hook: "kwsync", peer: SELF, event: "done", ok: true, ms: 3, kw_synced: 7, kw_reconciled: 2, kw_rebuilt: 1 },
        { ts: NOW, hook: "mcp", peer: SELF, event: "search", ok: true, ms: 9, kw_hits: 3 },
        { ts: NOW, hook: "recall", peer: SELF, event: "pointer", ok: true, ms: 9, kw_hits: 1 },
        { ts: NOW, hook: "recall", peer: SELF, event: "injected", ok: true, ms: 9, kw_hits: 2 },
      ];
      const html = renderReport({
        rig: "rig",
        workspace: WS,
        now: NOW,
        days: 14,
        countsOnly: true,
        logLines,
        outcomes: [],
        ledger: null,
        stored: { sessions: 1, conclusions: 1, byObserver: {} },
        stale: null,
        keyword: { rows: 1, size_mb: 0.1, synced: 7, reconciled: 2, rebuilds: 1, kw_hits: { search: 3, pointer: 1, recall: 2 } },
      });
      expect(html).toContain("Keyword index (local cache)");
      expect(html).toContain("indexed rows");
      expect(html).toContain("search 3, pointer 1, recall 2");
      expect(html).not.toContain("content a"); // no memory text
    } finally {
      await t.cleanup();
    }
  });
});