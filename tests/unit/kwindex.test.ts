// K1 (v0.6.8, ADR-0028 decision 1): the local keyword index MODULE - offline
// unit pins. Temp dirs only (makeTempDir), no server, no network, no sleeps.
// The module is total by contract: openIndex returns null on any error and
// query returns [] on any error; nothing throws.
import { describe, expect, test } from "bun:test";
import { makeTempDir } from "../support/tempdir.ts";
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openIndex, addRows, cursorFor, hasRows, query } from "../../plugin/src/kwindex.ts";

const PEER = "build";
const WS = "ws";
const PAIR = `${PEER}@${WS}`;

const open = () => {
  const base = makeTempDir("kwindex-");
  const h = openIndex(base, WS, PEER);
  return { base, h };
};

describe("K1 kwindex: openIndex modes and failure", () => {
  test("creates <stateDir>/<workspace>/kwindex at 0700 and <peer>.db at 0600", () => {
    const { base, h } = open();
    expect(h).not.toBeNull();
    const dir = join(base, WS, "kwindex");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const db = join(dir, `${PEER}.db`);
    expect(statSync(db).mode & 0o777).toBe(0o600);
    h?.close();
  });

  test("tightens an existing 0755 dir and 0644 db file", () => {
    const base = makeTempDir("kwindex-");
    const dir = join(base, WS, "kwindex");
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    const db = join(dir, `${PEER}.db`);
    writeFileSync(db, "");
    chmodSync(db, 0o644);
    const h = openIndex(base, WS, PEER);
    expect(h).not.toBeNull();
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(db).mode & 0o777).toBe(0o600);
    h?.close();
  });

  test("corrupt db file -> renamed aside and rebuilt, never throws (K5)", () => {
    const base = makeTempDir("kwindex-");
    const dir = join(base, WS, "kwindex");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${PEER}.db`), "this is not a sqlite database, at all");
    const h = openIndex(base, WS, PEER);
    expect(h).not.toBeNull();
    expect(h!.rebuilt).toBe(true);
    h!.close();
    // the unreadable file was renamed aside and a fresh index exists
    expect(existsSync(join(dir, `${PEER}.db`))).toBe(true);
    const copies = readdirSync(dir).filter((f: string) => f.startsWith(`${PEER}.db.corrupt-`));
    expect(copies.length).toBe(1);
  });

  test("stateDir that is a file, not a dir -> null, never throws", () => {
    const base = makeTempDir("kwindex-");
    writeFileSync(join(base, "blocker"), "x");
    expect(openIndex(join(base, "blocker"), WS, PEER)).toBeNull();
  });
});

describe("K1 kwindex: addRows, cursor, hasRows", () => {
  test("addRows is idempotent: the same rows twice adds 0 the second time", () => {
    const { h } = open();
    const rows = [
      { id: "a", created_at: "2026-12-24T10:00:00.000Z", content: "alpha record" },
      { id: "b", created_at: "2026-12-24T09:00:00.000Z", content: "beta record" },
    ];
    expect(addRows(h!, PAIR, rows)).toBe(2);
    expect(addRows(h!, PAIR, rows)).toBe(0);
    expect(hasRows(h!, PAIR)).toBe(true);
    h!.close();
  });

  test("cursor advances to the max created_at and keeps the ids at that time", () => {
    const { h } = open();
    expect(cursorFor(h!, PAIR)).toBeNull();
    addRows(h!, PAIR, [
      { id: "a", created_at: "2026-12-24T12:00:00.000Z", content: "x" },
      { id: "b", created_at: "2026-12-24T12:00:00.000Z", content: "y" }, // tied timestamp
      { id: "c", created_at: "2026-12-24T11:00:00.000Z", content: "z" },
    ]);
    const cur = cursorFor(h!, PAIR);
    expect(cur).not.toBeNull();
    expect(cur!.created_at).toBe("2026-12-24T12:00:00.000Z");
    expect([...cur!.ids_at].sort()).toEqual(["a", "b"]); // the ids at exactly that time
    addRows(h!, PAIR, [{ id: "d", created_at: "2026-12-24T13:00:00.000Z", content: "w" }]);
    const cur2 = cursorFor(h!, PAIR);
    expect(cur2!.created_at).toBe("2026-12-24T13:00:00.000Z");
    expect(cur2!.ids_at).toEqual(["d"]);
    h!.close();
  });

  test("hasRows is per pair", () => {
    const { h } = open();
    addRows(h!, PAIR, [{ id: "a", created_at: "2026-12-24T10:00:00.000Z", content: "x" }]);
    expect(hasRows(h!, PAIR)).toBe(true);
    expect(hasRows(h!, "arch@ws")).toBe(false);
    h!.close();
  });
});

describe("K1 kwindex: query", () => {
  const seed = (h: NonNullable<ReturnType<typeof openIndex>>): void => {
    addRows(h, PAIR, [
      { id: "q1", created_at: "2026-12-24T10:00:00.000Z", content: "we chose sqlite for local storage" },
      { id: "q2", created_at: "2026-12-24T11:00:00.000Z", content: "the fixes to the migration script landed" },
      { id: "q3", created_at: "2026-12-24T12:00:00.000Z", content: "a plain note about lunch" },
    ]);
    addRows(h, "arch@ws", [
      { id: "q9", created_at: "2026-12-24T10:30:00.000Z", content: "sqlite lives here too" },
    ]);
  };

  test("finds by a word and returns id, content, created_at", () => {
    const { h } = open();
    seed(h!);
    const r = query(h!, PAIR, "sqlite");
    expect(r.length).toBe(1);
    expect(r[0].id).toBe("q1");
    expect(r[0].content).toContain("sqlite");
    expect(r[0].created_at).toBe("2026-12-24T10:00:00.000Z");
    h!.close();
  });

  test("respects pair: the other pair's row never rides", () => {
    const { h } = open();
    seed(h!);
    expect(query(h!, PAIR, "sqlite").map((x) => x.id)).toEqual(["q1"]);
    expect(query(h!, "arch@ws", "sqlite").map((x) => x.id)).toEqual(["q9"]);
    h!.close();
  });

  test("porter stem: querying 'fixed' finds the row that says 'fixes'", () => {
    const { h } = open();
    seed(h!);
    expect(query(h!, PAIR, "fixed").map((x) => x.id)).toContain("q2");
    h!.close();
  });

  test("OR across content words: 'migration lunch' finds both rows", () => {
    const { h } = open();
    seed(h!);
    expect(query(h!, PAIR, "migration lunch").map((x) => x.id).sort()).toEqual(["q2", "q3"]);
    h!.close();
  });

  test("quotes and punctuation in the question do not throw and still find", () => {
    const { h } = open();
    seed(h!);
    const q = 'what?? "sqlite" -- the (best) one!';
    expect(() => query(h!, PAIR, q)).not.toThrow();
    expect(query(h!, PAIR, q).map((x) => x.id)).toContain("q1");
    h!.close();
  });

  test("empty, stopword-only and punctuation-only questions return []", () => {
    const { h } = open();
    seed(h!);
    expect(query(h!, PAIR, "")).toEqual([]);
    expect(query(h!, PAIR, "the and of it for")).toEqual([]);
    expect(query(h!, PAIR, "??? !!! ---")).toEqual([]);
    h!.close();
  });

  test("limit is respected; the default caps at 20", () => {
    const { h } = open();
    const rows = Array.from({ length: 30 }, (_, i) => ({
      id: `r${i}`,
      created_at: `2026-12-24T${String(i).padStart(2, "0")}:00:00.000Z`,
      content: `repeated keyword row ${i}`,
    }));
    addRows(h!, PAIR, rows);
    expect(query(h!, PAIR, "keyword", 5).length).toBe(5);
    expect(query(h!, PAIR, "keyword").length).toBe(20);
    h!.close();
  });

  test("an empty index returns [] and never throws", () => {
    const { h } = open();
    expect(query(h!, PAIR, "anything")).toEqual([]);
    expect(hasRows(h!, PAIR)).toBe(false);
    h!.close();
  });
});
// K2 fixes from R41 (the row's item 3): the cursor never moves backwards,
// dot-segment names are rejected before any path is built, and the query
// limit is clamped to 1..50.
describe("K1 fixes from R41 (K2 item 3)", () => {
  test("the cursor never moves backwards: out-of-order batches keep the max", () => {
    const { h } = open();
    addRows(h!, PAIR, [{ id: "late", created_at: "2026-12-24T17:00:00.000Z", content: "x" }]);
    expect(cursorFor(h!, PAIR)!.created_at).toBe("2026-12-24T17:00:00.000Z");
    addRows(h!, PAIR, [{ id: "early", created_at: "2026-12-24T09:00:00.000Z", content: "y" }]);
    const cur = cursorFor(h!, PAIR)!;
    expect(cur.created_at).toBe("2026-12-24T17:00:00.000Z"); // never regresses
    expect([...cur.ids_at].sort()).toEqual(["late"]); // ids at exactly that time
    addRows(h!, PAIR, [{ id: "newest", created_at: "2026-12-24T18:00:00.000Z", content: "z" }]);
    expect(cursorFor(h!, PAIR)!.created_at).toBe("2026-12-24T18:00:00.000Z");
    h!.close();
  });

  test("a workspace or peer containing a dot segment is rejected before any path is built", () => {
    const base = makeTempDir("kwindex-");
    expect(openIndex(base, "..", PEER)).toBeNull();
    expect(openIndex(base, "a..b", PEER)).toBeNull();
    expect(openIndex(base, WS, "..")).toBeNull();
    expect(openIndex(base, WS, "a/b")).toBeNull();
    expect(openIndex(base, "", PEER)).toBeNull();
    // and nothing was written outside the tree (existsSync: a rejected name
    // creates nothing, so statSync would throw instead of answering false)
    expect(existsSync(join(base, WS))).toBe(false);
  });

  test("the query limit is clamped to 1..50", () => {
    const { h } = open();
    const rows = Array.from({ length: 60 }, (_, i) => ({
      id: `c${i}`,
      created_at: `2026-12-24T${String(i).padStart(2, "0")}:00:00.000Z`,
      content: `clamped keyword row ${i}`,
    }));
    addRows(h!, PAIR, rows);
    expect(query(h!, PAIR, "clamped", 0).length).toBe(1); // below 1 -> 1
    expect(query(h!, PAIR, "clamped", -5).length).toBe(1); // negative -> 1
    expect(query(h!, PAIR, "clamped", 999).length).toBe(50); // above 50 -> 50
    expect(query(h!, PAIR, "clamped", 10).length).toBe(10); // inside the clamp untouched
    h!.close();
  });
});
