// K5 (v0.6.8, ADR-0028 amendment 1 C): the index lifecycle - weekly
// reconcile in bounded steps, dead-scope drop, corruption rename and rebuild,
// and the read-only path never renaming. Offline only: temp state dirs,
// fake server, no network.
import { describe, expect, test } from "bun:test";
import { makeTempDir } from "../support/tempdir.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../plugin/src/env.ts";
import { createClient } from "../../plugin/src/honcho.ts";
import { addRows, getMeta, openIndex, openIndexRO, setMeta } from "../../plugin/src/kwindex.ts";
import { dropDeadScopes, reconcileStep, syncStep } from "../../plugin/src/kwsync.ts";
import { startFakeHoncho, type FakeHoncho } from "../support/fake-honcho.ts";

const WS = "ws";
const SELF = "build";
const T = (d: number): string => new Date(Date.UTC(2026, 11, 20, 0, 0, 0) + d * 86_400_000).toISOString();

const mk = async (leader = false) => {
  const fake: FakeHoncho = await startFakeHoncho();
  const dir = makeTempDir("kwl-");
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
    ...(leader ? { leaderPeer: "arch" } : {}),
  };
  const client = createClient({ url: fake.url, workspace: WS, apiKey: "k", timeoutMs: 2000 });
  return {
    fake,
    dir,
    config,
    client,
    seed: (pair: string, rows: { id: string; created_at: string }[]): void => {
      const h = openIndex(dir, WS, SELF);
      expect(h).not.toBeNull();
      addRows(h as NonNullable<typeof h>, pair, rows.map((r) => ({ ...r, content: `content ${r.id}` })));
      (h as NonNullable<typeof h>).close();
    },
    rows: (pair: string): string[] => {
      const h = openIndexRO(dir, WS, SELF);
      if (h === null) return [];
      const out = (h.db.query("SELECT id FROM c WHERE pair = ? ORDER BY id").all(pair) as { id: string }[]).map(
        (r) => r.id,
      );
      h.close();
      return out;
    },
    cleanup: async () => {
      await fake.stop();
    },
  };
};

describe("K5 index lifecycle", () => {
  test("L1 a server-gone conclusion inside the paged range is deleted", async () => {
    const t = await mk();
    try {
      t.fake.addConclusion(WS, { content: "a", observer_id: SELF, observed_id: SELF, created_at: T(0) });
      t.fake.addConclusion(WS, { content: "b", observer_id: SELF, observed_id: SELF, created_at: T(1) });
      // the fake mints concl-1 / concl-2 for the two server rows
      t.seed(`${SELF}>${SELF}`, [
        { id: "concl-1", created_at: T(0) },
        { id: "concl-2", created_at: T(1) },
        { id: "c", created_at: T(0.5) }, // server-gone, inside the page's range
      ]);
      const r = await reconcileStep(t.client, t.config, { maxPages: 10, wallMs: 5000 });
      expect(r.done).toBe(true);
      expect(r.reconciled).toBe(1);
      expect(t.rows(`${SELF}>${SELF}`).sort()).toEqual(["concl-1", "concl-2"]);
      expect(getMeta(openIndex(t.dir, WS, SELF)!, "last_reconcile")).not.toBeNull();
    } finally {
      await t.cleanup();
    }
  });

  test("L2 a failed page deletes nothing and resumes next run", async () => {
    const t = await mk();
    try {
      t.fake.addConclusion(WS, { content: "a", observer_id: SELF, observed_id: SELF, created_at: T(0) });
      t.seed(`${SELF}>${SELF}`, [
        { id: "concl-1", created_at: T(0) },
        { id: "c", created_at: T(0.5) },
      ]);
      t.fake.scriptPattern("conclusions/list", [500]);
      const r = await reconcileStep(t.client, t.config, { maxPages: 10, wallMs: 5000 });
      expect(r.done).toBe(false);
      expect(r.reconciled).toBe(0);
      expect(t.rows(`${SELF}>${SELF}`).sort()).toEqual(["c", "concl-1"]); // nothing deleted
      expect(getMeta(openIndex(t.dir, WS, SELF)!, "last_reconcile")).toBeNull();
    } finally {
      await t.cleanup();
    }
  });

  test("L3 reconcile resumes across runs and runs at most weekly", async () => {
    const t = await mk();
    try {
      for (let i = 0; i < 250; i++) {
        t.fake.addConclusion(WS, {
          content: `c${i}`,
          observer_id: SELF,
          observed_id: SELF,
          created_at: T(i),
        });
      }
      const serverIds = (t.fake.state.conclusions.get(WS) as { id: string }[]).map((c) => c.id);
      t.seed(
        `${SELF}>${SELF}`,
        serverIds.map((id, i) => ({ id, created_at: T(i) })),
      );
      const r1 = await reconcileStep(t.client, t.config, { maxPages: 1, wallMs: 5000 });
      expect(r1.done).toBe(false);
      expect(r1.pages).toBe(1);
      const h1 = openIndex(t.dir, WS, SELF)!;
      expect(getMeta(h1, `passpage:${SELF}`)).not.toBeNull(); // the pass resumes from here
      expect(getMeta(h1, "last_reconcile")).toBeNull();
      h1.close();
      const r2 = await reconcileStep(t.client, t.config, { maxPages: 10, wallMs: 5000 });
      expect(r2.done).toBe(true);
      const h2 = openIndex(t.dir, WS, SELF)!;
      expect(getMeta(h2, "last_reconcile")).not.toBeNull();
      h2.close();
      const r3 = await reconcileStep(t.client, t.config, { maxPages: 10, wallMs: 5000 });
      expect(r3.skipped).toBe("weekly");
      expect(r3.reconciled).toBe(0);
    } finally {
      await t.cleanup();
    }
  });

  test("L4 an unused scope older than 30 days is dropped, a used one kept", async () => {
    const t = await mk();
    try {
      t.seed("scope.old>build", [{ id: "o1", created_at: T(0) }]);
      t.seed("scope.new>build", [{ id: "n1", created_at: T(0) }]);
      const h = openIndex(t.dir, WS, SELF)!;
      setMeta(h, "last_used:scope.old", T(-31));
      setMeta(h, "last_used:scope.new", T(0));
      h.close();
      const r = dropDeadScopes(t.config);
      expect(r.dropped).toBe(1);
      expect(t.rows("scope.old>build")).toEqual([]);
      expect(t.rows("scope.new>build")).toEqual(["n1"]);
    } finally {
      await t.cleanup();
    }
  });

  test("L5 a corrupt file is renamed aside once and rebuilt; older copies removed", async () => {
    const t = await mk();
    try {
      const dbPath = join(t.dir, WS, "kwindex", `${SELF}.db`);
      mkdirSync(join(t.dir, WS, "kwindex"), { recursive: true });
      writeFileSync(dbPath, "not a database");
      const h1 = openIndex(t.dir, WS, SELF);
      expect(h1).not.toBeNull();
      expect(h1!.rebuilt).toBe(true);
      h1!.close();
      expect(existsSync(dbPath)).toBe(true);
      const copies1 = readdirSync(join(t.dir, WS, "kwindex")).filter((f: string) => f.includes(".corrupt-"));
      expect(copies1.length).toBe(1);
      // a second corruption replaces the copy, keeping only the newest;
      // the WAL sidecars are part of the db, so corrupt the whole trio
      writeFileSync(dbPath, "also not a database");
      rmSync(dbPath + "-wal", { force: true });
      rmSync(dbPath + "-shm", { force: true });
      const h2 = openIndex(t.dir, WS, SELF);
      expect(h2).not.toBeNull();
      expect(h2!.rebuilt).toBe(true);
      h2!.close();
      const copies2 = readdirSync(join(t.dir, WS, "kwindex")).filter((f: string) => f.includes(".corrupt-"));
      expect(copies2.length).toBe(1);
      // the fresh index is usable: a sync step runs on it
      t.fake.addConclusion(WS, { content: "x", observer_id: SELF, observed_id: SELF, created_at: T(0) });
      const sr = await syncStep(t.client, t.config, { maxPages: 10, wallMs: 5000 });
      expect(sr.added).toBe(1);
    } finally {
      await t.cleanup();
    }
  });

  test("L7 a tie at a page boundary is never deleted (architect fix 1)", async () => {
    const t = await mk();
    try {
      // 100 rows fill page 1; the two tied rows open page 2 alone
      for (let i = 0; i < 100; i++) {
        t.fake.addConclusion(WS, { content: `c${i}`, observer_id: SELF, observed_id: SELF, created_at: T(0) });
      }
      t.fake.addConclusion(WS, { content: "tie-a", observer_id: SELF, observed_id: SELF, created_at: T(1) });
      t.fake.addConclusion(WS, { content: "tie-b", observer_id: SELF, observed_id: SELF, created_at: T(1) });
      const serverIds = (t.fake.state.conclusions.get(WS) as { id: string }[]).map((c) => c.id);
      t.seed(
        `${SELF}>${SELF}`,
        [
          ...serverIds.slice(0, 100).map((id) => ({ id, created_at: T(0) })),
          { id: serverIds[100], created_at: T(1) },
          { id: serverIds[101], created_at: T(1) },
        ],
      );
      const r = await reconcileStep(t.client, t.config, { maxPages: 10, wallMs: 8000 });
      expect(r.done).toBe(true);
      expect(r.reconciled).toBe(0); // nothing is server-gone, and no tie dies
      const rows = t.rows(`${SELF}>${SELF}`);
      expect(rows).toContain(serverIds[100]);
      expect(rows).toContain(serverIds[101]);
    } finally {
      await t.cleanup();
    }
  });

  test("L8 a dropped scope that returns is fully re-indexed (architect fix 2)", async () => {
    const t = await mk();
    try {
      t.seed("scope.old>build", [{ id: "o1", created_at: T(0) }]);
      const h = openIndex(t.dir, WS, SELF)!;
      setMeta(h, "last_used:scope.old", T(-31));
      h.close();
      expect(dropDeadScopes(t.config).dropped).toBe(1);
      // the scope comes back: the same conclusion re-adds (ids were cleaned)
      const h2 = openIndex(t.dir, WS, SELF)!;
      const added = addRows(h2, "scope.old>build", [{ id: "o1", created_at: T(0), content: "content o1" }]);
      h2.close();
      expect(added).toBe(1);
      expect(t.rows("scope.old>build")).toEqual(["o1"]);
    } finally {
      await t.cleanup();
    }
  });

  test("L6 the read-only path never renames", async () => {
    const t = await mk();
    try {
      const dbPath = join(t.dir, WS, "kwindex", `${SELF}.db`);
      mkdirSync(join(t.dir, WS, "kwindex"), { recursive: true });
      writeFileSync(dbPath, "not a database");
      const h = openIndexRO(t.dir, WS, SELF);
      expect(h).toBeNull();
      expect(readFileSync(dbPath, "utf8")).toBe("not a database"); // untouched
      expect(readdirSync(join(t.dir, WS, "kwindex")).filter((f: string) => f.includes(".corrupt-")).length).toBe(0);
    } finally {
      await t.cleanup();
    }
  });
});