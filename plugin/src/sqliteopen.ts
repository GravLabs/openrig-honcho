// S1b (R57, F-R57-1): ONE open rule for the shared SQLite files, so the
// busy-versus-corrupt rule cannot drift between fastindex and kwindex again.
// Retry locked/busy 10 x 25 ms; rename aside ONLY on real corruption
// (/not a database|malformed|corrupt/i); any other error returns null and
// leaves the file alone.
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, renameSync, unlinkSync } from "node:fs";

export interface OpenResult {
  db: Database;
  /** true when this open found the file unreadable-as-corrupt, renamed it
   * aside and created a fresh index. */
  rebuilt: boolean;
}

export function openDbWithRetry(
  path: string,
  ro: boolean,
  init: (d: Database) => void,
): OpenResult | null {
  let db: Database | null = null;
  let rebuilt = false;
  let corrupt = false;
  for (let attempt = 0; ; attempt++) {
    try {
      db = new Database(path, { readonly: ro });
      init(db);
      break;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/locked|busy/i.test(msg) && attempt < 10) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        continue;
      }
      corrupt = /not a database|malformed|corrupt/i.test(msg);
      try {
        db?.close();
      } catch {
        // never throws
      }
      db = null;
      break;
    }
  }
  if (db === null) {
    if (ro || !corrupt) return null;
    // rename the unreadable file aside (the NEWEST corrupt copy only), then
    // build a fresh index
    if (existsSync(path)) {
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("\..*", "");
      try {
        renameSync(path, `${path}.corrupt-${stamp}`);
      } catch {
        // a failed rename leaves the file: the next open tries again
      }
      const dir = path.slice(0, path.lastIndexOf("/"));
      const base = path.slice(path.lastIndexOf("/") + 1);
      for (const f of readdirSync(dir)) {
        if (f.startsWith(`${base}.corrupt-`) && f !== `${base}.corrupt-${stamp}`) {
          try {
            unlinkSync(`${dir}/${f}`);
          } catch {
            // never throws
          }
        }
      }
    }
    try {
      db = new Database(path);
      init(db);
      rebuilt = true;
    } catch {
      return null;
    }
  }
  return { db, rebuilt };
}