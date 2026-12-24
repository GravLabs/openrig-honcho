// O2 (ADR-0017 decisions 7, 8, 11): the claim-time memory pointer. When a
// UserPromptSubmit prompt is a queue hand-off nudge, the hook runs the
// SAME retrieval the search tool performs (mcp.ts searchSnapshot, shared
// not copied - architect ruling 2026-11-10 20:33Z) inside a 1 s wall, and
// shows a short pointer - a count of what that call would return, the top
// two one-line titles with their ids, and the exact search(...) call - or
// NOTHING when memory holds nothing related or the prompt is held.
//
// The pointer is a pull invitation, not the results (decision 8): at most
// 3 lines, hard-capped under 400 characters, titles redacted (X1: memory
// content passes through redact before display, the writer's own rule).
// The query is the summary's first meaningful words, sanitised (redacted,
// no quotes/backticks/backslashes/control chars, <= 80 chars) so queue
// text cannot shape what the seat is told to run (ruling 2); the row's
// body is never read anywhere upstream.
//
// Ruling 3: the run keeps its ordinary event (sent/spooled); the pointer
// rides that ONE line as the field pointer=shown|held|none with n_items
// and the qitem id - no query text, no titles in the log.

import { createHash } from "node:crypto";
import { redact } from "./redact.ts";
import type { Harness } from "./harness.ts";
import { ownerMark, parseEntry, staleSource, supersedeMarker } from "./ledger.ts";
import { classTag, trustTag, type TrustClass } from "./trust.ts";
import { changedLabel } from "./changed.ts";
import { POINTER_LABEL } from "./labels.ts";

/** The wall cap for the pointer's search. Recall's fetch budget is 2500 ms;
 * the pointer keeps the whole ADDED work under 1 s (the ADR "How we'll
 * know": p95 under 1 s) - the wall rides inside searchSnapshot, the SAME
 * retrieval the shown search(...) call performs (architect ruling
 * 2026-11-10 20:33Z), so the count is what that call would return. Any
 * over-budget answer simply becomes no pointer - the prompt is never
 * delayed past this. */
export const POINTER_BUDGET_MS = 1_000;

const BLOCK_MAX_CHARS = 400;
/* O4 L2 (security pass on 90f2ae6): the block is BACKGROUND the seat may
 * pull, not an instruction - and it carries queue- and memory-shaped text,
 * so it declares itself. First line, always (even when everything else
 * would overflow the cap). */
export const POINTER_BLOCK_HEADER = POINTER_LABEL; // S3: aliased to the registry, value unchanged

/**
 * A2 (ADR-0026 d1, from review R35 F-R35-1): the ONE short line the pointer
 * block carries when the marks read is not ok and the block lists a ledger
 * decision or approval - ended entries may be included. Parallel in style to
 * the search tool's slice-A line "(ended entries may be shown without their
 * mark)". Architect ruling 18:06Z: the 400-char cap applies to the block
 * WITHOUT this line; when the line is due it rides ON TOP (done-when 3
 * wins - entries and shown ids are never dropped for it).
 */
export const ENDED_INCL_LINE = "(ended entries may be included - marks read incomplete)";

/** O4 L2: the same x3 rule inject.ts applies to rendered memory (ruling
 * ADR-0014): a line that LOOKS like a message header is quoted, never
 * printed bare, so memory text cannot pose as rig or owner traffic. Local
 * copy on purpose - importing from inject.ts would be a cycle (inject
 * imports pointerQuery). */
const HEADER_LOOK = /^\s*(From:|To:|Sent:|---|\u{21a9}|<system-reminder)/u;


const TITLE_MAX_CHARS = 80;
const QUERY_MAX_WORDS = 8;
const QUERY_MAX_CHARS = 80;

/** Small stopword set: the window wants TOPIC words (ruling 2: "the first
 * 6 to 8 meaningful words"). Deliberately tiny - a wrong word in a query
 * costs a miss, an over-clever filter costs surprises. */
const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with",
  "is", "are", "be", "this", "that", "it", "as", "at", "by", "from",
]);

/**
 * The query for the shown search(...) call: the summary's first up-to-8
 * meaningful words, then SANITISED (ruling 2: queue text must not be able
 * to shape what the seat is told to run). Returns "" when nothing usable
 * remains - the caller shows nothing then. Tags are NOT used (ruling 2:
 * version tags are noise); the body is never read anywhere upstream.
 */
export function pointerQuery(summary: string): string {
  // O4 M1: redact the WHOLE summary first, then split. Splitting first eats
  // the "=" or ":" that makes an assignment recognisable, and the secret
  // value sails into the shown call as a bare word. sanitizeQuery redacts
  // again (X1) over the chosen words.
  const words = redact(summary).text
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w.toLowerCase()));
  return sanitizeQuery(words.slice(0, QUERY_MAX_WORDS).join(" "));
}

/**
 * O3 item 6, widened by O4 L1 (security pass on 90f2ae6): the invisible-
 * control class the seat must never see. Category-based now - every C0/C1
 * control (\p{Cc}), every format char (\p{Cf}: soft hyphen U+00AD, ALM
 * U+061C, the zero-widths, bidi controls and isolates, word joiner and
 * invisible operators U+2060-U+2064, BOM, Mongolian vowel separator, tag
 * chars U+E0000-U+E007F) and the line separators (\p{Zl}/\p{Zp}) - PLUS
 * the ranges the categories MISS: variation selectors U+FE00-U+FE0F (Mn)
 * and the look-alike blanks U+3164/U+FFA0/U+115F/U+1160 (Lo). "What the
 * seat sees is what it would run": sanitizeQuery (the shown call) and
 * sanitizeVisible (the block titles) both strip this class. Escapes as
 * \u{...} only - never raw invisible bytes in this file.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{00AD}\u{061C}\u{180E}\u{2060}-\u{2064}\u{FE00}-\u{FE0F}\u{E0000}-\u{E007F}\u{3164}\u{FFA0}\u{115F}\u{1160}]/gu;

/** Redact (X1), strip the invisible-control class, collapse whitespace.
 * Shared by the query and the titles. */
function stripInvisible(raw: string): string {
  return redact(raw).text.replace(INVISIBLE, " ");
}

/** The visible text of a pointer title: redacted, invisible controls gone,
 * whitespace NOT collapsed beyond the strip (the title's own line was
 * already chosen by the caller). O3 brief item 6. */
export function sanitizeVisible(raw: unknown): string {
  return stripInvisible(String(raw ?? "")).replace(/ {2,}/g, " ").trim();
}

/** redact first (X1: memory-shaped text never rides a shown instruction),
 * then strip every character that could reshape the shown call or the
 * block: quotes, backticks, backslashes, the full invisible-control class
 * (O3 item 6), whitespace collapsed, hard cap 80. */
export function sanitizeQuery(raw: string): string {
  let t = stripInvisible(raw);
  t = t.replace(/["'`\\]/g, " ");
  t = t.replace(/\s+/g, " ").trim();
  return t.length <= QUERY_MAX_CHARS ? t : t.slice(0, QUERY_MAX_CHARS).trimEnd();
}

/** A row of the shared search snapshot - conclusions first, then messages
 * (mcp.ts searchSnapshot shapes; typed loosely so both arrays fit). */
export interface PointerItem {
  id?: unknown;
  content?: unknown;
  /** V2 (ADR-0019 d2): which fetch path produced this item - the caller
   * (plugin/bin/recall.ts) sets it from the snapshot arrays; absent is
   * read as "conclusion" (derived), the historical default shape. */
  kind?: "conclusion" | "message";
  /** v0.5.5 (ADR-0019 amended 2026-11-14): the class the search snapshot
   * set by fetch path (ledger pair by entry kind, other pairs derived).
   * Absent = classed by `kind`, the pre-v0.5.5 shape. */
  trust?: TrustClass;
  /** v0.5.5: the ledger marker search shows (" (retired)", " (superseded
   * by d-...)") - computed by code from ledger state, never item text. */
  mark?: string;
}

/** v0.6.3 S1a (ADR-0024 decision 1, D5): a memory the pointer must NOT
 * offer - it already ENDED. Ended = the ledger's own mark says so through
 * the snapshot's superseded map (" (retired)", " (superseded by d-...)",
 * " (used: <qitem> closed)"), or the entry is a retire act on another
 * entry. search keeps showing these, marked (that is where seats ask); the
 * pointer is a surface seats ACT on, so it drops them before titles and
 * before the count. One definition, used by the caller (recall.ts) for the
 * count and the changed-mark indices, and defensively here. */
export function endedMemory(content: string, superseded: Map<string, string> | undefined): boolean {
  return supersedeMarker(content, superseded) !== "" || parseEntry(content).kind === "retire";
}

/**
 * v0.6.4 S2 (ADR-0024 D7 + D5): ALSO withheld from the surfaces seats act
 * on - an IN-FORCE entry whose based_on source has ended. The entry itself
 * did not end (that is endedMemory); what ended is its source, so acting
 * on it could act on a stale fact. ask and search show it with the
 * "may be stale: built on ..." mark; the digest and the claim pointer drop
 * it. One definition, used by the caller (recall.ts) for the count and the
 * changed-mark indices, and defensively in pointerItems.
 */
export function withheldMemory(content: string, superseded: Map<string, string> | undefined): boolean {
  return endedMemory(content, superseded) || staleSource(parseEntry(content), superseded) !== null;
}

/**
 * v0.5.5: the pointer's items from the shared search snapshot, keeping what
 * the snapshot already knew - each memory's class and the ledger's marks -
 * so a pointer title says what search would. v0.6.3 S1a (D5): ENDED memories
 * are dropped here (the caller filters too, so its changed-mark indices and
 * its count match this list). Conclusions first, then messages (today's
 * order).
 */
export function pointerItems(snap: {
  memories: { id?: unknown; content?: unknown; trust: TrustClass }[];
  messages: { id?: unknown; content?: unknown }[];
  superseded: Map<string, string> | undefined;
}, /** v0.5.9: memory index -> named files changed since (changed.ts); absent = no marks. KEYED BY THE INDEX IN THE FILTERED memories LIST. */
changed?: ReadonlyMap<number, number>): PointerItem[] {
  return [
    ...snap.memories
      .filter((m) => !withheldMemory(String(m.content ?? ""), snap.superseded))
      .map((m, i) => {
      const c = String(m.content ?? "");
      const n = changed?.get(i);
      const mark =
        supersedeMarker(c, snap.superseded) +
        (m.trust === "derived" ? "" : ownerMark(c)) +
        (n !== undefined && n > 0 ? ` (${changedLabel(n)})` : "");
      return { id: m.id, content: m.content, kind: "conclusion" as const, trust: m.trust, ...(mark !== "" ? { mark } : {}) };
    }),
    ...snap.messages.map((m) => ({ id: m.id, content: m.content, kind: "message" as const })),
  ];
}

/**
 * The pointer block, or "" for "show nothing". `count` is the TOTAL the
 * caller counted (memories + messages) - v0.6.3 S1a (D5): the caller
 * counts AFTER dropping ended memories, so the count line, the titles and
 * the shown search agree on what the pointer stands behind. Line 1: the
 * count and the exact call. Lines 2-3: top two
 * one-line titles with ids (conclusions first: they are the distilled
 * memory). Titles redacted (X1). Whole block hard-capped under 400 chars
 * INCLUDING the O4 L2 header line: if the cap cannot hold the two title
 * lines, header + count line survive (a call without titles still invites
 * a pull; a block over budget never exists).
 */
/**
 * v0.5.6: the search call by its real tool name. On the pilots no claimed
 * item was followed by a search: Claude Code loads MCP tools on demand, so a
 * bare search("...") named nothing callable; the exact name lets the seat load
 * it (ToolSearch select:<name>) and call it. Codex exposes the same tool as
 * namespace mcp__rig_memory, name search - the same full name (review R20
 * F-P1, read off a real Codex session log). `harness` is kept for a future
 * harness that spells it differently.
 */
export function searchCall(query: string, _harness: Harness = "claude"): string {
  return `mcp__rig_memory__search {"query": "${query}"}`;
}

/** A2 (ADR-0029 d3): the row summary's words that read as a why/history
 * question - the pointer then offers ask beside the search call. Whole
 * words, case-insensitive. */
const WHY_HISTORY_WORDS = [
  "why",
  "history",
  "decided",
  "decision",
  "before",
  "changed",
  "replaced",
  "reason",
  "background",
  "originally",
];
export function whyHistorySummary(summary: string): boolean {
  const words = new Set(summary.toLowerCase().split(/[^a-z0-9]+/));
  return WHY_HISTORY_WORDS.some((w) => words.has(w));
}

export function pointerBlock(
  query: string,
  count: number,
  items: PointerItem[],
  harness: Harness = "claude",
  /**
   * A2 (ADR-0026 d1, from review R35 F-R35-1): the caller's marks state is
   * not ok (failed / wall / capped). When the block ALSO actually lists a
   * ledger decision or approval, ONE short line says ended entries may be
   * included - a retired decision can otherwise ride the pointer as live on
   * a surface seats act on. Ruling 18:06Z: the line rides ON TOP of the
   * 400-capped block (the cap applies to the block without the line); a
   * decision title the cap dropped gives no line. Absent/false:
   * byte-identical to before.
   */
  marksUncertain?: boolean,
  /** A2 (ADR-0029 d3): the row summary reads as a why/history question - the
   * call line offers ask beside the search call, same sanitised query. */
  offerAsk?: boolean,
): string {
  if (count <= 0) return "";
  // O3 item 6: line selection FIRST (on the raw content), then the visible
  // sanitise per chosen line - sanitising before the split would collapse
  // a multi-line note into one long title. O4 L2: the chosen line is also
  // x3-quoted when it looks like a header.
  const oneLine = (c: unknown): string => {
    for (const ln of String(c ?? "").split("\n")) {
      const t = sanitizeVisible(ln);
      if (t === "") continue;
      const cut = t.length <= TITLE_MAX_CHARS ? t : `${t.slice(0, TITLE_MAX_CHARS - 3)}...`;
      return HEADER_LOOK.test(cut) ? `> ${cut}` : cut;
    }
    return "";
  };
  const headBase = `memory: ${count} item${count === 1 ? "" : "s"} relate to this queue item - to see them, call ${searchCall(query, harness)}`;
  const askSuffix = offerAsk === true ? ` - or ask {"question": "${query}"} for the history` : "";
  // A2: the chosen titles carry their classification - ledger decision/
  // approval entries count toward the ended-entries line, off-ledger
  // look-alikes (message, derived or trust-less) never do.
  const chosen: { text: string; ledger: boolean }[] = [];
  for (const it of items) {
    // v0.5.5: a "[retire d-...]" entry is an act on another entry, not a
    // memory - never a title. v0.6.3 S1a (D5): it is now DROPPED before the
    // count by endedMemory (caller and pointerItems); this skip stays as the
    // defensive second gate for hand-built item lists.
    const entry = parseEntry(String(it.content ?? ""));
    if (entry.kind === "retire") continue;
    let t = oneLine(it.content); // first line, X1 redact + invisible strip + x3 quote
    if (t === "") continue;
    // R19 N-N8: a ledger-header look-alike that did NOT come off the ledger
    // pair (a derived conclusion or a message) is quoted, so it can never
    // read as a ledger entry; its class tag already says derived/message.
    const offLedger = it.kind === "message" || it.trust === undefined || it.trust === "derived";
    if (offLedger && /^\[(decision|approval|status|retire) d-[0-9a-f]{8}/.test(t)) t = `> ${t}`;
    // F-F (R15 Part 2): the id is Honcho-side text like the content - it
    // gets the same invisible/control strip so it cannot open a new block
    // line or forge a header shape. Empty after sanitising -> "unknown".
    const idPart = sanitizeVisible(it.id ?? "") === "" ? "unknown" : sanitizeVisible(it.id);
    // V2: the class rides the title AFTER the 80-char cut (outside content
    // truncation), set by kind - the code path, never the text.
    // v0.5.5: the snapshot's class when it set one; the ledger mark rides
    // after the cut too, so truncation can never drop it.
    const tag = it.trust !== undefined ? classTag(it.trust) : trustTag(it.kind === "message" ? "message" : "conclusion");
    // A2: the R19 N-N8 classification - off-ledger shapes are quoted
    // look-alikes, never ledger entries
    chosen.push({
      text: `- ${idPart}: ${t}${it.mark ?? ""}${tag}`,
      ledger: !offLedger && (entry.kind === "decision" || entry.kind === "approval"),
    });
    if (chosen.length >= 2) break;
  }
  // Build the block EXACTLY as before A2 (one pass, the original cap path):
  // the 400-char cap applies to the block WITHOUT the line.
  const build = (head: string): string => {
    const titles = chosen.map((x) => x.text);
    let lines = [POINTER_BLOCK_HEADER, head, ...titles];
    // O4 L2: the 400 cap counts the header too. Titles drop before the
    // header+head pair (a call without titles still invites a pull).
    if (lines.join("\n").length >= BLOCK_MAX_CHARS) {
      lines =
        titles.length > 1 && [POINTER_BLOCK_HEADER, head, titles[0]].join("\n").length < BLOCK_MAX_CHARS
          ? [POINTER_BLOCK_HEADER, head, titles[0]]
          : [POINTER_BLOCK_HEADER, head];
    }
    const block = lines.join("\n");
    const capped =
      block.length < BLOCK_MAX_CHARS ? block : [POINTER_BLOCK_HEADER, head].join("\n");
  // A2 (ADR-0026 d1, architect ruling 18:06Z): done-when 3 WINS - entries
  // and shown ids are never dropped for the line. When the line is due it is
  // added ON TOP of the capped block (the block may reach 400 plus the
  // line; the lesson lines already ride outside the cap, so nothing
  // downstream depends on it). Due = marksUncertain AND a ledger
  // decision/approval title actually rides the capped block - a title the
  // cap dropped gives no line (done-when 2: identical to plain). The
  // insertion point is after the count line; nothing else changes.
    if (marksUncertain === true) {
      const rides = chosen.some((x) => x.ledger && capped.includes(x.text));
      if (rides) {
        const parts = capped.split("\n");
        return [parts[0], parts[1], ENDED_INCL_LINE, ...parts.slice(2)].join("\n");
      }
    }
    return capped;
  };
  let out = build(headBase + askSuffix);
  // A2: the 400 cap drops the ask suffix FIRST - the search call always stays
  if (askSuffix !== "" && out.length >= BLOCK_MAX_CHARS) out = build(headBase);
  return out;
}

/**
 * The deterministic holdout arm - the EXACT formula of the recall hook
 * (recall.ts T18b: sha256 over session + NUL + prompt, first 8 hex / 2^32,
 * < share = held), so one prompt takes ONE arm across recall and pointer
 * (decision 11: the holdout covers the pointer). With the default share 0
 * the arm is "shown" and callers must not add an arm field anywhere.
 */
export function pointerArm(session: string, prompt: string, holdout: number): "shown" | "held" {
  if (holdout <= 0) return "shown";
  const h = createHash("sha256").update(session + String.fromCharCode(0) + prompt, "utf8").digest("hex");
  return Number.parseInt(h.slice(0, 8), 16) / 0x1_0000_0000 < holdout ? "held" : "shown";
}

/** The pointer step result the bin logs and may write. RULING 3: this
 * never replaces the run's event - the bin logs it as the `pointer` field
 * (shown|held|none) plus n_items, keeping event sent/spooled so existing
 * counts stay comparable. */
export interface PointerResult {
  pointer: "shown" | "held" | "none";
  n_items: number;
  ms: number;
  qitemId: string;
  /** the block to writeHookJson, non-empty only on shown */
  text: string;
  /** set when every snapshot job failed or the wall fired (pointer none,
   * ok stays true: a miss is correct behaviour - recall's discipline) */
  error_class?: string;
  /** O4 L3 (security pass on 90f2ae6): set when the pointer skipped for a
   * REASON the seat's line should say: an unverified nudge envelope or a
   * row addressed elsewhere. Absent = no skip (shown/held/none as usual). */
  skip?: "unverified" | "not_for_seat";
}
