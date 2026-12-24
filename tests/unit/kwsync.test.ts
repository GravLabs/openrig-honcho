// K2 (v0.6.8, ADR-0028 decision 2 + amendment 1 B/C): the bounded keyword
// index sync step - offline pins. Temp dirs only (makeTempDir), fake Honcho
// only, no server, no sleeps beyond the fake's own delays. syncStep is total
// by contract: it never throws; a failed page or a wall stop keeps what was
// added; the lock is taken BEFORE openIndex and a missing lock skips at once.
import { describe, expect, test } from "bun:test";
import { makeTempDir } from "../support/tempdir.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../plugin/src/env.ts";
import { createClient } from "../../plugin/src/honcho.ts";
import { normalizeMission, readRigMission, scopeFor } from "../../plugin/src/missions.ts";
import { LEDGER_PEER } from "../../plugin/src/ledger.ts";
import { openIndex, hasRows, cursorFor } from "../../plugin/src/kwindex.ts";
import { syncStep } from "../../plugin/src/kwsync.ts";
import { startFakeHoncho, type FakeHoncho } from "../support/fake-honcho.ts";

const WS = "ws";
const PEER = "build";
const LEADER = "arch";

const mk = async (leader: boolean = true) => {
  const fake: FakeHoncho = await startFakeHoncho();
  const dir = makeTempDir("kwsync-");
  const config: Config = {
    enabled: true,
    url: fake.url,
    workspace: WS,
    peer: PEER,
    observeOthers: false,
    ownerPeer: "owner",
    profileWorkspace: null,
    recordAutomation: true,
    apiKey: "k",
    stateDir: dir,
    timeoutMs: 2000,
    ...(leader ? { leaderPeer: LEADER } : {}),
    keyword: true,
  };
  const client = createClient({ url: fake.url, workspace: WS, apiKey: "k", timeoutMs: 2000 });
  return {
    fake,
    dir,
    config,
    client,
    cleanup: async () => {
      await fake.stop();
    },
  };
};

const seed = (fake: FakeHoncho, observer: string, observed: string, n: number, baseMin: number): void => {
  for (let i = 0; i < n; i++) {
    fake.addConclusion(WS, {
      content: `conclusion ${observer} ${observed} number ${i}`,
      observer_id: observer,
      observed_id: observed,
      created_at: new Date(Date.parse("2026-12-24T00:00:00.000Z") + (baseMin + i) * 60_000).toISOString(),
    });
  }
};

const scopeObserver = (dir: string): string =>
  `scope.${scopeFor(normalizeMission(readRigMission(dir, WS).mission))}`;

describe("K2 syncStep: streams, cursors, bounds", () => {
  test("S1 stream discovery stores the right pair from each row - self, scope and ledger, nothing guessed", async () => {
    const t = await mk();
    try {
      seed(t.fake, PEER, PEER, 1, 0);
      seed(t.fake, PEER, "arch", 1, 1);
      seed(t.fake, scopeObserver(t.dir), PEER, 1, 2);
      seed(t.fake, LEADER, LEDGER_PEER, 1, 3);
      const r = await syncStep(t.client, t.config, { maxPages: 10, wallMs: 5000 });
      expect(r.added).toBe(4);
      expect(r.done).toBe(true);
      const h = openIndex(t.dir, WS, PEER);
      expect(h).not.toBeNull();
      expect(hasRows(h!, `${PEER}>${PEER}`)).toBe(true);
      expect(hasRows(h!, `${PEER}>arch`)).toBe(true);
      expect(hasRows(h!, `${scopeObserver(t.dir)}>${PEER}`)).toBe(true);
      expect(hasRows(h!, `${LEADER}>${LEDGER_PEER}`)).toBe(true);
      // the stream cursors exist, keyed by stream
      expect(cursorFor(h!, PEER)).not.toBeNull();
      expect(cursorFor(h!, scopeObserver(t.dir))).not.toBeNull();
      expect(cursorFor(h!, `${LEADER}>${LEDGER_PEER}`)).not.toBeNull();
      h!.close();
    } finally {
      await t.cleanup();
    }
  });

  test("S2 resume from the cursor across calls: only the new rows are added", async () => {
    const t = await mk(false);
    try {
      seed(t.fake, PEER, PEER, 3, 0);
      const r1 = await syncStep(t.client, t.config, { maxPages: 10, wallMs: 5000 });
      expect(r1.added).toBe(3);
      seed(t.fake, PEER, PEER, 2, 10);
      const r2 = await syncStep(t.client, t.config, { maxPages: 10, wallMs: 5000 });
      expect(r2.added).toBe(2); // the gte filter skips what the cursor already covers
      const h = openIndex(t.dir, WS, PEER);
      expect(cursorFor(h!, PEER)!.created_at).toBe(
        new Date(Date.parse("2026-12-24T00:00:00.000Z") + 11 * 60_000).toISOString(),
      );
      h!.close();
    } finally {
      await t.cleanup();
    }
  });

  test("S3 the page cap is honoured: maxPages 2 of 250 rows adds 200 and reports not done", async () => {
    const t = await mk(false);
    try {
      seed(t.fake, PEER, PEER, 250, 0);
      const r = await syncStep(t.client, t.config, { maxPages: 2, wallMs: 20_000 });
      expect(r.added).toBe(200);
      expect(r.pages).toBe(2);
      expect(r.done).toBe(false);
    } finally {
      await t.cleanup();
    }
  });

  test("S4 the wall is honoured: a slow first page keeps what it added and stops", async () => {
    const t = await mk(false);
    try {
      seed(t.fake, PEER, PEER, 150, 0);
      t.fake.slowPattern("conclusions/list", 250);
      const r = await syncStep(t.client, t.config, { maxPages: 10, wallMs: 100 });
      expect(r.added).toBe(100); // the first page landed before the wall check
      expect(r.done).toBe(false);
    } finally {
      await t.cleanup();
    }
  });

  test("S5 a held lock skips at once - no wait, no index work", async () => {
    const t = await mk(false);
    try {
      const dir = join(t.dir, WS, "kwindex");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "lock"), "999999 2026-12-24T00:00:00.000Z\n");
      seed(t.fake, PEER, PEER, 3, 0);
      const t0 = Date.now();
      const r = await syncStep(t.client, t.config, { maxPages: 10, wallMs: 5000 });
      expect(Date.now() - t0).toBeLessThan(500); // at once, not the 2 s withLock wait
      expect(r.skipped).toBe("locked");
      expect(r.added).toBe(0);
    } finally {
      await t.cleanup();
    }
  });

  test("S6 a failed page keeps the rows the earlier page added", async () => {
    const t = await mk(false);
    try {
      seed(t.fake, PEER, PEER, 150, 0);
      t.fake.scriptPattern("conclusions/list", [200, 500]);
      const r = await syncStep(t.client, t.config, { maxPages: 10, wallMs: 20_000 });
      expect(r.added).toBe(100);
      expect(r.done).toBe(false);
      const h = openIndex(t.dir, WS, PEER);
      expect(hasRows(h!, `${PEER}>${PEER}`)).toBe(true);
      h!.close();
    } finally {
      await t.cleanup();
    }
  });

  test("S7 a dead server never throws: the step reports not done and adds nothing", async () => {
    const t = await mk(false);
    try {
      const dead: Config = { ...t.config, url: "http://127.0.0.1:9/v3" };
      const deadClient = createClient({ url: dead.url, workspace: WS, apiKey: "k", timeoutMs: 200 });
      const r = await syncStep(deadClient, dead, { maxPages: 10, wallMs: 2000 });
      expect(r.added).toBe(0);
      expect(r.done).toBe(false);
      expect(r.skipped).toBeUndefined();
    } finally {
      await t.cleanup();
    }
  });
});