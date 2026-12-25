import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

// The old free-text log() was removed with architect fix 19:50Z #1: every
// line of <stateDir>/log/<workspace>.log must parse as JSON (O1). The
// config-problem log (_config.log) is separate and unchanged below.

// ---------------------------------------------------------------------------
// O1 (ADR-0006): the structured event log. One JSON line per hook run or MCP
// tool call. ONLY these fields - never message content, prompt text,
// summaries, facts, questions, URLs with paths, or server error strings
// (X1: no secrets; error_class names the failure shape, not its text).
// Rotated past 5 MB: .log -> .1 -> .2 -> .3, .3 dropped. 0600 file, 0700 dir.

export type LogHook = "session-start" | "user-prompt" | "recall" | "stop" | "mcp" | "kwsync";

export interface LogEvent {
  hook: LogHook;
  event: string;
  ok: boolean;
  ms: number;
  session?: string;
  /**
   * O1 (ADR-0017 decision 6): on MCP lines, the seat's current in-progress
   * qitem id when the daemon knows one - a pointer (id only), never content,
   * so a tool call can be counted against the item in progress. Absent when
   * unknown; absent on every non-mcp line, which stay byte-identical.
   */
  qitem?: string;
  /**
   * ADR-0022 decision 1: the model id this run knows it ran on - taken from
   * the hook input (Codex carries `model` on all three events; the Claude
   * probe 2026-11-26 found none) or, on Claude's Stop, from the newest
   * assistant entry of the transcript the Stop already reads. Only a
   * validated id rides (modelFromInput: at most 100 chars of
   * [A-Za-z0-9._:/@-]); no other input or transcript text is kept. Absent
   * on every line that cannot know it, so old lines stay byte-identical.
   */
  model?: string;
  /**
   * ADR-0022 decision 3 (B10): the ids this run SHOWED the seat (injection
   * lines) or found USED in the turn's own text (Stop line). Only validated
   * kind:id entries ride (shown.ts: fixed kinds, ledger/queue/server id
   * grammars) - ids only, never content, the pointer-count precedent. Absent
   * on every line that shows or matched nothing, so old lines stay
   * byte-identical. `used` may also ride through bindEventFields (the Stop
   * run's one line, like model); `shown` always rides its own line.
   */
  shown?: string[];
  used?: string[];
  /**
   * B12 (ADR-0022 d3 amendment, review R27 F-V2): `used` splits into
   * `cited` (id in the seat's text or final message) and `acted` (id in a
   * tool_use input - the v0.6 evidence count). `used` stays as cited + acted
   * for compatibility. Like `used`, both may ride through bindEventFields
   * (the Stop run's one line).
   */
  cited?: string[];
  acted?: string[];
  /**
   * O2 (ruling 3): the claim-time pointer's outcome on a nudge run. The
   * run KEEPS its ordinary event (sent/spooled) so existing event counts
   * stay comparable; this field carries shown|held|none.
   */
  pointer?: "shown" | "held" | "none";
  /**
   * O4 L3 (security pass on 90f2ae6): why a nudged run showed no pointer -
   * the envelope was not this rig's daemon, or the row's destination is
   * another seat. Only rides a pointer=none line; never any row content.
   */
  pointer_skip?: "unverified" | "not_for_seat";
  n_msgs?: number;
  /** T21 (ADR-0005 E5b): 1 on the user-prompt/stop events whose write the
   * routine rule suppressed deriver reasoning for. A whitelisted count,
   * never content. */
  routine?: number;
  /** T14d-2: recall run - the count of items rendered, never their ids. */
  n_items?: number;
  /**
   * ADR-0011 decision 7 (T16b): the recall filter counts - counts only,
   * never content. present on the recall empty/injected events (query_chars
   * also on timeout/error once a query exists; partial only when > 0).
   */
  considered?: number;
  dropped_context?: number;
  dropped_dup?: number;
  dropped_trivia?: number;
  /**
   * T19c (ADR-0014 decision 4): items dropped because all their distinctive
   * terms were already known from the seat's transcript tail; and the
   * minimum-block flag - 1 when a would-be block of exactly one item was
   * suppressed (zero items stays the plain empty event). Present only on
   * the novelty path, so off log lines stay byte-identical.
   */
  dropped_known?: number;
  dropped_small?: number;
  query_chars?: number;
  partial?: number;
  /**
   * v0.6.5 B (ADR-0026 d2): the COUNT of note lines this run printed on the
   * seat's next prompt - counts only, never text. Present ONLY on a run that
   * printed notes, so old lines stay byte-identical. May ride through
   * bindEventFields (the recall run's one line, like model).
   */
  notes?: number;
  /**
   * N-R52-1 (R52 review): the proxy's swap line carries the two versions as
   * typed fields, never as a string in notes (which is a count).
   */
  swap_from?: string;
  swap_to?: string;
  /**
   * v0.6.5 B (ADR-0026 d2): 1 on a tool's event line when that call saved a
   * next-turn note - the pair to `notes`, so the two-week check reads "saved"
   * and "arrived" from the same log. Counts only, never text.
   */
  noted?: number;
  /** F1 (ADR-0031): fast-tier rows written by this run, wall ms it took,
   * and the skip class when it failed. Absent when the switch is off. */
  fast_ok?: number;
  fast_ms?: number;
  fast_skip?: string;
  /** F3b (R55b): rows the detached runner's daily prune deleted. */
  fast_pruned?: number;
  /** T4 (v0.7.1): the server version this line's process runs - the proxy
   * swap line and the core server's start line carry it. */
  server_version?: string;
  /**
   * v0.6.7 (owner GO 2026-12-23): log-only done-claim counter on the Stop
   * run's one line, present ONLY when the final message claims completion
   * (old lines stay byte-identical). done_claim 1; turn_cmds = command tool
   * calls this turn, absent when the turn can't be read (Codex);
   * unverified_done 1 when turn_cmds is 0. Counts only, never text.
   */
  done_claim?: number;
  turn_cmds?: number;
  unverified_done?: number;
  /**
   * C2c (ADR-0016, review F4): run-level flags, usually applied through
   * bindEventFields so they land on every line the run writes (O1: a
   * separate harness-unknown EVENT would be a second line).
   * harness_unknown: 1 - argv carried a --harness token that did not resolve
   * (the run behaves as claude); no_turn_id: 1 - a Codex Stop run with no
   * usable turn_id, so the text-only E3 dedupe token is visible. Good runs
   * and every Claude line carry neither.
   */
  harness_unknown?: number;
  no_turn_id?: number;
  /**
   * C4 (ADR-0016, review F2): the Codex rollout novelty path. rollout_seen:
   * 1 marks a run where it read at all (so "the path ran clean" is told
   * apart from "it never ran"); rollout_unreadable: 1 when a
   * transcript_path was given but its tail could not be read;
   * rollout_bad_lines counts rollout lines that failed to parse (the tail
   * may start mid-line, so >= 1 is normal, not an error). Codex-only: the
   * Claude path never adds these, so its log lines stay byte-identical.
   */
  rollout_seen?: number;
  rollout_unreadable?: number;
  rollout_bad_lines?: number;
  /**
   * T18b (ADR-0013 decision 2): the recall holdout arm this run took.
   * Present ONLY while a holdout share is configured (loadConfig default
   * 0 -> recall.ts omits it), so today's log lines stay byte-identical.
   */
  arm?: "held" | "shown";
  /**
   * T16f (ADR-0012 decision 2): the outbox verification result for a peer
   * prompt in the user-prompt hook's single run event. Absent when no
   * lookup was attempted (no OPENRIG_URL) or the prompt was not a peer one.
   * T22: "self" - the envelope named this seat and the daemon's own record
   * (self to self, exact body, delivered now) backs it: a self-scheduled wake.
   */
  verify?: "verified" | "unverified" | "unchecked" | "self";
  /**
   * ADR-0026 d3 (v0.6.5 slice C): the sender-lookup retry result on the
   * run's single event - "hit" when the second lookup matched, "miss" when
   * it did not. Absent when no retry ran (the first lookup matched or
   * failed), so old lines stay byte-identical.
   */
  verify_retry?: "hit" | "miss";
  /**
   * K2 (ADR-0028 d2): the keyword-index sync result on the run's one line -
   * kw_synced is the rows the step added (present only when > 0),
   * kw_sync_skip names why the step did no index work (locked | budget |
   * error). Absent together when the step ran and added nothing, so old
   * lines stay byte-identical.
   */
  kw_synced?: number;
  /** K3 (ADR-0028 d3): keyword items in the final search/pointer result -
   * a count, never content; present only when > 0. */
  kw_hits?: number;
  /** A2 (ADR-0029 d3): the pointer's call line offered ask - count only. */
  offer_ask?: number;
  /** ADR-0029 (A1): the ask brief's section counts - counts only, never text. */
  n_in_force?: number;
  n_ended?: number;
  n_facts?: number;
  /** K5 (ADR-0028 amendment 1 C): lifecycle counts on the kwsync line -
   * rows the reconcile deleted, rows a dead scope dropped, and 1 when a
   * corrupt index was renamed aside and rebuilt. Counts only. */
  kw_reconciled?: number;
  kw_dropped_scope?: number;
  kw_rebuilt?: number;
  /** K5b (R45 F-R45-1): 1 when a reconcile pass finished but its seen count
   * fell short of the server total - nothing was deleted, the pass restarts. */
  kw_reconcile_incomplete?: number;
  kw_sync_skip?: "locked" | "budget" | "error";
  /**
   * T19b (ADR-0014 decision 1): the continuity digest ran at this start -
   * the moment it is for, plus per-part COUNTS (X1: never content, never
   * ids). Present only on the digest path, so old log lines stay identical.
   */
  moment?: string;
  n_open?: number;
  n_decisions?: number;
  n_approvals?: number;
  n_away?: number;
  has_pointer?: boolean;
  /** v0.5.5: digest lines actually shown (counts): checkpoint, stale
   * proposals, lesson suggestion. */
  n_checkpoint?: number;
  n_stale?: number;
  n_lesson?: number;
  /** V5 (ADR-0019 decision 5): lesson lines shown beside the pointer -
   * a COUNT only, never a slug or lore text (X1). */
  lessons?: number;
  /** T24 F2: ledger-pair read hit the page cap; value is the total count. */
  ledger_capped?: number;
  /** T22b: shape of an outbox body mismatch - COUNTS and one character
   * CLASS only, never characters or text (architect 02:13Z 11-06). */
  stored_len?: number;
  delivered_len?: number;
  offset?: number;
  char_class?: string;
  bytes?: number;
  /** F11 (C5f): the Codex Stop's whole-hook budget. F14 (C5g): budget_cut
   * counts only requests that FAILED on a budget-reduced timeout - a
   * reduced timeout that still answered is not a cut. */
  stop_budget_ms?: number;
  budget_cut?: number;
  error_class?: string;
}

/** Minimal config view the logger needs (never carries the API key). */
export interface LogTarget {
  stateDir: string;
  workspace: string;
  peer: string;
}

const ROTATE_BYTES = 5_000_000;
const ROTATE_KEEP = 3;

/**
 * Map a failure shape to the O1 error_class vocabulary. Takes the kind (and
 * status for http) only - never the error string, which can echo content.
 */
export function errorClassFrom(kind: string, status?: number): string {
  if (kind === "http" && status !== undefined) return `http_${status}`;
  if (kind === "connect" || kind === "timeout" || kind === "parse") return kind;
  return "other";
}

/**
 * C2c (ADR-0016, review F4): run-level fields on the ONE line per run (O1).
 * A hook bin calls this once with what the whole run knows (an unresolved
 * --harness token, a Codex Stop with no usable turn_id) and every event this
 * process logs - including the ones library code emits - carries the field.
 * Merging, never replacing; a process binds at most twice.
 */
const boundFields: Partial<Pick<LogEvent, "harness_unknown" | "no_turn_id" | "model" | "used" | "cited" | "acted" | "notes" | "done_claim" | "turn_cmds" | "unverified_done">> = {};
export function bindEventFields(fields: Partial<Pick<LogEvent, "harness_unknown" | "no_turn_id" | "model" | "used" | "cited" | "acted" | "notes" | "done_claim" | "turn_cmds" | "unverified_done">>): void {
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) (boundFields as Record<string, number | string>)[k] = v;
  }
}

/**
 * ADR-0022 decision 1: the ONLY accepted shape of a model id - at most 100
 * characters of [A-Za-z0-9._:/@-], otherwise dropped (undefined). Input
 * values come from the harness, transcript values from a file we re-read:
 * both pass here, so no other text can ever enter the log through this
 * field (X1).
 */
export function modelFromInput(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 && v.length <= 100 && /^[A-Za-z0-9._:/@-]+$/.test(v)
    ? v
    : undefined;
}

export function logEvent(config: LogTarget, e: LogEvent): void {
  try {
    const dir = join(config.stateDir, "log");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${config.workspace}.log`);
    try {
      if (statSync(file).size > ROTATE_BYTES) rotateLog(file);
    } catch {
      // absent or unreadable: nothing to rotate
    }
    const line: Record<string, unknown> = {
      ts: new Date().toISOString(),
      hook: e.hook,
      peer: config.peer,
      event: e.event,
      ok: e.ok,
      ms: Math.max(0, Math.round(e.ms)),
    };
    if (e.session !== undefined) line.session = e.session;
    if (e.qitem !== undefined) line.qitem = e.qitem;
    const boundModel = e.model ?? boundFields.model;
    if (boundModel !== undefined) line.model = boundModel;
    // ADR-0022 d3: ids only, validated by the callers (shown.ts); an empty
    // array serializes as absent so non-use lines stay byte-identical.
    if (e.shown !== undefined && e.shown.length > 0) line.shown = e.shown;
    const boundUsed = e.used ?? boundFields.used;
    if (boundUsed !== undefined && boundUsed.length > 0) line.used = boundUsed;
    const boundCited = e.cited ?? (boundFields.cited as string[] | undefined);
    if (boundCited !== undefined && boundCited.length > 0) line.cited = boundCited;
    const boundActed = e.acted ?? (boundFields.acted as string[] | undefined);
    if (boundActed !== undefined && boundActed.length > 0) line.acted = boundActed;
    if (e.pointer !== undefined) line.pointer = e.pointer;
    if (e.pointer_skip !== undefined) line.pointer_skip = e.pointer_skip;
    if (e.n_msgs !== undefined) line.n_msgs = e.n_msgs;
    if (e.n_items !== undefined) line.n_items = e.n_items;
    if (e.considered !== undefined) line.considered = e.considered;
    if (e.dropped_context !== undefined) line.dropped_context = e.dropped_context;
    if (e.dropped_dup !== undefined) line.dropped_dup = e.dropped_dup;
    if (e.dropped_trivia !== undefined) line.dropped_trivia = e.dropped_trivia;
    if (e.dropped_known !== undefined) line.dropped_known = e.dropped_known;
    if (e.dropped_small !== undefined) line.dropped_small = e.dropped_small;
    if (e.query_chars !== undefined) line.query_chars = e.query_chars;
    if (e.partial !== undefined) line.partial = e.partial;
    // v0.6.5 B (ADR-0026 d2): the notes count rides the run's one line
    // through the bind; noted rides its own tool line. Counts only.
    const notesCount = e.notes ?? boundFields.notes;
    if (notesCount !== undefined) line.notes = notesCount;
    if (e.swap_from !== undefined) line.swap_from = e.swap_from;
    if (e.swap_to !== undefined) line.swap_to = e.swap_to;
    if (e.noted !== undefined) line.noted = e.noted;
    // F3b (R55b): the fast-tier fields ride the line (the whitelist copy)
    if (e.fast_ok !== undefined) line.fast_ok = e.fast_ok;
    if (e.fast_ms !== undefined) line.fast_ms = e.fast_ms;
    if (e.fast_skip !== undefined) line.fast_skip = e.fast_skip;
    if (e.fast_pruned !== undefined) line.fast_pruned = e.fast_pruned;
    if (e.server_version !== undefined) line.server_version = e.server_version;
    const doneClaim = e.done_claim ?? boundFields.done_claim;
    if (doneClaim !== undefined) line.done_claim = doneClaim;
    const turnCmds = e.turn_cmds ?? boundFields.turn_cmds;
    if (turnCmds !== undefined) line.turn_cmds = turnCmds;
    const unverifiedDone = e.unverified_done ?? boundFields.unverified_done;
    if (unverifiedDone !== undefined) line.unverified_done = unverifiedDone;
    const harnessUnknown = e.harness_unknown ?? boundFields.harness_unknown;
    if (harnessUnknown !== undefined) line.harness_unknown = harnessUnknown;
    const noTurnId = e.no_turn_id ?? boundFields.no_turn_id;
    if (noTurnId !== undefined) line.no_turn_id = noTurnId;
    if (e.rollout_seen !== undefined) line.rollout_seen = e.rollout_seen;
    if (e.rollout_unreadable !== undefined) line.rollout_unreadable = e.rollout_unreadable;
    if (e.rollout_bad_lines !== undefined) line.rollout_bad_lines = e.rollout_bad_lines;
    if (e.arm !== undefined) line.arm = e.arm;
    if (e.routine !== undefined) line.routine = e.routine;
    if (e.verify !== undefined) line.verify = e.verify;
    if (e.verify_retry !== undefined) line.verify_retry = e.verify_retry;
    if (e.kw_synced !== undefined) line.kw_synced = e.kw_synced;
    if (e.kw_hits !== undefined) line.kw_hits = e.kw_hits;
    if (e.offer_ask !== undefined) line.offer_ask = e.offer_ask;
    if (e.n_in_force !== undefined) line.n_in_force = e.n_in_force;
    if (e.n_ended !== undefined) line.n_ended = e.n_ended;
    if (e.n_facts !== undefined) line.n_facts = e.n_facts;
    if (e.kw_reconciled !== undefined) line.kw_reconciled = e.kw_reconciled;
    if (e.kw_dropped_scope !== undefined) line.kw_dropped_scope = e.kw_dropped_scope;
    if (e.kw_rebuilt !== undefined) line.kw_rebuilt = e.kw_rebuilt;
    if (e.kw_reconcile_incomplete !== undefined) line.kw_reconcile_incomplete = e.kw_reconcile_incomplete;
    if (e.kw_sync_skip !== undefined) line.kw_sync_skip = e.kw_sync_skip;
    if (e.moment !== undefined) line.moment = e.moment;
    if (e.n_open !== undefined) line.n_open = e.n_open;
    if (e.n_decisions !== undefined) line.n_decisions = e.n_decisions;
    if (e.n_approvals !== undefined) line.n_approvals = e.n_approvals;
    if (e.n_away !== undefined) line.n_away = e.n_away;
    if (e.has_pointer !== undefined) line.has_pointer = e.has_pointer;
    if (e.n_checkpoint !== undefined) line.n_checkpoint = e.n_checkpoint;
    if (e.n_stale !== undefined) line.n_stale = e.n_stale;
    if (e.n_lesson !== undefined) line.n_lesson = e.n_lesson;
    if (e.lessons !== undefined) line.lessons = e.lessons;
    if (e.ledger_capped !== undefined) line.ledger_capped = e.ledger_capped;
    if (e.stored_len !== undefined) line.stored_len = e.stored_len;
    if (e.delivered_len !== undefined) line.delivered_len = e.delivered_len;
    if (e.offset !== undefined) line.offset = e.offset;
    if (e.char_class !== undefined) line.char_class = e.char_class;
    if (e.bytes !== undefined) line.bytes = e.bytes;
    if (e.stop_budget_ms !== undefined) line.stop_budget_ms = e.stop_budget_ms;
    if (e.budget_cut !== undefined) line.budget_cut = e.budget_cut;
    if (e.error_class !== undefined) line.error_class = e.error_class;
    appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  } catch {
    // event logging must never fail a hook or print anything
  }
}

/** .log -> .1 -> .2 -> .3 (dropping the old .3); caller checked the size. */
function rotateLog(file: string): void {
  for (let i = ROTATE_KEEP; i >= 1; i--) {
    const src = i === 1 ? file : `${file}.${i - 1}`;
    const dst = `${file}.${i}`;
    if (!existsSync(src)) continue;
    if (existsSync(dst)) rmSync(dst, { force: true });
    renameSync(src, dst);
  }
}

/**
 * The {ts, hook, event, ok, error_class} of the last n JSON log lines
 * (newest last), unreadable file = []. Projection is exhaustive: no other
 * field can leave through this reader (O3/F-T8-4: raw lines are never
 * re-served).
 */
export function readLogTail(
  config: LogTarget,
  n = 5,
): { ts: string; hook: string; event: string; ok: boolean; error_class?: string }[] {
  const out: { ts: string; hook: string; event: string; ok: boolean; error_class?: string }[] = [];
  try {
    const lines = readFileSync(join(config.stateDir, "log", `${config.workspace}.log`), "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "");
    for (const l of lines.slice(-n * 3)) {
      try {
        const o = JSON.parse(l) as Record<string, unknown>;
        if (typeof o.ts !== "string" || typeof o.hook !== "string" || typeof o.event !== "string") continue;
        out.push({
          ts: o.ts,
          hook: o.hook,
          event: o.event,
          ok: o.ok === true,
          ...(typeof o.error_class === "string" ? { error_class: o.error_class } : {}),
        });
      } catch {
        // a non-JSON (legacy) line is skipped, never echoed
      }
    }
    return out.slice(-n);
  } catch {
    return out;
  }
}

/**
 * Log a disabled-by-bad-config line to `<base>/log/_config.log` (ADR-0001,
 * review T1 F2), where `<base>` is HONCHO_STATE_DIR when it is an absolute
 * path, else $HOME/.openrig-honcho, else nothing happens at all.
 *
 * At most one line per distinct reason per hour, judged against the file's
 * last line. Never throws; stdout/stderr stay empty. The reason carries the
 * variable name and rule only - never a value.
 */
export function logConfigProblem(
  env: Record<string, string | undefined>,
  hook: string,
  reason: string,
): void {
  try {
    const stateDir = (env.HONCHO_STATE_DIR ?? "").trim();
    const home = (env.HOME ?? "").trim();
    let base = "";
    if (stateDir.startsWith("/")) base = stateDir;
    else if (home !== "") base = join(home, ".openrig-honcho");
    if (base === "") return;

    const dir = join(base, "log");
    // S1 F-SEC1-5: the dir 0700 and the file 0600, on create AND on reuse
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const file = join(dir, "_config.log");

    if (lastLineHasSameRecentReason(file, reason)) return;
    appendFileSync(
      file,
      `${JSON.stringify({ ts: new Date().toISOString(), hook, reason })}\n`,
      "utf8",
    );
    chmodSync(file, 0o600);
  } catch {
    // config logging must never fail a hook or print anything
  }
}

function lastLineHasSameRecentReason(file: string, reason: string): boolean {
  let content = "";
  try {
    content = readFileSync(file, "utf8");
  } catch {
    return false;
  }
  const lines = content.trimEnd().split("\n").filter((l) => l.trim() !== "");
  const last = lines[lines.length - 1];
  if (last === undefined) return false;
  try {
    const obj = JSON.parse(last) as { ts?: string; reason?: string };
    if (obj.reason !== reason || typeof obj.ts !== "string") return false;
    const tsMs = Date.parse(obj.ts);
    return Number.isFinite(tsMs) && Date.now() - tsMs < 3600_000;
  } catch {
    return false;
  }
}
