// K1 (v0.6.8, ADR-0028 decision 1): the local keyword index MODULE - the
// storage layer beside Honcho's semantic search. bun:sqlite FTS5, no new
// dependency. Every public function is TOTAL: openIndex returns null on any
// error and query returns [] on any error; nothing throws. The index is a
// cache: deleting the file only means a slower first sync (ADR-0028).
//
// Layout: <stateDir>/<workspace>/kwindex/<peer>.db - the directory at 0700,
// the file at 0600, modes fixed even when they exist wider.
// Schema: FTS5 table c(id, pair, created_at UNINDEXED; content indexed,
// tokenize 'porter unicode61'); plain table ids makes inserts idempotent;
// one cursor row per pair records the last created_at and the ids already
// taken at exactly that time (so a created_at.gte resync can skip them).

import { Database } from "bun:sqlite";
import { openDbWithRetry } from "./sqliteopen.ts";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/** One indexed conclusion: Honcho's id, its created_at and its content. */
export interface KwRow {
  id: string;
  created_at: string;
  content: string;
}

/** The pair's sync cursor: the last created_at taken and the ids at it. */
export interface KwCursor {
  created_at: string;
  ids_at: string[];
}

/** The open index handle. close() is safe to call twice and never throws. */
export interface KwHandle {
  db: Database;
  dir: string;
  path: string;
  /** K5 (ADR-0028 amendment 1 C): true when this open found the file
   * unreadable, renamed it aside and created a fresh index. */
  rebuilt: boolean;
  close(): void;
}

/** One query hit, in bm25 order. */
export interface KwHit {
  id: string;
  content: string;
  created_at: string;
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

/** A small stopword list: question words that carry no keyword signal. */
const STOPWORDS = new Set([
  "the", "and", "for", "are", "was", "were", "has", "have", "had", "its",
  "this", "that", "these", "those", "with", "from", "into", "onto", "out",
  "off", "over", "under", "again", "further", "once", "here", "there",
  "when", "where", "which", "who", "whom", "why", "how", "what", "all",
  "any", "both", "each", "few", "more", "most", "other", "some", "such",
  "nor", "not", "only", "own", "same", "so", "than", "too", "very", "can",
  "will", "just", "should", "now", "but", "or", "if", "then", "else", "about",
]);

/**
 * Open (creating if needed) the seat's index. Returns null on ANY error -
 * an unwritable stateDir, a corrupt db file, a peer or workspace that cannot
 * name a path - and never throws.
 */
export function openIndex(stateDir: string, workspace: string, peer: string): KwHandle | null {
  try {
    if (stateDir === "" || workspace === "" || peer === "") return null;
    // R41 obs 4 (K2 item 3): no slash and no ".." anywhere in the name,
    // before any path is built - ".." must never escape the stateDir tree.
    if (workspace.includes("/") || peer.includes("/")) return null;
    if (workspace.includes("..") || peer.includes("..")) return null;
    const dir = join(stateDir, workspace, "kwindex");
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o700); // fix even if it exists with wider modes
    const path = join(dir, `${peer}.db`);
    // S1 F-SEC1-2: refuse a symlink at the db or at its directory
    if (isSymlinked(dir) || isSymlinked(path)) return null;
    const create = (d: Database): void => {
      // S1 F-SEC1-1: WAL like the fast tier, so the sidecars exist and are
      // chmodded to 0600 with the db
      d.exec("PRAGMA journal_mode = WAL;");
      d.exec(
        "CREATE VIRTUAL TABLE IF NOT EXISTS c USING fts5(" +
          "id UNINDEXED, pair UNINDEXED, created_at UNINDEXED, content, " +
          "tokenize = 'porter unicode61');",
      );
      d.exec("CREATE TABLE IF NOT EXISTS ids (id TEXT PRIMARY KEY);");
      d.exec("CREATE TABLE IF NOT EXISTS cursor (pair TEXT PRIMARY KEY, created_at TEXT, ids_at TEXT);");
      d.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);");
      d.exec("CREATE TABLE IF NOT EXISTS reconcile_seen (stream TEXT, id TEXT, at TEXT, PRIMARY KEY (stream, id));");
    };
    const init = (d: Database): void => {
      create(d);
      // the schema check: a file SQLite opens but whose tables are gone is
      // corrupt too (K5)
      d.query("SELECT count(*) AS n FROM c").get();
      chmodSync(path, 0o600);
    };
    // S1b (R57): the shared open rule - retry locked/busy, rename only on
    // real corruption, null otherwise; the file is never renamed on busy
    const opened = openDbWithRetry(path, false, init);
    if (opened === null) return null;
    chmodSidecars(path);
    return {
      db: opened.db,
      dir,
      path,
      rebuilt: opened.rebuilt,
      close: () => {
        try {
          opened.db.close();
        } catch {
          // already closed or never opened: never throws
        }
      },
    };
  } catch {
    return null;
  }
}

/**
 * K3 (ADR-0028 decision 3): open the seat's index READ-ONLY for the fusion
 * path - no mkdir, no create, no lock. A missing file, a corrupt db or any
 * other error returns null (the caller then behaves exactly as today); the
 * handle closes like openIndex's.
 */
export function openIndexRO(stateDir: string, workspace: string, peer: string): KwHandle | null {
  try {
    if (stateDir === "" || workspace === "" || peer === "") return null;
    if (workspace.includes("/") || peer.includes("/")) return null;
    if (workspace.includes("..") || peer.includes("..")) return null;
    const dir = join(stateDir, workspace, "kwindex");
    const path = join(dir, `${peer}.db`);
    let db: Database | null = null;
    try {
      db = new Database(path, { readonly: true });
      // the schema check: a file SQLite opens readonly but whose tables are
      // gone is corrupt - the read-only path returns null, never renames
      db.query("SELECT count(*) AS n FROM c").get();
    } catch {
      try {
        db?.close();
      } catch {
        // never throws
      }
      return null;
    }
    return {
      db,
      dir,
      path,
      rebuilt: false,
      close: () => {
        try {
          db.close();
        } catch {
          // already closed or never opened: never throws
        }
      },
    };
  } catch {
    return null;
  }
}

/**
 * Insert the rows whose ids are not in ids yet, in ONE transaction, and
 * return how many were added. When anything was added, the pair's cursor
 * advances to the max created_at among the added rows and records the ids
 * already taken at exactly that time (the tied-timestamp resync case).
 * Any error rolls the transaction back and returns 0.
 */
export function addRows(h: KwHandle, pair: string, rows: KwRow[]): number {
  let added = 0;
  let maxAt: string | null = null;
  try {
    h.db.exec("BEGIN");
    const seen = h.db.prepare("SELECT 1 FROM ids WHERE id = ?");
    const insC = h.db.prepare("INSERT INTO c (id, pair, created_at, content) VALUES (?, ?, ?, ?)");
    const insIds = h.db.prepare("INSERT INTO ids (id) VALUES (?)");
    for (const r of rows) {
      const id = typeof r?.id === "string" ? r.id : "";
      if (id === "") continue;
      if (seen.get(id) != null) continue; // already taken (earlier batch or this one)
      const at = typeof r.created_at === "string" ? r.created_at : "";
      insC.run(id, pair, at, typeof r.content === "string" ? r.content : "");
      insIds.run(id);
      added++;
      if (maxAt === null || at > maxAt) maxAt = at;
    }
    if (added > 0 && maxAt !== null) {
      // R41 obs 3 (K2 item 3): the cursor never moves backwards - store the
      // max of the existing cursor and the newest added row, and keep the
      // ids at exactly that time.
      const existing = h.db
        .prepare("SELECT created_at FROM cursor WHERE pair = ?")
        .get(pair) as { created_at: unknown } | null;
      const at =
        existing !== null && typeof existing.created_at === "string" && existing.created_at > maxAt
          ? existing.created_at
          : maxAt;
      const rows = h.db
        .prepare("SELECT id FROM c WHERE pair = ? AND created_at = ?")
        .all(pair, at) as { id: string }[];
      h.db
        .prepare(
          "INSERT INTO cursor (pair, created_at, ids_at) VALUES (?, ?, ?) " +
            "ON CONFLICT(pair) DO UPDATE SET created_at = excluded.created_at, ids_at = excluded.ids_at",
        )
        .run(pair, at, JSON.stringify(rows.map((x) => x.id)));
    }
    h.db.exec("COMMIT");
    chmodSidecars(h.path);
  } catch {
    try {
      h.db.exec("ROLLBACK");
    } catch {
      // never throws
    }
    return 0;
  }
  return added;
}

/** The pair's cursor, or null when the pair has none (or its row is unreadable). */
export function cursorFor(h: KwHandle, pair: string): KwCursor | null {
  try {
    const row = h.db
      .prepare("SELECT created_at, ids_at FROM cursor WHERE pair = ?")
      .get(pair) as { created_at: unknown; ids_at: unknown } | null;
    if (row == null || typeof row.created_at !== "string") return null;
    let ids: string[] = [];
    try {
      const parsed: unknown = JSON.parse(typeof row.ids_at === "string" ? row.ids_at : "[]");
      if (Array.isArray(parsed)) ids = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      ids = []; // an unreadable ids_at never hides the cursor itself
    }
    return { created_at: row.created_at, ids_at: ids };
  } catch {
    return null;
  }
}

/** True when the pair has at least one indexed row. Any error: false. */
export function hasRows(h: KwHandle, pair: string): boolean {
  try {
    return h.db.prepare("SELECT 1 FROM c WHERE pair = ? LIMIT 1").get(pair) != null;
  } catch {
    return false;
  }
}

/**
 * The keyword query: an FTS5 OR over the question's content words (lower-
 * cased, letters and digits only, length 2+, small stopword list, each word
 * quoted), in bm25 order, for this pair only. Empty text, a stopword-only
 * question or any SQLite error returns [].
 */
export function query(h: KwHandle, pair: string, text: string, limit = 20): KwHit[] {
  try {
    const words = String(text ?? "").toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
    // S1 F-SEC1-3: cap the query at 32 tokens, each at 64 chars
    const terms = [...new Set(words.filter((w) => !STOPWORDS.has(w)))].slice(0, 32).map((w) => w.slice(0, 64));
    if (terms.length === 0) return [];
    const match = terms.map((w) => `"${w}"`).join(" OR ");
    // R41 obs 6 (K2 item 3): the limit is clamped to 1..50 - SQLite treats
    // LIMIT -1 as "no limit", which must never happen on a hook path.
    const lim = Number.isFinite(limit) ? Math.min(50, Math.max(1, Math.trunc(limit))) : 20;
    const rows = h.db
      .prepare(
        "SELECT id, content, created_at FROM c WHERE pair = ? AND c MATCH ? ORDER BY bm25(c) LIMIT ?",
      )
      .all(pair, match, lim) as KwHit[];
    return rows;
  } catch {
    return [];
  }
}

/** K5 (ADR-0028 amendment 1 C): the meta table - last_reconcile, the
 * per-stream last_used, the reconcile resume cursor. Never throws. */
export function getMeta(h: KwHandle, k: string): string | null {
  try {
    const row = h.db.query("SELECT value FROM meta WHERE key = ?").get(k) as { value: string } | null;
    return row === null || row === undefined ? null : row.value;
  } catch {
    return null;
  }
}

export function setMeta(h: KwHandle, key: string, value: string): void {
  try {
    h.db
      .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  } catch {
    // never throws
  }
}

export function metaDelete(h: KwHandle, k: string): void {
  try {
    h.db.prepare("DELETE FROM meta WHERE key = ?").run(k);
  } catch {
    // never throws
  }
}

/** Every meta key with the given prefix. */
export function metaKeys(h: KwHandle, prefix: string): string[] {
  try {
    const rows = h.db
      .prepare("SELECT key FROM meta WHERE key LIKE ? || '%'")
      .all(prefix) as { key: string }[];
    return rows.map((r) => r.key);
  } catch {
    return [];
  }
}

/** K5: record that a stream was used now (sync time). */
export function touchStream(h: KwHandle, stream: string, at: string): void {
  setMeta(h, `last_used:${stream}`, at);
}

/**
 * K5: drop one scope stream - its rows and its cursor in ONE transaction.
 * Returns the rows deleted.
 */
export function deleteScope(h: KwHandle, scope: string): number {
  try {
    h.db.exec("BEGIN");
    // the ids rows go with the rows (architect fix 2): a scope that comes
    // back must be able to re-add its conclusions
    h.db.prepare("DELETE FROM ids WHERE id IN (SELECT id FROM c WHERE pair LIKE ? || '>%')").run(scope);
    const n = (h.db.prepare("DELETE FROM c WHERE pair LIKE ? || '>%'").run(scope).changes ?? 0) as number;
    h.db.prepare("DELETE FROM cursor WHERE pair = ?").run(scope);
    h.db.prepare("DELETE FROM meta WHERE key = ?").run(`last_used:${scope}`);
    h.db.exec("COMMIT");
    return n;
  } catch {
    try {
      h.db.exec("ROLLBACK");
    } catch {
      // never throws
    }
    return 0;
  }
}

/** K5b (R45 F-R45-1): the seen-ids pass - one row per (stream, id) the
 * reconcile has seen on the server, with its created_at. Never throws. */
export function seenClear(h: KwHandle, stream: string): void {
  try {
    h.db.prepare("DELETE FROM reconcile_seen WHERE stream = ?").run(stream);
  } catch {
    // never throws
  }
}

export function seenAdd(h: KwHandle, stream: string, id: string, at: string): void {
  try {
    h.db
      .prepare("INSERT OR IGNORE INTO reconcile_seen (stream, id, at) VALUES (?, ?, ?)")
      .run(stream, id, at);
  } catch {
    // never throws
  }
}

export function seenCountBefore(h: KwHandle, stream: string, before: string): number {
  try {
    return (h.db
      .query("SELECT count(*) AS n FROM reconcile_seen WHERE stream = ? AND at < ?")
      .get(stream, before) as { n: number }).n;
  } catch {
    return 0;
  }
}

export function seenIds(h: KwHandle, stream: string): string[] {
  try {
    return (h.db.query("SELECT id FROM reconcile_seen WHERE stream = ?").all(stream) as { id: string }[]).map(
      (r) => r.id,
    );
  } catch {
    return [];
  }
}

/**
 * K5b: delete the index rows of one stream whose created_at is older than
 * the pass start and whose id the pass never saw, plus their ids rows, in
 * ONE transaction. Order-independent: the pass has already seen every id
 * the server holds, so anything unseen and old is server-gone. Never
 * touches rows newer than the pass start.
 */
export function deleteUnseen(
  h: KwHandle,
  observer: string,
  observed: string | undefined,
  passStart: string,
  keepIds: string[],
): number {
  try {
    const pairCond =
      observed === undefined ? "pair LIKE ? || '>%'" : "pair = ? || '>' || ?";
    const pairArgs = observed === undefined ? [observer] : [observer, observed];
    const placeholders = keepIds.map(() => "?").join(", ");
    const where =
      keepIds.length === 0
        ? `${pairCond} AND created_at < ?`
        : `${pairCond} AND created_at < ? AND id NOT IN (${placeholders})`;
    const args = [...pairArgs, passStart, ...keepIds];
    h.db.exec("BEGIN");
    h.db.prepare(`DELETE FROM ids WHERE id IN (SELECT id FROM c WHERE ${where})`).run(...args);
    const r = h.db.prepare(`DELETE FROM c WHERE ${where}`).run(...args);
    h.db.exec("COMMIT");
    return (r.changes ?? 0) as number;
  } catch {
    try {
      h.db.exec("ROLLBACK");
    } catch {
      // never throws
    }
    return 0;
  }
}

/**
 * Advance a stream's cursor (K2): the cursor table keyed by the stream's own
 * key, never backwards (max of the existing and the new time). The sync's
 * resume point; ids_at stays empty because the created_at.gte filter, not
 * the id list, is what skips what is already taken.
 */
export function setCursor(h: KwHandle, key: string, at: string): void {
  try {
    h.db
      .prepare(
        "INSERT INTO cursor (pair, created_at, ids_at) VALUES (?, ?, '[]') " +
          "ON CONFLICT(pair) DO UPDATE SET created_at = max(cursor.created_at, excluded.created_at)",
      )
      .run(key, at);
    // K6 architect rule (15:54Z): when the cursor last moved - status reads
    // it to tell a filling index from a stuck one
    setMeta(h, `cursor_moved:${key}`, new Date().toISOString());
  } catch {
    // never throws
  }
}