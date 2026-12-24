// K2 (v0.6.8, ADR-0028 decision 2 + amendment 1 B/C): the bounded keyword
// index sync. One step reads at most maxPages pages of the seat's OBSERVER
// streams - this seat, the current mission scope, and (when a leader is
// configured) the ledger - oldest first from each stream's cursor, storing
// every row under the pair "<observer>><observed>" taken from the row
// itself. No pair is guessed. A held lock skips at once; a failed page or a
// wall stop keeps what was added; the step never throws and never prints.
//
// The lock covers openIndex as well as the writes (R41 obs 1: a concurrent
// schema create makes openIndex return null, so callers must not race it).

import type { Config } from "./env.ts";
import type { HonchoClient } from "./honcho.ts";
import { LEDGER_PEER } from "./ledger.ts";
import { normalizeMission, readRigMission, scopeFor } from "./missions.ts";
import {
  addRows,
  cursorFor,
  deleteScope,
  deleteUnseen,
  getMeta,
  metaDelete,
  metaKeys,
  openIndex,
  seenAdd,
  seenClear,
  seenCountBefore,
  seenIds,
  setCursor,
  setMeta,
  touchStream,
  type KwHandle,
  type KwRow,
} from "./kwindex.ts";
import { releaseLock, tryLock } from "./lock.ts";

export interface SyncBudget {
  /** the most pages ONE step reads across all streams (the row: 10). */
  maxPages: number;
  /** the wall in ms; checked between pages, never mid-page. */
  wallMs: number;
}

export interface SyncResult {
  added: number;
  pages: number;
  /** false when the cap, the wall or a failed page stopped the step early. */
  done: boolean;
  /** present only when the step did no index work at all. */
  skipped?: "locked" | "budget" | "error";
  /** K5: true when this open renamed a corrupt file aside and rebuilt. */
  rebuilt?: boolean;
}

/** One stream: the rows are listed by observer; the pair comes from each row. */
interface Stream {
  /** the cursor key: the observer id, or "<leader>><ledger>" for the ledger. */
  key: string;
  observer: string;
  observed?: string;
}

/** R41 obs 4: a name that could escape the stateDir tree is rejected here. */
function validName(s: string | undefined): boolean {
  if (s === undefined || s === "") return false;
  return !s.includes("/") && !s.split("/").includes("..") && !s.includes("\\");
}

/**
 * The seat's streams (amendment 1 B): self about self, the mission scope
 * about self, and the ledger pair when a leader is configured. The scope's
 * mission is read from the seat state exactly where search reads it.
 */
export function streamsFor(config: Config): Stream[] {
  const out: Stream[] = [{ key: config.peer, observer: config.peer }];
  const mission = normalizeMission(readRigMission(config.stateDir, config.workspace).mission);
  const scope = `scope.${scopeFor(mission)}`;
  if (scope !== config.peer) out.push({ key: scope, observer: scope });
  if (config.leaderPeer !== undefined) {
    out.push({ key: `${config.leaderPeer}>${LEDGER_PEER}`, observer: config.leaderPeer, observed: LEDGER_PEER });
  }
  return out;
}

/**
 * One bounded sync step. Never throws: any escape becomes skipped "error".
 * The lock is taken BEFORE openIndex and released in the finally; a held
 * lock returns skipped "locked" at once (no wait).
 */
export async function syncStep(
  client: HonchoClient,
  config: Config,
  budget: SyncBudget,
): Promise<SyncResult> {
  const t0 = Date.now();
  const zero = (over: Partial<SyncResult> = {}): SyncResult => ({ added: 0, pages: 0, done: false, ...over });
  if (!validName(config.workspace) || !validName(config.peer)) return zero({ skipped: "error" });
  if (config.leaderPeer !== undefined && !validName(config.leaderPeer)) return zero({ skipped: "error" });
  const dir = `${config.stateDir}/${config.workspace}/kwindex`;
  if (!tryLock(dir)) return zero({ skipped: "locked" });
  let h: KwHandle | null = null;
  let added = 0;
  let pages = 0;
  let done = true;
  let rebuilt = false;
  try {
    h = openIndex(config.stateDir, config.workspace, config.peer);
    if (h === null) return zero({ skipped: "error" });
    rebuilt = h.rebuilt;
    const now = new Date().toISOString();
    for (const s of streamsFor(config)) {
      touchStream(h, s.key, now); // K5: last_used rides every sync
      const cur = cursorFor(h, s.key);
      let page = 1;
      for (;;) {
        if (pages >= budget.maxPages) {
          done = false;
          break;
        }
        if (Date.now() - t0 >= budget.wallMs) {
          done = false;
          break;
        }
        const r = await client.listConclusions({
          filters: {
            observer_id: s.observer,
            ...(s.observed !== undefined ? { observed_id: s.observed } : {}),
            ...(cur !== null ? { created_at: { gte: cur.created_at } } : {}),
          },
          size: 100,
          page,
        });
        pages++;
        if (!r.ok) {
          done = false; // a failed page keeps what was added
          break;
        }
        const items = r.data.items;
        if (items.length === 0) break; // short page: the stream is caught up
        const byPair = new Map<string, KwRow[]>();
        let newest = cur !== null ? cur.created_at : "";
        for (const c of items) {
          const pair = `${String(c.observer_id)}>${String(c.observed_id)}`;
          const at = typeof c.created_at === "string" ? c.created_at : "";
          const list = byPair.get(pair);
          const row: KwRow = { id: c.id, created_at: at, content: String(c.content ?? "") };
          if (list === undefined) byPair.set(pair, [row]);
          else list.push(row);
          if (at > newest) newest = at;
        }
        for (const [pair, rows] of byPair) added += addRows(h, pair, rows);
        if (newest !== "") setCursor(h, s.key, newest);
        if (items.length < 100) break; // short page: caught up
        page++;
      }
      if (!done) break;
    }
  } catch {
    done = false;
  } finally {
    try {
      h?.close();
    } catch {
      // never throws
    }
    releaseLock(dir);
  }
  return { added, pages, done, ...(rebuilt ? { rebuilt: true } : {}) };
}

export interface ReconcileResult {
  /** index rows deleted as server-gone. */
  reconciled: number;
  pages: number;
  /** false when the cap, the wall or a failed page stopped the step early. */
  done: boolean;
  /** K5b: the pass finished but the seen count fell short of the server
   * total - nothing was deleted and the pass restarts next run. */
  incomplete?: boolean;
  /** present only when the step did no index work at all. */
  skipped?: "locked" | "budget" | "error" | "weekly";
}

/**
 * K5b (R45 F-R45-1): the weekly reconcile as a whole-pass, ORDER-INDEPENDENT
 * sweep. A pass per stream records its start (pass_start) and a seen-ids
 * table; each run pages the stream in whatever order the server gives and
 * only INSERTS the ids it sees - it deletes nothing mid-pass. When a page
 * comes back short (end of the list) the pass asks the server for the total
 * with created_at <= pass_start and deletes ONLY if the seen count reaches
 * that total: then the stream's index rows older than pass_start whose ids
 * were never seen go, with their ids rows, in one transaction. Rows newer
 * than pass_start are never touched (other seats keep writing). A failed
 * page stops the run and the pass resumes next run; a pass whose seen count
 * falls short deletes nothing, clears itself and restarts next run.
 * last_reconcile is set only when a pass completes. Never throws.
 */
export async function reconcileStep(
  client: HonchoClient,
  config: Config,
  budget: SyncBudget,
): Promise<ReconcileResult> {
  const t0 = Date.now();
  const zero = (over: Partial<ReconcileResult> = {}): ReconcileResult => ({ reconciled: 0, pages: 0, done: false, ...over });
  if (!validName(config.workspace) || !validName(config.peer)) return zero({ skipped: "error" });
  if (config.leaderPeer !== undefined && !validName(config.leaderPeer)) return zero({ skipped: "error" });
  const dir = `${config.stateDir}/${config.workspace}/kwindex`;
  if (!tryLock(dir)) return zero({ skipped: "locked" });
  let h: KwHandle | null = null;
  let reconciled = 0;
  let pages = 0;
  let done = true;
  let incomplete = false;
  let completed = 0;
  try {
    h = openIndex(config.stateDir, config.workspace, config.peer);
    if (h === null) return zero({ skipped: "error" });
    const streams = streamsFor(config);
    const handle = h; // the closure keeps the narrowing
    const anyPass = streams.some((st) => getMeta(handle, `pass:${st.key}`) !== null);
    const last = getMeta(h, "last_reconcile");
    if (!anyPass && last !== null && Date.now() - Date.parse(last) < 7 * 86_400_000) {
      return { reconciled: 0, pages: 0, done: true, skipped: "weekly" };
    }
    for (const s of streams) {
      let passStart = getMeta(h, `pass:${s.key}`);
      if (passStart === null || passStart === "") {
        passStart = new Date().toISOString();
        setMeta(h, `pass:${s.key}`, passStart);
        seenClear(h, s.key);
        setMeta(h, `passpage:${s.key}`, "1");
      }
      let page = Number(getMeta(h, `passpage:${s.key}`) ?? "1");
      for (;;) {
        if (pages >= budget.maxPages) {
          done = false;
          break;
        }
        if (Date.now() - t0 >= budget.wallMs) {
          done = false;
          break;
        }
        const r = await client.listConclusions({
          filters: {
            observer_id: s.observer,
            ...(s.observed !== undefined ? { observed_id: s.observed } : {}),
          },
          size: 100,
          page,
        });
        pages++;
        if (!r.ok) {
          done = false; // a failed page deletes nothing; the pass resumes
          break;
        }
        const items = r.data.items;
        for (const c of items) {
          seenAdd(h, s.key, String(c.id), typeof c.created_at === "string" ? c.created_at : "");
        }
        if (items.length < 100) {
          // end of the list: completion check against the server total
          const tr = await client.listConclusions({
            filters: {
              observer_id: s.observer,
              ...(s.observed !== undefined ? { observed_id: s.observed } : {}),
              created_at: { lte: passStart },
            },
            size: 1,
          });
          const total = tr.ok ? tr.data.total : -1;
          const seen = seenCountBefore(h, s.key, passStart);
          if (total >= 0 && seen >= total) {
            reconciled += deleteUnseen(h, s.observer, s.observed, passStart, seenIds(h, s.key));
            completed++;
          } else {
            incomplete = true; // seen fell short: delete nothing, restart
          }
          seenClear(h, s.key);
          metaDelete(h, `pass:${s.key}`);
          setMeta(h, `passpage:${s.key}`, "1");
          break;
        }
        page++;
        setMeta(h, `passpage:${s.key}`, String(page));
      }
      if (!done) break;
    }
    // last_reconcile only when EVERY stream's pass completed and none was
    // incomplete - one short stream must not close the week for the others
    if (done && !incomplete && completed === streams.length) {
      setMeta(h, "last_reconcile", new Date().toISOString());
    }
  } catch {
    done = false;
  } finally {
    try {
      h?.close();
    } catch {
      // never throws
    }
    releaseLock(dir);
  }
  return { reconciled, pages, done, ...(incomplete ? { incomplete: true } : {}) };
}

/**
 * K5: drop scope streams unused for 30 days (last_used recorded at sync
 * time). Rows and cursor in one transaction per scope. Never throws.
 */
export function dropDeadScopes(config: Config): { dropped: number } {
  let dropped = 0;
  if (!validName(config.workspace) || !validName(config.peer)) return { dropped };
  const dir = `${config.stateDir}/${config.workspace}/kwindex`;
  if (!tryLock(dir)) return { dropped };
  let h: KwHandle | null = null;
  try {
    h = openIndex(config.stateDir, config.workspace, config.peer);
    if (h === null) return { dropped };
    const now = Date.now();
    for (const key of metaKeys(h, "last_used:scope.")) {
      const at = getMeta(h, key);
      if (at === null) continue;
      const parsed = Date.parse(at);
      if (!Number.isFinite(parsed)) continue;
      if (now - parsed > 30 * 86_400_000) {
        dropped += deleteScope(h, key.slice("last_used:".length));
      }
    }
  } catch {
    // never throws
  } finally {
    try {
      h?.close();
    } catch {
      // never throws
    }
    releaseLock(dir);
  }
  return { dropped };
}