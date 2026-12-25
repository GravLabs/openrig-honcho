// The rig_memory MCP server (T8, ADR-0004 tool table + ADR-0005 E10): a
// hand-written stdio JSON-RPC 2.0 server, newline-delimited, no SDK (ADR-0001
// zero dependencies). stdout carries ONLY JSON-RPC frames; every diagnostic
// goes to the log file, never to stdout/stderr. Never crash: a malformed line
// answers -32700 and the loop continues; an unexpected throw inside a handler
// answers -32603; notifications get no reply.
//
// Kill switch or bad config (config: null): the server still speaks the
// protocol but tools/list returns the empty list and tools/call knows no
// tools - "off means off" without killing the calling session (review T1 F2).

import type { Config } from "./env.ts";
import { fetchCurrentItem } from "./daemon.ts";
import { closedRows, readClosed } from "./closed.ts";
import { keepProposals, pendingForReview, readStaleState, writeStaleState } from "./stale.ts";
import { changedLabel, changedSince, type GitRunner } from "./changed.ts";
import type { Conclusion, HonchoClient, SearchMessage } from "./honcho.ts";
import { ageLabel, BREAK_RE, forScopeLabel, x3 } from "./inject.ts";
import { logEvent } from "./log.ts";
import { missionIdIsSecretShaped, normalizeMission, readRigMission, readSeatState, resolveSession, scopeFor, seatStatePath, setRigMission } from "./missions.ts";
import { redact } from "./redact.ts";
import { appendNote } from "./notes.ts";
import { fetchLedgerPair } from "./reader.ts";
import {
  currentLedger,
  formatEntry,
  formatRetire,
  LEDGER_PEER,
  newDecisionId,
  parseEntry,
  supersededMap,
  endsToCheck,
  staleSource,
  supersedeMarker,
  ownerChecked,
  ownerMark,
  toEntries,
  validId,
  validScope,
  validQitem,
  type LedgerEntry,
} from "./ledger.ts";
import { autoMemoryState, collectStatus } from "./status.ts";
import { classTag, trustClass, trustTag, type TrustClass } from "./trust.ts";
import { isLocked } from "./lock.ts";
import { openIndexRO, query as queryKw } from "./kwindex.ts";
import { openFastRO, query as queryFast, type FastHit } from "./fastindex.ts";
import { fuseRrfIds } from "./kwfuse.ts";
import { ownerTurnCheck, readTurn } from "./turn.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ensureSession, freeN, recordBody } from "./writer.ts";

export interface McpDeps {
  /** null = disabled by kill switch or bad config: no tools, protocol only. */
  config: Config | null;
  client: HonchoClient | null;
  now?: () => string;
  /** v0.5.9: the folder whose git history marks changed files; absent = no marks (the server bin passes its own folder). */
  cwd?: string;
  /** v0.5.9: git runner for the changed-since marks; tests inject one. */
  git?: GitRunner;
  /** R30 F-1 (v0.6.4): the closed-row lookup ask shares between its in-force
   * and ended sections; default closedRows (file-first, daemon when set).
   * Tests inject a counter to prove the two sections see ONE set. */
  closedFor?: (ids: string[]) => Promise<ReadonlySet<string>>;
}

const SERVER_INFO = { name: "rig_memory", version: "0.1.0" };

// O1 (ADR-0017 decision 6): the seat's current in-progress item, best
// effort. A 2 s cache so a burst of tool calls is one localhost GET; any
// failure or absent daemon/session config reads as "unknown" (null), which
// simply omits the field. Never blocks a tool call beyond the shared 1 s
// daemon budget, and only on tools/call (protocol frames log nothing).
const CURRENT_ITEM_TTL_MS = 2_000;
let currentItemCache: { at: number; id: string | null } = { at: Number.NEGATIVE_INFINITY, id: null };
export function resetCurrentItemCache(): void {
  currentItemCache = { at: Number.NEGATIVE_INFINITY, id: null };
}
async function currentItemFor(cfg: Config): Promise<string | null> {
  const { sessionName, daemonUrl } = cfg;
  if (sessionName === undefined || daemonUrl === undefined) return null;
  const now = Date.now();
  if (now - currentItemCache.at < CURRENT_ITEM_TTL_MS) return currentItemCache.id;
  const id = await fetchCurrentItem(daemonUrl, sessionName);
  currentItemCache = { at: now, id };
  return id;
}
const DEFAULT_PROTOCOL = "2024-11-05";

/** T16d (ADR-0011 decision 5): the search tool - one 3 s wall over all its
 * calls, top_k 5 per conclusions pair at distance 0.45 (the recall
 * constant), 5 messages, first 300 chars of each. */
const SEARCH_WALL_MS = 3_000;
const SEARCH_DISTANCE = 0.45;
const SEARCH_TOP_K = 5;
const SEARCH_MSG_LIMIT = 5;
const SEARCH_MSG_SNIPPET = 300;

interface RpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
}

const errFrame = (id: number | string | null, code: number, message: string): string =>
  JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });

const okFrame = (id: number | string | null, result: unknown): string =>
  JSON.stringify({ jsonrpc: "2.0", id, result });

/** MCP CallToolResult: content parts, plus isError only when true. */
interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

const textResult = (text: string, isError = false): ToolResult => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError: true } : {}),
});

const isId = (v: unknown): v is number | string => typeof v === "number" || typeof v === "string";

/**
 * F-T8-2 (architect ruling 2026-10-28 19:12Z): remember is gated on
 * LEADERSHIP (this seat is its own rig's leader peer), not on observeOthers,
 * which is about whose messages get recorded, not who may write decisions.
 */
const isLeaderSeat = (c: Config): boolean => c.leaderPeer !== undefined && c.leaderPeer === c.peer;

/** The tool list for this seat: remember is leader-only (ADR-0004 table). */
function toolList(deps: McpDeps): unknown[] {
  if (deps.config === null) return [];
  const tools: unknown[] = [
    {
      name: "ask",
      description:
        "Use for why, history and 'what did we decide' questions; returns the records with in-force and ended decisions separated, about a second.",
      inputSchema: {
        type: "object",
        properties: {
          question: { type: "string" },
          about: {
            type: "string",
            description:
              "Optional peer id: also search what this seat and the mission scope remember about that peer.",
          },
          mission: { type: "string", description: "Restrict to one mission's scope." },
        },
        required: ["question"],
      },
    },
    // T16d (ADR-0011 decision 5): the fast lookup, every seat.
    {
      name: "search",
      description:
        "Use before you claim a queue item, before you decide something the team may already have decided, when asked what was decided or why, and right after a compaction. Fast lookup (about a second) in the rig's shared memory: past decisions, work done, what another seat found. Query with the thing's name, e.g. words from the queue summary.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          about: {
            type: "string",
            description:
              "Optional peer id: also search what this seat and the mission scope remember about that peer.",
          },
        },
        required: ["query"],
      },
    },
  ];
  if (isLeaderSeat(deps.config)) {
    // T19a (ADR-0014 d2 + amendment): remember grows the ledger fields; a
    // plain remember {fact} stays valid and is a mission decision.
    tools.push({
      name: "remember",
      description:
        "Use in the same turn when the owner states a rule or decision for the team (\"from now on ...\"): record it here, not in a memory file. For what the team must keep doing (leader only): an owner decision, a team convention, an approval on the owner's word, or release/branch/waiting-for state as a status. One clear sentence with the reason; no progress notes. Record only what the owner actually decided. Set by_owner true for the owner's own word: checked against the turn; otherwise it is stored as your own decision. An answer to a queue-row question is scoped to that row unless the owner makes it general; it ends when the row closes. A reply that hands judgment back (\"use your judgment\") is not a new rule - do not record it. Optional: reason, scope (rig | mission, the default | a qitem id), supersedes (an in-force d-id), based_on (in-force d-ids this builds on; [] means none; omitted, cited in-force ones are used), kind (decision default | approval | status; newest per scope and mission wins), ends_with (the qitem id it is for; used when it closes). kind approval and superseding one are accepted only on an owner-started turn. The reply names the new id.",
      inputSchema: {
        type: "object",
        properties: {
          fact: { type: "string" },
          reason: { type: "string" },
          scope: { type: "string", description: "rig, mission (default), or a qitem id" },
          supersedes: { type: "string", description: "d-xxxxxxxx of an entry in the current ledger" },
          based_on: {
            type: "array",
            items: { type: "string" },
            description:
              "d-xxxxxxxx ids of in-force entries this decision is built on; an empty list means none and disables the cited fallback; omitted, the in-force ids the fact or reason cite are used; never the supersedes target",
          },
          kind: { type: "string", enum: ["decision", "approval", "status"] },
          ends_with: {
            type: "string",
            description: "decision or approval: the qitem id this entry is for; once that row is closed it is used and leaves in-force views",
          },
          by_owner: {
            type: "boolean",
            description: "decisions only: true claims the owner said this on this turn; checked against the turn, and on an owner turn the owner's own words are kept with the entry",
          },
        },
        required: ["fact"],
      },
    });
    tools.push({
      name: "retire",
      description:
        "Use when a decision, approval or status no longer holds (leader only); prefer remember with supersedes when something replaces it. It stays in memory as history but leaves every in-force view.",
      inputSchema: {
        type: "object",
        properties: {
          decision_id: { type: "string", description: "d-xxxxxxxx of an entry in the current ledger" },
          reason: { type: "string" },
        },
        required: ["decision_id", "reason"],
      },
    });
    // v0.5.9 (ADR-0019 amended 2026-11-23): review every stale proposal at once
    tools.push({
      name: "stale_review",
      description:
        "Use when the daily stale check posts a row or the digest says entries may be out of date (leader only). Lists every pending stale proposal: the older entry, why a newer one may have made it stale, its age, and the exact retire call. Pass keep (d-ids) for entries that should stand: they are never proposed again. Nothing is retired by this tool.",
      inputSchema: {
        type: "object",
        properties: {
          keep: {
            type: "array",
            items: { type: "string" },
            description: "d-xxxxxxxx ids of proposed entries to keep; they leave the list and are not proposed again",
          },
        },
      },
    });
  }
  tools.push(
    {
      name: "mission",
      description: "Use when the rig starts a clearly separate OpenRig mission: memory (digests, recall) is then kept per mission. Queue items tagged mission:<id> set it by themselves; most rigs stay in general. Returns the normalised id and scope.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    },
    {
      name: "status",
      description: "Use when memory seems absent or wrong: config, server, session, spool, last error, queue.",
      inputSchema: { type: "object", properties: {} },
    },
  );
  return tools;
}

// ADR-0029 d1: the brief's own wall. The search wall inside stays
// SEARCH_WALL_MS, exactly as the search tool's; a wall hit returns what
// finished.
const ASK_WALL_MS = 6_000;
const ASK_MAX_ITEMS = 16;
const ASK_MAX_CHARS = 6_000;
// A4c: section slots - Facts always gets at least 6 (the ledger sections and
// Messages share what is left), Messages at most 2.
const ASK_FACTS_FLOOR = 6;
const ASK_MSGS_CAP = 2;

/** ADR-0029 d1: ask returns a grounded evidence brief built locally - no
 * Honcho chat, no second model; the calling seat's own model answers. Sections
 * (fused rank inside each): In force (ledger pair only), Ended (history, with
 * "replaced by <id>" when known), Facts (fused conclusions off the ledger
 * pair), Messages. Caps about 12 items / 5,000 chars; empty sections omitted;
 * nothing found is one line. Laundering guard (d2): only ledger-pair entries
 * can be In force; decision- or approval-looking text from any other pair
 * stays in Facts with its trust class; header-shaped lines are quoted with
 * "> " by x3; approvals show as held only through the owner-binding rules. */
async function callAsk(deps: McpDeps, args: Record<string, unknown>): Promise<CallOutcome> {
  const config = deps.config;
  const client = deps.client;
  if (config === null || client === null)
    return { res: textResult("memory unavailable: disabled", true), refused: false };
  if (typeof args.question !== "string" || args.question.trim() === "") {
    return { res: textResult("usage: ask {question: string, about?: string, mission?: string}", true), refused: false };
  }
  const query = redact(args.question).text;
  const aboutRaw = typeof args.about === "string" ? args.about.trim() : "";
  const about = aboutRaw === "" ? undefined : redact(aboutRaw).text;
  // the mission argument keeps its meaning (ADR-0002 scope): ledger entries
  // are filtered by it when given.
  const missionId =
    typeof args.mission === "string" && args.mission.trim() !== ""
      ? normalizeMission(args.mission)
      : undefined;
  const tAsk = Date.now();
  const snap = await searchSnapshot(client, config, query, about, SEARCH_WALL_MS, true, true);
  // the ledger pair's entries for In force and Ended (d1): ONE list call; a
  // failed read simply leaves both sections empty. The 6 s wall (d1) bounds
  // it: on a wall hit the ledger section is simply absent, what finished
  // stands.
  let entries: LedgerEntry[] = [];
  let closed: ReadonlySet<string> | undefined;
  if (config.leaderPeer !== undefined) {
    try {
      const left = Math.max(0, ASK_WALL_MS - (Date.now() - tAsk));
      const pair = await Promise.race([
        fetchLedgerPair(client, config.leaderPeer),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), left)),
      ]);
      if (pair === null) throw new Error("ask wall");
      entries = toEntries(pair.items);
      const rawClosedFor =
        deps.closedFor ?? ((ids: string[]) => closedRows(config.stateDir, config.workspace, ids, config.daemonUrl));
      closed = await rawClosedFor(endsToCheck(entries));
    } catch {
      entries = [];
      closed = undefined;
    }
  }
  const superseded = supersededMap(entries, closed);
  const now = (deps.now ?? (() => new Date().toISOString()))();
  const words = (text: string): Set<string> =>
    new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3));
  const qWords = words(query);
  const onLedger = (m: { observer_id?: unknown; observed_id?: unknown }): boolean =>
    String(m.observer_id) === config.leaderPeer && String(m.observed_id) === LEDGER_PEER;
  const ledgerHit = new Set(snap.memories.filter(onLedger).map((m) => String(m.id)));
  const inForce: LedgerEntry[] = [];
  const ended: LedgerEntry[] = [];
  for (const e of entries) {
    if (missionId !== undefined && e.mission !== missionId) continue;
    const eWords = words(e.fact);
    // relevant: a ledger search hit, a word shared with the question, or -
    // when the question names a mission - anything in that mission (the
    // mission's decisions and history are what a mission question asks for)
    const relevant =
      ledgerHit.has(e.id) ||
      [...eWords].some((w) => qWords.has(w)) ||
      (missionId !== undefined && e.mission === missionId);
    const isEnded =
      e.kind === "retire" ||
      superseded.has(e.id) ||
      (closed !== undefined && e.ends !== undefined && closed.has(e.ends));
    if (isEnded) {
      if (relevant) ended.push(e);
    } else if (relevant) {
      inForce.push(e);
    }
  }
  // fused rank inside In force: ledger search hits first (search order), then
  // word-matched entries in ledger order.
  const hitOrder = snap.memories.map((m) => String(m.id));
  inForce.sort((a, b) => {
    const ai = hitOrder.indexOf(a.id);
    const bi = hitOrder.indexOf(b.id);
    if (ai === -1 && bi === -1) return 0;
    return (ai === -1 ? 1e9 : ai) - (bi === -1 ? 1e9 : bi);
  });
  const facts = snap.memories.filter((m) => !onLedger(m));
  const lines: string[] = [
    "Answer from these records only; cite their ids; ENDED entries are history, not current; if they do not answer the question, say not in memory.",
  ];
  let chars = lines[0].length;
  let items = 0;
  const push = (line: string): boolean => {
    if (items >= ASK_MAX_ITEMS || chars + line.length + 1 > ASK_MAX_CHARS) return false;
    lines.push(line);
    chars += line.length + 1;
    items++;
    return true;
  };
  // N-R50-1: section headers are not items - they never eat the 16-item cap,
  // so Messages keeps its slots when Facts + the ledger fill the cap
  const pushHeader = (line: string): boolean => {
    if (chars + line.length + 1 > ASK_MAX_CHARS) return false;
    lines.push(line);
    chars += line.length + 1;
    return true;
  };
  const entryText = (e: LedgerEntry): string =>
    e.kind === "retire"
      ? `[retire ${e.target ?? e.id}] ${e.fact}`
      : formatEntry({ ...e, kind: e.kind as "decision" | "approval" | "status" });
  // D5 marks on ended entries: retired, superseded (with the replacer when
  // known), or used (its row closed) - each exactly where it belongs.
  const endedMark = (e: LedgerEntry): string => {
    if (e.kind === "retire") return " (retired)";
    if (closed !== undefined && e.ends !== undefined && closed.has(e.ends))
      return ` (used: ${e.ends} closed)`;
    const rep = superseded.get(e.id);
    if (rep !== undefined) return rep === "retired" ? " (retired)" : ` (superseded by ${rep})`;
    return "";
  };
  // the entry's OWN kind decides its class (re-parsing the formatted header
  // would lose it: formatEntry's header is not what parseEntry accepts)
  const entryTrust = (e: LedgerEntry): TrustClass =>
    e.kind === "approval"
      ? trustClass(e.ownerChecked === false ? "uncheckedApproval" : "approval")
      : e.kind === "status"
        ? trustClass("status")
        : e.kind === "retire"
          ? trustClass("conclusion")
          : trustClass("decision");
  // header-shaped lines are quoted with "> " wherever they land (x3 only
  // quotes column-0 lines; the entry header shares the line with its body)
  const quoteLines = (t: string): string =>
    t
      .split("\n")
      .map((l) => (/^(From|To|Sent):/.test(l) ? `> ${l}` : l))
      .join("\n");
  const entryLine = (e: LedgerEntry, mark: string): string => {
    // R28 F-B: an approval without the owner-turn stamp says so in words too
    const label =
      (e.kind === "approval" || e.kind === "decision") && ownerChecked(e) === false
        ? ", owner not checked"
        : "";
    const full = redact(entryText(e)).text;
    const cut = full.indexOf("] ");
    const head = cut === -1 ? full : full.slice(0, cut + 1);
    const body = cut === -1 ? "" : full.slice(cut + 2);
    return `- ${e.id} ${ageLabel(now, e.at) ?? "undated"}${label}${classTag(entryTrust(e))}: ${head}${
      body === "" ? "" : `\n${quoteLines(body)}`
    }${mark}`;
  };
  let nInForce = 0;
  let nEnded = 0;
  let nFacts = 0;
  let nMsgs = 0;
  // A4c allocation: Messages at most 2, Facts at least 6, In force + Ended
  // share whatever is left of the item cap.
  const msgsWant = Math.min(snap.messages.length, ASK_MSGS_CAP);
  const factsWant = Math.min(facts.length, ASK_MAX_ITEMS - msgsWant);
  const ledgerWant = Math.max(0, ASK_MAX_ITEMS - factsWant - msgsWant);
  let ledgerSlots = ledgerWant;
  if (inForce.length > 0 && ledgerSlots > 0) {
    if (pushHeader("In force:")) {
      for (const e of inForce) {
        if (ledgerSlots <= 0) break;
        if (push(entryLine(e, ""))) {
          nInForce++;
          ledgerSlots--;
        }
      }
    }
  }
  if (ended.length > 0 && ledgerSlots > 0) {
    if (pushHeader("Ended (history):")) {
      for (const e of ended) {
        if (ledgerSlots <= 0) break;
        if (push(entryLine(e, endedMark(e)))) {
          nEnded++;
          ledgerSlots--;
        }
      }
    }
  }
  if (factsWant > 0) {
    if (pushHeader("Facts:")) {
      for (const m of facts.slice(0, factsWant)) {
        const line = `- ${m.id} ${ageLabel(now, String(m.created_at ?? "")) ?? "undated"}${classTag(m.trust)}: ${x3(redact(String(m.content ?? "")).text)}`;
        if (push(line)) nFacts++;
      }
    }
  }
  if (msgsWant > 0) {
    if (pushHeader("Messages:")) {
      for (const m of snap.messages.slice(0, msgsWant)) {
        const line = `- ${m.id} ${ageLabel(now, m.created_at ?? "") ?? "undated"} ${m.peer_id}: ${x3(redact(m.content).text)}`;
        if (push(line)) nMsgs++;
      }
    }
  }
  // F2 item 4 (ADR-0031 d5): the outage line, one line, search and ask only
  if (snap.localOnly) push("server unreachable: local results only");
  if (nInForce + nEnded + nFacts + nMsgs === 0) {
    return {
      res: textResult(`not in memory\n[${trustClass("ask")}]`),
      refused: false,
      logExtra: { n_in_force: 0, n_ended: 0, n_facts: 0, n_msgs: 0, kw_hits: snap.kwHits },
    };
  }
  lines.push(`[${trustClass("ask")}]`);
  return {
    res: textResult(lines.join("\n")),
    refused: false,
    logExtra: { n_in_force: nInForce, n_ended: nEnded, n_facts: nFacts, n_msgs: nMsgs, kw_hits: snap.kwHits },
  };
}


/** True when every job settled within `ms`; jobs swallow their own errors.
 * The timer is cleared on settle so a green call never keeps the event loop
 * alive for the whole wall. */
function settledWithin(jobs: Promise<void>[], ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let done = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (all: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(all);
    };
    timer = setTimeout(() => finish(false), ms);
    for (const j of jobs) {
      void j.then(() => {
        done += 1;
        if (done === jobs.length) finish(true);
      });
    }
  });
}

/**
 * T16d (ADR-0011 decision 5): the fast lookup. The conclusions pairs and the
 * one message search run in parallel under ONE 3 s wall, and what rendered
 * is what finished (the recall T16g rule): unfinished or failed calls are
 * only counted and noted, never silently dropping the answers that did come
 * back. Output is plain text, two sections; every content line goes through
 * x3 and every displayed string through redact. Counts (never content)
 * reach the log line via logExtra.
 */

/**
 * O2 (architect ruling 2026-11-10 20:33Z): THE SHARED SEARCH RETRIEVAL.
 * The conclusions pairs + message search + ledger marks that the search
 * tool renders, all inside one wall - extracted verbatim from callSearch
 * so the claim-time pointer runs the SAME retrieval under its own budget:
 * the pointer's count is what the exact search(...) call it shows would
 * return (decision: share the function, do not copy it). A failed job
 * stays an empty slot and is counted unfinished; wallHit says the wall
 * fired. Behaviour is identical to the old inline block - callSearch is
 * now renderer only, and its pins (tests/unit/mcp.test.ts) cover both.
 */
/** V2 (ADR-0019 d2): a search hit with the trust class of the PAIR it came
 * from, attached at snapshot build (the code path), before any flattening. */
export type SearchMemory = Conclusion & { trust: TrustClass };

/** Entries live on the ledger pair: that pair's content grammar is written
 * by this plugin's remember/retire path (ledger.ts), so parseEntry's kind IS
 * the code path - an approval is the owner's (authoritative), everything
 * else on the pair (decision, status, plain, retire) is a seat's write
 * (recorded). */
const ledgerTrust = (content: string): TrustClass => {
  const p = parseEntry(content);
  const k = p.kind;
  if (k === "approval") return trustClass(ownerChecked(p) ? "approval" : "uncheckedApproval");
  return trustClass(k === "status" ? "status" : "decision");
};

export async function searchSnapshot(
  client: HonchoClient,
  config: Config,
  query: string,
  about: string | undefined,
  wallMs: number,
  /** v0.5.8: false on the recall hook's hot path - closed rows come from the
   * local file only, no daemon lookup (search and ask do look up). */
  closedLookup = true,
  /** K3 (ADR-0028 d3): fuse the local keyword index into the result. The
   * search tool and the claim pointer pass true; recall's own path keeps
   * false until K4. Off (or HONCHO_KEYWORD=off) = today's behaviour. */
  fuse = false,
): Promise<{
  memories: SearchMemory[];
  messages: SearchMessage[];
  superseded: Map<string, string> | undefined;
  total: number;
  unfinished: number;
  wallHit: boolean;
  /**
   * v0.6.5 (ADR-0026 d1): the marks read gets its OWN state - undefined
   * when no leader (no marks job at all), else "ok" | "failed" | "wall" |
   * "capped". total/unfinished count CONTENT calls only (the pairs and the
   * message search), so a healthy leader-rig search no longer says
   * "search incomplete" with nothing missing.
   */
  marksState: "ok" | "failed" | "wall" | "capped" | undefined;
  /** K3: keyword items in the final result (count only). */
  kwHits: number;
  /** F2: fast-tier hits in the final Messages section (count only). */
  fastHits: number;
  /** F2 item 4: true when no content call answered - local results only. */
  localOnly: boolean;
}> {
  const mission = normalizeMission(readRigMission(config.stateDir, config.workspace).mission);
  // the server names scope peers scope.<scope> (missions.scopeFor, same as
  // recall's pairs); the no-about shape is self-about-self plus scope-about-
  // self (brief), the about shape adds scope-about-about and self-about-about
  const scopePeer = `scope.${scopeFor(mission)}`;
  const pairs =
    about === undefined
      ? [
          { observer: config.peer, observed: config.peer },
          { observer: scopePeer, observed: config.peer },
        ]
      : [
          { observer: config.peer, observed: config.peer },
          { observer: scopePeer, observed: about },
          { observer: config.peer, observed: about },
        ];
  // T24 #6 (Amendment 2): entries left the self pair, so search must query
  // the ledger pair too - decisions stay findable, marked below as today.
  if (config.leaderPeer !== undefined)
    pairs.push({ observer: config.leaderPeer, observed: LEDGER_PEER });
  // K3 (ADR-0028 d3 + amendment 1 F): the keyword query runs FIRST - local,
  // milliseconds, done before the wall even starts, so a slow Honcho answer
  // still leaves keyword hits inside the wall. Read-only open, no lock; a
  // missing, corrupt or locked index simply yields no keyword list.
  const kwList: { id: string; content: string; created_at: string; pairIdx: number }[] = [];
  if (fuse && config.keyword !== false) {
    const h = openIndexRO(config.stateDir, config.workspace, config.peer);
    if (h !== null && !isLocked(h.dir)) {
      try {
        pairs.forEach((p, i) => {
          for (const hit of queryKw(h, `${p.observer}>${p.observed}`, query, 20)) {
            kwList.push({ id: hit.id, content: hit.content, created_at: hit.created_at, pairIdx: i });
          }
        });
      } finally {
        h.close();
      }
    }
  }
  // F2 (ADR-0031 d3): the fast-tier query runs FIRST, like the keyword one -
  // local, sub-ms, read-only. Missing or locked file simply yields no hits.
  const fastList: FastHit[] = [];
  if (fuse && config.fastTier !== false) {
    const fh = openFastRO(config.stateDir, config.workspace);
    if (fh !== null) {
      try {
        fastList.push(...queryFast(fh, query, 20));
      } finally {
        fh.close();
      }
    }
  }
  // each job writes its own slot the moment it answers, so the snapshot at
  // the wall IS "what finished" (a late answer still lands, but this frame
  // is already on its way out)
  const mem: (Conclusion[] | undefined)[] = pairs.map(() => undefined);
  let msgs: SearchMessage[] | undefined;
  // F2 item 4: local-only when NO content call answered (outage). Declared
  // before the jobs so nothing reads it before its declaration.
  let anyContent = false;
  const jobs: Promise<void>[] = pairs.map(async (p, i) => {
    try {
      const r = await client.queryConclusions({
        query,
        top_k: SEARCH_TOP_K,
        distance: SEARCH_DISTANCE,
        filters: { observer: p.observer, observed: p.observed },
      });
      if (r.ok) {
        mem[i] = r.data;
        anyContent = true;
      }
    } catch {
      // a failed pair stays an empty slot; the note counts it
    }
  });
  jobs.push(
    (async () => {
      try {
        const r = await client.searchMessages({ query, limit: SEARCH_MSG_LIMIT });
        if (r.ok) {
          msgs = r.data;
          anyContent = true;
        }
      } catch {
        // ditto
      }
    })(),
  );
  // T19a (fixed point 4): search still shows superseded entries, MARKED.
  // T24: the map comes from the shared ledger-pair read (Amendment 2 - the
  // entries live there now) inside the same wall; late or failed means
  // simply no marks, never a worse answer.
  let superseded: Map<string, string> | undefined;
  // v0.6.5 (ADR-0026 d1): the marks job rides the SAME wall but is NOT a
  // content call - it keeps its own state and never enters total/unfinished
  const marksJobs: Promise<void>[] = [];
  let marksRaw: "pending" | "ok" | "failed" | "capped" = "pending";
  if (config.leaderPeer !== undefined) {
    const leaderPeer = config.leaderPeer;
    marksJobs.push(
      (async () => {
        try {
          const pair = await fetchLedgerPair(client, leaderPeer);
          const es = toEntries(pair.items);
          // v0.5.8: approvals whose row closed are marked "used"
          const ends = endsToCheck(es);
          const closed =
            ends.length > 0
              ? await closedRows(config.stateDir, config.workspace, ends, config.daemonUrl, { lookup: closedLookup })
              : undefined;
          superseded = supersededMap(es, closed);
          // v0.6.5 fix 1 (architect 16:41Z): the state is FINAL only after
          // superseded is assigned - a wall firing during the closedRows
          // lookup must read "wall" (marks missing, line says so), never
          // "ok" with the marks silently absent. Until then: pending.
          marksRaw = pair.failed === true ? "failed" : pair.capped === true ? "capped" : "ok";
        } catch {
          marksRaw = "failed";
          // no marks
        }
      })(),
    );
  }
  const total = jobs.length; // CONTENT calls only (ADR-0026 d1)
  const wallHit = !(await settledWithin([...jobs, ...marksJobs], wallMs));
  const marksState =
    config.leaderPeer === undefined
      ? undefined
      : marksRaw === "pending"
        ? // the wall did not fire: every job settled, so this is unreachable
          (wallHit ? "wall" : "ok")
        : marksRaw;
  // V2: tag per SLOT while the pair index is still known (finishedMem.flat()
  // would lose it): the ledger pair by entry kind, plain pairs are conclusions.
  let finishedPairs = 0;
  const memories: SearchMemory[] = [];
  mem.forEach((slot, i) => {
    if (slot === undefined) return;
    finishedPairs++;
    const onLedger = pairs[i].observed === LEDGER_PEER;
    for (const c of slot) {
      memories.push({ ...c, trust: onLedger ? ledgerTrust(String(c.content ?? "")) : trustClass("conclusion") });
    }
  });
  // K3 (ADR-0028 d3): reciprocal-rank fusion (k = 60) of the keyword list
  // into Honcho's merged list. Dedupe by conclusion id; an id in both lists
  // scores both. Keyword-only hits keep their indexed content and the trust
  // class of their pair; ledger marks still apply at render time. Today's
  // cap, labels and marks are untouched; the keyword list is not a content
  // call, so total/unfinished stay about Honcho alone.
  let kwHits = 0;
  if (kwList.length > 0) {
    // K3/K4 shared helper (plugin/src/kwfuse.ts): one definition, both
    // call sites. Keyword-only hits keep their indexed content and the trust
    // class of their pair; every Honcho item stays.
    const { order, kwHits: hits } = fuseRrfIds(
      memories.map((m) => String(m.id)),
      kwList.map((k) => String(k.id)),
    );
    const byId = new Map(memories.map((m) => [String(m.id), m]));
    const kwById = new Map(kwList.map((k) => [String(k.id), k]));
    const ordered = order.map((id) => {
      const honcho = byId.get(id);
      if (honcho !== undefined) return honcho;
      const k = kwById.get(id) as { content: string; created_at: string; pairIdx: number };
      const p = pairs[k.pairIdx];
      return {
        id,
        content: k.content,
        observer_id: p.observer,
        observed_id: p.observed,
        created_at: k.created_at,
        trust: p.observed === LEDGER_PEER ? ledgerTrust(String(k.content)) : trustClass("conclusion"),
      } satisfies SearchMemory;
    });
    kwHits = hits;
    memories.length = 0;
    memories.push(...ordered);
  }
  let messages = msgs ?? [];
  // F2 (ADR-0031 d3): fast-tier hits join the Messages section, fused with
  // Honcho's message hits by RRF (k = 60). Dedupe by metadata.client_id when
  // the Honcho record carries one, else by content equality. Fast hits are
  // labelled as messages, never facts.
  let fastHits = 0;
  if (fastList.length > 0) {
    const byClientId = new Map<string, SearchMessage>();
    const byContent = new Map<string, SearchMessage>();
    for (const m of messages) {
      const cid = (m as { metadata?: { client_id?: string } }).metadata?.client_id;
      if (cid !== undefined) byClientId.set(cid, m);
      byContent.set(m.content, m);
    }
    const fastOnly = fastList.filter(
      (f) => !byClientId.has(f.client_id) && !byContent.has(f.text),
    );
    if (fastOnly.length > 0) {
      const { order } = fuseRrfIds(
        messages.map((m) => m.id),
        fastOnly.map((f) => f.client_id),
      );
      const honchoById = new Map(messages.map((m) => [m.id, m]));
      const fastById = new Map(fastOnly.map((f) => [f.client_id, f]));
      const merged: SearchMessage[] = [];
      for (const id of order) {
        const h = honchoById.get(id);
        if (h !== undefined) {
          merged.push(h);
          continue;
        }
        const f = fastById.get(id) as FastHit;
        merged.push({
          id: f.client_id,
          content: f.text,
          peer_id: f.sender,
          session_id: f.session,
          created_at: f.created_at,
          trust: "message",
        });
      }
      messages = merged;
      fastHits = fastOnly.length;
    }
  }
  const localOnly = !anyContent;
  const unfinished = total - (finishedPairs + (msgs !== undefined ? 1 : 0));
  return { memories, messages, superseded, total, unfinished, wallHit, marksState, kwHits, fastHits, localOnly };
}

export async function callSearch(deps: McpDeps, args: Record<string, unknown>): Promise<CallOutcome> {
  const config = deps.config;
  const client = deps.client;
  if (config === null || client === null)
    return { res: textResult("memory unavailable: disabled", true), refused: false };
  if (typeof args.query !== "string" || args.query.trim() === "") {
    return { res: textResult("usage: search {query: string, about?: string}", true), refused: false };
  }
  const query = redact(args.query).text;
  const aboutRaw = typeof args.about === "string" ? args.about.trim() : "";
  const about = aboutRaw === "" ? undefined : redact(aboutRaw).text;
  const snap = await searchSnapshot(client, config, query, about, SEARCH_WALL_MS, true, true);
  const { memories, messages, superseded, total, unfinished, wallHit, marksState } = snap;
  const logExtra = {
    n_items: memories.length,
    n_msgs: messages.length,
    ...(unfinished > 0 ? { partial: unfinished } : {}),
    // K3: keyword items in the final result, count only, only when there are
    ...(snap.kwHits > 0 ? { kw_hits: snap.kwHits } : {}),
  };
  if (unfinished === total && memories.length === 0 && messages.length === 0 && snap.kwHits === 0 && snap.fastHits === 0) {
    // nothing at all came back (keyword-only or fast-tier hits still count
    // as a result): a clean failure, not an empty success
    return {
      res: textResult(wallHit ? "search timed out: nothing returned" : "search failed: nothing returned", true),
      refused: false,
    };
  }
  const now = (deps.now ?? (() => new Date().toISOString()))();
  // v0.5.9 (ADR-0019 amended 2026-11-23): memories naming repository files
  // that changed since they were written say so (one local git call, the
  // server's folder; any failure is no marks)
  const changed = changedSince(
    deps.cwd,
    memories.map((m, i) => ({ id: String(i), text: String(m.content ?? ""), at: String(m.created_at ?? "") })),
    Date.parse(now),
    deps.git,
  );
  const lines: string[] = ["Memories:"];
  if (memories.length === 0) lines.push("(none)");
  memories.forEach((m, i) => {
    lines.push(`- ${ageLabel(now, String(m.created_at ?? "")) ?? "undated"}${classTag(m.trust)}`);
    // v0.5.5: an unstamped approval on the ledger pair says so in words too
    const om = m.trust === "derived" ? "" : ownerMark(m.content);
    // v0.6.4 S1b (ADR-0024 D5): a retire entry says WHICH entry it retires -
    // it is an act on another entry, not a fact in its own right
    const rp = parseEntry(m.content);
    const rm = rp.kind === "retire" && rp.target !== undefined ? ` (retires ${rp.target})` : "";
    // v0.6.4 S2 (ADR-0024 D7): an in-force hit whose based_on source ended
    // says so here too - search is a surface seats ask.
    const st = staleSource(rp, superseded);
    const sm = st !== null ? ` ${st}` : "";
    const n = changed.get(String(i));
    const cm = n !== undefined ? ` (${changedLabel(n)})` : "";
    lines.push(...x3(redact(m.content).text + supersedeMarker(m.content, superseded) + om + rm + sm + cm).split("\n"));
  });
  lines.push("Messages:");
  if (messages.length === 0) lines.push("(none)");
  // F2 item 4 (ADR-0031 d5): the outage line, one line, search and ask only
  if (snap.localOnly) lines.push("server unreachable: local results only");
  for (const m of messages) {
    const age = ageLabel(now, String(m.created_at ?? "")) ?? "undated";
    lines.push(`- ${x3(String(m.peer_id))}, ${age}${trustTag("message")}`);
    lines.push(...x3(redact(String(m.content ?? "")).text.slice(0, SEARCH_MSG_SNIPPET)).split("\n"));
  }
  let text = lines.join("\n");
  // v0.6.5 (ADR-0026 d1): the lines the tool itself appends, declared for
  // noteWarningFor (fix 2, architect 16:41Z): result text quoting a marker
  // is not a warning, and BOTH lines are notes when both are present.
  const ownLines: string[] = [];
  if (unfinished > 0) {
    const l = `(search incomplete: ${total - unfinished} of ${total} calls returned)`;
    text += `\n${l}`;
    ownLines.push(l);
  }
  // a marks read that failed, hit the wall or was capped gets ONE SEPARATE
  // line - the old count hid it behind the false "search incomplete".
  if (marksState !== undefined && marksState !== "ok") {
    const l = "(ended entries may be shown without their mark)";
    text += `\n${l}`;
    ownLines.push(l);
  }
  return { res: textResult(text), refused: false, logExtra, ownLines };
}

/**
 * The CURRENT session, exactly the writer's lifecycle (free-n when state is
 * missing, then ensure) - the server rejects conclusions for sessions that do
 * not exist (probed 2026-10-28), so ensure must precede create. Shared by
 * remember and retire (T19a); behavior identical to the old inline block.
 */
/**
 * T24 (Amendment 2): ledger entries live on the pair (leader, openrig-ledger)
 * and the server needs the observed peer to EXIST (live probe, T24 row) -
 * get-or-create it before every ledger write. A failure refuses the write:
 * an entry that cannot land on the pair is not in force anywhere, and a
 * half-written ledger is exactly what Amendment 2 removes.
 */
async function ensureLedgerPeer(client: HonchoClient): Promise<{ ok: true } | { ok: false; why: string }> {
  const r = await client.createPeer(LEDGER_PEER);
  return r.ok ? { ok: true } : { ok: false, why: r.kind };
}

async function leaderSession(
  client: HonchoClient,
  config: Config,
  now: string,
): Promise<{ ok: true; session: string } | { ok: false; why: string }> {
  const mission = normalizeMission(readRigMission(config.stateDir, config.workspace).mission);
  const pre = readSeatState(seatStatePath(config.stateDir, config.workspace, config.peer));
  let initialN: number | undefined;
  let nFallback = false;
  if (pre === null) {
    const minted = await freeN(client, config.peer, mission);
    if (minted !== null) {
      initialN = minted;
    } else {
      const sec = Math.floor(Date.parse(now) / 1000);
      initialN = Number.isFinite(sec) && sec >= 1 ? sec : Math.floor(Date.now() / 1000);
      nFallback = true;
    }
  }
  const resolved = await resolveSession(config.stateDir, config.workspace, config.peer, {
    rigMission: mission,
    now,
    ...(initialN !== undefined ? { initialN } : {}),
  });
  const usedFallback = nFallback && initialN !== undefined && resolved.n === initialN;
  const en = await ensureSession(client, config, resolved, pre, config.peer, usedFallback);
  if (en.failed) return { ok: false, why: "could not ensure the session" };
  return { ok: true, session: resolved.session };
}

/**
 * The CURRENT ledger entries (T24, ADR-0014 Amendment 2): the shared paged
 * read of the LEDGER PAIR (observer the leader, observed the reserved ledger
 * peer; fixed point 5 kept - a superseder may live in another mission, so
 * the whole pair is read before anything is filtered). Only valid-header
 * content is an entry; plain conclusions there are ignored. Any failure
 * yields [] (validation treats that as "nothing known", never "current").
 */
async function ledgerFromServer(client: HonchoClient, leaderPeer: string): Promise<LedgerEntry[]> {
  const pair = await fetchLedgerPair(client, leaderPeer);
  return toEntries(pair.items);
}

const optStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);

/** v0.6 (R28 F-A/F-I, R28b F-K): ledger text a seat writes (remember's fact
 * and reason, retire's reason) may not carry the owner-said marker or a line
 * break: the marker is renamed, every break of the shared set becomes one
 * space. v0.6.4 R32 F-S2-C (ADR-0024 D7): the based-on marker is renamed the
 * same way - a fact or reason literally ENDING in " (based on: d-x)" would
 * otherwise fabricate a link at read time, because parseEntry peels exactly
 * that suffix off the end. */
export function defangLedgerText(t: string): string {
  // R32 F-S2-D (review at cd7d244): FLATTEN FIRST, THEN RENAME. Renaming
  // before the flatten let a marker split by a line break ("(based\non: ...")
  // survive the rename and be REBUILT by BREAK_RE into a live marker -
  // fabricating the link at write time. Flattening first closes that hole
  // for both markers (the owner-said one had the same ordering since v0.6;
  // a rebuilt owner marker was display-level only, this makes it moot).
  return t
    .replace(BREAK_RE, " ")
    .replaceAll("(owner said:", "(owner-said:")
    .replaceAll("(based on:", "(based-on:");
}

/** remember's optional fields; an invalid one is a usage error before any write. */
function parseLedgerArgs(args: Record<string, unknown>):
  | { ok: true; reason?: string; scope: string; supersedes?: string; kind: "decision" | "approval" | "status"; endsWith?: string; byOwner?: boolean; basedOn?: string[] }
  | { ok: false; usage: string } {
  const reason = optStr(args.reason);
  if (args.reason !== undefined && reason === undefined)
    return { ok: false, usage: "remember: reason must be a non-empty string" };
  const scope = optStr(args.scope) ?? "mission";
  if (!validScope(scope))
    return {
      ok: false,
      usage: "remember: scope must be rig, mission, or a queue item id (qitem-<14 digits>-<hex>)",
    };
  const supersedes = optStr(args.supersedes);
  if (args.supersedes !== undefined && (supersedes === undefined || !validId(supersedes)))
    return { ok: false, usage: "remember: supersedes must be a decision id (d- plus 8 hex)" };
  const kindWord = optStr(args.kind);
  if (kindWord !== undefined && kindWord !== "decision" && kindWord !== "approval" && kindWord !== "status")
    return { ok: false, usage: "remember: kind must be decision, approval or status" };
  // v0.6 (ADR-0023 A): by_owner is a decision's claim of the owner's word -
  // an approval is always the owner's, a status never is.
  const byOwner = args.by_owner;
  if (byOwner !== undefined && typeof byOwner !== "boolean")
    return { ok: false, usage: "remember: by_owner must be true or false" };
  if (byOwner !== undefined && kindWord !== undefined && kindWord !== "decision")
    return { ok: false, usage: "remember: by_owner is for decisions; an approval is always the owner's" };
  // v0.5.8: an approval may name the queue row it is for; it is used once
  // that row is closed. v0.6 (ADR-0023 B): decisions may too - a decision
  // about one row ends with it. Statuses never do.
  const endsWith = optStr(args.ends_with);
  if (args.ends_with !== undefined && (endsWith === undefined || !validQitem(endsWith)))
    return { ok: false, usage: "remember: ends_with must be a queue item id (qitem-<14 digits>-<hex>)" };
  // v0.6.4 S2 (ADR-0024 D7): based_on names the entries this one is built
  // on. The ids are checked in force at the write (like supersedes) and
  // ride the BODY as a suffix - never the header, which is strict grammar.
  let basedOn: string[] | undefined;
  if (args.based_on !== undefined) {
    if (!Array.isArray(args.based_on) || !args.based_on.every((x) => typeof x === "string" && validId(x)))
      return { ok: false, usage: "remember: based_on must be a list of decision ids (d- plus 8 hex)" };
    basedOn = [...new Set(args.based_on as string[])];
  }
  if (endsWith !== undefined && kindWord === "status")
    return { ok: false, usage: "remember: ends_with is for kind decision or approval" };
  return {
    ok: true,
    ...(reason !== undefined ? { reason } : {}),
    scope,
    ...(supersedes !== undefined ? { supersedes } : {}),
    kind: kindWord ?? "decision",
    ...(endsWith !== undefined ? { endsWith } : {}),
    ...(typeof byOwner === "boolean" ? { byOwner } : {}),
    ...(basedOn !== undefined ? { basedOn } : {}),
  };
}

/** v0.5.5: the plain refusal when an owner approval is written, replaced or
 * retired on a turn the owner did not start. Logged as refused (counts). */
const OWNER_REFUSAL_PREFIX = "refused, owner approval:";
function ownerRefusal(
  op: "approval" | "supersede" | "retire",
  why: string,
  target?: string,
  kind?: string,
): ToolResult {
  // v0.6 C1 (R28 F-E): the refusal names the entry's kind - a stamped
  // decision is refused like a stamped approval (the safe direction, kept),
  // but the message must not call it an approval.
  const what =
    op === "approval"
      ? "an approval is recorded only on a turn the owner started"
      : `${target} is an owner-checked ${kind === "decision" ? "decision" : "approval"}; only the owner can ${op === "retire" ? "retire" : "replace"} it`;
  return textResult(
    `${OWNER_REFUSAL_PREFIX} ${what}, and ${why}. Record it as a decision, or ask the owner to say it in their own words.`,
    true,
  );
}
const isOwnerRefusal = (r: ToolResult): boolean =>
  r.isError === true && (r.content?.[0]?.text ?? "").startsWith(OWNER_REFUSAL_PREFIX);

/**
 * v0.6.4 S1c (ADR-0024 D5, the "Next-turn notes" bullet): the ONE list of
 * tool replies that also write a seat note (shown once at the start of the
 * seat's next turn, then cleared). A reply qualifies when the seat should
 * ACT on it and the reply alone may be skimmed past:
 * - any isError reply EXCEPT the immediate, self-explaining ones (usage
 *   errors, the leader-only and disabled refusals, unknown tool, the
 *   secret-shaped mission refusal, the decision_id format error): those
 *   name a mistake the seat sees and fixes in the same breath;
 * - success texts carrying a partial outcome or a demotion the seat would
 *   otherwise miss: the owner-word demotion ("stored as your own
 *   decision"), the decision-message spool / not-recorded notes, an
 *   incomplete search, and stale_review keeps that did not fully apply.
 * One line per warning, redacted inside appendNote; never fails the call.
 */
const NOTE_SKIP_PREFIXES = [
  "usage:",
  "remember is leader-only",
  "retire is leader-only",
  "stale_review is leader-only",
  "memory unavailable: disabled",
  "unknown tool",
  "mission id looks like a secret",
  "retire: decision_id must be",
];
const NOTE_SUCCESS_MARKERS = [
  "stored as your own decision",
  "decision message spooled",
  "decision message not recorded",
  "search incomplete:",
  // v0.6.5 (ADR-0026 d1): the marks line is a next-turn note too
  "ended entries may be shown without their mark",
  "the kept list is full:",
  "not a pending proposal, ignored",
];

async function noteWarningFor(
  config: Config | null,
  toolName: string,
  res: ToolResult,
  /** v0.6.5 fix 2 (architect 16:41Z): the lines the tool appended itself;
   * a tool that sets them notes EVERY one (both search lines when both are
   * present) and never a marker quoted inside result text. */
  ownLines?: string[],
): Promise<number> {
  if (config === null) return 0;
  const text = res.content.length > 0 ? res.content[0].text : "";
  if (text.trim() === "") return 0;
  const warns: string[] = [];
  if (res.isError === true) {
    if (!NOTE_SKIP_PREFIXES.some((p) => text.startsWith(p))) warns.push(text);
  } else if (ownLines !== undefined) {
    for (const l of ownLines) if (l.trim() !== "") warns.push(l.trim());
  } else {
    // other tools keep today's behaviour: the first line including a marker
    const line = text.split("\n").find((l) => NOTE_SUCCESS_MARKERS.some((m) => l.includes(m)));
    if (line !== undefined) warns.push(line.trim());
  }
  // v0.6.5 B fix 2 (architect 17:17Z): count only notes that are actually
  // on disk - appendNote swallows its own failures and now says so
  let saved = 0;
  for (const warn of warns) {
    if (await appendNote(config.stateDir, config.workspace, config.peer, `tool ${toolName}: ${warn}`)) saved++;
  }
  // v0.6.5 B (ADR-0026 d2): the count the caller turns into noted: 1 on
  // this call's event line - the pair to the recall hook's notes: <count>
  return saved;
}

async function callRemember(deps: McpDeps, args: Record<string, unknown>): Promise<ToolResult> {
  const config = deps.config;
  const client = deps.client;
  if (config === null || client === null) return textResult("memory unavailable: disabled", true);
  if (!isLeaderSeat(config)) return textResult("remember is leader-only", true);
  if (typeof args.fact !== "string" || args.fact.trim() === "") {
    return textResult("usage: remember {fact: string, reason?, scope?, supersedes?, based_on?, kind?, ends_with?}", true);
  }
  const led = parseLedgerArgs(args);
  if (!led.ok) return textResult(led.usage, true);
  // v0.6 C1 (R28 F-A, F-I): a seat-controlled field may not carry the live
  // owner-said marker (parseEntry would lift it into a said segment on any
  // entry it later fronts) and may not carry a line break (a fact could
  // open a digest heading). Defanged at write time: the marker is renamed,
  // every break of the shared set becomes a single space.
  const defang = defangLedgerText;
  const content0 = defang(redact(args.fact).text);
  const reason = led.reason !== undefined ? defang(redact(led.reason).text) : undefined;
  const now = (deps.now ?? (() => new Date().toISOString()))();
  // v0.5.5 (ADR-0019 amended 2026-11-14): an owner approval only on a turn
  // the owner started, read from the prompt hook's local turn record - never
  // from the model's word. Checked before any network call or write.
  const turn = ownerTurnCheck(readTurn(config.stateDir, config.workspace, config.peer), Date.parse(now), config.ownerPeer);
  if (led.kind === "approval" && !turn.ok) return ownerRefusal("approval", turn.why);
  // v0.6 (ADR-0023 A): a decision with by_owner claims the owner's word. An
  // owner turn stamps it and keeps the owner's own words; any other turn
  // writes it as the seat's own decision (nothing is refused) and says so.
  let ownNote = "";
  if (led.kind === "decision" && led.byOwner === true && !turn.ok)
    ownNote = ` - stored as your own decision, not the owner's: ${turn.why}`;
  // v0.6 (ADR-0023 B): a decision scoped to one queue row ends with it.
  const ends = led.endsWith ?? (led.kind === "decision" && validQitem(led.scope) ? led.scope : undefined);
  // A quoted " (owner said:" inside the owner's words would let parseEntry
  // split the entry on that marker instead of the real one - defang it.
  const said = turn.ok && turn.words !== undefined ? turn.words.replaceAll("(owner said:", "(owner-said:") : undefined;
  try {
    // v0.6.4 S2 (ADR-0024 D7): the in-force set is read for EVERY remember
    // now - based_on is checked against it, and the omitted-based_on
    // fallback picks the cited ids from it. S1b's set: closed rows included,
    // so a used entry is not in force here either.
    const cur = await inForceWithClosed(client, config);
    // supersedes must name an entry IN the current ledger; checked against
    // the server BEFORE anything is written - a bad id writes nothing.
    if (led.supersedes !== undefined) {
      const target = cur.find((e) => e.id === led.supersedes);
      if (target === undefined)
        return textResult(`remember: supersedes ${led.supersedes} is not in the current ledger`, true);
      // v0.5.5: replacing an owner approval is the owner's call too. R19
      // F-N5: only a STAMPED one - an unstamped (pre-v0.5.5) approval is a
      // recorded entry, which its own seat may end like a decision.
      if (ownerChecked(target) && !turn.ok) return ownerRefusal("supersede", turn.why, target.id, target.kind);
    }
    // v0.6.4 S2 (ADR-0024 D7): based_on - explicit ids must ALL be in force
    // (refused like supersedes, nothing written); omitted, the ids the fact
    // or reason text cites are picked up, IN FORCE ONLY - ended and unknown
    // ones are ignored silently, exactly as the ADR says.
    // Architect 04:15Z fix 2: the supersedes target is NEVER a based_on
    // source. The write this remember performs ends the target, so an entry
    // built on it would be may-be-stale the instant it lands - withheld from
    // the digest and the pointer by its own supersedes. Explicit: refused.
    // Cited fallback: dropped silently (the wording "replaces d-A" is normal).
    const inForceIds = new Set(cur.map((e) => e.id));
    let basedOn = led.basedOn;
    if (basedOn !== undefined) {
      if (led.supersedes !== undefined && basedOn.includes(led.supersedes))
        return textResult(
          `remember: based_on ${led.supersedes} is the supersedes target - an entry cannot build on what it supersedes`,
          true,
        );
      const bad = basedOn.find((bid) => !inForceIds.has(bid));
      if (bad !== undefined)
        return textResult(`remember: based_on ${bad} is not in the current ledger`, true);
      if (basedOn.length === 0) basedOn = undefined;
    } else {
      const cited = [...`${content0} ${reason ?? ""}`.matchAll(/d-[0-9a-f]{8}/g)].map((m) => m[0]);
      const picked = [...new Set(cited)].filter((cid) => inForceIds.has(cid) && cid !== led.supersedes);
      basedOn = picked.length > 0 ? picked : undefined;
    }
    const id = newDecisionId(config.peer, now, content0);
    const content = formatEntry({
      kind: led.kind,
      id,
      scope: led.scope,
      ...(led.supersedes !== undefined ? { supersedes: led.supersedes } : {}),
      ...(led.kind === "approval" && turn.ok ? { owner: turn.promptHash } : {}),
      ...(led.kind === "decision" && led.byOwner === true && turn.ok
        ? { owner: turn.promptHash, ...(said !== undefined ? { said } : {}) }
        : {}),
      ...(ends !== undefined ? { ends } : {}),
      fact: content0,
      ...(reason !== undefined ? { reason } : {}),
      ...(basedOn !== undefined ? { basedOn } : {}),
    });
    const sess = await leaderSession(client, config, now);
    if (!sess.ok) return textResult(`memory unavailable: ${sess.why}`, true);
    const lp = await ensureLedgerPeer(client);
    if (!lp.ok) return textResult(`memory unavailable: ${lp.why}`, true);
    // T24 (Amendment 2): the entry lands on the reserved ledger pair - that
    // is what makes it an entry. The decision MESSAGE below is unchanged.
    const c = await client.createConclusion({
      content,
      observer_id: config.peer,
      observed_id: LEDGER_PEER,
      session_id: sess.session,
    });
    if (!c.ok) return textResult(`memory unavailable: ${c.kind}`, true);
    // ADR-0004 amendment: a conclusion created via the API lands only in the
    // (observer, observed) collection - it never reaches a SCOPE, which the
    // deriver feeds from member MESSAGES. So the same redacted fact also goes
    // through the writer's normal path (its own resolve/ensure/send-or-spool)
    // as a "decision" message with reasoning forced on. If the server is
    // down that write spools like any other; the conclusion already succeeded,
    // so the tool still reports success and only notes the spool. T19a: the
    // message carries the ledger fields as metadata too (amendment).
    let note = "";
    try {
      const wr = await recordBody(
        {
          content,
          sender: config.peer,
          kindTag: "decision",
          hookName: "mcp-remember",
          reasoningOverride: true,
          extraMetadata: {
            decision_id: id,
            decision_kind: led.kind,
            decision_scope: led.scope,
            ...(led.supersedes !== undefined ? { decision_supersedes: led.supersedes } : {}),
            ...(ends !== undefined ? { decision_ends: ends } : {}),
            ...(reason !== undefined ? { decision_reason: reason } : {}),
          },
        },
        config,
        { client, now: deps.now ?? (() => new Date().toISOString()) },
      );
      if (wr.action === "spooled") note = " (decision message spooled)";
    } catch {
      note = " (decision message not recorded)";
    }
    return textResult(`remembered in ${sess.session} (${id})${note}${ownNote}`);
  } catch {
    return textResult("memory unavailable: unknown", true); // S1: never throw at the wire
  }
}

/**
 * v0.6.4 S1b (ADR-0024 D5 write bullet): the writer's in-force view - the
 * SAME set every reader computes, closed rows included (file-first, daemon
 * only when configured). A used entry (its row closed) counts as ended here
 * too, so remember's supersedes and retire refuse it exactly like a retired
 * id. The two used to decide "in force" without the closed set.
 */
async function inForceWithClosed(client: HonchoClient, config: Config): Promise<LedgerEntry[]> {
  const items = await ledgerFromServer(client, config.peer);
  const ends = endsToCheck(items);
  const closed =
    ends.length > 0 ? await closedRows(config.stateDir, config.workspace, ends, config.daemonUrl) : undefined;
  return currentLedger(items, closed);
}

/**
 * T19a: retire {decision_id, reason} - leader-only, same refusal and logging
 * shape as remember. The target must be in the current ledger; a retired
 * entry stays in memory (history, search) but leaves in-force views. Writes
 * a "[retire d-…]" conclusion plus the decision message.
 */
async function callRetire(deps: McpDeps, args: Record<string, unknown>): Promise<ToolResult> {
  const config = deps.config;
  const client = deps.client;
  if (config === null || client === null) return textResult("memory unavailable: disabled", true);
  if (!isLeaderSeat(config)) return textResult("retire is leader-only", true);
  const target = optStr(args.decision_id);
  const reason = optStr(args.reason);
  if (target === undefined || reason === undefined)
    return textResult("usage: retire {decision_id: d-xxxxxxxx, reason: string}", true);
  if (!validId(target)) return textResult("retire: decision_id must be d- plus 8 hex", true);
  // R28b F-K: a retire reason is ledger text too - same defang as remember.
  const reasonR = defangLedgerText(redact(reason).text);
  const now = (deps.now ?? (() => new Date().toISOString()))();
  try {
    const cur = await inForceWithClosed(client, config);
    const entry = cur.find((e) => e.id === target);
    if (entry === undefined) return textResult(`retire: ${target} is not in the current ledger`, true);
    // v0.5.5 (ADR-0019 amended 2026-11-14): ending an owner approval is the
    // owner's call - same turn-record check as writing one.
    if (ownerChecked(entry)) {
      const turn = ownerTurnCheck(readTurn(config.stateDir, config.workspace, config.peer), Date.parse(now), config.ownerPeer);
      if (!turn.ok) return ownerRefusal("retire", turn.why, target, entry.kind);
    }
    const content = formatRetire(target, reasonR);
    const sess = await leaderSession(client, config, now);
    if (!sess.ok) return textResult(`memory unavailable: ${sess.why}`, true);
    const lp = await ensureLedgerPeer(client);
    if (!lp.ok) return textResult(`memory unavailable: ${lp.why}`, true);
    // T24 (Amendment 2): retire entries live on the ledger pair too.
    const c = await client.createConclusion({
      content,
      observer_id: config.peer,
      observed_id: LEDGER_PEER,
      session_id: sess.session,
    });
    if (!c.ok) return textResult(`memory unavailable: ${c.kind}`, true);
    let note = "";
    try {
      const wr = await recordBody(
        {
          content,
          sender: config.peer,
          kindTag: "decision",
          hookName: "mcp-remember",
          reasoningOverride: true,
          extraMetadata: { decision_id: target, decision_op: "retire", decision_reason: reasonR },
        },
        config,
        { client, now: deps.now ?? (() => new Date().toISOString()) },
      );
      if (wr.action === "spooled") note = " (decision message spooled)";
    } catch {
      note = " (decision message not recorded)";
    }
    return textResult(`retired ${target}${note}`);
  } catch {
    return textResult("memory unavailable: unknown", true); // S1: never throw at the wire
  }
}

/** v0.5.9: at most this many proposals are listed in one reply. */
const STALE_REVIEW_MAX = 40;

/**
 * v0.5.9 (ADR-0019 amended 2026-11-23, idea from the Cognee review): the lead
 * reviews every pending stale proposal in one call instead of one digest line
 * at a time. Lists proposals still in force and not kept, oldest first, each
 * with the exact retire call; `keep` stores ids that should stand (local
 * stale file only - nothing is written to the ledger, nothing is retired
 * here). Closed rows come from the local file only (no daemon lookup).
 */
async function callStaleReview(deps: McpDeps, args: Record<string, unknown>): Promise<ToolResult> {
  const config = deps.config;
  const client = deps.client;
  if (config === null || client === null) return textResult("memory unavailable: disabled", true);
  if (!isLeaderSeat(config)) return textResult("stale_review is leader-only", true);
  let keep: string[] = [];
  if (args.keep !== undefined) {
    if (!Array.isArray(args.keep) || !args.keep.every((k) => typeof k === "string" && validId(k)))
      return textResult("usage: stale_review {keep?: [d-xxxxxxxx, ...]}", true);
    keep = args.keep as string[];
  }
  const now = (deps.now ?? (() => new Date().toISOString()))();
  try {
    const st = readStaleState(config.stateDir, config.workspace);
    const lines: string[] = [];
    if (st !== null && keep.length > 0) {
      const r = keepProposals(st, keep);
      if (r.kept.length > 0 && !writeStaleState(config.stateDir, config.workspace, st))
        return textResult("stale_review: could not save the kept ids; nothing changed", true);
      if (r.kept.length > 0) lines.push(`kept ${r.kept.join(", ")}: not proposed again`);
      if (r.evicted > 0)
        lines.push(`the kept list is full: the ${r.evicted} oldest kept id${r.evicted === 1 ? "" : "s"} may be proposed again`);
      if (r.refused.length > 0) lines.push(`not a pending proposal, ignored: ${r.refused.join(", ")}`);
    } else if (keep.length > 0) {
      lines.push(`not a pending proposal, ignored: ${keep.join(", ")}`);
    }
    if (st === null || st.proposals.length === 0) {
      lines.push("No pending stale proposals.");
      return textResult(lines.join("\n"));
    }
    const cur = currentLedger(await ledgerFromServer(client, config.peer), readClosed(config.stateDir, config.workspace));
    const byId = new Map(cur.map((e) => [e.id, e]));
    const pending = pendingForReview(st, new Set(byId.keys()));
    if (pending.length === 0) {
      lines.push("No pending stale proposals.");
      return textResult(lines.join("\n"));
    }
    lines.push(
      `${pending.length} pending stale proposal${pending.length === 1 ? "" : "s"}, oldest first. Retire the ones that are stale; keep the rest with stale_review {"keep": [ids]}.`,
    );
    for (const p of pending.slice(0, STALE_REVIEW_MAX)) {
      const e = byId.get(p.oldId);
      const fact = x3(sanitizeOne(redact(e?.fact ?? "").text)).slice(0, 160);
      const isOwner = e !== undefined && ownerChecked(e);
      const owner = isOwner ? " (owner approval: retiring it needs the owner's turn)" : "";
      const why = sanitizeOne(redact(p.why).text);
      lines.push(`- ${p.oldId} (${e?.kind ?? "entry"}, ${ageLabel(now, p.oldAt) ?? "undated"})${owner}: ${fact}`);
      lines.push(`  stale because of ${p.newId}${why !== "" ? `: ${why}` : ""}`);
      // R22 N-S3: no copyable call for an owner approval - it would be refused
      lines.push(
        isOwner
          ? `  retire: ask the owner; on the owner's turn, mcp__rig_memory__retire with decision_id ${p.oldId}`
          : `  retire: mcp__rig_memory__retire ${JSON.stringify({ decision_id: p.oldId, reason: `made stale by ${p.newId}` })}`,
      );
    }
    if (pending.length > STALE_REVIEW_MAX)
      lines.push(`(${pending.length - STALE_REVIEW_MAX} more; call again after retiring or keeping these)`);
    return textResult(lines.join("\n"));
  } catch {
    return textResult("memory unavailable: unknown", true);
  }
}

/** One display line: control characters and line breaks become spaces. */
const sanitizeOne = (t: string): string => t.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();

async function callMission(deps: McpDeps, args: Record<string, unknown>): Promise<CallOutcome> {
  const config = deps.config;
  if (config === null) return { res: textResult("memory unavailable: disabled", true), refused: false };
  if (typeof args.id !== "string" || args.id.trim() === "") {
    return { res: textResult("usage: mission {id: string}", true), refused: false };
  }
  // F-T8-3 (ruling 19:12Z): a secret-shaped id is refused BEFORE anything is
  // stored - normalizeMission would otherwise embed a masked-but-derived
  // fragment of the secret in mission.json forever. T8d-1 item 0: this is a
  // logged refusal (event "refused"), not an ordinary failed call. T16j: the
  // redact-visible test alone misses provider-token shapes under its 40-char
  // threshold (a ghp_-prefixed token), so both this tool and the queue-tag
  // paths share one predicate (missions.ts missionIdIsSecretShaped).
  if (missionIdIsSecretShaped(args.id)) {
    return { res: textResult("mission id looks like a secret; not stored", true), refused: true };
  }
  const now = (deps.now ?? (() => new Date().toISOString()))();
  const r = await setRigMission(config.stateDir, config.workspace, args.id, config.peer, now);
  return { res: textResult(JSON.stringify({ ok: r.ok, mission: r.mission, scope: r.scope })), refused: false };
}

/** v0.5.5: the plugin version in the installed plugin.json, or null. A
 * running rig_memory server keeps the code it started with, so a reinstall
 * under it changes nothing until the seat restarts (found 2026-11-14: every
 * Claude-seat server on both pilots was still on pre-v0.5.1 code). */
export function installedVersion(pluginDir: string): string | null {
  try {
    const v = (JSON.parse(readFileSync(join(pluginDir, ".claude-plugin", "plugin.json"), "utf8")) as { version?: unknown }).version;
    return typeof v === "string" && v !== "" ? v : null;
  } catch {
    return null;
  }
}
const PLUGIN_DIR = join(import.meta.dir, "..");
/** The version this server process loaded at start. */
export const LOADED_VERSION = installedVersion(PLUGIN_DIR);

/** v0.5.5: the status problem when this server runs older code than the
 * installed plugin; null when they match or either side is unknown. */
export function staleServerProblem(loaded: string | null, installed: string | null): string | null {
  if (loaded === null || installed === null || loaded === installed) return null;
  return `this rig_memory server is running v${loaded} code but v${installed} is installed: restart the seat (keeping its conversation) to load it`;
}

async function callStatus(deps: McpDeps): Promise<ToolResult> {
  const config = deps.config;
  const client = deps.client;
  if (config === null || client === null) return textResult("memory unavailable: disabled", true);
  // O3: the same report the bin prints (src/status.ts). F-T8-4: no raw log
  // lines and no raw error strings anywhere in it.
  // V2 (ADR-0019 d2): one label line above the JSON - status reports OpenRig
  // state (authoritative); the JSON bytes and the bin (collectStatus) unchanged.
  const report = await collectStatus(config, client);
  // ADR-0021 d6: the same auto-memory line the bin prints; never a health signal.
  report.auto_memory = autoMemoryState(process.cwd(), process.env.HOME ?? "");
  // ADR-0030 d4: the running server version next to the installed one. The
  // proxy names its child's version in HONCHO_MCP_SERVER_VERSION; a mismatch
  // is SHOWN, not a problem - the proxy swaps the child on the next call.
  const runningRaw = (process.env.HONCHO_MCP_SERVER_VERSION ?? "").trim();
  const running = runningRaw !== "" ? runningRaw : LOADED_VERSION;
  const installed = installedVersion(PLUGIN_DIR);
  report.rig_memory = { running, installed };
  const label =
    `[${trustClass("state")}] rig_memory: running ${running ?? "?"}, installed ${installed ?? "?"}`;
  return textResult(`${label}\n${JSON.stringify(report, null, 2)}`);
}

interface CallOutcome {
  res: ToolResult;
  /**
   * T8d-1 item 0 (architect ruling 2026-10-28 20:06Z): the two SECURITY
   * refusals - remember from a non-leader, a secret-shaped mission id - are
   * logged as event "refused" + error_class "refused", not as ordinary
   * failed tool calls.
   */
  refused: boolean;
  /**
   * T16d: per-tool count fields merged into the tool:<name> log event
   * (n_items / n_msgs / partial - the fields the whitelist already has).
   */
  logExtra?: Record<string, number | undefined>;
  /**
   * v0.6.5 fix 2 (architect 16:41Z): the warning lines the tool APPENDED to
   * its own reply text, in order (search: the incomplete line and the marks
   * line). noteWarningFor saves every one of them for such a tool - result
   * text quoting a marker is not a warning, and both lines are notes
   * (ADR-0026 d1). Tools that do not set it keep the first-including-line
   * scan.
   */
  ownLines?: string[];
}

async function handleCall(deps: McpDeps, params: unknown): Promise<CallOutcome> {
  const p = (params ?? {}) as { name?: unknown; arguments?: unknown };
  if (typeof p.name !== "string") {
    return { res: textResult("usage: tools/call {name, arguments}", true), refused: false };
  }
  const args = (p.arguments ?? {}) as Record<string, unknown>;
  switch (p.name) {
    case "ask":
      return await callAsk(deps, args);
    case "search":
      return await callSearch(deps, args);
    case "remember": {
      // kill switch / bad config: "off means off" - the tool simply does not
      // exist (review T1 F2), so the generic refusal stays
      if (deps.config === null) return { res: textResult("unknown tool", true), refused: false };
      // T8-fix-2 F-T8-2: a NON-LEADER calling it by name gets the explicit
      // refusal (isError), not the generic "unknown tool"
      if (!isLeaderSeat(deps.config)) {
        return { res: textResult("remember is leader-only", true), refused: true };
      }
      const res = await callRemember(deps, args);
      return { res, refused: isOwnerRefusal(res) };
    }
    case "retire": {
      // same shape as remember: off means off; a non-leader by name gets the
      // explicit security refusal, logged as refused (T8d-1 item 0)
      if (deps.config === null) return { res: textResult("unknown tool", true), refused: false };
      if (!isLeaderSeat(deps.config)) {
        return { res: textResult("retire is leader-only", true), refused: true };
      }
      const res = await callRetire(deps, args);
      return { res, refused: isOwnerRefusal(res) };
    }
    case "stale_review": {
      if (deps.config === null) return { res: textResult("unknown tool", true), refused: false };
      if (!isLeaderSeat(deps.config)) {
        return { res: textResult("stale_review is leader-only", true), refused: true };
      }
      return { res: await callStaleReview(deps, args), refused: false };
    }
    case "mission":
      return await callMission(deps, args);
    case "status":
      return { res: await callStatus(deps), refused: false };
    default:
      return { res: textResult("unknown tool", true), refused: false };
  }
}

/**
 * One stdin line -> zero or one stdout frames. Exported for tests; the wire
 * loop (runStdio) is just this plus I/O. Never throws.
 */
export async function handleLine(line: string, deps: McpDeps): Promise<string | null> {
  let msg: RpcMessage;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return errFrame(null, -32700, "parse error");
    }
    msg = parsed as RpcMessage;
  } catch {
    return errFrame(null, -32700, "parse error");
  }
  const id = isId(msg.id) ? (msg.id as number | string) : null;
  const isRequest = isId(msg.id);
  try {
    switch (msg.method) {
      case "initialize": {
        // F-T8-1 (ruling 19:12Z): a message without an id is a NOTIFICATION -
        // JSON-RPC receivers answer requests only. An id-less initialize/
        // tools/list/tools/call gets silence, never a result frame.
        if (!isRequest) return null;
        const params = (msg.params ?? {}) as { protocolVersion?: unknown };
        const protocolVersion =
          typeof params.protocolVersion === "string" ? params.protocolVersion : DEFAULT_PROTOCOL;
        return okFrame(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: SERVER_INFO });
      }
      case "ping":
        return isRequest ? okFrame(id, {}) : null;
      case "tools/list":
        return isRequest ? okFrame(id, { tools: toolList(deps) }) : null;
      case "tools/call": {
        if (!isRequest) return null;
        // O1: one structured event per tool call (config null = nothing to log to)
        const p = (msg.params ?? {}) as { name?: unknown };
        const toolName = typeof p.name === "string" ? p.name : "unknown";
        const t0 = Date.now();
        const { res, refused, logExtra, ownLines } = await handleCall(deps, msg.params);
        // v0.6.4 S1c: a qualifying warning reply also lands in the seat's
        // notes file, shown once at the start of its next turn (the single
        // chokepoint every tools/call passes; never fails the call).
        // v0.6.5 fix 2: search declares its own appended lines - both are
        // noted, and quoted markers in result text are not warnings.
        // v0.6.5 B (ADR-0026 d2): the saved count becomes noted: 1 on this
        // call's event line - the pair to the recall hook's notes: <count>.
        const noted = await noteWarningFor(deps.config, toolName, res, ownLines);
        if (deps.config !== null) {
          // O1 (ADR-0017 decision 6): MCP lines gain the seat's session name
          // and, when the daemon knows one, its current in-progress qitem -
          // pointers only, one line per run still (O1). The item lookup is
          // cached 2 s and never throws; unknown simply stays absent.
          const currentQitem = await currentItemFor(deps.config);
          logEvent(deps.config, {
            hook: "mcp",
            // T8d-1 item 0: the security refusals log event "refused" with
            // error_class "refused"; ordinary calls keep tool:<name>
            event: refused ? "refused" : `tool:${toolName}`,
            ok: !refused && res.isError !== true,
            ms: Date.now() - t0,
            ...(deps.config.sessionName !== undefined ? { session: deps.config.sessionName } : {}),
            ...(currentQitem !== null ? { qitem: currentQitem } : {}),
            ...(refused ? { error_class: "refused" } : {}),
            ...(noted > 0 ? { noted: 1 } : {}), // v0.6.5 B: counts only, never text
            ...(logExtra ?? {}), // T16d: tool:search carries ms + result counts only
          });
        }
        return okFrame(id, res);
      }
      default:
        if (typeof msg.method === "string" && msg.method.startsWith("notifications/")) {
          return null; // notifications/initialized and friends: no reply
        }
        return isRequest ? errFrame(id, -32601, `method not found: ${String(msg.method)}`) : null;
    }
  } catch {
    return isRequest ? errFrame(id, -32603, "internal error") : null;
  }
}

/** The stdio loop: lines in, frames out; exits when stdin closes. */
export async function runStdio(deps: McpDeps): Promise<void> {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin as AsyncIterable<string>) {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line !== "") {
        const reply = await handleLine(line, deps);
        if (reply !== null) process.stdout.write(`${reply}\n`);
      }
      nl = buffer.indexOf("\n");
    }
  }
}
