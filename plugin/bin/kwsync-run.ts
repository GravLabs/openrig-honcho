// K2 (v0.6.8, ADR-0028 d2 + the detached-runner fix): the bounded
// keyword-index sync step, run OUT OF PROCESS so no hook ever waits for it.
// The Stop and SessionStart hooks spawn this detached and exit at once; the
// lock in kwsync.ts makes overlapping runs skip. Config loads exactly as
// stop.ts does: the process environment, or - for a Codex seat - the
// settings file the hook's own argv flags name (--harness codex --settings
// <path> are passed through). Runs syncStep with maxPages 10 and a 10 s
// wall, logs ONE line (hook kwsync: kw_synced when rows were added,
// kw_sync_skip when the step skipped) and exits. Never throws, never
// prints. HONCHO_KEYWORD=off exits without a line.
import type { Config } from "../src/env.ts";
import { loadConfig } from "../src/env.ts";
import { createClient } from "../src/honcho.ts";
import { resolveHarness } from "../src/harness.ts";
import { logEvent } from "../src/log.ts";
import { dropDeadScopes, reconcileStep, syncStep } from "../src/kwsync.ts";
import { metaGet, metaSet, openFast, prune } from "../src/fastindex.ts";
import { readSettingsFile } from "../src/settings.ts";

async function main(): Promise<void> {
  const t0 = Date.now();
  const argv = process.argv.slice(2);
  const { flagUnknown } = resolveHarness(argv);
  if (flagUnknown) process.exit(0);
  const s = readSettingsFile(argv);
  if (s.problem !== null) process.exit(0);
  const loaded = loadConfig({ ...s.vars, ...process.env });
  if (!loaded.enabled) process.exit(0); // the kill switch lands here too
  // no type narrowing across process.exit without @types/node: one cast
  const cfg = loaded as Config;
  if (cfg.keyword === false) process.exit(0);
  const client = createClient(cfg);
  try {
    const kw = await syncStep(client, cfg, { maxPages: 10, wallMs: 10000 });
    // K5 lifecycle: dead-scope drop and the weekly reconcile ride the SAME
    // detached run, inside the same 10 s wall, after the sync step.
    let dropped = 0;
    let reconciled = 0;
    let incomplete = false;
    if (kw.skipped === undefined) {
      const left = 10000 - (Date.now() - t0);
      if (left > 200) {
        dropped = dropDeadScopes(cfg).dropped;
        const rr = await reconcileStep(client, cfg, { maxPages: 10, wallMs: left });
        reconciled = rr.reconciled;
        incomplete = rr.incomplete === true;
      }
    }
    // F3 item 2 (ADR-0031 d4): the fast-tier prune rides this detached run,
    // at most once a day (the file's own meta stamp). Never in a hook.
    let fastPruned = 0;
    if (cfg.fastTier !== false) {
      const fh = openFast(cfg.stateDir, cfg.workspace);
      if (fh !== null) {
        try {
          const today = new Date().toISOString().slice(0, 10);
          if (metaGet(fh, "fast_prune_at") !== today) {
            fastPruned = prune(fh, 14);
            // N-R55b-4: the stamp moves only when the prune actually ran -
            // a busy day retries on the next run instead of skipping
            if (fastPruned > 0) metaSet(fh, "fast_prune_at", today);
          }
        } finally {
          fh.close();
        }
      }
    }
    logEvent(cfg, {
      hook: "kwsync",
      event: kw.skipped !== undefined ? "skipped" : "done",
      ok: kw.skipped !== "error",
      ms: Date.now() - t0,
      ...(kw.added > 0 ? { kw_synced: kw.added } : {}),
      ...(kw.skipped !== undefined ? { kw_sync_skip: kw.skipped } : {}),
      ...(kw.rebuilt === true ? { kw_rebuilt: 1 } : {}),
      ...(reconciled > 0 ? { kw_reconciled: reconciled } : {}),
      ...(incomplete ? { kw_reconcile_incomplete: 1 } : {}),
      ...(dropped > 0 ? { kw_dropped_scope: dropped } : {}),
      ...(fastPruned > 0 ? { fast_pruned: fastPruned } : {}),
    });
  } catch {
    logEvent(cfg, {
      hook: "kwsync",
      event: "error",
      ok: false,
      ms: Date.now() - t0,
      kw_sync_skip: "error",
    });
  }
  process.exit(0);
}

main();