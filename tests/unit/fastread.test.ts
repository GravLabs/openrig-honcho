// F2 (v0.7, ADR-0031 d3 + d5): the read path. Fast-tier hits fuse into the
// Messages section of searchSnapshot (search, pointer, ask), into recall's
// sender list, and the outage line rides search and ask. Temp dirs only,
// fake client only, no network.
import { describe, expect, test } from "bun:test";
import { makeTempDir } from "../support/tempdir.ts";
import { chmodSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../plugin/src/env.ts";
import type { HonchoClient, SearchMessage } from "../../plugin/src/honcho.ts";
import { searchSnapshot, callSearch } from "../../plugin/src/mcp.ts";
import { openFast, openFastRO, addMessages, query as queryFast, fastRecallItems, type FastRow } from "../../plugin/src/fastindex.ts";

const WS = "ws";
const SELF = "build";

const row = (over: Partial<FastRow> = {}): FastRow => ({
  client_id: "c-1",
  seat: "dev-review",
  sender: "dev-review",
  session: "dev-review--general--1",
  mission: "general",
  kind: "prompt",
  created_at: "2026-12-25T03:00:00.000Z",
  text: "the proxy swap landed and the gate is green",
  ...over,
});

const emptyClient = (): HonchoClient =>
  ({
    queryConclusions: async () => ({ ok: true, data: [] }),
    searchMessages: async () => ({ ok: true, data: [] as SearchMessage[] }),
  }) as unknown as HonchoClient;

const deadClient = (): HonchoClient =>
  ({
    queryConclusions: async () => {
      throw new Error("econnrefused");
    },
    searchMessages: async () => {
      throw new Error("econnrefused");
    },
  }) as unknown as HonchoClient;

const mk = (dir: string, client: HonchoClient): { config: Config; client: HonchoClient } => ({
  config: {
    enabled: true,
    url: "http://x/v3",
    workspace: WS,
    peer: SELF,
    observeOthers: false,
    ownerPeer: "owner",
    profileWorkspace: null,
    recordAutomation: true,
    apiKey: "k",
    stateDir: dir,
    timeoutMs: 500,
    fastTier: true,
  },
  client,
});

const seed = (dir: string, rows: FastRow[]): void => {
  const h = openFast(dir, WS)!;
  addMessages(h, rows);
  h.close();
};

describe("F2 read path", () => {
  test("search shows a fresh fast-tier message with no Honcho hit", async () => {
    const dir = makeTempDir("fastread-");
    seed(dir, [row()]);
    const { config, client } = mk(dir, emptyClient());
    const snap = await searchSnapshot(client, config, "proxy swap gate", undefined, 500, false, true);
    expect(snap.messages.length).toBe(1);
    expect(snap.messages[0].trust).toBe("message");
    expect(snap.fastHits).toBe(1);
    expect(snap.localOnly).toBe(false);
  });

  test("a message in both Honcho and the fast tier is shown once", async () => {
    const dir = makeTempDir("fastread-");
    seed(dir, [row()]);
    const both: HonchoClient = {
      queryConclusions: async () => ({ ok: true, data: [] }),
      searchMessages: async () => ({
        ok: true,
        data: [
          {
            id: "h-1",
            content: "the proxy swap landed and the gate is green",
            peer_id: "dev-review",
            session_id: "dev-review--general--1",
          },
        ],
      }),
    } as unknown as HonchoClient;
    const { config, client } = mk(dir, both);
    const snap = await searchSnapshot(client, config, "proxy swap gate", undefined, 500, false, true);
    expect(snap.messages.length).toBe(1);
    expect(snap.messages[0].id).toBe("h-1");
    expect(snap.fastHits).toBe(0);
  });

  test("recall excludes the seat's own fast hits (real query, seeded seat)", async () => {
    const dir = makeTempDir("fastread-");
    const h = openFast(dir, WS)!;
    addMessages(h, [row({ client_id: "a", seat: "dev-review" }), row({ client_id: "b", seat: SELF, text: "mine not theirs" })]);
    h.close();
    const ro = openFastRO(dir, WS)!;
    const hits = queryFast(ro, "proxy swap gate mine theirs", 20);
    ro.close();
    expect(hits.length).toBe(2);
    expect(hits.every((x) => x.seat !== "")).toBe(true);
    expect(fastRecallItems(hits, SELF).map((x) => x.id)).toEqual(["a"]);
  });

  test("fast hits never supply In force (memories stay empty)", async () => {
    const dir = makeTempDir("fastread-");
    seed(dir, [row()]);
    const { config, client } = mk(dir, emptyClient());
    const snap = await searchSnapshot(client, config, "proxy swap gate", undefined, 500, false, true);
    expect(snap.memories.length).toBe(0);
  });

  test("outage: localOnly true and search says so in one line", async () => {
    const dir = makeTempDir("fastread-");
    seed(dir, [row()]);
    const { config, client } = mk(dir, deadClient());
    const snap = await searchSnapshot(client, config, "proxy swap gate", undefined, 500, false, true);
    expect(snap.localOnly).toBe(true);
    expect(snap.messages.length).toBe(1);
    const out = await callSearch({ config, client }, { query: "proxy swap gate" });
    const text = JSON.stringify(out.res);
    expect(text).toContain("server unreachable: local results only");
  });

  test("outage with no fast file keeps the old failure path", async () => {
    const dir = makeTempDir("fastread-");
    const { config, client } = mk(dir, deadClient());
    const snap = await searchSnapshot(client, config, "proxy swap gate", undefined, 500, false, true);
    expect(snap.localOnly).toBe(true);
    expect(snap.messages.length).toBe(0);
    const out = await callSearch({ config, client }, { query: "proxy swap gate" });
    expect(out.res.isError).toBe(true);
  });

  test("G1a: an EACCES open returns null and leaves the live file alone", () => {
    const dir = makeTempDir("fastread-");
    seed(dir, [row()]);
    const db = join(dir, WS, "fast", "messages.db");
    chmodSync(db, 0o000);
    const h = openFast(dir, WS);
    expect(h).toBeNull();
    expect(existsSync(db)).toBe(true);
    expect(existsSync(join(dir, WS, "fast", "messages.db.corrupt-"))).toBe(false);
    chmodSync(db, 0o600);
  });

  test("G1d: busy through all retries returns null, never renames the live file", async () => {
    const dir = makeTempDir("fastread-");
    // fresh file: the schema creation itself is what the blocker holds up
    const { Database } = await import("bun:sqlite");
    mkdirSync(join(dir, WS, "fast"), { recursive: true });
    const blocker = new Database(join(dir, WS, "fast", "messages.db"));
    blocker.exec("BEGIN EXCLUSIVE;");
    const h = openFast(dir, WS);
    expect(h).toBeNull();
    expect(existsSync(join(dir, WS, "fast", "messages.db"))).toBe(true);
    expect(readdirSync(join(dir, WS, "fast")).filter((f) => f.startsWith("messages.db.corrupt-")).length).toBe(0);
    blocker.exec("ROLLBACK;");
    blocker.close();
  });
});