// F1 (v0.7, ADR-0031 decision 1): the rig-wide fast-tier message index
// MODULE - one SQLite FTS5 file per rig workspace, shared by all seats,
// written by the hooks that already send messages. bun:sqlite, no new
// dependency. Every public function is TOTAL like kwindex.ts: openFast
// returns null on any error and query returns [] on any error; nothing
// throws. Honcho stays the record: a missed row costs freshness, never
// correctness (ADR-0031 decision 2).
//
// Layout: <stateDir>/<workspace>/fast/messages.db - the directory at 0700,
// the file at 0600, modes fixed even when they exist wider. ONE file per
// workspace, never per seat.
// Pragmas: WAL, synchronous=NORMAL (P1: FULL costs 17 ms p50 on the pilots'
// disk), busy_timeout 50 ms.
// Schema: messages(client_id TEXT PRIMARY KEY, seat, sender, session,
// mission, kind, created_at, text) plus an FTS5 table over text; inserts are
// INSERT OR IGNORE, one transaction.

import { Database } from "bun:sqlite";
import { openDbWithRetry } from "./sqliteopen.ts";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/** One fast-tier row, as the hooks write it. */
export interface FastRow {
  client_id: string;
  seat: string;
  sender: string;
  session: string;
  mission: string;
  kind: string;
  created_at: string;
  text: string;
}

/** One query hit, in bm25 order, with a snippet. */
export interface FastHit {
  client_id: string;
  seat: string;
  sender: string;
  session: string;
  mission: string;
  created_at: string;
  snippet: string;
  /** the full stored text, for content-equality dedupe against Honcho */
  text: string;
}

/** The open fast-tier handle. close() is safe to call twice, never throws. */
export interface FastHandle {
  db: Database;
  dir: string;
  path: string;
  /** true when this open found the file unreadable, renamed it aside and
   * created a fresh index. */
  rebuilt: boolean;
  close(): void;
}

/** S1 F-SEC1-2: true when the path is a symlink. */
function isSymlinked(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** S1 F-SEC1-1: the WAL and -shm siblings of a db are 0600 like the db. */
function chmodSidecars(path: string): void {
  for (const suf of ["-wal", "-shm"]) {
    try {
      if (existsSync(path + suf)) chmodSync(path + suf, 0o600);
    } catch {
      // never throws
    }
  }
}

/**
 * Open (creating if needed) the workspace's fast-tier file, read-write.
 * Returns null on ANY error - an unwritable stateDir, a corrupt db file, a
 * workspace that cannot name a path - and never throws.
 */
export function openFast(stateDir: string, workspace: string): FastHandle | null {
  return open(stateDir, workspace, false);
}

/** Open read-only; null when the file does not exist or cannot be opened. */
export function openFastRO(stateDir: string, workspace: string): FastHandle | null {
  return open(stateDir, workspace, true);
}

/** Why a read-only open produced no handle: ok, busy (a writer holds it),
 * missing (no file), or unreadable (any other error). F3b N-R55b-5: a busy
 * read is not an unreadable file. */
export function fastROState(
  stateDir: string,
  workspace: string,
): { handle: FastHandle | null; why: "ok" | "busy" | "missing" | "unreadable" } {
  const why = openWhy(stateDir, workspace);
  return { handle: why === "ok" ? openFastRO(stateDir, workspace) : null, why };
}

function openWhy(stateDir: string, workspace: string): "ok" | "busy" | "missing" | "unreadable" {
  try {
    if (stateDir === "" || workspace === "") return "missing";
    if (workspace.includes("/") || workspace.includes("..")) return "missing";
    const path = join(stateDir, workspace, "fast", "messages.db");
    if (!existsSync(path)) return "missing";
    const db = new Database(path, { readonly: true });
    db.query("SELECT count(*) AS n FROM messages").get();
    db.close();
    return "ok";
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return /locked|busy/i.test(msg) ? "busy" : "unreadable";
  }
}

function open(stateDir: string, workspace: string, ro: boolean): FastHandle | null {
  try {
    if (stateDir === "" || workspace === "") return null;
    // same guard as kwindex: no slash and no ".." anywhere in the name
    if (workspace.includes("/") || workspace.includes("..")) return null;
    const dir = join(stateDir, workspace, "fast");
    if (!ro) {
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, 0o700);
    } else if (!existsSync(dir)) {
      return null;
    }
    const path = join(dir, "messages.db");
    // S1 F-SEC1-2: refuse a symlink at the db or at its directory
    if (isSymlinked(dir) || isSymlinked(path)) return null;
    const create = (d: Database): void => {
      d.exec("PRAGMA journal_mode = WAL;");
      d.exec("PRAGMA synchronous = NORMAL;");
      d.exec("PRAGMA busy_timeout = 50;");
      d.exec(
        "CREATE TABLE IF NOT EXISTS messages (" +
          "client_id TEXT PRIMARY KEY, seat TEXT, sender TEXT, session TEXT, " +
          "mission TEXT, kind TEXT, created_at TEXT, text TEXT);",
      );
      d.exec(
        "CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(" +
          "text, content='messages', content_rowid='rowid', " +
          "tokenize = 'porter unicode61');",
      );
      d.exec(
        "CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN " +
          "INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text); END;",
      );
      d.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);");
    };
    const init = (d: Database): void => {
      create(d);
      if (!ro) {
        // the schema check: a file SQLite opens but whose tables are gone is
        // corrupt too
        d.query("SELECT count(*) AS n FROM messages").get();
        chmodSync(path, 0o600);
      }
    };
    // S1b (R57): the shared open rule - retry locked/busy, rename only on
    // real corruption, null otherwise
    const opened = openDbWithRetry(path, ro, init);
    if (opened === null) return null;
    chmodSidecars(path);
    const h: FastHandle = {
      db: opened.db,
      dir,
      path,
      rebuilt: opened.rebuilt,
      close(): void {
        try {
          h.db.close();
        } catch {
          // never throws
        }
      },
    };
    return h;
  } catch {
    return null;
  }
}

/**
 * Insert rows, INSERT OR IGNORE, in ONE transaction. Returns the number of
 * rows actually written (idempotent re-inserts count 0). Never throws.
 */
export function addMessages(h: FastHandle, rows: FastRow[]): number | null {
  try {
    if (rows.length === 0) return 0;
    const stmt = h.db.prepare(
      "INSERT OR IGNORE INTO messages (client_id, seat, sender, session, mission, kind, created_at, text) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?);",
    );
    h.db.exec("BEGIN");
    let n = 0;
    try {
      for (const r of rows) {
        const res = stmt.run(
          r.client_id,
          r.seat,
          r.sender,
          r.session,
          r.mission,
          r.kind,
          r.created_at,
          r.text,
        );
        n += (res.changes ?? 0) as number;
      }
      h.db.exec("COMMIT");
      chmodSidecars(h.path);
    } catch {
      try {
        h.db.exec("ROLLBACK");
      } catch {
        // never throws
      }
      return null;
    }
    return n;
  } catch {
    return null;
  }
}

/**
 * FTS query in bm25 order. FTS syntax is sanitized the same way
 * fast-tier-bench.ts does: tokens of 3+ chars, each quoted, OR-joined.
 * Returns [] on any error or an empty match.
 */
export function query(h: FastHandle, text: string, limit = 10): FastHit[] {
  const match = ftsMatch(text);
  if (match === "") return [];
  try {
    const rows = h.db
      .query(
        "SELECT m.client_id AS client_id, m.seat AS seat, m.sender AS sender, m.session AS session, " +
          "m.mission AS mission, m.created_at AS created_at, m.text AS text, " +
          "snippet(messages_fts, 0, '', '', ' … ', 12) AS snippet " +
          "FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid " +
          "WHERE messages_fts MATCH ? ORDER BY bm25(messages_fts) LIMIT ?;",
      )
      .all(match, limit) as {
      client_id: string;
      seat: string;
      sender: string;
      session: string;
      mission: string;
      created_at: string;
      snippet: string;
      text: string;
    }[];
    return rows;
  } catch {
    return [];
  }
}

/** Delete rows older than olderThanDays. Returns the deleted count. */
export function prune(h: FastHandle, olderThanDays = 14): number {
  try {
    const cutoff = new Date(Date.now() - olderThanDays * 86_400_000).toISOString();
    // N-R55b-4: a busy lock retries instead of silently skipping the day
    let r: { changes: number | null } | null = null;
    for (let attempt = 0; attempt < 3 && r === null; attempt++) {
      try {
        r = h.db.prepare("DELETE FROM messages WHERE created_at < ?;").run(cutoff) as { changes: number | null };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!/locked|busy/i.test(msg) || attempt === 2) return 0;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    if (r === null) return 0;
    const n = (r.changes ?? 0) as number;
    if (n > 0) {
      // keep the FTS table in sync with the content table; a failed rebuild
      // leaves the count right (the delete committed) and the rows stale
      try {
        h.db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild');");
      } catch {
        // stale FTS rows stay invisible through the join
      }
    }
    return n;
  } catch {
    return 0;
  }
}

/** {rows, bytes, newest_at} for status; zeros when the file is unreadable. */
export function stats(h: FastHandle): { rows: number; bytes: number; newest_at: string } {
  try {
    const row = h.db.query("SELECT count(*) AS n, max(created_at) AS newest FROM messages").get() as {
      n: number;
      newest: string | null;
    };
    let bytes = 0;
    try {
      bytes = statSync(h.path).size;
    } catch {
      bytes = 0;
    }
    return { rows: row.n, bytes, newest_at: row.newest ?? "" };
  } catch {
    return { rows: 0, bytes: 0, newest_at: "" };
  }
}

/** FTS5-safe match expression: quoted OR-joined tokens, 3+ chars. */
export function ftsMatch(text: string): string {
  // S1 F-SEC1-3: cap the query at 32 tokens, each at 64 chars
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2)
    .slice(0, 32)
    .map((t) => t.slice(0, 64));
  return tokens.map((t) => `"${t}"`).join(" OR ");
}
/** F2: the recall hook's fast list - other seats' hits only; a fast hit
 * from this seat never shows. */
export function fastRecallItems(hits: FastHit[], peer: string): { id: string; content: string; at: string }[] {
  return hits.filter((h) => h.seat !== peer).map((h) => ({ id: h.client_id, content: h.text, at: h.created_at }));
}

/** F3 item 2: the once-a-day prune stamp lives in the file's own meta table. */
export function metaGet(h: FastHandle, name: string): string | null {
  try {
    const r = h.db.query("SELECT value FROM meta WHERE key IS ?").get(name) as { value: string } | null;
    return r === null ? null : r.value;
  } catch {
    return null;
  }
}

export function metaSet(h: FastHandle, name: string, value: string): void {
  try {
    h.db
      .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(name, value);
  } catch {
    // never throws
  }
}
