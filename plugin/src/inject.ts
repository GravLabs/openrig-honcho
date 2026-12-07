// T7a: the session-start memory block renderer (ADR-0004 "Decision" parts 1-6,
// ADR-0005 E6-E9 and the precedence order in its "Consequences", ADR-0006 X3).
// Pure: no network, no files, no clock - the hook that calls it (T7b) fetched
// everything already and passes `now` in. Precedence is highest first and is
// also the fill order under the 6000-char cap, greedily (ADR-0005 "Consequences"
// as amended by c9a21ef): a section that fits goes in whole; one that does not
// is truncated at a line boundary ending in "…" if at least 300 chars of the
// remaining space would be left for later sections AND at least one content
// line fits after the heading (a bare "## Heading…" stub is a skip, T7b) -
// and filling continues either way, so one oversized section never pushes out
// the small ones behind it. Injected content can never read
// as an envelope or an instruction (X3): every content line that starts with
// From:/To:/Sent:/---/↩/<system-reminder (after whitespace) is prefixed "> ",
// so content lines are always rendered at column 0. Never throws (S1): any
// escape becomes "" (no block beats a broken SessionStart hook).
// O3 (ADR-0017 part C): the continuity digest reuses the pointer's query
// builder (pointer.ts - pure: crypto + redact only), so the search call it
// names is byte-identical to the one the claim-time pointer would show.

import { pointerQuery, sanitizeVisible, searchCall } from "./pointer.ts";
import type { Harness } from "./harness.ts";
import { trustTag } from "./trust.ts";
import { changedLabel } from "./changed.ts";
import { shownEntry } from "./shown.ts";
import { MEMORY_LABEL, CONTINUITY_LABEL } from "./labels.ts";

export type InjectionSource = "startup" | "resume" | "clear" | "compact";

export interface InjectionSessionSummary {
  summary: string;
  at: string;
}

export interface InjectionDecision {
  content: string;
  at: string;
  /** T19a: the ledger id; shown so the seat can cite, supersede or retire it */
  id?: string;
  /** T19a: approvals are marked as approvals (fixed point 7); V3: so are status entries (ADR-0019 d3) */
  kind?: "decision" | "approval" | "status";
  /**
   * T19b (ADR-0014 d1 part 4): the entry's ledger scope - lets the digest
   * match approvals to open queue items. The old renderer ignores it.
   */
  scope?: string;
  /** v0.5.5 (ADR-0019 amended 2026-11-14): approvals only - false when the
   * entry carries no owner-turn stamp ("owner not checked", class recorded). */
  ownerChecked?: boolean;
  /** C2 (R28 F-B): set by the reader on decisions - claims owner authority
   * without the stamp (ledger.ts ownerUnchecked, the one rule). */
  ownerUnchecked?: boolean;
  /** v0.5.9 (ADR-0019 amended 2026-11-23): how many repository files the
   * entry names changed after it was written (changed.ts); absent = none or unknown. */
  changed?: number;
  /** v0.6.4 S2 (ADR-0024 D7): set by the reader when the entry is in force
   * but a based_on source has ended - "may be stale: built on d-X (retired)".
   * The digest is a surface seats ACT on, so a stale decision is WITHHELD
   * here; ask and search (surfaces seats ask) show it with this mark. */
  stale?: string;
}

/** v0.5.9: the digest's pointer to the lead's review tool. */
export const STALE_REVIEW_LINE = "All pending proposals, to retire or keep: mcp__rig_memory__stale_review {}";

/** T19b: one open queue item for the digest's first part. */
export interface InjectionOpenItem {
  qitemId: string;
  summary: string;
  state: string;
  at: string;
}

/** T19b: one since-you-were-away conclusion; source labels who recorded it. */
export interface InjectionAwayConclusion {
  content: string;
  at: string;
  source: string;
}

/** T19b (ADR-0014 decision 1): input for the continuity digest. */
export interface ContinuityInput {
  now: string;
  /** v0.5.6: names the search call this harness can make (pointer.searchCall). */
  harness?: Harness;
  /** part 0 (V1, ADR-0019 d1): local checkpoint line the Stop hook saved */
  checkpoint?: { line: string; at: string };
  /** part 1: live open work from the daemon (max 5 rendered) */
  openWork?: InjectionOpenItem[];
  /** part 2: this session's summary (compact) or the last session's */
  leftOff?: { summary: string; at: string; session: string };
  /** part 3: in-force decisions, approvals-you-hold already removed */
  decisions?: InjectionDecision[];
  /** part 4: in-force approvals whose scope names one of the open items */
  approvals?: InjectionDecision[];
  /** part 5: up to 3 conclusions by others since the previous last_seen */
  away?: InjectionAwayConclusion[];
  /** part 6: path of a fresh restore map; content never inlined */
  pointer?: string;
  /** filler: only shown while the cap has room after parts 1-6 */
  peerCard?: string[];
  /** V4 (ADR-0019 d4): pending stale proposals, lead seat only - the caller
   (the reader) only passes them for a lead, already capped to 2. */
  staleProposals?: InjectionStaleProposal[];
  /** V6 (ADR-0019 d6): one lesson suggestion at session start - the reader
   passes it only when its LOCAL record picked an unsuggested rework. */
  lesson?: { qitemId: string; reason: string; seat: string };
}

export interface InjectionMissionSummary {
  peer: string;
  summary: string;
  at: string;
}

export interface InjectionDigestEntry {
  peer: string;
  mission: string;
  summary: string;
  at: string;
}

/** V4 (ADR-0019 d4): one pending stale proposal for the lead seat's digest. */
export interface InjectionStaleProposal {
  oldId: string;
  /** the old entry's at (the line shows its age) */
  oldAt: string;
  why: string;
}

export interface InjectionInput {
  /** ISO timestamp every age label and the 30-day cutoff are computed from */
  now: string;
  source: InjectionSource;
  selfPeer: string;
  isLeader: boolean;
  mission: string;
  /** E6: this session's own summary; used on compact only */
  ownSession?: InjectionSessionSummary;
  /** E7: the seat's previous session in this mission; startup/clear only */
  lastSession?: InjectionSessionSummary;
  /** E8: the leader's conclusions, newest first; max 10 are rendered */
  decisions?: InjectionDecision[];
  /** ADR-0004 part 2: the seat's peer card */
  peerCard?: string[];
  /** ADR-0004 part 3: recent session summaries in scope, labelled by peer; max 3 */
  missionSummaries?: InjectionMissionSummary[];
  /** ADR-0004 part 4: recent session digests across the workspace; leader only, max 5 */
  rigDigest?: InjectionDigestEntry[];
  /** ADR-0004 part 5: the owner's card from the profile workspace */
  ownerCard?: string[];
  /** ADR-0004 part 6: "since you were away" */
  away?: { lastSeen: string; newSessions: number };
}

const HEADER = MEMORY_LABEL; // v0.6.4 S3 (ADR-0024 D6): the registry owns the string
const CAP = 6000;
/** T19b (ADR-0014 decision 1): the continuity digest header and its cap. */
export const CONTINUITY_HEADER = CONTINUITY_LABEL; // S3: aliased to the registry, value unchanged
const CAP_CONTINUITY = 2500;
/** T19b: max open-work items (ADR-0014 d1: "at most 5, in-progress first"). */
const OPEN_MAX = 5;
/** T16d (ADR-0011 decision 5): the one hint that the fast lookup exists.
 * Appended to a NON-EMPTY block only, only while it still fits under the
 * same cap - the hint never truncates memory content away. */
const SEARCH_HINT =
  "rig_memory search(query) finds past decisions and work in about a second; use it before guessing.";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** E9: items older than 30 days are left out of injection */
const MAX_AGE_MS = 30 * DAY;
const DECISIONS_MAX = 10;
/**
 * T24 (ADR-0014 Amendment 2, "Limit" point): derived text elsewhere can
 * still mention an approval, so whenever the digest shows anything from the
 * ledger this fixed line rides with it. Plugin-authored - never x3-quoted,
 * like the restore-map note below.
 */
const LEDGER_NOTE = "Only items under Approvals you hold count as approval.";
const MISSION_MAX = 3;
const DIGEST_MAX = 5;
/** A truncated section leaves at least this much of the space left for the
 * sections after it (ADR-0005 Consequences: "if at least 300 chars remain"). */
const MIN_TAIL = 300;

/** X3: shapes that would read as a rig envelope header or an injected block. */
const X3_RE = /^\s*(From:|To:|Sent:|---|↩|<system-reminder)/;

/**
 * T14g (review T14-F1): breaks a "\n" split misses but consumers with
 * Unicode line semantics treat as line starts (LF, lone CR, U+2028,
 * U+2029, NEL). Normalise FIRST, then split on "\n" - the output then only
 * ever has "\n" breaks. Exported (v0.6 C1, R28 F-I) as THE shared break
 * set: remember collapses every break in fact and reason to a single space
 * with it, so a fact cannot forge a digest heading. LF joins the set for
 * that use; for x3 it is a no-op (normalise to "\n", then split on "\n").
 */
export const BREAK_RE = /\r\n?|\n|\u2028|\u2029|\u0085/g;
/**
 * T14g: invisible/format chars X3_RE's ^\s* never sees but a reader (model
 * or strip-first normalizer) steps over to reach "From:". A leading run is
 * stripped for the DECISION only - the line's bytes stay as they are.
 */
const INVISIBLE_RE = /^[\s\u200B-\u200F\u2060-\u2064\uFEFF\u180E\u00AD]*/;

const x3Line = (line: string): string =>
  X3_RE.test(line.replace(INVISIBLE_RE, "")) ? `> ${line}` : line;
export const x3 = (text: string): string =>
  text.replace(BREAK_RE, "\n").split("\n").map(x3Line).join("\n");

const isText = (v: unknown): v is string => typeof v === "string" && v !== "";

/** Relative age label (E9); null when a date is unparseable: item stays, unlabelled. */
export function ageLabel(now: string, at: string): string | null {
  const n = Date.parse(now);
  const t = Date.parse(at);
  if (!Number.isFinite(n) || !Number.isFinite(t)) return null;
  const ms = Math.max(0, n - t);
  if (ms < 2 * MIN) return "just now";
  if (ms < HOUR) return `${Math.floor(ms / MIN)} min ago`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)} h ago`;
  return `${Math.floor(ms / DAY)} d ago`;
}

/** Past the 30-day cutoff (E9)? An unparseable date cannot be judged: keep. */
function tooOld(now: string, at: string): boolean {
  const n = Date.parse(now);
  const t = Date.parse(at);
  if (!Number.isFinite(n) || !Number.isFinite(t)) return false;
  return n - t > MAX_AGE_MS;
}

/** " (2 h ago)" or ""; never a bare pair of parens. */
const suffix = (label: string | null): string => (label === null ? "" : ` (${label})`);

/**
 * One labelled item: label line (ours), then content lines at column 0,
 * X3-guarded. T7-fix (review F-T7-1): labels are X3-neutralised too - they
 * embed server-derived session-id parts, and an id like '-----general--9'
 * (server-LEGAL grammar) parses to peer '---', which must not sit raw at
 * column 0 looking like an envelope header.
 */
function item(label: string, content: string): string[] {
  // T8d-1 fuzz: a label can be multi-line too (labels embed server-derived
  // peer/mission strings) - per-line neutralisation, same as the content
  return [...(label === "" ? [] : x3(label).split("\n")), ...x3(content).split("\n")];
}

/** A section: its own heading line plus item/content lines. */
const section = (heading: string, lines: string[]): string => [`## ${heading}`, ...lines].join("\n");

export function renderInjection(input: InjectionInput): string {
  try {
    return render(input);
  } catch {
    return ""; // S1: no memory block beats a broken session start
  }
}

function render(input: InjectionInput): string {
  const now = typeof input.now === "string" ? input.now : "";
  // Precedence, highest first (ADR-0005 Consequences + ADR-0004 parts):
  // own session (compact) > decisions > last session (startup/clear) >
  // peer card > mission summaries > rig digest (leader) > owner card > away.
  const sections: string[] = [];

  // E6: on compact, this session's own summary first.
  if (input.source === "compact") {
    const s = input.ownSession;
    if (s && isText(s.summary) && !tooOld(now, s.at)) {
      sections.push(section(`Your session being continued${suffix(ageLabel(now, s.at))}`, x3(s.summary).split("\n")));
    }
  }

  // E8: the leader's decisions, newest first, max 10.
  // v0.6.4 S2 (ADR-0024 D7 + D5): a decision whose based_on source has
  // ended is withheld from the digest - a surface seats act on; ask and
  // search show it, marked "may be stale: built on ...".
  const decisions = (input.decisions ?? []).filter(
    (d) => d && isText(d.content) && !tooOld(now, d.at) && d.stale === undefined,
  );
  if (decisions.length > 0) {
    const lines: string[] = [];
    for (const d of decisions.slice(0, DECISIONS_MAX)) {
      // T19a: each decision is labelled with its ledger id and age;
      // approvals are marked as approvals. No id (pre-ledger callers):
      // the label is the age alone, exactly as before.
      // T20c rule 4: this view has no open-item list, so an item-scoped
      // entry is LABELLED with its item (for qitem-...) rather than filtered.
      lines.push(...item(decisionLabel(now, d, forScopeLabel(d)), d.content));
    }
    sections.push(section("Decisions from the leader", lines));
  }


  // E7: the seat's last session in this mission, startup/clear only.
  if (input.source === "startup" || input.source === "clear") {
    const s = input.lastSession;
    if (s && isText(s.summary) && !tooOld(now, s.at)) {
      sections.push(section(`Your last session${suffix(ageLabel(now, s.at))}`, x3(s.summary).split("\n")));
    }
  }

  // ADR-0004 part 2: the seat's own card.
  const card = (input.peerCard ?? []).filter(isText);
  // T8d-1 fuzz (S1/X3): card entries arrive from the server and may be
  // multi-line - neutralise every line of an entry, not just its first
  if (card.length > 0) sections.push(section("Your peer card", card.flatMap((c) => x3(c).split("\n"))));

  // ADR-0004 part 3: mission summaries, labelled by peer, max 3.
  const mss = (input.missionSummaries ?? []).filter(
    (m) => m && isText(m.summary) && !tooOld(now, m.at),
  );
  if (mss.length > 0) {
    const lines: string[] = [];
    for (const m of mss.slice(0, MISSION_MAX)) {
      lines.push(...item(`${isText(m.peer) ? m.peer : "?"}${suffix(ageLabel(now, m.at))}`, m.summary));
    }
    sections.push(section("Mission summaries", lines));
  }

  // ADR-0004 part 4: the rig digest, leader only, max 5, labelled peer and mission.
  if (input.isLeader === true) {
    const dgs = (input.rigDigest ?? []).filter(
      (g) => g && isText(g.summary) && !tooOld(now, g.at),
    );
    if (dgs.length > 0) {
      const lines: string[] = [];
      for (const g of dgs.slice(0, DIGEST_MAX)) {
        const label = `${isText(g.peer) ? g.peer : "?"} / ${isText(g.mission) ? g.mission : "?"}${suffix(ageLabel(now, g.at))}`;
        lines.push(...item(label, g.summary));
      }
      sections.push(section("Rig digest", lines));
    }
  }

  // ADR-0004 part 5: the owner's card.
  const owner = (input.ownerCard ?? []).filter(isText);
  // T8d-1 fuzz (S1/X3): same per-line neutralisation as the peer card
  if (owner.length > 0) sections.push(section("Owner card", owner.flatMap((c) => x3(c).split("\n"))));

  // ADR-0004 part 6: since you were away (our own sentence; mission and count only).
  const aw = input.away;
  if (aw && !tooOld(now, aw.lastSeen)) {
    const n = aw.newSessions;
    const count =
      typeof n === "number" && Number.isFinite(n) && n >= 0 ? `; ${n} new sessions since then` : "";
    // T8d-1 fuzz: mission/lastSeen are strings and may carry newlines -
    // x3 the assembled line so no continuation can open at column 0
    sections.push(
      section(
        "Since you were away",
        x3(
          `Last active ${String(aw.lastSeen)}${suffix(ageLabel(now, aw.lastSeen))}; active mission ${String(input.mission)}${count}.`,
        ).split("\n"),
      ),
    );
  }

  if (sections.length === 0) return ""; // nothing to say: no header either

  // Greedy cap fill in precedence order (ADR-0005 Consequences, c9a21ef)
  return fillSections(sections, HEADER, CAP, SEARCH_HINT);
}

/**
 * T19b: the greedy cap fill SHARED by the old block and the continuity
 * digest (T7 extracted it from render(); semantics unchanged): whole section
 * if it fits; else truncate at a line boundary with "…" when at least
 * MIN_TAIL chars of the space left would remain for the sections after it;
 * else skip. Filling always continues with the next section. Empty result
 * (header + hint cannot be said): "".
 */
function fillSections(sections: string[], header: string, cap: number, hint: string): string {
  let out = header;
  for (const s of sections) {
    const remaining = cap - out.length - 1; // the joining "\n"
    if (remaining <= 0) break;
    if (s.length <= remaining) {
      out += `\n${s}`;
      continue;
    }
    const budget = remaining - MIN_TAIL;
    if (budget < 1) continue;
    const t = truncateAtLine(s, budget);
    if (t !== "") out += `\n${t}`;
  }
  if (out === header) return "";
  if (out.length + 1 + hint.length <= cap) out += `\n${hint}`;
  return out;
}

/**
 * T19a label for one ledger entry - id, the approval mark, age - shared by
 * the old decisions section and the digest's parts 3 and 4 (T19b).
 */
function decisionLabel(now: string, d: InjectionDecision, extra?: string): string {
  return [
    isText(d.id) ? d.id : "",
    d.kind === "approval" ? (d.ownerChecked === false ? "approval, owner not checked" : "approval") : d.kind === "status" ? "status" : d.kind === "decision" && d.ownerUnchecked === true ? "owner not checked" : "",
    ageLabel(now, d.at) ?? "",
    extra !== undefined && extra !== "" ? extra : "",
    typeof d.changed === "number" && d.changed > 0 ? changedLabel(d.changed) : "",
  ]
    .filter((x) => x !== "")
    .join(", ");
}

/** T20c (O4): a ledger scope is "rig", "mission", or a qitem id
 * (ledger.validScope); anything but the first two is item-scoped. */
export const isItemScope = (s: string | undefined): boolean =>
  s !== undefined && s !== "rig" && s !== "mission";

/** T20c rule 2/4: an item-scoped entry names the item it belongs to, so a
 * stale approval or out-of-context decision never reads as permission.
 * The digest passes the seat's open ids (an in-context entry keeps its old
 * line, byte-for-byte); the old block and ask pass nothing - they have no
 * open-item list, so they label rather than filter. */
export function forScopeLabel(d: InjectionDecision, openIds?: Set<string>): string {
  if (!isItemScope(d.scope)) return "";
  if (openIds !== undefined && openIds.has(d.scope as string)) return "";
  return `for ${d.scope}`;
}

/**
 * T19b (ADR-0014 decision 1): the continuity digest renderer. Parts in the
 * ADR order - open work, where you left off, decisions in force, approvals
 * you hold, since you were away, restore-map pointer - then the peer card
 * only if the 2500-char budget left room. Same x3 quoting, same age labels,
 * same greedy fill as the old block. Pure; never throws (S1): "" on any
 * escape and when there is nothing to say.
 */
export function renderContinuity(input: ContinuityInput): string {
  return renderContinuityInner(input, { checkpoint: [], stale: [], staleIds: [], lesson: [], decisions: [] });
}

/** v0.5.5: the plugin-authored lines this render built, per part. */
interface AuthoredLines {
  checkpoint: string[];
  stale: string[];
  /** R20 F-P3: the proposal id behind each stale line, same order */
  staleIds: string[];
  lesson: string[];
  /** B10 (ADR-0022 d3): the ledger id behind each decisions/approvals line
   * this render built (status entries never enter), with the first line. */
  decisions: { id: string; kind: "decision" | "approval"; line: string }[];
  /** B10: the queue id behind the lesson line, when one was built. */
  lessonId?: string;
}

/**
 * v0.5.5 (owner 2026-11-14): the digest plus which plugin-authored lines a
 * seat was actually SHOWN - counted against the exact lines this render
 * built, after the fill budget cut parts, so a cut part or a remembered text
 * that imitates these lines does not count. Counts only, never content.
 */
export function renderContinuityShown(input: ContinuityInput): {
  text: string;
  shown: { n_checkpoint: number; n_stale: number; n_lesson: number };
  /** R20 F-P3: the stale proposal ids whose line the seat was shown */
  staleShownIds: string[];
  /** B10 (ADR-0022 d3): kind:id entries (decision, approval, lesson) for
   * what the seat was shown - ids only, line survival as with the counts. */
  shownIds: string[];
} {
  const authored: AuthoredLines = { checkpoint: [], stale: [], staleIds: [], lesson: [], decisions: [] };
  const text = renderContinuityInner(input, authored);
  const out = text.split("\n");
  // each authored line counts once, and only if the output has it as a whole
  // line; a quoted copy of the same bytes is indistinguishable and harmless
  const count = (ls: string[]): number => ls.filter((l) => out.includes(l)).length;
  const staleShownIds = authored.stale.flatMap((l, i) => (out.includes(l) ? [authored.staleIds[i]] : []));
  const shownIds: string[] = [];
  for (const d of authored.decisions) {
    if (!out.includes(d.line)) continue;
    const e = shownEntry(d.kind, d.id);
    if (e !== undefined) shownIds.push(e);
  }
  if (authored.lessonId !== undefined && authored.lesson.length > 0 && out.includes(authored.lesson[0])) {
    const e = shownEntry("lesson", authored.lessonId);
    if (e !== undefined) shownIds.push(e);
  }
  return {
    text,
    shown: { n_checkpoint: count(authored.checkpoint), n_stale: count(authored.stale), n_lesson: count(authored.lesson) },
    staleShownIds,
    // canonical form (the parseShownList contract): deduped, sorted
    shownIds: [...new Set(shownIds)].sort(),
  };
}

function renderContinuityInner(input: ContinuityInput, authored: AuthoredLines): string {
  try {
    const now = typeof input.now === "string" ? input.now : "";
    const sections: string[] = [];

    // 0. V1 (ADR-0019 d1): the seat's local checkpoint, first on a
    // compact/resume start. One plain line (plugin-authored; LEDGER_NOTE
    // precedent: fixed lines are not x3-quoted) - the stored line already
    // went through sanitizeVisible at Stop time, and this section renders
    // whatever the Honcho parts did, including all of them failing.
    const cp = input.checkpoint;
    if (cp && isText(cp.line) && !tooOld(now, cp.at)) {
      const cpl = `Where you left off${suffix(ageLabel(now, cp.at))}: ${cp.line}${trustTag("checkpoint")}`;
      authored.checkpoint.push(cpl);
      sections.push(cpl);
    }

    // 1. Your open work - live queue, in-progress order already applied.
    const open = (input.openWork ?? []).filter(
      (o) => o && isText(o.qitemId) && isText(o.summary) && !tooOld(now, o.at),
    );
    if (open.length > 0) {
      const lines: string[] = [];
      for (const o of open.slice(0, OPEN_MAX)) {
        const label = [
          o.qitemId,
          isText(o.state) ? o.state : "",
          ageLabel(now, o.at) ?? "",
        ]
          .filter((x) => x !== "")
          .join(", ");
        // O4 (architect ruling 2026-11-11 01:14Z): the queue summary rides
        // this digest as a TITLE - same redaction + invisible strip as the
        // pointer titles, per line (x3 then quotes what remains visible).
        const safe = o.summary
          .split("\n")
          .map((ln) => sanitizeVisible(ln))
          .filter((ln) => ln !== "")
          .join("\n");
        lines.push(...item(label, safe));
      }
      sections.push(section(`Your open work${trustTag("queue")}`, lines));
    }

    // v0.5.6: the short, actionable lines (stale proposals, the lesson
    // suggestion) come BEFORE the long summary and decision sections, so the
    // 2500 fill budget cuts history, not the action (found on the pilot:
    // the lead's digests ran at ~2490 bytes and dropped both proposals).
    // 3b. V4 (ADR-0019 d4): pending stale proposals, lead seat only (the
    // reader passes them for a lead alone) - the exact retire call from the
    // row: "Possibly stale (<age>): <old id> - <why, sanitized, capped> -
    // if so: retire(<old id>)". A proposal is never an automatic change.
    const sp = (input.staleProposals ?? []).slice(0, 2);
    if (sp.length > 0) {
      const slines: string[] = [];
      for (const p of sp) {
        if (!isText(p.oldId) || !isText(p.oldAt)) continue;
        const why = x3(String(p.why ?? "").replace(/\s+/g, " ").trim().slice(0, 160));
        const id = x3(p.oldId);
        slines.push(`Possibly stale${suffix(ageLabel(now, p.oldAt))}: ${id} - ${why} - if so: retire(${id})${trustTag("staleProposal")}`);
        authored.staleIds.push(p.oldId);
      }
      authored.stale.push(...slines);
      // v0.5.9: the review tool lists every pending proposal and keeps the
      // ones that stand (not counted as a proposal shown)
      if (slines.length > 0) sections.push(section("Stale proposals", [...slines, STALE_REVIEW_LINE]));
    }

    // 3c. V6 (ADR-0019 d6): the lesson suggestion (v0.5.6: startup, compact
    // and resume; at most one, once per item forever
    // - the pick and its record are local in lesson.ts). One plain line
    // (checkpoint precedent: plugin-authored, not x3-quoted), the exact
    // sentence from the row; trusted as authoritative since it comes from
    // OpenRig's queue. The plugin only NAMES the file the owning seat writes
    // by hand - it never touches that file itself.
    const ls = input.lesson;
    if (ls && isText(ls.qitemId) && isText(ls.reason) && isText(ls.seat)) {
      const lsl = `Lesson worth writing? ${ls.qitemId} needed rework (${ls.reason}). If something would have prevented it, write it as seats/${ls.seat}/lore/<slug>.md (the OpenRig lore template)${trustTag("outcome")}`;
      authored.lesson.push(lsl);
      authored.lessonId = ls.qitemId;
      sections.push(lsl);
    }

    // 2. Where you left off - the summary already fetched, source = session.
    const lo = input.leftOff;
    if (lo && isText(lo.summary) && !tooOld(now, lo.at)) {
      const label = `${isText(lo.session) ? lo.session : "?"}${suffix(ageLabel(now, lo.at))}`;
      sections.push(section(`Where you left off${trustTag("summary")}`, item(label, lo.summary)));
    }

    // 3. Decisions in force (approvals you hold are under their own heading).
    // T24: ap is computed first - the fixed ledger line must land in the
    // decisions section when there is no approvals section.
    const ap = (input.approvals ?? []).filter(
      (d) => d && isText(d.content) && !tooOld(now, d.at),
    );
    const dec = (input.decisions ?? []).filter(
      (d) => d && isText(d.content) && !tooOld(now, d.at),
    );
    if (dec.length > 0) {
      // T20c rule 2: an item-scoped decision that is not one of the seat's
      // open items carries "for qitem-..." on its line; an in-context one
      // keeps the old line exactly.
      const openIdSet = new Set(open.map((o) => o.qitemId));
      sections.push(
        section(
          `Decisions in force${trustTag("decision")}`,
          [
            ...dec
              .slice(0, DECISIONS_MAX)
              .flatMap((d) => {
                const ls = item(decisionLabel(now, d, forScopeLabel(d, openIdSet)), d.content);
                if (d.kind !== "status" && isText(d.id) && ls.length > 0) {
                  authored.decisions.push({ id: d.id, kind: d.kind === "approval" ? "approval" : "decision", line: ls[0] });
                }
                return ls;
              }),
            // T24: the fixed line accompanies the ledger wherever it shows;
            // with no approvals section here, it lands here instead.
            ...(ap.length === 0 ? [LEDGER_NOTE] : []),
          ],
        ),
      );
    }

    // 4. Approvals you hold. T24 F3: no render slice here - held approvals
    // are picked before the decisions cap and are not capped themselves; the
    // 2500 fill budget still bounds the block.
    if (ap.length > 0) {
      sections.push(
        // v0.5.5: the heading's class is the section's weakest - any
        // unstamped approval makes it [recorded]; each item says which.
        section(`Approvals you hold${trustTag(ap.every((d) => d.ownerChecked !== false) ? "approval" : "uncheckedApproval")}`, [
          ...ap.flatMap((d) => {
            const ls = item(decisionLabel(now, d), d.content);
            // status entries never count as shown ids (B10, ADR-0022 d3)
            if (d.kind !== "status" && isText(d.id) && ls.length > 0) authored.decisions.push({ id: d.id, kind: "approval", line: ls[0] });
            return ls;
          }),
          LEDGER_NOTE,
        ]),
      );
    }

    // 5. Since you were away - max 3, labelled by source and age.
    const aw = (input.away ?? []).filter(
      (a) => a && isText(a.content) && !tooOld(now, a.at),
    );
    if (aw.length > 0) {
      sections.push(
        section(
          `Since you were away${trustTag("conclusion")}`,
          aw
            .slice(0, 3)
            .flatMap((a) =>
              item(`${isText(a.source) ? a.source : "?"}${suffix(ageLabel(now, a.at))}`, a.content),
            ),
        ),
      );
    }

    // 6. Pointer - path only, never the map's content.
    if (isText(input.pointer)) {
      sections.push(
        section(`Restore map${trustTag("restoreMap")}`, [
          ...x3(input.pointer as string).split("\n"),
          "Read its Summary and State first.",
        ]),
      );
    }

    // Filler: the seat's own card, last - only if the budget left room.
    const card = (input.peerCard ?? []).filter(isText);
    if (card.length > 0) sections.push(section(`Your peer card${trustTag("summary")}`, card.flatMap((c) => x3(c).split("\n"))));

    if (sections.length === 0) return ""; // nothing to say: no header either
    // O3 item 1 (ADR-0017 part C): when the digest lists an open queue item,
    // its final line names the search call for that item - the FIRST open
    // item, which is in-progress-first by fetch order and is sections[0], so
    // any non-empty digest with an open item shows it. One line, built with
    // the same pointerQuery the claim-time pointer uses. No open item: the
    // generic hint, unchanged bytes. An all-stopword summary yields no query,
    // so the generic hint stays rather than naming an empty call.
    const topQuery = open.length > 0 ? pointerQuery(open[0].summary) : "";
    const hint =
      topQuery === ""
        ? SEARCH_HINT
        : `Start the open item with memory: ${searchCall(topQuery, input.harness)}`;
    return fillSections(sections, CONTINUITY_HEADER, CAP_CONTINUITY, hint);
  } catch {
    return ""; // S1: no digest beats a broken session start
  }
}

/**
 * Longest whole-line prefix of text within budget, plus the "…". The floor
 * (T7b, architect's ruling on the T7a review): a truncated section must hold
 * at least one CONTENT line after its heading — a bare "## Heading…" stub is
 * a skip, so return "" and the caller moves on to the next section.
 */
function truncateAtLine(text: string, budget: number): string {
  if (budget < 1) return "";
  let acc = "";
  for (const ln of text.split("\n")) {
    const cand = acc === "" ? ln : `${acc}\n${ln}`;
    if (cand.length > budget) break;
    acc = cand;
  }
  // acc has no "\n" when less than heading + one content line fits: skip.
  return acc.includes("\n") ? `${acc}…` : "";
}
