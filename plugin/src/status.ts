// O3 (ADR-0006): the "is memory working?" report, shared by the status MCP
// tool and plugin/bin/status.ts. It reports facts an operator can act on:
// config (never the API key), server reachability + version, the seat's
// mission/session, the O2 counters, spool sizes, the last failure CLASS, and
// the last few structured log lines. F-T8-4 (ruling 2026-10-28 19:12Z): raw
// log lines and raw error strings are NEVER re-served - failures leave as
// error_class only (X1: no secrets, no echoed content).

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";

/** ADR-0021 decision 6 (status line): is Claude Code's own auto-memory off
 * for this folder, and where does that answer come from? N-R26-3 (R26):
 * Claude Code's own precedence - the FIRST file that sets the key wins:
 * the folder's .claude/settings.local.json, then its .claude/settings.json,
 * then the user's ~/.claude/settings.json, then the default (on). The
 * detail names the exact file the value came from. An unreadable or
 * non-object FIRST (folder-local) file is reported honestly - Claude Code
 * reads that file too - while unreadable files further down the chain are
 * simply skipped. Any other answer is reported honestly as on with its
 * source: on is NOT unhealthy (the seat may want auto-memory). */
export interface AutoMemoryState {
  off: boolean;
  detail: string;
}

export function autoMemoryState(cwd: string, home: string): AutoMemoryState {
  const files = [
    join(cwd, ".claude", "settings.local.json"),
    join(cwd, ".claude", "settings.json"),
    ...(home === "" ? [] : [join(home, ".claude", "settings.json")]),
  ];
  for (const [i, file] of files.entries()) {
    let parsed: unknown;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      // an ABSENT file simply moves to the next source; a present-but-
      // unreadable folder-local file is the honest answer (Claude Code
      // reads it too), and deeper files are skipped.
      if ((e as { code?: string }).code !== "ENOENT" && i === 0) {
        return { off: false, detail: `no readable ${file} (Claude default: on)` };
      }
      continue;
    }
    try {
      parsed = JSON.parse(text);
    } catch {
      if (i === 0) return { off: false, detail: `no readable JSON in ${file} (Claude default: on)` };
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      if (i === 0) return { off: false, detail: `${file} is not a JSON object (Claude default: on)` };
      continue;
    }
    const rec = parsed as Record<string, unknown>;
    if ("autoMemoryEnabled" in rec) {
      return {
        off: rec.autoMemoryEnabled === false,
        detail: `autoMemoryEnabled=${JSON.stringify(rec.autoMemoryEnabled)} in ${file}`,
      };
    }
  }
  return {
    off: false,
    detail: `no autoMemoryEnabled in ${files[0]}, ${files[1]} or the user settings (Claude default: on)`,
  };
}
import { join } from "node:path";
import { openIndexRO, cursorFor, getMeta } from "./kwindex.ts";
import { fastROState, stats } from "./fastindex.ts";
import { streamsFor } from "./kwsync.ts";
import type { Config } from "./env.ts";
import type { HonchoClient } from "./honcho.ts";
import { readLogTail } from "./log.ts";
import { normalizeMission, readRigMission, readSeatState, seatStatePath } from "./missions.ts";
import { outcomesFile } from "./outcomes.ts";
import { statsFrom, type SeatStats } from "./stats.ts";

/** The Honcho server version lines this plugin is tested against
 * (ADR-0006 O3; O9 widened 3.5.0-only to two lines; 3.7 added 2026-12-02 after
 * the server moved to 3.7.0; 3.8 added 2026-12-06 ahead of the owner-approved
 * 3.8.0 upgrade (no route the plugin uses changed); 3.9 added 2026-12-21 when the server moved to
 * 3.9.0 (no route the plugin uses changed; queue status gained failed_work_units, shown as is) -
 * an operator rollback to an older tested line stays healthy). */
export const TESTED_VERSION_LINES = ["3.5", "3.6", "3.7", "3.8", "3.9"];

/** True when v ends in a full X.Y.Z whose major.minor is a tested line.
 * Parsed, never a suffix match: endsWith("3.5.0") accepted "13.5.0" (O9),
 * and test doubles legitimately answer "fake-3.6.1" (pin, O9). */
export function versionAccepted(v: string | null | undefined): boolean {
  if (typeof v !== "string") return false;
  const m = /(\d+)\.(\d+)\.(\d+)$/.exec(v);
  return m !== null && TESTED_VERSION_LINES.includes(`${m[1]}.${m[2]}`);
}

/** Unhealthy when live + replay spool pass 80% of their combined 10 MB. */
export const SPOOL_UNHEALTHY_BYTES = 8_000_000;

export interface StatusReport {
  config: {
    host: string;
    workspace: string;
    peer: string;
    leader: string | null;
    profile_workspace: string | null;
  };
  server: { reachable: boolean; version: string | null; error_class?: string };
  session: { mission: string; session: string | null };
  counters: SeatStats;
  spool: {
    live: { bytes: number; lines: number } | { error: string };
    replay: { bytes: number; lines: number } | { error: string };
    dead: { bytes: number; lines: number } | { error: string };
  };
  last_error_at: string | null;
  last_error_class: string | null;
  /** ADR-0021 d6: set by the callers (bin and the status tool) from
   * autoMemoryState(cwd); never a health signal. */
  auto_memory?: AutoMemoryState;
  /** ADR-0030 d4: the running rig_memory server version (the proxy names it
   * in HONCHO_MCP_SERVER_VERSION) next to the installed plugin version; a
   * mismatch is shown, not a problem - the proxy swaps on the next call. */
  rig_memory?: { running: string | null; installed: string | null };
  queue: unknown;
  /** O3 item 4 (ADR-0017 decision 4): the outcome collector is on-demand
   * only, so its last run is the outcomes file's mtime and its records are
   * the non-empty lines. last_run_at null = the collector has NEVER RUN for
   * this workspace - a fact, not a failure (it never makes the seat
   * unhealthy). */
  outcomes: { last_run_at: string | null; records: number };
  /** K6 (ADR-0028 amendment 1 C): the local keyword index health for this
   * seat. Read-only: status never creates the index. Counts and times only. */
  keyword: {
    on: boolean;
    path: string;
    exists: boolean;
    readable: boolean;
    rows: number;
    pairs: number;
    size_mb: number;
    last_sync: string | null;
    last_reconcile: string | null;
    /** per stream key: the newest server created_at minus the stream cursor,
     * or "unknown" when the server call failed. */
    lag: Record<string, string>;
    /** per stream key: when the stream cursor last moved (null never). A
     * large lag with a cursor that moved within 24 h is FILLING, not a
     * problem - a fresh install fills oldest-first over many turns. */
    cursor_moved: Record<string, string | null>;
    rebuilt_at: string | null;
    problem: string | null;
  };
  /** F3 item 3 (ADR-0031 d6): the fast-tier health line. Counts and times
   * only; PROBLEM only when skips exceed writes in 24 h or unreadable. */
  fast: {
    on: boolean;
    path: string;
    exists: boolean;
    readable: boolean;
    rows: number;
    size_mb: number;
    newest_age_s: number | null;
    skips_24h: number;
    writes_24h: number;
    busy: boolean;
    state: "ok" | "empty" | "PROBLEM";
  };
  log_tail: { ts: string; hook: string; event: string; ok: boolean; error_class?: string }[];
  problems: string[];
  healthy: boolean;
}

/** The outcome collector's own state for one workspace (O3 item 4). Counts
 * only - no record content is read into the report. An absent or unstatable
 * file is NEVER RUN (null, 0); if the mtime reads but the body cannot, the
 * run time stands and the count says 0 rather than inventing one. */
function outcomeStat(file: string): { last_run_at: string | null; records: number } {
  let lastRun: string;
  try {
    lastRun = statSync(file).mtime.toISOString();
  } catch {
    return { last_run_at: null, records: 0 };
  }
  let records = 0;
  try {
    records = readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "").length;
  } catch {
    // unreadable body: the run time is still a fact
  }
  return { last_run_at: lastRun, records };
}

/** bytes + line count of a spool file (absent = zeros; unreadable = marker). */
function spoolStat(file: string): { bytes: number; lines: number } | { error: string } {
  try {
    if (!existsSync(file)) return { bytes: 0, lines: 0 };
    const bytes = statSync(file).size;
    const lines = readFileSync(file, "utf8").split("\n").filter((l) => l !== "").length;
    return { bytes, lines };
  } catch {
    // F-T8-4: even the read failure leaves as a class, not String(e)
    return { error: "unreadable" };
  }
}

const spoolBytes = (s: { bytes: number; lines: number } | { error: string }): number =>
  "bytes" in s ? s.bytes : 0;

/** A fetch failure's shape, never its text (a fetch TypeError can carry the URL). */
function fetchErrorClass(e: unknown): string {
  if (e instanceof Error) {
    if (e.name === "TimeoutError" || e.name === "AbortError") return "timeout";
    if (e.name === "TypeError") return "connect";
  }
  return "other";
}

/**
 * Full report for an ENABLED config. Never throws: every section degrades to
 * its own error shape, and `problems` lists what makes this seat unhealthy
 * (the bin turns that into the exit code).
 */
export async function collectStatus(config: Config, client: HonchoClient): Promise<StatusReport> {
  const problems: string[] = [];

  let host: string;
  try {
    host = new URL(config.url).host;
  } catch {
    host = "?";
  }
  const report: StatusReport = {
    config: {
      host,
      workspace: config.workspace,
      peer: config.peer,
      leader: config.leaderPeer ?? null,
      profile_workspace: config.profileWorkspace,
      // the API key is never reported (E10)
    },
    server: { reachable: false, version: null },
    session: { mission: "general", session: null },
    counters: statsFrom(null),
    spool: { live: { bytes: 0, lines: 0 }, replay: { bytes: 0, lines: 0 }, dead: { bytes: 0, lines: 0 } },
    last_error_at: null,
    last_error_class: null,
    queue: null,
    outcomes: { last_run_at: null, records: 0 },
    keyword: {
      on: config.keyword !== false,
      path: join(config.stateDir, config.workspace, "kwindex", `${config.peer}.db`),
      exists: false,
      readable: false,
      rows: 0,
      pairs: 0,
      size_mb: 0,
      last_sync: null,
      last_reconcile: null,
      lag: {},
      cursor_moved: {},
      rebuilt_at: null,
      problem: null,
    },
    fast: {
      on: config.fastTier !== false,
      path: join(config.stateDir, config.workspace, "fast", "messages.db"),
      exists: false,
      readable: false,
      rows: 0,
      size_mb: 0,
      newest_age_s: null,
      skips_24h: 0,
      writes_24h: 0,
      busy: false,
      state: "empty",
    },
    log_tail: [],
    problems,
    healthy: true,
  };

  // server reachable + version: openapi.json sits at the ORIGIN (probed
  // 2026-10-28: http://host:8002/openapi.json, not under /v3)
  try {
    const origin = config.url.replace(/\/v3\/?$/, "");
    const resp = await fetch(`${origin}/openapi.json`, { signal: AbortSignal.timeout(3000) });
    let version: string | null = null;
    try {
      const doc = (await resp.json()) as { info?: { version?: string } };
      version = typeof doc?.info?.version === "string" ? doc.info.version : null;
    } catch {
      version = null;
    }
    report.server = { reachable: resp.ok, version };
  } catch (e) {
    report.server = { reachable: false, version: null, error_class: fetchErrorClass(e) };
  }
  if (!report.server.reachable) problems.push("server unreachable");
  else {
    const v = report.server.version;
    if (!versionAccepted(v)) {
      problems.push(
        `server version ${v ?? "unknown"} is not a tested version (${TESTED_VERSION_LINES.map((l) => `${l}.x`).join(", ")})`,
      );
    }
  }

  try {
    const seat = readSeatState(seatStatePath(config.stateDir, config.workspace, config.peer));
    report.session = {
      mission:
        seat?.mission ??
        normalizeMission(readRigMission(config.stateDir, config.workspace).mission),
      session: seat?.session ?? null, // null until a hook or remember first resolves one
    };
    report.counters = statsFrom(seat);
    // from the sanitised view only - never from the raw seat file (F-T8-4)
    report.last_error_at = report.counters.last_error_at ?? null;
    report.last_error_class = report.counters.last_error_class ?? null;
  } catch {
    report.session = { mission: "unknown", session: null };
  }

  const dir = join(config.stateDir, config.workspace, "spool");
  report.spool = {
    live: spoolStat(join(dir, `${config.peer}.jsonl`)),
    replay: spoolStat(join(dir, `${config.peer}.replay.jsonl`)),
    dead: spoolStat(join(dir, `${config.peer}.dead.jsonl`)),
  };
  if (spoolBytes(report.spool.live) + spoolBytes(report.spool.replay) > SPOOL_UNHEALTHY_BYTES) {
    problems.push("spool above 8 MB (80% of 10 MB)");
  }

  report.outcomes = outcomeStat(outcomesFile(config.stateDir, config.workspace));

  // K6: the keyword index health. Read-only open; never creates anything.
  {
    // F3 item 3 (ADR-0031 d6): the fast-tier line. Read-only; PROBLEM only
    // when skips exceed writes in 24 h, or the file is unreadable.
    {
      const f = report.fast;
      const ro = fastROState(config.stateDir, config.workspace);
      const h = ro.handle;
      f.busy = ro.why === "busy";
      if (h !== null) {
        f.readable = true;
        f.exists = true;
        const st = stats(h);
        f.rows = st.rows;
        f.size_mb = Math.round((st.bytes / 1_048_576) * 100) / 100;
        f.newest_age_s =
          st.newest_at === "" ? null : Math.max(0, Math.round((Date.now() - Date.parse(st.newest_at)) / 1000));
        h.close();
      } else if (ro.why === "missing") {
        f.exists = false;
      } else {
        f.exists = true;
      }
      const cutoff = Date.now() - 86_400_000;
      try {
        for (const line of readFileSync(join(config.stateDir, "log", `${config.workspace}.log`), "utf8").split("\n")) {
          if (line.trim() === "") continue;
          let o: Record<string, unknown>;
          try {
            o = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          const ts = typeof o.ts === "string" ? Date.parse(o.ts) : NaN;
          if (!Number.isFinite(ts) || ts < cutoff) continue;
          if (typeof o.fast_skip === "string") f.skips_24h += 1;
          if (typeof o.fast_ok === "number") f.writes_24h += o.fast_ok;
        }
      } catch {
        // no log yet: zero counts
      }
      // F3b N-R55b-5: a busy read is not unreadable - no PROBLEM for it
      f.state =
        !f.readable && f.exists && !f.busy ? "PROBLEM" : f.skips_24h > f.writes_24h ? "PROBLEM" : f.rows === 0 ? "empty" : "ok";
    }
    const kw = report.keyword;
    kw.exists = existsSync(kw.path);
    if (kw.exists) {
      try {
        kw.size_mb = Math.round((statSync(kw.path).size / 1_000_000) * 10) / 10;
      } catch {
        kw.size_mb = 0;
      }
      const h = openIndexRO(config.stateDir, config.workspace, config.peer);
      kw.readable = h !== null;
      if (h !== null) {
        try {
          kw.rows = (h.db.query("SELECT count(*) AS n FROM c").get() as { n: number }).n;
          kw.pairs = (h.db.query("SELECT count(DISTINCT pair) AS n FROM c").get() as { n: number }).n;
          kw.last_reconcile = getMeta(h, "last_reconcile");
          for (const st of streamsFor(config)) {
            const cur = cursorFor(h, st.key);
            kw.lag[st.key] = cur === null ? "unknown" : "";
            kw.cursor_moved[st.key] = getMeta(h, `cursor_moved:${st.key}`);
          }
        } catch {
          // a half-read index still reports what it gave
        }
        h.close();
      }
      // newest corrupt copy, if any
      try {
        const dir = join(config.stateDir, config.workspace, "kwindex");
        const copies = readdirSync(dir)
          .filter((f: string) => f.startsWith(`${config.peer}.db.corrupt-`))
          .map((f: string) => join(dir, f))
          .sort();
        if (copies.length > 0) kw.rebuilt_at = statSync(copies[copies.length - 1]).mtime.toISOString();
      } catch {
        // never throws
      }
    }
    // last sync: the newest kwsync line in this seat's log
    try {
      const log = readFileSync(join(config.stateDir, "log", `${config.workspace}.log`), "utf8");
      let last: string | null = null;
      for (const line of log.split("\n")) {
        if (line.trim() === "") continue;
        try {
          const o = JSON.parse(line) as { hook?: string; ts?: string };
          if (o.hook === "kwsync" && typeof o.ts === "string") last = o.ts;
        } catch {
          // skip
        }
      }
      kw.last_sync = last;
    } catch {
      kw.last_sync = null;
    }
    // lag per stream: one size=1 reverse list per stream, inside the budget
    if (kw.on && kw.readable) {
      for (const st of streamsFor(config)) {
        const cur = cursorFor(openIndexRO(config.stateDir, config.workspace, config.peer)!, st.key);
        try {
          const r = await client.listConclusions({
            filters: { observer_id: st.observer },
            size: 1,
            reverse: true,
          });
          const newest = r.ok && r.data.items.length > 0 ? String(r.data.items[0].created_at ?? "") : "";
          if (cur === null || newest === "") kw.lag[st.key] = "unknown";
          else {
            const ms = Date.parse(newest) - Date.parse(cur.created_at);
            kw.lag[st.key] = ms <= 0 ? "0" : `${Math.round(ms / 3_600_000)}h`;
          }
        } catch {
          kw.lag[st.key] = "unknown";
        }
      }
    }
    // verdict: a problem only when the switch is ON and something is wrong
    if (kw.on) {
      if (kw.exists && !kw.readable) kw.problem = "index unreadable";
      else if (!kw.exists && report.counters.written > 0 && kw.last_sync === null)
        kw.problem = "no sync in the last 24 h";
      else if (kw.last_sync !== null && Date.now() - Date.parse(kw.last_sync) > 86_400_000 && report.counters.written > 0)
        kw.problem = "no sync in the last 24 h";
      else {
        // architect rule 15:54Z: a large lag is a problem ONLY while the
        // stream cursor has not moved in the last 24 h; while it moves the
        // index is filling and stays ok.
        const lagged = Object.entries(kw.lag).filter(([, v]) => v !== "unknown" && v !== "0" && parseInt(v, 10) > 24);
        const stuck = lagged.find(([k]) => {
          const moved = kw.cursor_moved[k];
          return moved === null || Date.now() - Date.parse(moved) > 86_400_000;
        });
        if (stuck !== undefined) kw.problem = `lag over 24 h on ${stuck[0]}`;
      }
      if (kw.problem !== null) problems.push(`keyword index: ${kw.problem}`);
    }
  }

  report.log_tail = readLogTail(config, 5);

  try {
    const q = await client.queueStatus();
    report.queue = q.ok ? q.data : { error_class: q.kind };
  } catch {
    report.queue = { error_class: "other" };
  }

  report.healthy = problems.length === 0;
  return report;
}
