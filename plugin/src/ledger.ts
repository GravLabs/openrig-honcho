// T19a (ADR-0014 decision 2 + 2026-11-04 amendment): the decision ledger.
// PURE module - no network, no files. The v3 server gives conclusions no
// metadata field, so a ledger entry is one conclusion whose content starts
// with a one-line header:
//
//   [decision d-1a2b3c4d · scope mission] <decision> (reason: <reason>)
//   [approval d-… · scope qitem-… · supersedes d-…] <text>
//   [status d-… · scope mission] <state report>   (V3, ADR-0019 d3)
//   [retire d-…] <reason>
//
// V3: for STATUS entries the newest one per (scope, mission) is the only one
// in force - a status is replaced by the next status for the same thing, with
// no model and no retire needed; older ones are history. Decisions and
// approvals are untouched by that rule (a status never ends a decision).
//
// The current ledger is every entry that no other entry supersedes and no
// retire entry names; supersession is transitive (A superseded by B, B by C,
// leaves only C). T24 (Amendment 2): plain conclusions are never decisions -
// only valid-header content on the ledger pair is; pre-ledger decisions stop
// showing in force unless migrated (scripts/migrate-ledger.ts). Hidden in
// "in force" views only (session start, ask); search still shows superseded
// entries, marked.

import { createHash } from "node:crypto";

/**
 * T24 (ADR-0014 Amendment 2): ledger entries live on their OWN pair -
 * observer the leader, observed this reserved peer. The peer never sends a
 * message, so the deriver never writes there, and provenance is structural:
 * an entry is what sits on this pair with a valid header, nothing else. The
 * writer refuses this peer as a message sender (attribute.ts) and as a
 * configured seat id (env.ts), like `openrig`.
 */
export const LEDGER_PEER = "openrig-ledger";

export type LedgerKind = "decision" | "approval" | "status";

/** An entry as parsed/stored; retire entries carry their target, nothing else. */
export type ParsedEntry =
  | { kind: "plain"; fact: string }
  | { kind: LedgerKind; id: string; scope: string; supersedes?: string; owner?: string; ends?: string; fact: string; reason?: string; said?: string; basedOn?: string[] }
  | { kind: "retire"; target: string };

/** A ledger entry with its derived storage context (mission, time). */
export type LedgerEntry = {
  id: string;
  kind: LedgerKind | "retire";
  scope: string;
  supersedes?: string;
  /** v0.5.5: an approval written on an owner turn carries the turn's prompt
   * hash; absent = not checked against the owner (every earlier approval). */
  owner?: string;
  /** v0.5.8: an approval that ends when this queue row closes (a qitem id),
   * written on the owner's turn like the approval itself. */
  ends?: string;
  /** v0.6 (ADR-0023 A): the owner's own words kept beside a stamped entry,
   * stored as the trailing " (owner said: <words>)" body segment. */
  said?: string;
  /** v0.6.4 S2 (ADR-0024 D7): the entries this one is built on, stored as
   * the body suffix " (based on: d-x, d-y)" - never a header segment (the
   * header grammar is strict; a new segment would make a v0.6.2/v0.6.3
   * reader drop the whole entry during a mixed rollout, while a body
   * suffix just reads as text to an old reader). */
  basedOn?: string[];
  /** the mission parsed from the session the conclusion lives in ("unknown" if untagged) */
  mission: string;
  fact: string;
  reason?: string;
  target?: string; // retire entries: the id they retire
  at: string;
};

/** d- + 8 lowercase hex. */
export const ID_RE = /^d-[0-9a-f]{8}$/;
/** the queue-item scope grammar (fixed point 5) */
const QITEM_RE = /^qitem-\d{14}-[0-9a-f]+$/;

/** v0.5.8: a queue item id (the scope grammar's item form). */
export const validQitem = (s: string): boolean => QITEM_RE.test(s);

export const validScope = (s: string): boolean =>
  s === "rig" || s === "mission" || QITEM_RE.test(s);

export const validId = (s: string): boolean => ID_RE.test(s);

const sha8 = (s: string): string =>
  createHash("sha256").update(s, "utf8").digest("hex").slice(0, 8);

/** A new entry's id: hash of peer, time and text (fixed point 2). */
export const newDecisionId = (peer: string, at: string, fact: string): string =>
  `d-${sha8(JSON.stringify([peer, at, fact]))}`;

/**
 * A pre-ledger plain conclusion's addressable id: hash of its server id.
 * T24: kept ONLY as the benchmark/test helper (scripts/bench.ts seeds its
 * dataset this way); no reader of real data uses it any more.
 */
export const derivedId = (conclusionId: string): string => `d-${sha8(conclusionId)}`;

// The header grammar. Fields after kind+id are optional but canonical in
// order (scope, then supersedes, then owner); format() always writes scope,
// so parse and format round-trip what the plugin itself wrote. Anything else
// stays plain. v0.5.5: " · owner <8 hex>" stamps an approval accepted on an
// owner turn (ADR-0019 amended 2026-11-14); older headers parse unchanged.
// v0.5.8: " · ends qitem-…" (last) names the queue row an approval is for;
// once that row is closed the approval is used and leaves in-force views.
// v0.6 (ADR-0023): the owner stamp also marks decisions; " · ends …" also
// ties decisions to their row; the body may end with a trailing
// " (owner said: <words>)" segment after the fact and reason.
const HEADER_RE =
  /^\[(decision|approval|status|retire) (d-[0-9a-f]{8})(?: · scope ([^\s·\]]+))?(?: · supersedes (d-[0-9a-f]{8}))?(?: · owner ([0-9a-f]{8}))?(?: · ends (qitem-\d{14}-[0-9a-f]+))?\][ \t]*([\s\S]*)$/;

/** " <fact>" plus " (reason: <r>)", " (based on: <ids>)" and " (owner said:
 * <s>)" - the body after the header. v0.6 (ADR-0023 A): the owner's words
 * are the LAST segment; v0.6.4 S2 (ADR-0024 D7): the based_on suffix rides
 * the body before it, like the reason. */
function formatBody(fact: string, reason?: string, basedOn?: string[], said?: string): string {
  let body = reason !== undefined && reason !== "" ? `${fact} (reason: ${reason})` : fact;
  if (basedOn !== undefined && basedOn.length > 0) body = `${body} (based on: ${basedOn.join(", ")})`;
  return said !== undefined && said !== "" ? `${body} (owner said: ${said})` : body;
}

/** "[decision d-… · scope mission[ · supersedes d-…]] <fact>[ (reason: …)]" */
export function formatEntry(e: {
  kind: LedgerKind;
  id: string;
  scope: string;
  supersedes?: string;
  owner?: string;
  ends?: string;
  fact: string;
  reason?: string;
  basedOn?: string[];
  said?: string;
}): string {
  return (
    `[${e.kind} ${e.id} · scope ${e.scope}` +
    (e.supersedes !== undefined ? ` · supersedes ${e.supersedes}` : "") +
    (e.owner !== undefined ? ` · owner ${e.owner}` : "") +
    (e.ends !== undefined ? ` · ends ${e.ends}` : "") +
    `] ${formatBody(e.fact, e.reason, e.basedOn, e.said)}`
  );
}

/** "[retire d-…] <reason>" */
export const formatRetire = (target: string, reason: string): string =>
  `[retire ${target}] ${reason}`;

/**
 * Parse a conclusion's content. A valid header yields the entry; everything
 * else - no header, a malformed one, unknown kind words, bad ids - is plain
 * (the amendment: old and odd content stays readable, never an error).
 * A trailing " (reason: …)" is read back as the reason; a fact that merely
 * ENDS in that shape round-trips as reason (documented, accepted).
 */
export function parseEntry(content: string): ParsedEntry {
  const m = HEADER_RE.exec(content);
  if (m === null) return { kind: "plain", fact: content };
  const [, kindWord, id, scope, supersedes, owner, ends, rest] = m as unknown as (string | undefined)[];
  const body = rest ?? "";
  if (kindWord === "retire") return { kind: "retire", target: id as string };
  let fact = body;
  let reason: string | undefined;
  let said: string | undefined;
  // v0.6 (ADR-0023 A): the owner's words are the LAST body segment, so they
  // come off the end FIRST; the reason is then read from what remains, as
  // before. A fact that merely ENDS in either shape round-trips (documented,
  // accepted - same trade as the reason).
  // v0.6 C1 (R28 F-A/F-C): only a STAMPED decision HAS an owner-said
  // segment at all - header owner (HEADER_RE already means 8 hex) plus kind
  // decision. On anything else the marker stays part of the fact: pre-v0.6
  // entries containing it parse exactly as before v0.6, and no seat can
  // mint an owner quote through fact or reason.
  const si = kindWord === "decision" && owner !== undefined ? body.lastIndexOf(" (owner said: ") : -1;
  if (si >= 0 && body.endsWith(")")) {
    const cand = body.slice(si + " (owner said: ".length, -1);
    if (cand !== "") {
      fact = body.slice(0, si);
      said = cand;
    }
  }
  // v0.6.4 S2 (ADR-0024 D7): the based_on suffix comes off the end next
  // (said is last, then based-on, then reason). It is read back ONLY when
  // every listed id matches the id grammar exactly - anything else stays
  // fact text (the documented round-trip trade, same as the reason).
  const bi = fact.lastIndexOf(" (based on: ");
  let basedOn: string[] | undefined;
  if (bi >= 0 && fact.endsWith(")")) {
    const cand = fact.slice(bi + " (based on: ".length, -1);
    const ids = cand.split(", ");
    if (cand !== "" && ids.every((x) => ID_RE.test(x))) {
      fact = fact.slice(0, bi);
      basedOn = ids;
    }
  }
  const ri = fact.lastIndexOf(" (reason: ");
  if (ri >= 0 && fact.endsWith(")")) {
    const cand = fact.slice(ri + " (reason: ".length, -1);
    if (cand !== "") {
      fact = fact.slice(0, ri);
      reason = cand;
    }
  }
  return {
    kind: kindWord as LedgerKind,
    id: id as string,
    scope: scope ?? "mission",
    ...(supersedes !== undefined ? { supersedes } : {}),
    ...(owner !== undefined ? { owner } : {}),
    ...(ends !== undefined ? { ends } : {}),
    fact,
    ...(reason !== undefined ? { reason } : {}),
    ...(basedOn !== undefined ? { basedOn } : {}),
    ...(said !== undefined ? { said } : {}),
  };
}

/** `<peer>--<mission>--<n>` mission part; "unknown" for ids we did not mint. */
function missionOf(sessionId: string): string {
  const m = /^(.*)--(.*)--\d+$/.exec(sessionId);
  return m === null ? "unknown" : m[2];
}

/**
 * Conclusions (newest first, as listed) to ledger entries. T24 (Amendment
 * 2): ONLY a valid header makes an entry - a plain conclusion is not a
 * decision and is silently dropped here (it may be recall material, never
 * in-force). The legacy derivedId mapping survives only as a benchmark/test
 * helper (scripts/bench.ts); nothing on real data uses it.
 */
export function toEntries(
  items: { id: string; content: string; session_id?: string; created_at?: string }[],
): LedgerEntry[] {
  const out: LedgerEntry[] = [];
  for (const c of items) {
    const p = parseEntry(c.content);
    const at = typeof c.created_at === "string" ? c.created_at : "";
    const mission = missionOf(typeof c.session_id === "string" ? c.session_id : "");
    if (p.kind === "plain") continue;
    if (p.kind === "retire")
      out.push({ id: c.id, kind: "retire", scope: "mission", mission, fact: "", target: p.target, at });
    else
      out.push({
        id: p.id,
        kind: p.kind,
        scope: p.scope,
        ...(p.supersedes !== undefined ? { supersedes: p.supersedes } : {}),
        ...(p.owner !== undefined ? { owner: p.owner } : {}),
        ...(p.ends !== undefined ? { ends: p.ends } : {}),
        mission,
        fact: p.fact,
        ...(p.reason !== undefined ? { reason: p.reason } : {}),
        ...(p.basedOn !== undefined ? { basedOn: p.basedOn } : {}),
        ...(p.said !== undefined ? { said: p.said } : {}),
        at,
      });
  }
  return out;
}

/** (scope, mission) - the key a status entry is replaced within (V3). */
const statusKey = (e: LedgerEntry): string => `${e.scope} ${e.mission}`;

/**
 * V3 (ADR-0019 d3): the newest status per (scope, mission), by `at` among
 * ALL status entries (ties keep the earlier listed entry - the newest-first
 * fetch order). Chosen before explicit ends on purpose: when the winner is
 * retired or superseded, the key simply ends - older history never becomes
 * in force again. Decisions and approvals are never in this map.
 */
function statusWinners(entries: LedgerEntry[]): Map<string, LedgerEntry> {
  const win = new Map<string, LedgerEntry>();
  for (const e of entries) {
    if (e.kind !== "status") continue;
    const k = statusKey(e);
    const w = win.get(k);
    if (w === undefined || e.at > w.at) win.set(k, e);
  }
  return win;
}

/**
 * The current ledger: every non-retire entry that is not named by another
 * entry's supersedes or by a retire - directly named is enough, which makes
 * the closure transitive (A→B→C: A and B are both named, only C stands) -
 * and (V3) for status entries only the newest per (scope, mission).
 * Input order (newest first) is preserved.
 */
export function currentLedger(entries: LedgerEntry[], closed?: ReadonlySet<string>): LedgerEntry[] {
  const replaced = new Set<string>();
  for (const e of entries) {
    if (e.kind === "retire" && e.target !== undefined) replaced.add(e.target);
    if (e.supersedes !== undefined) replaced.add(e.supersedes);
  }
  const winners = statusWinners(entries);
  return entries.filter(
    (e) =>
      e.kind !== "retire" &&
      !replaced.has(e.id) &&
      !usedEntry(e, closed) &&
      (e.kind !== "status" || winners.get(statusKey(e))?.id === e.id),
  );
}

/** v0.6 (ADR-0023 B): an approval OR decision whose `ends` row is known
 * closed is used. Without closed-row knowledge nothing is used (never a
 * guess). v0.5.8 introduced this for approvals only. */
export const usedEntry = (e: { kind: string; ends?: string }, closed?: ReadonlySet<string>): boolean =>
  (e.kind === "approval" || e.kind === "decision") &&
  e.ends !== undefined &&
  closed !== undefined &&
  closed.has(e.ends);

/** v0.5.8 name kept as an alias so callers compile (ADR-0023 B). */
export const usedApproval = usedEntry;

/** v0.5.8: the rows named by `ends` on approvals and decisions no explicit
 * end replaced - the only ids worth a closed-row lookup. */
export function endsToCheck(entries: LedgerEntry[]): string[] {
  const out = new Set<string>();
  for (const e of currentLedger(entries))
    if ((e.kind === "approval" || e.kind === "decision") && e.ends !== undefined) out.add(e.ends);
  return [...out];
}

/**
 * id -> the (newest) entry that replaced it, for the search marker. Scan a
 * newest-first list and keep the FIRST replacer seen. Entries replaced by a
 * retire say so with the retire's own conclusion id (never a fake d-).
 */
export function supersededMap(entries: LedgerEntry[], closed?: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of entries) {
    if (e.kind === "retire" && e.target !== undefined && !out.has(e.target)) out.set(e.target, "retired");
    if (e.supersedes !== undefined && !out.has(e.supersedes)) out.set(e.supersedes, e.id);
  }
  // V3: a status the newer one replaced is history too - the search marker
  // says so. An explicit end seen first still wins (newest-first scan).
  const winners = statusWinners(entries);
  for (const e of entries) {
    if (e.kind !== "status") continue;
    const w = winners.get(statusKey(e));
    if (w !== undefined && w.id !== e.id && !out.has(e.id)) out.set(e.id, w.id);
  }
  // v0.5.8: an approval whose row closed is used; an explicit end wins.
  // v0.6 (ADR-0023 B): decisions with `ends` count too.
  for (const e of entries)
    if (usedEntry(e, closed) && !out.has(e.id)) out.set(e.id, `used:${e.ends as string}`);
  return out;
}

/**
 * The in-force view for one mission: current entries scoped rig (every
 * mission sees them) plus entries WRITTEN in this mission - mission- and
 * item-scoped both show in their writing mission (fixed point 5). Newest
 * first, as fetched.
 */
export function inForceFor(entries: LedgerEntry[], mission: string, closed?: ReadonlySet<string>): LedgerEntry[] {
  return currentLedger(entries, closed).filter((e) => e.scope === "rig" || e.mission === mission);
}

/** The body an in-force view shows: the fact, its reason if any, and the
 * owner's own words if the entry carries them (v0.6). */
export const entryBody = (e: LedgerEntry): string => formatBody(e.fact, e.reason, e.basedOn, e.said);

/** T19a (fixed point 4): the search marker for a superseded or retired
 * ledger entry's content; "" for anything else (plain, retire entries
 * themselves, unknown ids, no ledger knowledge). */
export function supersedeMarker(content: string, superseded: Map<string, string> | undefined): string {
  if (superseded === undefined) return "";
  const p = parseEntry(content);
  if (p.kind === "plain" || p.kind === "retire") return "";
  const by = superseded.get(p.id);
  if (by === undefined) return "";
  if (by === "retired") return " (retired)";
  if (by.startsWith("used:")) return ` (used: ${by.slice(5)} closed)`;
  return ` (superseded by ${by})`;
}

/**
 * v0.6.4 S2 (ADR-0024 D7): the may-be-stale phrase for an IN-FORCE entry
 * whose based_on source has ended (retired, superseded, used). Each ended
 * source is named with its OWN ended wording (the supersedeMarker marks,
 * parenthesised for the phrase); in-force sources are not listed - they are
 * not the staleness. null when there is no based_on, no superseded map, or
 * no ended source. Pure code over the ledger: no model, no inferred links.
 */
export function staleSource(
  // kind? is here so the ParsedEntry union (whose members all carry kind) is
  // assignable: a weak all-optional type would reject it, and the baseline
  // counts every new TS2345 instance
  e: { basedOn?: string[]; kind?: string },
  superseded: Map<string, string> | undefined,
): string | null {
  if (e.basedOn === undefined || e.basedOn.length === 0 || superseded === undefined) return null;
  const parts: string[] = [];
  for (const id of e.basedOn) {
    const by = superseded.get(id);
    if (by === undefined) continue;
    const mark =
      by === "retired" ? "(retired)" : by.startsWith("used:") ? `(used: ${by.slice(5)} closed)` : `(superseded by ${by})`;
    parts.push(`${id} ${mark}`);
  }
  return parts.length === 0 ? null : `may be stale: built on ${parts.join(", ")}`;
}

/** v0.5.5 (ADR-0019 amended 2026-11-14): an approval counts as the owner's
 * (authoritative) only when it carries the owner-turn stamp; an unstamped
 * one is shown as "owner not checked" with class recorded.
 * v0.6 (ADR-0023 A): a stamped DECISION counts the same way. */
export const ownerChecked = (e: { kind: string; owner?: string }): boolean =>
  (e.kind === "approval" || e.kind === "decision") &&
  typeof e.owner === "string" &&
  /^[0-9a-f]{8}$/.test(e.owner);

/** the word "owner" anywhere, case-insensitive, on a word boundary */
const OWNER_WORD_RE = /\bowner\b/i;

/** C2 (R28 F-B): the ONE ownerMark rule, on a parsed entry - true when the
 * entry claims owner authority it does not carry: an unstamped approval, or
 * an unstamped decision whose fact or reason names the owner (the p4e
 * d-07f69b88 case). Any other kind (plain, retire, status) is never marked.
 * The digest label, the ask decision list and the reader flag all use this. */
export function ownerUnchecked(e: { kind: string; owner?: string; fact: string; reason?: string }): boolean {
  if (ownerChecked(e)) return false;
  if (e.kind === "approval") return true;
  return (
    e.kind === "decision" &&
    (OWNER_WORD_RE.test(e.fact) || (e.reason !== undefined && OWNER_WORD_RE.test(e.reason)))
  );
}

/** v0.5.5: " (owner not checked)" for an unstamped approval's content.
 * v0.6 (ADR-0023 A): also for an UNSTAMPED decision whose fact or reason
 * names the owner - a decision claiming the owner's authority without the
 * stamp is shown as unchecked (the p4e d-07f69b88 case). "" for anything
 * else - the visible words beside the recorded class. C2: same rule as
 * ownerUnchecked, one definition. */
export function ownerMark(content: string): string {
  const p = parseEntry(content);
  if (p.kind === "plain" || p.kind === "retire") return "";
  return ownerUnchecked(p) ? " (owner not checked)" : "";
}
