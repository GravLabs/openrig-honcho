// K3 (v0.6.8, ADR-0028 decision 3 + amendment 1 A/F): the keyword fusion in
// searchSnapshot - keyword-first, reciprocal rank k=60, kw_hits counts, and
// every "index unavailable" shape falling back to today's output exactly.
// Offline only: temp state dirs, fake server, no network.
import { describe, expect, test } from "bun:test";
import { makeTempDir } from "../support/tempdir.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../plugin/src/env.ts";
import { createClient } from "../../plugin/src/honcho.ts";
import { handleLine, searchSnapshot } from "../../plugin/src/mcp.ts";
import { LEDGER_PEER } from "../../plugin/src/ledger.ts";
import { addRows, openIndex } from "../../plugin/src/kwindex.ts";
import { startFakeHoncho, type FakeHoncho } from "../support/fake-honcho.ts";

const WS = "ws";
const SELF = "build";
const LEADER = "arch";

const mk = async (over: { leader?: boolean; keyword?: boolean } = {}) => {
  const fake: FakeHoncho = await startFakeHoncho();
  const dir = makeTempDir("kwfuse-");
  const config: Config = {
    enabled: true,
    url: fake.url,
    workspace: WS,
    peer: SELF,
    observeOthers: false,
    ownerPeer: "owner",
    profileWorkspace: null,
    recordAutomation: true,
    apiKey: "k",
    stateDir: dir,
    timeoutMs: 2000,
    ...(over.leader === true ? { leaderPeer: LEADER } : {}),
    ...(over.keyword === false ? { keyword: false } : {}),
  };
  const client = createClient({ url: fake.url, workspace: WS, apiKey: "k", timeoutMs: 2000 });
  return {
    fake,
    dir,
    config,
    client,
    seed: (pair: string, rows: { id: string; content: string; created_at: string }[]): void => {
      const h = openIndex(dir, WS, SELF);
      expect(h).not.toBeNull();
      addRows(h as NonNullable<typeof h>, pair, rows);
      (h as NonNullable<typeof h>).close();
    },
    lines: (): Record<string, unknown>[] => {
      const file = join(dir, "log", `${WS}.log`);
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8")
        .split("\n")
        .filter((l: string) => l.trim() !== "")
        .map((l: string) => JSON.parse(l) as Record<string, unknown>);
    },
    cleanup: async () => {
      await fake.stop();
    },
  };
};

const snap = async (
  t: Awaited<ReturnType<typeof mk>>,
  query: string,
  wallMs = 3000,
  fuse = true,
) =>
  searchSnapshot(t.client, t.config, query, undefined, wallMs, true, fuse);

describe("K3 fusion in searchSnapshot", () => {
  test("F1 fused order by reciprocal rank: a both-list item rises above a keyword-only one, kw_hits counts both", async () => {
    const t = await mk();
    try {
      // Honcho returns only B (its content carries the query word); A lives
      // in the index alone.
      t.fake.addConclusion(WS, {
        content: "the alpha decision about the bridge",
        observer_id: SELF,
        observed_id: SELF,
        created_at: "2026-12-20T00:00:00.000Z",
      });
      const bId = (t.fake.state.conclusions.get(WS) as { id: string }[])[0].id;
      t.seed(`${SELF}>${SELF}`, [
        { id: "kw-only-a", content: "the beta note about the bridge", created_at: "2026-12-21T00:00:00.000Z" },
        { id: bId, content: "the alpha decision about the bridge", created_at: "2026-12-20T00:00:00.000Z" },
      ]);
      const r = await snap(t, "alpha beta");
      expect(r.kwHits).toBe(2);
      const ids = r.memories.map((m) => String(m.id));
      // B scores honcho rank 1 AND keyword rank 2; A scores keyword rank 1
      expect(ids[0]).toBe(bId);
      expect(ids[1]).toBe("kw-only-a");
      // the keyword-only item keeps its indexed content
      const a = r.memories.find((m) => String(m.id) === "kw-only-a");
      expect(String(a?.content)).toContain("beta note");
    } finally {
      await t.cleanup();
    }
  });

  test("F2 a keyword-only hit carries its pair's trust class; a ledger hit gets the ledger trust", async () => {
    const t = await mk({ leader: true });
    try {
      t.fake.addConclusion(WS, {
        content: "alpha on the self pair",
        observer_id: SELF,
        observed_id: SELF,
        created_at: "2026-12-20T00:00:00.000Z",
      });
      t.seed(`${SELF}>${SELF}`, [
        { id: "kw-self", content: "beta self note", created_at: "2026-12-21T00:00:00.000Z" },
      ]);
      t.seed(`${LEADER}>${LEDGER_PEER}`, [
        { id: "kw-ledger", content: "retire the old alpha thing", created_at: "2026-12-21T00:00:00.000Z" },
      ]);
      const r = await snap(t, "alpha beta");
      const selfItem = r.memories.find((m) => String(m.id) === "kw-self");
      const ledgerItem = r.memories.find((m) => String(m.id) === "kw-ledger");
      expect(selfItem).toBeDefined();
      expect(ledgerItem).toBeDefined();
      // the self pair is a plain conclusion pair; the ledger pair is not
      expect(String(selfItem?.trust)).not.toBe(String(ledgerItem?.trust));
    } finally {
      await t.cleanup();
    }
  });

  test("F3 missing, corrupt or locked index: today's output exactly, kw_hits zero", async () => {
    for (const shape of ["missing", "corrupt", "locked"] as const) {
      const t = await mk();
      try {
        t.fake.addConclusion(WS, {
          content: "alpha decision",
          observer_id: SELF,
          observed_id: SELF,
          created_at: "2026-12-20T00:00:00.000Z",
        });
        if (shape === "corrupt") {
          t.seed(`${SELF}>${SELF}`, [
            { id: "x", content: "beta", created_at: "2026-12-21T00:00:00.000Z" },
          ]);
          writeFileSync(join(t.dir, WS, "kwindex", `${SELF}.db`), "not a database");
        }
        if (shape === "locked") {
          t.seed(`${SELF}>${SELF}`, [
            { id: "x", content: "beta", created_at: "2026-12-21T00:00:00.000Z" },
          ]);
          writeFileSync(join(t.dir, WS, "kwindex", "lock"), "999999 2026-12-24T00:00:00.000Z\n");
        }
        const fused = await snap(t, "alpha", 3000, true);
        const plain = await snap(t, "alpha", 3000, false);
        expect(fused.kwHits).toBe(0);
        expect(fused.memories.map((m) => String(m.id))).toEqual(plain.memories.map((m) => String(m.id)));
        expect(fused.kwHits).toBe(0);
      } finally {
        await t.cleanup();
      }
    }
  });

  test("F4 HONCHO_KEYWORD off: today's output exactly even with a full index", async () => {
    const t = await mk({ keyword: false });
    try {
      t.fake.addConclusion(WS, {
        content: "alpha decision",
        observer_id: SELF,
        observed_id: SELF,
        created_at: "2026-12-20T00:00:00.000Z",
      });
      t.seed(`${SELF}>${SELF}`, [
        { id: "kw-only", content: "beta note", created_at: "2026-12-21T00:00:00.000Z" },
      ]);
      const fused = await snap(t, "alpha beta", 3000, true);
      const plain = await snap(t, "alpha beta", 3000, false);
      expect(fused.kwHits).toBe(0);
      expect(fused.memories.map((m) => String(m.id))).toEqual(plain.memories.map((m) => String(m.id)));
    } finally {
      await t.cleanup();
    }
  });

  test("F5 the wall hits but the keyword list still counts (pointer shape: 1 s wall, slow server)", async () => {
    const t = await mk();
    try {
      t.fake.addConclusion(WS, {
        content: "alpha decision",
        observer_id: SELF,
        observed_id: SELF,
        created_at: "2026-12-20T00:00:00.000Z",
      });
      t.seed(`${SELF}>${SELF}`, [
        { id: "kw-only", content: "beta note", created_at: "2026-12-21T00:00:00.000Z" },
      ]);
      t.fake.slowPattern("conclusions/query", 1500);
      const r = await snap(t, "alpha beta", 500);
      expect(r.wallHit).toBe(true);
      expect(r.kwHits).toBeGreaterThanOrEqual(1);
      expect(r.memories.some((m) => String(m.id) === "kw-only")).toBe(true);
      // the keyword list is not a content call: the counts stay about Honcho
      // (two pairs + the message search; the slow pair never answered)
      expect(r.total).toBe(3);
      expect(r.unfinished).toBe(2);
    } finally {
      await t.cleanup();
    }
  });

  test("F6 the search tool logs kw_hits as a count and never the question or content", async () => {
    const t = await mk();
    try {
      t.fake.addConclusion(WS, {
        content: "alpha decision",
        observer_id: SELF,
        observed_id: SELF,
        created_at: "2026-12-20T00:00:00.000Z",
      });
      t.seed(`${SELF}>${SELF}`, [
        { id: "kw-only", content: "beta secret note", created_at: "2026-12-21T00:00:00.000Z" },
      ]);
      const deps = { config: t.config, client: t.client, now: () => "2026-12-24T00:00:00.000Z" };
      const line = await handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "search", arguments: { query: "alpha beta" } },
        }),
        deps,
      );
      expect(line).not.toBeNull();
      const text = String((JSON.parse(line as string) as { result: { content: { text: string }[] } }).result.content[0].text);
      expect(text).toContain("beta secret note"); // the keyword-only hit IS shown
      const ls = t.lines();
      expect(ls.length).toBe(1);
      const l = ls[0] as { kw_hits?: number; n_items?: number };
      expect(l.kw_hits).toBe(1); // only the keyword-only item is in the keyword list
      expect(l.n_items).toBe(2);
      const raw = JSON.stringify(l);
      expect(raw).not.toContain("alpha beta"); // no question text
      expect(raw).not.toContain("beta secret note"); // no content
    } finally {
      await t.cleanup();
    }
  });

  test("F7 every Honcho call fails but the index has rows: the keyword-only hit still answers", async () => {
    const t = await mk();
    try {
      t.seed(`${SELF}>${SELF}`, [
        { id: "kw-only", content: "beta note", created_at: "2026-12-21T00:00:00.000Z" },
      ]);
      t.fake.mode("refuse");
      const r = await snap(t, "alpha beta");
      expect(r.unfinished).toBe(r.total);
      expect(r.memories.length).toBe(1);
      expect(String(r.memories[0].id)).toBe("kw-only");
      expect(r.kwHits).toBe(1);
    } finally {
      await t.cleanup();
    }
  });
});