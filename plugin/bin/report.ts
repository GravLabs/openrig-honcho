#!/usr/bin/env bun
// v0.5.11 (ADR-0020): the memory report for ONE workspace.
//   bun plugin/bin/report.ts [--rig <name>] [--workspace <ws>] [--state-dir <dir>]
//     [--days <n, default 14>] [--counts-only] [--out <file>]
// Honcho side: loadConfig from the environment like stale-check.ts. Reads
// read-only: the ledger pair, the session total, the conclusion totals per
// seat. Local: the plugin's own log, the outcome log, the stale file and the
// closed-rows file. Writes ONE self-contained HTML page (0600, folder 0700),
// default <state dir>/report/<workspace>.html, and prints its path plus counts.
// Run on purpose (or by the daily timer), never from a hook. No model calls.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { loadConfig } from "../src/env.ts";
import { createClient } from "../src/honcho.ts";
import { fetchLedgerPair } from "../src/reader.ts";
import { toEntries } from "../src/ledger.ts";
import { readClosed } from "../src/closed.ts";
import { outcomesFile, readOutcomeLines, type OutcomeRecord } from "../src/outcomes.ts";
import { readStaleState } from "../src/stale.ts";
import { renderReport } from "../src/report.ts";
import { openIndexRO } from "../src/kwindex.ts";
import { openFastRO, stats } from "../src/fastindex.ts";

const WS_RE = /^[A-Za-z0-9_-]{1,512}$/;

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

function usage(why: string): never {
  process.stderr.write(`report: ${why}\n`);
  process.exit(2);
}

/** Atomic private write: folder 0700, temp file 0600, rename. */
function writeTextAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* nothing to clean */
    }
    throw e;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cfg = loadConfig(process.env);
  if (!cfg.enabled) usage("memory config is missing, invalid or off");
  const ws = flag(argv, "--workspace");
  if (ws !== undefined && !WS_RE.test(ws)) usage("--workspace must match [A-Za-z0-9_-]{1,512}");
  const sd = flag(argv, "--state-dir");
  const config = { ...cfg, ...(ws !== undefined ? { workspace: ws } : {}), ...(sd !== undefined && sd.trim() !== "" ? { stateDir: sd.trim() } : {}) };
  const daysRaw = flag(argv, "--days");
  const days = daysRaw === undefined ? 14 : Number(daysRaw);
  if (!Number.isInteger(days) || days < 1 || days > 90) usage("--days must be a whole number from 1 to 90");
  const countsOnly = argv.includes("--counts-only");
  const rig = flag(argv, "--rig") ?? config.workspace;
  const out = flag(argv, "--out") ?? join(config.stateDir, "report", `${config.workspace}.html`);

  // local sources
  const logLines: unknown[] = [];
  try {
    for (const line of readFileSync(join(config.stateDir, "log", `${config.workspace}.log`), "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        logLines.push(JSON.parse(line));
      } catch {
        /* a damaged line is skipped */
      }
    }
  } catch {
    /* no log yet */
  }
  const outcomes: OutcomeRecord[] = [];
  for (const line of readOutcomeLines(outcomesFile(config.stateDir, config.workspace)).lines) {
    try {
      outcomes.push(JSON.parse(line) as OutcomeRecord);
    } catch {
      /* skipped */
    }
  }
  const st = readStaleState(config.stateDir, config.workspace);
  const closedFile = readClosed(config.stateDir, config.workspace);

  // Honcho, read-only
  const client = createClient({ url: config.url, workspace: config.workspace, apiKey: config.apiKey, timeoutMs: Math.max(config.timeoutMs, 10_000) });
  let ledger = null;
  if (config.leaderPeer !== undefined) {
    const pair = await fetchLedgerPair(client, config.leaderPeer);
    ledger = pair.capped ? null : toEntries(pair.items);
  }
  const sessionsR = await client.listSessions({ size: 1 });
  const conclR = await client.listConclusions({ size: 1 });
  const seats = new Set<string>();
  for (const o of logLines) {
    const p = (o as Record<string, unknown>)?.peer;
    if (typeof p === "string" && p !== "") seats.add(p);
  }
  if (config.leaderPeer !== undefined) seats.add(config.leaderPeer);
  const byObserver: Record<string, number | null> = {};
  for (const s of [...seats].sort()) {
    const r = await client.listConclusions({ filters: { observer_id: s }, size: 1 });
    byObserver[s] = r.ok ? r.data.total : null;
  }
  // K6: the keyword index section - rows and size from the local file, the
  // window counts from this seat's log lines. Counts only.
  let keyword: {
    rows: number;
    size_mb: number;
    synced: number;
    reconciled: number;
    rebuilds: number;
    kw_hits: { search: number; pointer: number; recall: number };
  } | null = null;
  {
    const path = join(config.stateDir, config.workspace, "kwindex", `${config.peer}.db`);
    if (existsSync(path)) {
      let rows = 0;
      const h = openIndexRO(config.stateDir, config.workspace, config.peer);
      if (h !== null) {
        try {
          rows = (h.db.query("SELECT count(*) AS n FROM c").get() as { n: number }).n;
        } catch {
          rows = 0;
        }
        h.close();
      }
      let synced = 0;
      let reconciled = 0;
      let rebuilds = 0;
      const hits = { search: 0, pointer: 0, recall: 0 };
      for (const line of logLines) {
        const o = line as Record<string, unknown>;
        if (o.hook === "kwsync") {
          synced += typeof o.kw_synced === "number" ? o.kw_synced : 0;
          reconciled += typeof o.kw_reconciled === "number" ? o.kw_reconciled : 0;
          rebuilds += typeof o.kw_rebuilt === "number" ? 1 : 0;
          continue;
        }
        if (typeof o.kw_hits === "number") {
          if (o.hook === "mcp") hits.search += o.kw_hits;
          else if (o.hook === "recall" && o.event === "pointer") hits.pointer += o.kw_hits;
          else if (o.hook === "recall") hits.recall += o.kw_hits;
        }
      }
      keyword = {
        rows,
        size_mb: Math.round((statSync(path).size / 1_000_000) * 10) / 10,
        synced,
        reconciled,
        rebuilds,
        kw_hits: hits,
      };
    }
  }
  // F3 item 3 (ADR-0031 d6): the fast-tier numbers for the daily report.
  let fast: {
    rows: number;
    size_mb: number;
    newest_age_s: number | null;
    skips_24h: number;
    writes_24h: number;
    state: "ok" | "empty" | "PROBLEM";
    unreadable: boolean;
  } | undefined = undefined;
  if (config.fastTier !== false) {
    const fh = openFastRO(config.stateDir, config.workspace);
    if (fh === null && existsSync(join(config.stateDir, config.workspace, "fast", "messages.db"))) {
      // F3b N-R55b-6: the report says "unreadable" like status does
      fast = {
        rows: 0,
        size_mb: 0,
        newest_age_s: null,
        skips_24h: 0,
        writes_24h: 0,
        state: "PROBLEM",
        unreadable: true,
      };
    }
    if (fh !== null) {
      const st = stats(fh);
      fast = {
        rows: st.rows,
        size_mb: Math.round((st.bytes / 1_048_576) * 100) / 100,
        newest_age_s:
          st.newest_at === "" ? null : Math.max(0, Math.round((Date.now() - Date.parse(st.newest_at)) / 1000)),
        skips_24h: 0,
        writes_24h: 0,
        state: st.rows === 0 ? "empty" : "ok",
        unreadable: false,
      };
      fh.close();
    }
    const cutoff = Date.now() - 86_400_000;
    for (const line of logLines) {
      const o = line as Record<string, unknown>;
      const ts = typeof o.ts === "string" ? Date.parse(o.ts) : NaN;
      if (!Number.isFinite(ts) || ts < cutoff) continue;
      if (typeof o.fast_skip === "string" && fast !== undefined) fast.skips_24h += 1;
      if (typeof o.fast_ok === "number" && fast !== undefined) fast.writes_24h += o.fast_ok;
    }
    if (fast !== undefined && !fast.unreadable)
      fast.state = fast.skips_24h > fast.writes_24h ? "PROBLEM" : fast.rows === 0 ? "empty" : "ok";
  }
  const html = renderReport({
    rig,
    workspace: config.workspace,
    now: new Date().toISOString(),
    days,
    countsOnly,
    logLines,
    outcomes,
    ledger,
    closed: closedFile,
    stored: { sessions: sessionsR.ok ? sessionsR.data.total : null, conclusions: conclR.ok ? conclR.data.total : null, byObserver },
    stale: st === null ? null : { pending: st.proposals.length, kept: st.kept?.length ?? 0 },
    keyword,
    fast,
  });
  writeTextAtomic(out, html);
  process.stdout.write(
    `report: ${out}\nlog lines ${logLines.length} | outcome rows ${outcomes.length} | ledger ${ledger === null ? "unreadable" : ledger.length} | seats ${seats.size}${countsOnly ? " | counts only" : ""}\n`,
  );
}

main().catch(() => {
  process.stderr.write("report: failed\n");
  process.exit(1);
});
