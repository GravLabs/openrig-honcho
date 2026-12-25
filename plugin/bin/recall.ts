// T14d-2 (ADR-0009) as rewired by T16b (ADR-0011 decisions 1, 2, 3, 7): the
// recall hook. A synchronous UserPromptSubmit hook that runs BEFORE the async
// writer: when the prompt is a same-rig peer message, QUERY what the rig's
// memory holds that is RELEVANT to the message body - three parallel
// conclusions queries inside a 2.5 s wall budget - and print it as
// additionalContext. Silent on every failure path (S1), exit 0 always,
// nothing on stderr, exactly one log event per run. Model: session-start.ts
// (prints additionalContext inside a budget) and user-prompt.ts (stdin,
// config, kill switch).
//
// Gate order (ADR-0011 decisions 3-4): not a peer sender -> "not-peer";
// sender of another rig -> "not-rig"; acknowledgement-shaped body -> "terse"
// - all three before any network. The context floor, the duplicate/trivia
// filters and the counts live in src/recall.ts; the counts reach the log
// line here (decision 7).
//
// HONCHO_RECALL: "off" (trimmed, case-insensitive) disables this hook only -
// exit 0, nothing logged, nothing fetched, like the kill switch. Any other
// value or unset is on. It lives here, not in env.ts Config: the flag means
// nothing to any other hook, and Config is the shared contract every hook
// fixture builds.
import { attribute, stripLeadingReminders, type Attribution } from "../src/attribute.ts";
import type { Config } from "../src/env.ts";
import { isKillSwitch, loadConfig } from "../src/env.ts";
import { fetchQueuePointerRow, outboxDelivered } from "../src/daemon.ts";
import { pointerLessons } from "../src/lessons.ts";
import { MARK_MIN_LEFT_MS, changedSince } from "../src/changed.ts";
import { parseEnvelope } from "../src/envelope.ts";
import { appendHeld, heldPath } from "../src/held.ts";
import { clearNotes, renderNotesBlock, takeNotes } from "../src/notes.ts";
import { createClient } from "../src/honcho.ts";
// O2/F-G (ADR-0017): the claim-time pointer, moved to THIS synchronous hook
// (the async writer's stdout cannot reach the turn).
import { searchSnapshot } from "../src/mcp.ts";
import { openIndexRO, query as queryKw } from "../src/kwindex.ts";
import { openFastRO, query as queryFast, fastRecallItems } from "../src/fastindex.ts";
import { isLocked } from "../src/lock.ts";
import { fuseRrfIds } from "../src/kwfuse.ts";
import { qitemIdFromNudge } from "../src/nudge.ts";
import {
  POINTER_BUDGET_MS,
  pointerArm,
  pointerBlock,
  pointerItems,
  pointerQuery,
  whyHistorySummary,
  withheldMemory,
} from "../src/pointer.ts";
import { bindEventFields, errorClassFrom, logConfigProblem, logEvent, modelFromInput } from "../src/log.ts";
import { normalizeMission, readRigMission, readSeatState, seatStatePath } from "../src/missions.ts";
import { takeOnce } from "../src/once.ts";
import { parseEntry } from "../src/ledger.ts";
import { recordShown, shownEntry } from "../src/shown.ts";
import { saveTurn, turnFrom } from "../src/turn.ts";
import {
  isTerseBody,
  nextSeen,
  recallPairs,
  recallQueryText,
  recallSender,
  recallSkip,
  renderRecall,
  type RecallItem,
} from "../src/recall.ts";
import { knownTermsFromRollout, knownTermsFromTranscript, readTranscriptTail } from "../src/terms.ts";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
// C2 (ADR-0016): shared stdin seam + the one output writer. UserPromptSubmit
// fields are identical on both harnesses (probe C1 §1); --harness is accepted
// and needs no mapping here.
import { readStdin, resolveHarness, writeHookJson, type Harness } from "../src/harness.ts";
import { harnessUnknownWithSettings, readSettingsFile } from "../src/settings.ts";

/** ADR-0009 decision 4: the whole fetch phase holds to 2.5 s of wall time -
 * the client caps its own timeout here AND the race is the outer wall.
 * ADR-0011 decision 1: the three queries share this ONE budget.
 * T16g (architect 18:55Z): at the wall the hook renders the queries that
 * already finished (partial count + timeout flag); silence only when none
 * did - see the fetch section below. */
const FETCH_BUDGET_MS = 2500;
const BUDGET: unique symbol = Symbol("recall-budget");

// C5a: takes the MERGED env - a Codex settings file can carry HONCHO_RECALL.
const recallOff = (env: Record<string, string | undefined>): boolean =>
  (env.HONCHO_RECALL ?? "").trim().toLowerCase() === "off";

const seenPath = (cfg: Config): string =>
  seatStatePath(cfg.stateDir, cfg.workspace, cfg.peer).replace(/\.json$/, ".recall.json");

interface SeenFile {
  session?: string;
  ids: string[];
  /** ADR-0011 decision 2 (T16b): hashes beside ids. An OLD ids-only file
   * still loads - absent hashes are simply "none". */
  hashes: string[];
}

/** Missing or bad file = no seen state (a first run, not an error). */
function readSeen(file: string): SeenFile | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof raw === "object" && raw !== null) {
      const o = raw as { session?: unknown; ids?: unknown; hashes?: unknown };
      if (Array.isArray(o.ids) && o.ids.every((x) => typeof x === "string")) {
        return {
          ...(typeof o.session === "string" ? { session: o.session } : {}),
          ids: o.ids as string[],
          hashes:
            Array.isArray(o.hashes) && o.hashes.every((x) => typeof x === "string")
              ? (o.hashes as string[])
              : [],
        };
      }
    }
  } catch {
    // unreadable or unparsable: start without seen state
  }
  return undefined;
}

/** 0600, written atomically (temp + rename). A separate file from the seat
 * state on purpose: the async writer hook rewrites that one at the same
 * moment, and two writers on one file lose updates. */
function writeSeen(file: string, state: { session: string; ids: string[]; hashes: string[] }): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify(state));
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

/** The shown-arm search shared by both F-K drivers (the peer-path join and
 * the skip-path attempt). Every silent outcome logs one pointer=none line;
 * a real block prints the block plus the pointer=shown line. With
 * silentExit=true (the skip path) there is NO recall to fall back to, so
 * even a thrown search ends the run after its none line; with
 * silentExit=false (the peer join) a thrown search logs and RETURNS so
 * ordinary recall still renders - the pointer never silences memory.
 * V5 (ADR-0019 d5): the row's risk text (summary + first body line, both
 * bounded by the fetch) may add up to two lesson lines beside the block -
 * local disk reads only, inside this same 1 s wall. The HELD arm never
 * reaches this function, so held runs show no lessons either; the log
 * carries a lessons COUNT, never lore text. When the pointer itself has
 * nothing to show, the lessons still show (DECISION on the row: the risky
 * moment is the trigger) - stated for the architect's ruling. */
/** v0.5.9: the seat's folder for changed-since marks (hook payload cwd). */
let seatCwd: string = process.cwd();

/** v0.6.4 S1c (ADR-0024 D5): this run's pending tool-notes block ("" =
 * none) and where the file lives, read once in main before any gate can
 * exit. Same idiom as seatCwd: this bin runs one prompt and exits. A run
 * that exits before printing (a gate, a duplicate, garbage stdin, a held
 * arm) keeps the notes for the next printing run - shown once, never twice. */
let notesBlock = "";
let notesCtx: { stateDir: string; workspace: string; peer: string } | null = null;

/** This run's ONE output line, with the notes block composed when pending;
 * the notes file is cleared once the block went out (shown once). With no
 * notes pending the bytes are exactly the input text. */
async function emitContext(text: string): Promise<void> {
  const out = notesBlock === "" ? text : text === "" ? notesBlock : `${text}\n\n${notesBlock}`;
  writeHookJson("UserPromptSubmit", out);
  // v0.6.5 B (ADR-0026 d2): a run that printed notes carries their COUNT on
  // its ONE event line - bound AFTER the write (fix 1: a failed print must
  // not leave the count claiming a print that failed), and every printing
  // path logs after this point, so the bind always lands on the single line
  if (notesBlock !== "" && notesCtx !== null) {
    bindEventFields({ notes: notesBlock.split("\n").length - 1 });
  }
  // the clear runs only after a successful write: a synchronous write
  // failure leaves the aside intact and the notes owed (fix 1)
  if (notesCtx !== null) {
    const ctx = notesCtx;
    notesBlock = "";
    notesCtx = null;
    await clearNotes(ctx.stateDir, ctx.workspace, ctx.peer);
  }
}

/** v0.6.5 B (ADR-0026 d2): the ONE shared exit every path after takeNotes
 * goes through - pending notes print on ANY prompt (labelled, once, the
 * aside cleared), then the run's ONE event line is written with everything
 * the run knows. With no notes pending the stdout and the event line are
 * exactly today's (done-when 2). The ONE exception is unparseable stdin
 * (printNotes:false): its notes stay in the aside for the next printing run
 * (done-when 3). Never two JSON outputs: emitContext clears the block, so a
 * run that already printed composes nothing here (done-when 5). */
async function finishRun(logOnce: () => void, opts: { printNotes?: boolean } = {}): Promise<void> {
  // v0.6.5 B fix 1 (architect 17:17Z): finishRun NEVER throws. A failed
  // print keeps the notes owed (emitContext clears only after a successful
  // write, so the aside survives a synchronous failure); a failed log is
  // swallowed; process.exit(0) is ALWAYS reached - the hook can never end
  // in an unhandled rejection from a second throw inside the main catch.
  if (opts.printNotes !== false && notesBlock !== "" && notesCtx !== null) {
    try {
      await emitContext("");
    } catch {
      // the print failed: the run still exits clean, notes stay owed
    }
  }
  try {
    logOnce();
  } catch {
    // the event line is a bonus; the run still exits 0, silently
  }
  // Promise<void>, not Promise<never>: with 'process' unresolved (the repo's
  // missing-node-types noise class) tsc cannot prove the exit, and a never
  // return with a reachable end point is itself a new baseline instance. At
  // runtime this ALWAYS exits - callers never continue past it.
  process.exit(0);
}

async function pointerSearchExit(
  c: Config,
  nudgeId: string,
  row: { summary: string; querySource: string; firstBodyLine: string },
  tN: number,
  t0: number,
  logP: (over: Record<string, unknown>) => void,
  silentExit: boolean,
  harness: Harness = "claude",
  /** B10 (ADR-0022 d3): the hook session, for the shown-state file. */
  session: string = "",
): Promise<void> {
  // V5: lesson lines ride this run (shown arm only). Local IO only - any
  // failure inside pointerLessons is a silent empty block.
  // v0.5.9: a lesson naming files that changed since its date says so - only
  // while the pointer budget still has room for the git call
  const lessons = pointerLessons(c, `${row.summary}\n${row.firstBodyLine}`, undefined, (items) =>
    POINTER_BUDGET_MS - (Date.now() - tN) >= MARK_MIN_LEFT_MS ? changedSince(seatCwd, items, Date.now()) : new Map(),
  );
  const lessonFields = lessons.count > 0 ? { lessons: lessons.count } : {};
  const pQuery = pointerQuery(row.querySource);
  if (pQuery === "") {
    if (lessons.count > 0) {
      await emitContext(lessons.text);
      // v0.6.5 B: the shared exit - notes pending still print (the lessons
      // emit above already composed them; finishRun then only logs)
      await finishRun(() => logP({ n_items: 0, ...lessonFields }));
    }
    await finishRun(() => logP({}));
  }
  const rem = POINTER_BUDGET_MS - (Date.now() - tN);
  if (rem <= 50) {
    // the row fetch already spent the wall: silence, never a delay
    // past the budget (the reviewer's exit-wall pin). v0.6.5 B: pending
    // notes still print on this exit too.
    await finishRun(() => logP({ error_class: "timeout" }));
  }
  try {
    const pClient = createClient({
      url: c.url,
      workspace: c.workspace,
      apiKey: c.apiKey,
      timeoutMs: c.timeoutMs,
    });
    // K3 (ADR-0028 d3 + amendment 1 A): the pointer gets the fusion through
    // the shared searchSnapshot; recall's own path stays unfused until K4.
    const snap = await searchSnapshot(pClient, c, pQuery, undefined, rem, false, true);
    if (snap.unfinished === snap.total) {
      // v0.6.5 B: the shared exit - pending notes still print (pointer-
      // silent), then this run's one line.
      await finishRun(() => logP({ ...(snap.wallHit ? { error_class: "timeout" } : {}) }));
    }
    // v0.6.3 S1a (ADR-0024 D5): the pointer is a surface seats ACT on - ended
    // memories (retired, superseded, used-with-closed-row through the
    // snapshot's superseded map, and retire entries) are dropped BEFORE the
    // count, BEFORE titles, and before the changed-files marks are keyed:
    // the marks ride the FILTERED memory index, which is the index
    // pointerItems sees. search is NOT changed - it is where seats ask.
    // v0.6.4 S2 (ADR-0024 D7): withheldMemory adds the in-force entries
    // whose based_on source has ended - same rule, same place.
    const memories = snap.memories.filter((m) => !withheldMemory(String(m.content ?? ""), snap.superseded));
    const count = memories.length + snap.messages.length;
    // V2 (ADR-0019 d2): the title class comes from the array the item came
    // from - conclusions are model products, messages verbatim seat words.
    // v0.5.5: keep the snapshot's per-memory class and ledger marks.
    // v0.5.9: titles say when files they name changed since - one local git
    // call, only when the pointer budget still has room for it
    const changed = new Map<number, number>();
    if (POINTER_BUDGET_MS - (Date.now() - tN) >= MARK_MIN_LEFT_MS) {
      const marks = changedSince(
        seatCwd,
        // S1a: the FILTERED list - the map keys are the indices pointerItems
        // will see, so a dropped entry can never hand its mark to another.
        memories.map((m, i) => ({ id: String(i), text: String(m.content ?? ""), at: String(m.created_at ?? "") })),
        Date.now(),
      );
      for (const [k, v] of marks) changed.set(Number(k), v);
    }
    const items = pointerItems({ ...snap, memories }, changed);
    // A2 (ADR-0026 d1): the marks state rides into the block - pointerBlock
    // adds the ended-entries line ONLY when a decision/approval title
    // actually makes it in; marks ok, no leader (undefined) or no such title
    // leaves the block byte-identical. The architect's note (17:57Z): the
    // line belongs in the block itself, before emitContext - not in the
    // lessons compose and not as a second emit.
    // A2 (ADR-0029 d3): a why/history summary offers ask beside the call
    const offerAsk = whyHistorySummary(row.summary);
    const text = pointerBlock(
      pQuery,
      count,
      items,
      harness,
      snap.marksState !== undefined && snap.marksState !== "ok",
      offerAsk,
    );
    // V5: the lesson lines ride beside the block (or alone when the block
    // is empty - the DECISION in the header). With no lessons the bytes and
    // the event line are today's, byte for byte.
    const composed = [text, lessons.text].filter((s) => s !== "").join("\n");
    if (composed === "") {
      // v0.6.5 B: the shared exit - pending notes still print (pointer-
      // silent), then this run's one line.
      await finishRun(() => logP({ n_items: count, ...lessonFields, ...(snap.kwHits > 0 ? { kw_hits: snap.kwHits } : {}) }));
    }
    // B10 (ADR-0022 d3, amended after review R27): the ids this pointer
    // showed - the ids of items whose title made it into the block. The
    // claimed row's OWN qitem id is excluded by design: the seat already
    // holds that row, so recording it would let every pointer hand-off
    // self-credit as used (amendment: never record the id of the row the
    // seat currently holds as shown). Ledger items classify by their entry
    // header (decision/approval; a status entry is never recorded); message
    // items never count; derived and pre-v0.5.5 items are conclusions under
    // their server id. Ids only.
    const shownEntries: string[] = [];
    if (text !== "") {
      for (const it of items) {
        const iid = typeof it.id === "string" ? it.id : "";
        if (iid === "" || !text.includes(iid) || it.kind === "message") continue;
        if (it.trust === "authoritative" || it.trust === "recorded") {
          const p = parseEntry(String(it.content ?? ""));
          if (p.kind === "decision" || p.kind === "approval") {
            const e = shownEntry(p.kind, p.id);
            if (e !== undefined) shownEntries.push(e);
          }
        } else {
          const e = shownEntry("conclusion", iid);
          if (e !== undefined) shownEntries.push(e);
        }
      }
    }
    const shownList = [...new Set(shownEntries)];
    await recordShown(c.stateDir, c.workspace, session, shownList);
    await emitContext(composed);
    // v0.6.5 B: the shared exit (the emit above already composed and
    // cleared any pending notes - finishRun then only logs)
    await finishRun(() => {
      logEvent(c, {
        hook: "recall",
        event: "pointer",
        ok: true,
        ms: Date.now() - t0,
        pointer: text !== "" ? "shown" : "none",
        n_items: count,
        qitem: nudgeId,
        // K3: keyword items in the pointer's result, count only, only when > 0
        ...(snap.kwHits > 0 ? { kw_hits: snap.kwHits } : {}),
        // A2: the ask offer rode the call line, count only
        ...(offerAsk && text !== "" ? { offer_ask: 1 } : {}),
        ...lessonFields,
        ...(shownList.length > 0 ? { shown: shownList } : {}),
      });
    });
  } catch {
    const fields = { error_class: "other", ...lessonFields };
    // v0.6.5 B: the silent (skip-path) exit goes through the shared path -
    // pending notes still print; the peer join logs and RETURNS so ordinary
    // recall still renders (its notes print at a later exit, never lost).
    if (silentExit) await finishRun(() => logP(fields));
    else logP(fields);
  }
}

/** v0.5.5: the turn record on a recall-off seat - same attribution as the
 * main path, nothing logged, never throws. Plugin off = nothing written. */
function recordTurnQuiet(env: Record<string, string | undefined>, raw: string): void {
  try {
    const c = loadConfig(env);
    if (!c.enabled) return;
    let input: { prompt?: unknown; session_id?: unknown } = {};
    let parsed = true;
    try {
      input = JSON.parse(raw) as typeof input;
    } catch {
      parsed = false; // R19 F-N1: unparseable stdin records automation
    }
    const prompt = parsed && typeof input.prompt === "string" ? input.prompt : "";
    const attr: Attribution = parsed ? attribute(prompt, attrCtx(c)) : { kind: "skip" };
    saveTurn(c.stateDir, c.workspace, c.peer, turnFrom(attr, prompt, new Date().toISOString(), typeof input.session_id === "string" ? input.session_id : undefined));
  } catch {
    // best effort: no record = approvals fail closed
  }
}

/** The attribution context recall and the turn record share. */
function attrCtx(cfg: Config): Parameters<typeof attribute>[1] {
  return {
    selfPeer: cfg.peer,
    ownerPeer: cfg.ownerPeer,
    rig: cfg.rig ?? cfg.workspace,
    recordAutomation: cfg.recordAutomation,
    isExistingPath: (p) => {
      try {
        return existsSync(p);
      } catch {
        return false;
      }
    },
  };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  // C2b (review F3): the flag; C4 (review F2): the harness selects which
  // transcript format the novelty filter reads. C2c (review F4): the flag
  // rides this run's ONE event line, bound here.
  const { harness, flagUnknown } = resolveHarness(process.argv.slice(2));
  if (flagUnknown) bindEventFields({ harness_unknown: 1 });
  // O1: exactly one structured event per hook run (see user-prompt.ts)
  let cfg: Config | null = null;
  try {
    const raw = await readStdin(2000);
    // C5a (ADR-0016 decision 9): settings file under the environment (see
    // session-start.ts); a broken file = plugin off for this run, exit 0.
    // The merge runs BEFORE the recall-off check: the flag can be set in the
    // file, and it reads the merged value exactly like a real variable.
    let env: Record<string, string | undefined> = process.env;
    if (harness === "codex") {
      const s = readSettingsFile(process.argv.slice(2));
      if (s.problem !== null) {
        logConfigProblem(process.env, "UserPromptSubmit", s.problem);
        process.exit(0);
      }
      env = { ...s.vars, ...process.env };
    }
    // C5a2 (review O2): an unresolved --harness next to --settings IS the
    // cause; name it instead of blaming the missing URL.
    const harnessProblem = harnessUnknownWithSettings(process.argv.slice(2), flagUnknown);
    if (harnessProblem !== null) {
      logConfigProblem(process.env, "UserPromptSubmit", harnessProblem);
      process.exit(0);
    }
    if (recallOff(env)) {
      // v0.5.5: the turn record is an authority record, not recall - an
      // approval needs it even on a seat with recall off. Silent, unlogged.
      recordTurnQuiet(env, raw);
      process.exit(0); // off for this hook only: silent, unlogged
    }
    const loaded = loadConfig(env);
    if (!loaded.enabled) {
      if (!isKillSwitch(loaded.reason)) {
        logConfigProblem(process.env, "UserPromptSubmit", loaded.reason);
      }
      process.exit(0);
    }
    cfg = loaded;
    // v0.6.5 B (ADR-0026 d2): one const capture for the finishRun closures
    // below - the narrowing does not flow into a closure, and tsc counts
    // each new possibly-null cfg instance as a new error (the file's cast
    // idiom, same as c0 below).
    const cMain = cfg as Config;
    // T15a (ADR-0010 decision 2): the once-guard - a duplicate copy of this
    // event (two installs, byte-identical stdin) leaves silently. The
    // HONCHO_RECALL flag and the kill switch above are checked first: off
    // means off, unlogged, exactly as before.
    let input: { prompt?: unknown; session_id?: unknown; transcript_path?: unknown; cwd?: unknown; model?: unknown } = {};
    let parsed = true;
    try {
      input = JSON.parse(raw) as typeof input;
    } catch {
      parsed = false;
    }
    // ADR-0022 decision 1: Codex's UserPromptSubmit input carries the model
    // id (probe 2026-11-26); Claude's does not - absent on its lines. Bound
    // before the once-guard so every line this run can write knows it.
    if (parsed) {
      const model = modelFromInput(input.model);
      if (model !== undefined) bindEventFields({ model });
    }
    // v0.5.9 (R22 F-S2): changed-since marks read the seat's own folder, the
    // hook payload's cwd (as the digest does); the process folder only when absent
    if (parsed && typeof input.cwd === "string" && input.cwd !== "") seatCwd = input.cwd;
    // ADR-0009 decision 1: the same parser and context the writer uses.
    // T16b item 6: cfg.rig (loadConfig, from OPENRIG_SESSION_NAME) so writer
    // and recall always attribute the same rig; workspace only as fallback.
    const turnPrompt = parsed && typeof input.prompt === "string" ? input.prompt : "";
    const attr: Attribution = parsed ? attribute(turnPrompt, attrCtx(cfg)) : { kind: "skip" };
    // v0.5.5 (ADR-0019 amended 2026-11-14): where this turn came from, for
    // remember's owner-approval check - BEFORE the once-guard and every exit
    // below (review R19 F-N1: a bail must never leave the previous turn's
    // record answering). Unparseable stdin records automation, never owner.
    // A duplicate copy writes the same record again: idempotent.
    saveTurn(cfg.stateDir, cfg.workspace, cfg.peer, turnFrom(attr, turnPrompt, new Date().toISOString(), typeof input.session_id === "string" ? input.session_id : undefined));
    if (!takeOnce(cfg.stateDir, cfg.workspace, "recall", raw)) {
      logEvent(cfg, { hook: "recall", event: "duplicate-run", ok: true, ms: Date.now() - t0 });
      process.exit(0);
    }
    // v0.6.4 S1c: the tool notes of earlier turns - local IO only, inside
    // this hook's budget, never failing the run. Read AFTER the once-guard:
    // a duplicate copy of the same event must not clear or show them.
    try {
      // captured once, before the await: this repo's tsc count treats every
      // new 'cfg' possibly-null instance as a new error (the baseline already
      // carries the pre-existing ones); the cast is exact - cfg is assigned
      // above and the kill-switch paths exited
      const c0 = cfg as Config;
      notesBlock = renderNotesBlock(await takeNotes(c0.stateDir, c0.workspace, c0.peer));
      if (notesBlock !== "") notesCtx = { stateDir: c0.stateDir, workspace: c0.workspace, peer: c0.peer };
    } catch {
      notesBlock = "";
    }
    if (!parsed) {
      // garbage stdin: nothing to recall. v0.6.5 B (done-when 3): this exit
      // does NOT print - the taken notes stay in the aside for the next
      // printing run (neither printed nor lost).
      await finishRun(
        () => logEvent(cMain, { hook: "recall", event: "error", ok: false, ms: Date.now() - t0, bytes: 0, n_items: 0, error_class: "parse" }),
        { printNotes: false },
      );
    }
    const sender = recallSender(attr, cfg.peer);
    // F-K (O8, R17) + F-G (O6, R15 Part 2, architect ruling 08:18Z).
    // What F-K changed is the ARM SUBJECT only: a prompt is a pointer
    // subject when the nudge BODY matches, whatever the sender kind. R17
    // read the real hand-off shapes off this host's outbox - From: <the
    // writing seat> (kind=peer, and kind=peer sameRig=false when the rig
    // names differ) and From: daemon@kernel (kind=skip) - and the old gate
    // demanded kind=automation or a peer literally named "daemon", so with
    // the shipped default the pointer armed for NEITHER shape: inert for
    // every ordinary hand-off. The safety is the four network gates, not
    // the sender kind: the daemon answered the row, the row's
    // destinationSession is exactly this seat, the delivery record matches
    // this exact prompt (N5), and the holdout coin says shown. F-G is
    // unchanged: the pointer's output rides the SYNCHRONOUS line (async
    // stdout cannot reach the turn) and every non-shown case keeps today's
    // line byte-exact. Both arms read the row (09:55Z: held needs the
    // gates to mark its line - a line carries pointer=shown, held or
    // none); the marker is gated on the four gates, the route on shown
    // too. (c) On the peer path the row fetch runs IN PARALLEL with
    // recall's own fetch - recall never waits on the daemon (ADR-0012
    // decision 4) - and whichever of the row verdict and the fetch phase
    // lands first decides, so the worst case stays at today's
    // FETCH_BUDGET_MS wall and a hanging daemon can never add its timeout
    // in series; the retrieval, when the pointer owns the prompt, is the
    // same searchSnapshot the shown search(...) call performs, under one
    // POINTER_BUDGET_MS wall shared with the row fetch (getJson caps
    // itself at 1 s); silence on every non-shown outcome.
    const pSession = typeof input.session_id === "string" ? input.session_id : "";
    const pPrompt = typeof input.prompt === "string" ? input.prompt : "";
    const nudgeHeader = parseEnvelope(stripLeadingReminders(pPrompt));
    // kind=skip carries no content (attribute.ts union): its nudge body is
    // inside the envelope and only parseEnvelope can see it. For every
    // other kind attr.content already IS that body, and NUDGE_RE anchors
    // at ^, so a quoted or forwarded nudge (VF1) still misses it - an
    // accidental mention of the nudge text cannot arm the pointer.
    const nudgeId = qitemIdFromNudge(
      attr.kind === "skip" ? (nudgeHeader?.body ?? "") : attr.content,
    );
    const pointerSubject = nudgeId !== null;
    const pointerArmNow =
      pointerArm(pSession, pPrompt, cfg.recallHoldout ?? 0) === "shown" ? "shown" : "held";
    let heldMarker = false; // set when a held hand-off's own line must carry the arm
    const tN = Date.now();
    const rowP =
      pointerSubject && nudgeId !== null
        ? Promise.race([
            fetchQueuePointerRow(cfg.daemonUrl, nudgeId),
            // belt and braces: getJson caps at DAEMON_TIMEOUT_MS, this caps
            // the whole read so neither pointer driver below can outlive
            // the budget
            new Promise<null>((resolve) => {
              setTimeout(() => resolve(null), POINTER_BUDGET_MS);
            }),
          ])
        : null;
    // N5 (O7, second security pass): the nudge body and the row addressee
    // are not OpenRig's DELIVERY record. The fourth gate is the writer's own
    // outbox match (ADR-0012 decision 2) against this exact prompt, fetched
    // IN PARALLEL with the row read (and, on the peer path, with recall's
    // fetches) - the sender is the envelope's own From. Self-capped like
    // rowP (a hung daemon adds nothing in series); unanswered or no match
    // means the ordinary line for BOTH arms (ruling (b) shape, and the held
    // marker stays honest: an unproven hand-off is not marked as one).
    const nudgeHeaderFrom = nudgeHeader?.from;
    const outboxP =
      pointerSubject && cfg.daemonUrl !== undefined && nudgeHeaderFrom !== undefined
        ? Promise.race([
            outboxDelivered(
              cfg.daemonUrl,
              nudgeHeaderFrom,
              cfg.sessionName,
              pPrompt,
              new Date().toISOString(),
            ),
            new Promise<false>((resolve) => {
              setTimeout(() => resolve(false), POINTER_BUDGET_MS);
            }),
          ])
        : null;
    if (sender === null) {
      // not a same-rig peer message: no recall network (the writer records
      // it). ADR-0011 decision 3: another rig logs its own reason.
      // F-K (O8): BOTH real hand-off shapes arrive HERE - a daemon wake or
      // system envelope is kind=skip, and a seat hand-off whose rig differs
      // from cfg.rig is kind=peer sameRig=false (the dev-review probe arm;
      // the same-rig seat hand-off takes the peer join below instead). So
      // the pointer gets its chance BEFORE the skip exit, same four gates,
      // same single POINTER budget, still one event per run:
      // - every gate + shown arm + a real block: the pointer line REPLACES
      //   the skip line and the block prints;
      // - every gate + held arm: the skip line UNCHANGED plus pointer=held
      //   (O6 09:55Z: the marker rides the line this run produces; the
      //   asymmetry vs the peer path - where the held arm still renders
      //   ordinary recall - is inherent: there is no recall on this path);
      // - any gate failing (row silent or unreadable, another addressee, no
      //   delivery record): today's skip line byte-for-byte, no marker.
      const c = cfg;
      const skipEvent = recallSkip(attr, c.peer) ?? "not-peer";
      const logSkipPointer = (over: Record<string, unknown>): void => {
        logEvent(c, {
          hook: "recall",
          event: "pointer",
          ok: true,
          ms: Date.now() - t0,
          pointer: "none",
          n_items: 0,
          qitem: nudgeId,
          ...over,
        });
      };
      let heldSkip = false;
      if (rowP !== null && nudgeId !== null) {
        const r = await rowP;
        if (r !== null && r.ok && r.destinationSession === c.sessionName) {
          const delivered = outboxP !== null && (await outboxP);
          if (delivered) {
            if (pointerArmNow === "held") {
              heldSkip = true;
            } else {
              // every gate + shown: the pointer owns this run, shown or
              // silent. There is no recall here to fall back to, so even a
              // thrown search ends with this run's one pointer line.
              await pointerSearchExit(c, nudgeId, r, tN, t0, logSkipPointer, true, harness, pSession);
              process.exit(0); // pointerSearchExit always exits; TS signpost
            }
          }
        }
      }
      // v0.6.5 B: the shared exit - pending notes print on this skip too
      // (owner / other-rig / automation / pointer-held prompts)
      await finishRun(() => {
        logEvent(c, {
          hook: "recall",
          event: skipEvent,
          ok: true,
          ms: Date.now() - t0,
          ...(heldSkip ? { pointer: "held" } : {}),
        });
      });
    }
    if (attr.kind === "peer" && isTerseBody(attr.content)) {
      // ADR-0011 decision 4: an acknowledgement body has nothing to search.
      // v0.6.5 B: the shared exit - pending notes still print.
      await finishRun(() => logEvent(cMain, { hook: "recall", event: "terse", ok: true, ms: Date.now() - t0 }));
    }
    const query = recallQueryText(attr.content);
    const queryChars = query.length;
    const mission = normalizeMission(readRigMission(cfg.stateDir, cfg.workspace).mission);
    // ADR-0011 decision 1: three pairs - self about sender, scope about
    // sender (both feed "About"), self about self (feeds "You, earlier").
    const pairs = [
      ...recallPairs(cfg.peer, sender, mission),
      { observer: cfg.peer, observed: cfg.peer },
    ];
    // ADR-0011 decision 2: the seat's recorded context start, if any; a
    // missing seat state or field leaves the 30-minute fallback in play.
    const seat = readSeatState(seatStatePath(cfg.stateDir, cfg.workspace, cfg.peer));
    const contextStart =
      typeof seat?.context_start === "string" ? seat.context_start : undefined;
    const client = createClient({
      url: cfg.url,
      workspace: cfg.workspace,
      apiKey: cfg.apiKey,
      timeoutMs: Math.min(cfg.timeoutMs, FETCH_BUDGET_MS),
    });
    // T16g item 2 (architect ruling 18:55Z): RENDER WHAT FINISHED. Each of
    // the three queries records its own result the moment it answers; when
    // the wall fires, the finished ones render and the unfinished are only
    // counted (partial = did not produce an answer, plus a timeout flag on
    // the event). Silence remains when NOTHING finished: one slow pair now
    // costs one section, not the whole block (replaces review's R1 premise -
    // the shared embedding host spiking can no longer switch recall off
    // exactly when it is busy).
    // K4 (ADR-0028 amendment 1 A/F): keyword-first on the two sender pairs -
    // the SAME pairs and the SAME question text recall sends to Honcho. Local
    // and milliseconds, done before the fetches start, so a slow Honcho still
    // leaves keyword hits inside the wall. Read-only open, skip while a
    // writer holds the lock; missing/corrupt/locked = no keyword list.
    const kwItems: { id: string; content: string; at: string; pairIdx: number }[] = [];
    if (cfg.keyword !== false) {
      const h = openIndexRO(cfg.stateDir, cfg.workspace, cfg.peer);
      if (h !== null && !isLocked(h.dir)) {
        try {
          [0, 1].forEach((i) => {
            const p = pairs[i];
            for (const hit of queryKw(h, `${p.observer}>${p.observed}`, query, 20)) {
              kwItems.push({ id: hit.id, content: hit.content, at: hit.created_at, pairIdx: i });
            }
          });
        } finally {
          h.close();
        }
      }
    }
    // F2 (ADR-0031 d3 + d5): the fast-tier query runs FIRST, local and
    // sub-ms, before the fetches. Only other seats' hits: a fast hit from
    // this seat never shows. Missing or locked file = no hits.
    const fastItems: { id: string; content: string; at: string }[] = [];
    if (cfg !== null && cfg.fastTier !== false) {
      const fh = openFastRO(cfg.stateDir, cfg.workspace);
      if (fh !== null) {
        try {
          fastItems.push(...fastRecallItems(queryFast(fh, query, 20), cfg.peer));
        } finally {
          fh.close();
        }
      }
    }
    const results: (Awaited<ReturnType<typeof client.queryConclusions>> | undefined)[] =
      pairs.map(() => undefined);
    const allDone = Promise.all(
      pairs.map(async (p, i) => {
        results[i] = await client.queryConclusions({
          query,
          top_k: 4,
          distance: cfg.recallMaxDistance ?? 0.45,
          filters: { observer: p.observer, observed: p.observed },
        });
      }),
    );
    // The fetch wall starts with the fetches (a few ms before the novelty
    // scan now, same absolute deadline for the render race below).
    const wallP = new Promise<typeof BUDGET>((resolve) => {
      setTimeout(() => resolve(BUDGET), FETCH_BUDGET_MS);
    });
    if (rowP !== null) {
      // Choose at the end, part 1 (ruling (c)): the row verdict races the
      // recall fetches. If the fetches answer first the pointer forfeits
      // this prompt - the pending row read dies with the process, so a
      // hanging daemon is free of charge to today's path.
      const winner = await Promise.race([
        rowP.then((r) => ({ kind: "row" as const, r })),
        allDone.then(() => ({ kind: "recall" as const, r: null })),
      ]);
      const c = cfg;
      const logP = (over: Record<string, unknown>): void => {
        logEvent(c, {
          hook: "recall",
          event: "pointer",
          ok: true,
          ms: Date.now() - t0,
          pointer: "none",
          n_items: 0,
          qitem: nudgeId,
          ...over,
        });
      };
      if (
        winner.kind === "row" &&
        winner.r !== null &&
        nudgeId !== null &&
        winner.r.ok &&
        winner.r.destinationSession === c.sessionName
      ) {
        // N5: the row's three gates passed; the fourth is the delivery
        // record. outboxP started with rowP, so this await is at most the
        // remaining headroom of the one POINTER wall, never a serial hop.
        const delivered = outboxP !== null && (await outboxP);
        if (!delivered) {
          // No record, a mismatch, or the daemon did not answer in time:
          // today's recall below, unchanged, with NO marker on this run's
          // line (rulings 08:18Z(b) + 09:55Z read through N5).
        } else if (pointerArmNow === "held") {
          // (b) + 09:55Z: three gates passed and the coin held. Ordinary
          // recall renders unchanged; THIS run's line gets pointer=held so
          // the outcome log can separate held hand-offs from everything
          // else. No separate pointer line - one prompt, one line.
          heldMarker = true;
        } else {
          // every gate passed including the shown arm: the pointer owns
          // this prompt - shown or silent, today's recall is not rendered
          // (its requests, if any are still in flight, die with this
          // exit). A thrown search logs its none line and RETURNS: today's
          // recall, if it answered, still renders (the pointer must never
          // silence memory).
          await pointerSearchExit(c, nudgeId, winner.r, tN, t0, logP, false, harness, pSession);
        }
      }
      // row unreadable, absent, answered for another seat, or the pointer
      // search threw: today's recall below, unchanged (ruling (b)).
    }
    // T19c (ADR-0014 decision 4): the novelty filter's known set, built
    // while the three queries above are already in flight (the row: the
    // read+scan stays out of the network path). The LAST 1 MB (TAIL_BYTES) of the
    // transcript only, from the end; a missing, unreadable or absent
    // transcript_path gives an empty known set - which can never drop an
    // item (every drop needs >= 1 distinctive term in it), i.e. no filter.
    // The minimum block stays on regardless: it is the switch's rule.
    let knownTerms: Set<string> | undefined;
    // C4 (review F2): rollout read failures are reported once, as counts
    // only (no paths, no content), attached to this run's single event.
    const rolloutNote: Record<string, number> = {};
    if (cfg.novel === true) {
      const tp = typeof input.transcript_path === "string" ? input.transcript_path : "";
      const tail = tp !== "" ? readTranscriptTail(tp) : undefined;
      if (harness === "codex") {
        // the same 1 MB tail and grammar, the rollout record shape (C4):
        // user/assistant message text only. Unreadable or bad lines degrade
        // exactly like the Claude path (no terms, no crash).
        const r = knownTermsFromRollout(tail ?? "", attr.content);
        knownTerms = r.known;
        // Only when a path was actually given: with no transcript_path the
        // run had nothing to read, and an empty marker would be noise
        // (architect add-on from the C4 review, 00:51Z).
        if (tp !== "") rolloutNote.rollout_seen = 1; // the Codex novelty path ran at all (C4)
        if (tail === undefined && tp !== "") rolloutNote.rollout_unreadable = 1;
        else if (r.badLines > 0) rolloutNote.rollout_bad_lines = r.badLines;
      } else {
        knownTerms = knownTermsFromTranscript(tail ?? "", attr.content);
      }
    }
    const raced = await Promise.race([allDone, wallP]);
    const wallHit = raced === BUDGET;
    const finished = results.filter(
      (r): r is NonNullable<(typeof results)[number]> => r !== undefined,
    );
    if (wallHit && finished.length === 0 && kwItems.length === 0) {
      // the abandoned requests die with this process (session-start.ts note)
      // v0.6.5 B: the shared exit - pending notes still print (recall-
      // failure), then this run's one line.
      await finishRun(() => logEvent(cMain, { hook: "recall", event: "timeout", ok: false, ms: Date.now() - t0, bytes: 0, n_items: 0, error_class: "timeout", query_chars: queryChars, partial: pairs.length, ...(heldMarker ? { pointer: "held" } : {}) }));
    }
    const failed = finished.find((r) => !r.ok);
    if (!wallHit && failed !== undefined && finished.every((r) => !r.ok)) {
      // all three answered, all failed: the error event (ADR-0011
      // decision 1). O1/X1: class only, never the error string
      // v0.6.5 B: the shared exit - pending notes still print.
      await finishRun(() => logEvent(cMain, {
        hook: "recall",
        event: "error",
        ok: false,
        ms: Date.now() - t0,
        bytes: 0,
        n_items: 0,
        error_class: errorClassFrom(failed.kind, failed.status),
        query_chars: queryChars,
      }));
    }
    // some finished (or all answered, some failed): render from what is
    // here; unfinished and failed are only counted (T16g rule).
    const partial = results.filter((r) => r === undefined || !r.ok).length;
    const toItems = (i: number): RecallItem[] => {
      const r = results[i];
      return r !== undefined && r.ok
        ? r.data.map((c) => ({ id: c.id, content: c.content, at: c.created_at ?? "" }))
        : [];
    };
    let aboutSender = [...toItems(0), ...toItems(1)];
    // K4: fuse BEFORE the existing filters (novelty, shown-once, trivia, the
    // cap, the 2-item rule) so every rule still applies to keyword hits. A
    // wall hit renders the keyword list plus whatever finished.
    if (kwItems.length > 0) {
      const { order } = fuseRrfIds(
        aboutSender.map((it) => it.id),
        kwItems.map((it) => it.id),
      );
      const byId = new Map(aboutSender.map((it) => [it.id, it]));
      const kwById = new Map(kwItems.map((it) => [it.id, it]));
      aboutSender = order.map(
        (id) =>
          byId.get(id) ?? {
            id,
            content: (kwById.get(id) as { content: string }).content,
            at: (kwById.get(id) as { at: string }).at,
          },
      );
    }
    // F2: fuse the fast hits the same way, after the keyword fusion, so the
    // existing filters (novelty, shown-once, trivia, cap) still apply.
    if (fastItems.length > 0) {
      const { order } = fuseRrfIds(
        aboutSender.map((it) => it.id),
        fastItems.map((it) => it.id),
      );
      const byId = new Map(aboutSender.map((it) => [it.id, it]));
      const fastById = new Map(fastItems.map((it) => [it.id, it]));
      aboutSender = order.map(
        (id) =>
          byId.get(id) ?? {
            id,
            content: (fastById.get(id) as { content: string }).content,
            at: (fastById.get(id) as { at: string }).at,
          },
      );
    }
    const aboutSelf = toItems(2);
    const session = typeof input.session_id === "string" ? input.session_id : "";
    const prev = readSeen(seenPath(cfg));
    const sameSession = prev !== undefined && prev.session === session;
    const view = renderRecall({
      sender,
      aboutSender,
      aboutSelf,
      // ADR-0009 decision 3: the seen list belongs to one Claude session; a
      // new session sees the same conclusions again.
      seenIds: sameSession ? (prev.ids as string[]) : [],
      seenHashes: sameSession ? prev.hashes : [],
      ...(contextStart !== undefined ? { contextStart } : {}),
      // T19c: switch on -> the filter runs against the known set (which
      // exists whenever the switch is on) AND the minimum block applies.
      ...(knownTerms !== undefined ? { knownTerms, novel: true } : {}),
      now: new Date().toISOString(),
    });
    // K4: keyword items in the RENDERED block, count only, only when > 0.
    const kwIdSet = new Set(kwItems.map((it) => it.id));
    const kwHits = view.ids.filter((id) => kwIdSet.has(String(id))).length;
    // decision 7: filter counts on every terminal event, never content.
    const counts = {
      considered: view.counts.considered,
      dropped_context: view.counts.dropped_context,
      dropped_dup: view.counts.dropped_dup,
      dropped_trivia: view.counts.dropped_trivia,
      // T19c: the two new counts ride ONLY the novelty path - with the
      // switch off the log lines keep today's exact shape. dropped_small
      // appears only on the run that actually suppressed a block (the
      // event is then "empty", bytes 0: nothing was injected).
      ...(cfg.novel === true
        ? {
            dropped_known: view.counts.dropped_known ?? 0,
            ...(view.counts.dropped_small !== undefined ? { dropped_small: view.counts.dropped_small } : {}),
          }
        : {}),
      query_chars: queryChars,
      ...(partial > 0 ? { partial } : {}),
      ...(wallHit ? { error_class: "timeout" } : {}), // T16g: the wall flag on the render event
      ...rolloutNote, // C4: rollout read failures, counts only, codex only
    };
    if (view.text === "") {
      // v0.6.4 S1c: nothing new from recall, but pending tool notes still owe
      // the seat their one showing - they print alone, and this run's ONE
      // event line says "notes" instead of "empty". With no notes pending the
      // logged event and its bytes stay exactly as before.
      // v0.6.5 B: the shared exit prints them (and binds the count on this
      // run's one line); the nb capture keeps the bytes field as today's.
      const nb = notesBlock;
      await finishRun(() =>
        logEvent(
          cMain,
          nb !== ""
            ? { hook: "recall", event: "notes", ok: true, ms: Date.now() - t0, bytes: nb.length, n_items: nb.split("\n").length - 1 }
            : { hook: "recall", event: "empty", ok: true, ms: Date.now() - t0, bytes: 0, n_items: 0, ...counts, ...(heldMarker ? { pointer: "held" } : {}) },
        ),
      );
    }
    // T18b (ADR-0013 decision 2): the deterministic arm. sha256 over the
    // Claude session id and the raw prompt, mapped to [0,1) via the first
    // 8 hex digits / 2^32, compared to the holdout share: the same session
    // and prompt always take the same arm, so a hook rerun cannot switch
    // groups. With the default share 0 NO arm field is added anywhere and
    // stdout is written exactly as before - today's logs stay
    // byte-identical.
    const holdout = cfg.recallHoldout ?? 0;
    const promptText = typeof input.prompt === "string" ? input.prompt : "";
    let arm: "shown" | "held" = "shown";
    if (holdout > 0) {
      const h = createHash("sha256").update(session + String.fromCharCode(0) + promptText, "utf8").digest("hex");
      arm = Number.parseInt(h.slice(0, 8), 16) / 0x1_0000_0000 < holdout ? "held" : "shown";
    }
    if (arm === "shown") {
      await emitContext(view.text);
    } else {
      // Ruling 15:27Z (option c): the held text goes to the PRIVATE state
      // dir (0600, capped) for eval-use's baseline - never to stdout,
      // never to the log, never to the server. Measurement is
      // best-effort: a failed write loses baseline history, not silence.
      try {
        appendHeld(heldPath(cfg.stateDir, cfg.workspace, cfg.peer), {
          ts: new Date().toISOString(),
          session,
          prompt_sha256: createHash("sha256").update(promptText, "utf8").digest("hex"),
          n_items: view.ids.length,
          text: view.text,
        });
      } catch {
        // keep silence either way
      }
    }
    // A held block is marked seen exactly as a shown one: a withheld item
    // must not resurface on a later prompt of the same session (brief).
    try {
      writeSeen(seenPath(cfg), nextSeen(prev, session, { ids: view.ids, hashes: view.hashes }));
    } catch {
      // worst case without the seen file: a conclusion shows again later
    }
    // B10 (ADR-0022 d3): the conclusion ids the block showed, shown arm
    // only - a held block was never seen, so nothing counts as shown.
    const injectedShown = new Set<string>();
    if (arm === "shown") {
      for (const id of view.ids) {
        const e = shownEntry("conclusion", id);
        if (e !== undefined) injectedShown.add(e);
      }
    }
    const injectedList = [...injectedShown];
    await recordShown(cfg.stateDir, cfg.workspace, session, injectedList);
    // v0.6.5 B: the shared exit - a held-arm run prints its pending notes
    // here (the shown arm already composed them above), then its ONE line.
    await finishRun(() => {
      logEvent(cMain, {
        hook: "recall",
        event: "injected",
        ok: true,
        ms: Date.now() - t0,
        bytes: Buffer.byteLength(view.text),
        n_items: view.ids.length,
        ...counts,
        ...(kwHits > 0 ? { kw_hits: kwHits } : {}),
        ...(holdout > 0 ? { arm } : {}),
        ...(heldMarker ? { pointer: "held" } : {}),
        ...(injectedList.length > 0 ? { shown: injectedList } : {}),
      });
    });
  } catch {
    // v0.6.5 B: even a crashed run prints its pending notes (once, labelled)
    // before its error line; degrade to nothing beyond that (ADR-0001):
    // never stderr, never a nonzero exit
    await finishRun(() => {
      if (cfg !== null) {
        logEvent(cfg, { hook: "recall", event: "error", ok: false, ms: Date.now() - t0, bytes: 0, n_items: 0, error_class: "other" });
      }
    });
  }
}

void main();
