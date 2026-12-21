// The SessionStart reader (T7b, ADR-0004 + ADR-0005 E6-E9): fetch the seat's
// memory cheaply and render it. Everything runs inside ONE overall deadline
// (budgetMs, default 4000, ADR-0004 "Decision"); every part races that clock
// and is simply dropped when it is late or fails — a missing section beats a
// slow or broken session start. Never throws (S1): total failure returns "".
//
// Session lifecycle is NOT reimplemented here: the reader resolves the session
// with missions.resolveSession and creates it server-side with writer.ts
// freeN + ensureSession, exactly as the recorders do, so first-write and
// first-read can never disagree about n, peers, scope or stamps. The seat
// state's PREVIOUS last_seen is read before resolveSession updates it — the
// away note (ADR-0004 part 6) is about that earlier moment.

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { readCheckpoint } from "./checkpoint.ts";
import type { Config } from "./env.ts";
import { type Conclusion, type HonchoClient } from "./honcho.ts";
import { readSeatState, resolveSession, normalizeMission, readRigMission, seatStatePath, scopeFor } from "./missions.ts";
import { ensureSession, freeN } from "./writer.ts";
import { currentLedger, endsToCheck, entryBody, inForceFor, LEDGER_PEER, ownerChecked, ownerUnchecked, parseEntry, staleSource, supersededMap, supersedeMarker, toEntries } from "./ledger.ts";
import { closedRows } from "./closed.ts";
import { markStaleShown, pickStaleForDigest, readStaleState, staleStateExists, writeStaleState, type StaleProposal, type StaleState } from "./stale.ts";
import { maybeLessonSuggestion, recordLessonSuggestion } from "./lesson.ts";
import type { Harness } from "./harness.ts";
import { DAEMON_TIMEOUT_MS, fetchOpenWork } from "./daemon.ts";
import { markChanged, type GitRunner } from "./changed.ts";
import { isItemScope, renderContinuityShown, renderInjection, type InjectionAwayConclusion, type InjectionDecision, type InjectionDigestEntry, type InjectionInput, type InjectionMissionSummary, type InjectionSessionSummary, type InjectionSource } from "./inject.ts";

/** T19b: the digest counts logged (counts only, X1) with moment "continuity". */
export interface ContinuityStats {
  moment: "continuity";
  n_open: number;
  n_decisions: number;
  n_approvals: number;
  n_away: number;
  has_pointer: boolean;
  /** T24 F2 / T26: set when the ledger pair read is PARTIAL (page cap,
   * mid-read page failure, or no finite total answered) - the count known
   * from the server, 0 when the end was never answered. Never content. */
  ledger_capped?: number;
  /** v0.5.5: lines actually shown after the fill budget (inject.renderContinuityShown) -
   * the checkpoint (0/1), stale proposals (0-2), the lesson suggestion (0/1). */
  n_checkpoint: number;
  n_stale: number;
  n_lesson: number;
  /** B10 (ADR-0022 d3): kind:id entries the digest showed (ids only, never
   * text); absent when nothing qualified. */
  shown?: string[];
}

export interface ReaderDeps {
  client: HonchoClient;
  /** v0.5.9 (R22 N-S5): the git runner for changed-since marks; tests inject one. */
  git?: GitRunner;
  /** set only when config.profileWorkspace is set (ADR-0004 part 5). */
  profileClient?: HonchoClient;
  /** ISO clock, injected so tests fix time. */
  now: () => string;
  /** overall fetch budget; default 4000 ms (ADR-0004). */
  budgetMs?: number;
  /**
   * T19b (ADR-0014 d1): called once per DIGEST run with the part counts -
   * the hook logs them (moment "continuity"); the reader stays log-free.
   * Never called on the old-block path, so old log lines stay identical.
   */
  stats?: (s: ContinuityStats) => void;
}

const DEFAULT_BUDGET_MS = 4000;
const HOUR = 60 * 60_000;
/** one page for the away newSessions count (server page cap) */
const SCOPE_PAGE = 100;

/** `<peer>--<mission>--<n>`; null for ids we did not mint (untagged strays). */
function parseSessionId(id: string): { peer: string; mission: string } | null {
  const m = /^(.*)--(.*)--(\d+)$/.exec(id);
  if (m === null) return null;
  return { peer: m[1], mission: m[2] };
}

/** The ledger pair is paged in FULL (T24 F2): 100 per page, 5 pages max. */
export const LEDGER_PAGE = 100;
export const LEDGER_MAX_PAGES = 5;

export interface LedgerPairRead {
  /** every conclusion read off the pair, newest first, valid-header or not */
  items: Conclusion[];
  /**
   * The read is PARTIAL and must never be treated as complete (T26, review
   * T2): stopped at the page cap with items left server-side, a page failed
   * mid-read, or a full page answered without a finite total (the end is
   * then unknown). A failed FIRST page is not partial - it is today's empty
   * read, capped:false.
   */
  capped: boolean;
  /** the server's total for the pair (0 when failed or never answered) */
  total: number;
  /**
   * v0.6.5 (ADR-0026 d1): the FIRST page itself failed - the ruled silent
   * empty read above, now DISTINGUISHABLE from an empty ledger. Only a
   * failed first page sets it (a later page failing is capped, as T26);
   * every other caller keeps today's behaviour and may ignore it. The
   * search marks line is why it exists.
   */
  failed?: boolean;
}

/**
 * T24 (ADR-0014 Amendment 2, F2): the ONE shared fetch of the ledger pair -
 * observer the leader, observed the reserved ledger peer. Pages the WHOLE
 * pair before any filtering (the old single 100-entry page let 101 newer
 * entries from other missions starve this mission's live decision, review
 * F2). No mission or session filter is applied here: consumers filter after
 * the full read. Any failure is an empty read, never a throw.
 *
 * T26 (architect 03:46Z, review T2): every read that STOPS BEFORE THE KNOWN
 * END signals capped:true - a failed later page, or a full page with no
 * finite total. What was already read is kept (newest entries are the ones
 * that matter; an entry hiding another is always newer than its target).
 * Only a failed FIRST page stays the silent empty read; a complete read
 * stays capped:false and logs nothing extra.
 */
export async function fetchLedgerPair(
  client: HonchoClient,
  leaderPeer: string,
): Promise<LedgerPairRead> {
  const items: Conclusion[] = [];
  let total = 0;
  let totalKnown = false;
  for (let page = 1; page <= LEDGER_MAX_PAGES; page++) {
    const r = await client.listConclusions({
      filters: { observer_id: leaderPeer, observed_id: LEDGER_PEER },
      reverse: true,
      size: LEDGER_PAGE,
      page,
    });
    if (!r.ok) {
      // first page: the ruled empty read, now saying failed:true so the
      // search can distinguish it from an empty ledger (ADR-0026 d1); a
      // LATER page failing means items that exist were never reached -
      // partial, and it must say so (T26).
      return page === 1
        ? { items: [], capped: false, total: 0, failed: true }
        : { items, capped: true, total };
    }
    if (typeof r.data.total === "number" && Number.isFinite(r.data.total)) {
      total = r.data.total;
      totalKnown = true;
    }
    const pageItems = Array.isArray(r.data.items) ? r.data.items : [];
    items.push(...pageItems);
    // a short page is the server's own end-of-list: complete either way
    if (pageItems.length < LEDGER_PAGE) return { items, capped: false, total };
    // full page, known total reached: complete
    if (totalKnown && items.length >= total) return { items, capped: false, total };
    // full page with NO finite total answered yet: the end is unknown -
    // stopping here without a signal is the F2 miss shape (T26)
    if (!totalKnown) return { items, capped: true, total };
  }
  // ran out of pages: partial when a known total has more left, and always
  // partial when the end was never answered (T26)
  return { items, capped: !totalKnown || items.length < total, total };
}

/**
 * The IN-FORCE decisions and approvals for this mission (T19a, ADR-0014 d2 +
 * amendments; E8; SHARED with the ask tool per the ADR-0004 amendment - one
 * query, one computation, no drift). T24 (Amendment 2): entries come from
 * the shared ledger-pair read ONLY - observer the leader, observed the
 * reserved ledger peer - and only valid-header content is an entry; plain
 * conclusions on the pair are ignored, and a plain leader conclusion
 * anywhere is no longer a decision. The full pair is paged first (F2), the
 * mission and session filters run after. Superseded and retired entries are
 * hidden here - and only here (search still shows them, marked). Content is
 * the entry body without the header; id and kind ride along so the renderer
 * can label them. Newest first, UNCAPPED - F3: the cap is the caller's,
 * because held approvals must be picked before it (the digest and ask pass
 * their own limits). Any failure is an empty list, never a throw.
 */
export async function fetchMissionDecisions(
  client: HonchoClient,
  leaderPeer: string,
  mission: string,
  onCap?: (total: number) => void,
  /** v0.5.8: which of these `ends` rows are closed (approvals that ended with
   * their row leave the view); absent = no approval is treated as used. */
  closedFor?: (ids: string[]) => Promise<ReadonlySet<string>>,
): Promise<InjectionDecision[]> {
  const pair = await fetchLedgerPair(client, leaderPeer);
  if (pair.capped) onCap?.(pair.total);
  // only the leader's OWN sessions: remember always writes there, and a
  // conclusion in another peer's session is not a ledger entry (architect,
  // T19a acceptance: the in-force view must not widen what ask shows)
  const items = pair.items.filter(
    (c) =>
      typeof c.session_id === "string" &&
      parseSessionId(c.session_id)?.peer === leaderPeer &&
      typeof c.content === "string" &&
      c.content.trim() !== "",
  );
  const entries = toEntries(items);
  const ends = endsToCheck(entries);
  const closed = closedFor !== undefined && ends.length > 0 ? await closedFor(ends) : undefined;
  // v0.6.4 S2 (ADR-0024 D7): the same ended-map the mark rule reads - an
  // in-force decision whose based_on source has ended carries `stale`; the
  // digest withholds it (D5), ask and search show it with the mark.
  const superseded = supersededMap(entries, closed);
  return inForceFor(entries, mission, closed).map((e) => {
    const st = staleSource(e, superseded);
    return {
      content: entryBody(e),
      at: e.at,
      id: e.id,
      kind: e.kind === "approval" ? ("approval" as const) : e.kind === "status" ? ("status" as const) : ("decision" as const),
      // T19b: scope lets the digest match approvals to open items; the old
      // renderer and the ask tool ignore it.
      scope: e.scope,
      // C2 (R28 F-B): decisions carry the stamp flag too, and additionally the
      // derived ownerUnchecked flag - the ONE rule from ledger.ts (claims
      // owner authority without the stamp). Labels mark on ownerUnchecked,
      // never on the bare missing stamp: an unstamped decision that does not
      // name the owner reads exactly as before.
      ...(e.kind === "approval"
        ? { ownerChecked: ownerChecked(e) }
        : e.kind === "decision"
          ? { ownerChecked: ownerChecked(e), ownerUnchecked: ownerUnchecked(e) }
          : {}),
      ...(st !== null ? { stale: st } : {}),
    };
  });
}

/** S1b (ADR-0024 D5, ask bullet): ask is a surface seats ASK, so unlike the
 * digest it also shows this mission's ENDED entries - retired, superseded and
 * used (row closed) - each with the ledger's existing mark from
 * supersedeMarker, computed from the raw conclusion content exactly as
 * search computes it. Same leader-own-sessions filter and mission rule as
 * fetchMissionDecisions. Newest first, UNCAPPED (F3: the cap is the
 * caller's). Any failure is an empty list, never a throw - the caller's
 * try/catch keeps ask standing on the chat answer. */
export async function fetchMissionEnded(
  client: HonchoClient,
  leaderPeer: string,
  mission: string,
  closedFor?: (ids: string[]) => Promise<ReadonlySet<string>>,
): Promise<(InjectionDecision & { mark: string })[]> {
  const pair = await fetchLedgerPair(client, leaderPeer);
  const items = pair.items
    .filter(
      (c) =>
        typeof c.session_id === "string" &&
        parseSessionId(c.session_id)?.peer === leaderPeer &&
        typeof c.content === "string" &&
        c.content.trim() !== "",
    )
    // normalised to exactly the toEntries shape: Conclusion.session_id is
    // string | null there, toEntries takes string | undefined (the same
    // narrowing every other filter here does; the map keeps this new call
    // site from adding an instance to the baseline's Conclusion[] errors)
    .map((c) => ({ id: c.id, content: c.content, session_id: c.session_id ?? undefined, created_at: c.created_at }));
  const entries = toEntries(items);
  const ends = endsToCheck(entries);
  const closed = closedFor !== undefined && ends.length > 0 ? await closedFor(ends) : undefined;
  const superseded = supersededMap(entries, closed);
  const inForce = new Set(currentLedger(entries, closed).map((e) => e.id));
  // the raw content behind each ledger id: supersedeMarker parses content,
  // and a parsed entry carries no header to parse.
  const contentOf = new Map<string, string>();
  for (const c of items) {
    if (typeof c.content !== "string") continue;
    const p = parseEntry(c.content);
    // "id" in p: the retire member of the ParsedEntry union has no id (and
    // supersedeMarker returns "" for it anyway - a retire act is not an ended
    // MARK); only id-carrying entries get a raw-content row
    if (p.kind !== "plain" && "id" in p) contentOf.set(p.id, c.content);
  }
  const out: (InjectionDecision & { mark: string })[] = [];
  for (const e of entries) {
    if (inForce.has(e.id)) continue;
    if (e.scope !== "rig" && e.mission !== mission) continue;
    const mark = supersedeMarker(contentOf.get(e.id) ?? "", superseded);
    if (mark === "") continue; // not an ended MARK: not this section's business
    out.push({
      content: entryBody(e),
      at: e.at,
      id: e.id,
      kind: e.kind === "approval" ? ("approval" as const) : e.kind === "status" ? ("status" as const) : ("decision" as const),
      scope: e.scope,
      ...(e.kind === "approval"
        ? { ownerChecked: ownerChecked(e) }
        : e.kind === "decision"
          ? { ownerChecked: ownerChecked(e), ownerUnchecked: ownerUnchecked(e) }
          : {}),
      mark,
    });
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/**
 * Run one memory part within `min(timeoutMs, time left at the deadline)`.
 * Late, failed or impossible (no time left): undefined -> the part is missing.
 * A hung server call is abandoned here, not awaited past the deadline.
 */
async function part<T>(
  deadline: number,
  timeoutMs: number,
  f: () => Promise<T>,
): Promise<T | undefined> {
  const left = Math.min(timeoutMs, deadline - Date.now());
  if (left <= 0) return undefined;
  try {
    return await Promise.race([
      f(),
      new Promise<undefined>((res) => setTimeout(res, left)),
    ]);
  } catch {
    return undefined; // S1: a failing part is a missing part
  }
}

/** short if present, else long; null summary fields included. */
function pickSummary(
  s: { short_summary: { content: string; created_at?: string } | null; long_summary: { content: string; created_at?: string } | null },
  prefer: "long" | "short",
): { content: string; at: string } | undefined {
  const first = prefer === "long" ? (s.long_summary ?? s.short_summary) : (s.short_summary ?? s.long_summary);
  if (first === null || typeof first.content !== "string" || first.content.trim() === "") return undefined;
  return { content: first.content, at: typeof first.created_at === "string" ? first.created_at : "" };
}

async function build(
  input: { source: InjectionSource; claudeSessionId?: string; cwd?: string; harness?: Harness },
  config: Config,
  deps: ReaderDeps,
): Promise<string> {
  const deadline = Date.now() + Math.max(1, deps.budgetMs ?? DEFAULT_BUDGET_MS);
  const now = deps.now();
  const mission = normalizeMission(readRigMission(config.stateDir, config.workspace).mission);

  // a. the session: exactly the writer's lifecycle. The PREVIOUS last_seen is
  // what the away note reports; resolveSession overwrites it.
  const pre = readSeatState(seatStatePath(config.stateDir, config.workspace, config.peer));
  const prevLastSeen = typeof pre?.last_seen === "string" ? pre.last_seen : undefined;
  let initialN: number | undefined;
  let nFallback = false;
  if (pre === null) {
    const minted = await part(deadline, config.timeoutMs, () =>
      freeN(deps.client, config.peer, mission),
    );
    if (minted !== null && minted !== undefined) {
      initialN = minted;
    } else {
      const sec = Math.floor(Date.parse(now) / 1000);
      initialN = Number.isFinite(sec) && sec >= 1 ? sec : Math.floor(Date.now() / 1000);
      nFallback = true;
    }
  }
  const resolved = await resolveSession(config.stateDir, config.workspace, config.peer, {
    rigMission: mission,
    source: input.source,
    ...(input.claudeSessionId !== undefined ? { claudeSessionId: input.claudeSessionId } : {}),
    now,
    ...(initialN !== undefined ? { initialN } : {}),
  });
  const usedFallback = nFallback && initialN !== undefined && resolved.n === initialN;
  // Ensure it server-side. Started BEFORE the fetches so it overlaps them,
  // awaited WITH them (capped by the same deadline) so the session really
  // exists when the hook exits. Its failure costs nothing readable: every
  // memory part is a GET that does not require the session to exist.
  const ensureP = part(deadline, config.timeoutMs, () =>
    ensureSession(deps.client, config, resolved, pre, config.peer, usedFallback),
  );

  const isLeader = config.leaderPeer !== undefined && config.leaderPeer === config.peer;
  const current = resolved.session;

  // Shared part factories (T19b): identical behavior for the old block and
  // the digest; results carry the session label the digest needs (the old
  // renderer ignores the extra field).

  // ADR-0004 part 2: the seat's own peer card.
  const peerCardPart = (): Promise<string[] | undefined> =>
    part(deadline, config.timeoutMs, async () => {
      const r = await deps.client.getPeerCard(config.peer);
      return r.ok && Array.isArray(r.data.peer_card) ? r.data.peer_card : undefined;
    });

  // E6 (compact only): own session's summary, long if present
  const ownPart = (): Promise<InjectionSessionSummary & { session: string } | undefined> =>
    input.source === "compact"
      ? part(deadline, config.timeoutMs, async () => {
          const r = await deps.client.getSessionSummaries(current);
          if (!r.ok) return undefined;
          const s = pickSummary(r.data, "long");
          return s === undefined ? undefined : { summary: s.content, at: s.at, session: current };
        })
      : Promise.resolve(undefined);

  // E7 (startup/clear only): the seat's previous session in this mission.
  // Our stamped sessions newest-first; the one that is not the current.
  const lastPart = (): Promise<InjectionSessionSummary & { session: string } | undefined> =>
    input.source === "startup" || input.source === "clear"
      ? part(deadline, config.timeoutMs, async () => {
          const r = await deps.client.listSessions({
            filters: { metadata: { rig_peer: config.peer, mission: resolved.mission } },
            reverse: true,
            size: 2,
          });
          if (!r.ok) return undefined;
          const prev = r.data.items.find((s) => s.id !== current);
          if (prev === undefined) return undefined;
          const sr = await deps.client.getSessionSummaries(prev.id);
          if (!sr.ok) return undefined;
          const s = pickSummary(sr.data, "short");
          return s === undefined
            ? undefined
            : {
                summary: s.content,
                at: s.at === "" && typeof prev.created_at === "string" ? prev.created_at : s.at,
                session: prev.id,
              };
        })
      : Promise.resolve(undefined);

  // E8: the in-force ledger entries for THIS mission from the ledger pair
  // (fetchMissionDecisions: the same query the ask tool runs; T24 F3 moved
  // the cap out - the digest picks held approvals before capping, and the
  // old path below keeps its own slice(0,10), byte-identical).
  let ledgerCapped: number | undefined;
  const decisionsPart = (): Promise<InjectionDecision[] | undefined> =>
    config.leaderPeer === undefined
      ? Promise.resolve(undefined)
      : part(deadline, config.timeoutMs, async (): Promise<InjectionDecision[] | undefined> =>
          fetchMissionDecisions(
            deps.client,
            config.leaderPeer as string,
            resolved.mission,
            (t) => {
              ledgerCapped = t;
            },
            (ids) => closedRows(config.stateDir, config.workspace, ids, config.daemonUrl),
          ));

  // T19b (ADR-0014 decision 1): the continuity digest replaces the block's
  // body; the old path below stays byte-for-byte for HONCHO_DIGEST=off.
  if (config.digest === true) {
    return await buildContinuity({
      deadline,
      now,
      config,
      deps,
      cwd: input.cwd,
      source: input.source,
      ...(input.harness !== undefined ? { harness: input.harness } : {}),
      resolved,
      prevLastSeen,
      ensureP,
      peerCardPart,
      ownPart,
      lastPart,
      decisionsPart,
      capInfo: () => ledgerCapped,
    });
  }

  // b. all memory parts in parallel, each dropped if late (ADR-0004)
  const [peerCard, ownSession, lastSession, decisions, missionSummaries, rigDigest, ownerCard, away] =
    await Promise.all([
      peerCardPart(),
      ownPart(),
      lastPart(),
      decisionsPart(),

      // ADR-0004 part 3: newest scope sessions (excluding the current one),
      // short summaries of up to 3, labelled by the peer parsed from the id.
      part(deadline, config.timeoutMs, async (): Promise<InjectionMissionSummary[] | undefined> => {
        const r = await deps.client.listScopeSessions(resolved.scope, { reverse: true, size: 4 });
        if (!r.ok) return undefined;
        const others = r.data.items.filter((s) => s.id !== current).slice(0, 3);
        const got = await Promise.all(
          others.map(async (s): Promise<InjectionMissionSummary | undefined> => {
            const sr = await deps.client.getSessionSummaries(s.id);
            if (!sr.ok) return undefined;
            const sum = pickSummary(sr.data, "short");
            if (sum === undefined) return undefined;
            const at = sum.at === "" && typeof s.created_at === "string" ? s.created_at : sum.at;
            return { peer: parseSessionId(s.id)?.peer ?? s.id, summary: sum.content, at };
          }),
        );
        return got.filter((x): x is InjectionMissionSummary => x !== undefined);
      }),

      // ADR-0004 part 4 (leader only): newest sessions workspace-wide,
      // short summaries of up to 5, labelled peer and mission.
      isLeader
        ? part(deadline, config.timeoutMs, async (): Promise<InjectionDigestEntry[] | undefined> => {
            const r = await deps.client.listSessions({ reverse: true, size: 6 });
            if (!r.ok) return undefined;
            const others = r.data.items.filter((s) => s.id !== current).slice(0, 5);
            const got = await Promise.all(
              others.map(async (s): Promise<InjectionDigestEntry | undefined> => {
                const who = parseSessionId(s.id);
                if (who === null) return undefined; // not ours to label
                const sr = await deps.client.getSessionSummaries(s.id);
                if (!sr.ok) return undefined;
                const sum = pickSummary(sr.data, "short");
                if (sum === undefined) return undefined;
                const at = sum.at === "" && typeof s.created_at === "string" ? s.created_at : sum.at;
                return { peer: who.peer, mission: who.mission, summary: sum.content, at };
              }),
            );
            return got.filter((x): x is InjectionDigestEntry => x !== undefined);
          })
        : Promise.resolve(undefined),

      // ADR-0004 part 5: the owner's card from the profile workspace
      deps.profileClient === undefined
        ? Promise.resolve(undefined)
        : part(deadline, config.timeoutMs, async () => {
            const r = await deps.profileClient!.getPeerCard(config.ownerPeer);
            return r.ok && Array.isArray(r.data.peer_card) ? r.data.peer_card : undefined;
          }),

      // ADR-0004 part 6: resume, or any start > 1 h after the previous last_seen
      prevLastSeen === undefined
        ? Promise.resolve(undefined)
        : part(deadline, config.timeoutMs, async () => {
            const prevMs = Date.parse(prevLastSeen);
            const idle = Number.isFinite(Date.parse(now)) && Number.isFinite(prevMs) && Date.parse(now) - prevMs > HOUR;
            if (input.source !== "resume" && !idle) return undefined;
            const r = await deps.client.listScopeSessions(resolved.scope, { reverse: true, size: SCOPE_PAGE });
            if (!r.ok) return undefined;
            let newSessions = 0;
            for (const s of r.data.items) {
              const t = typeof s.created_at === "string" ? Date.parse(s.created_at) : NaN;
              if (Number.isFinite(t) && Number.isFinite(prevMs) && t > prevMs) newSessions++;
            }
            return { lastSeen: prevLastSeen, newSessions };
          }),
      ensureP,
    ]);

  // c. render; renderInjection itself never throws and returns "" for nothing
  const inj: InjectionInput = {
    now,
    source: input.source,
    selfPeer: config.peer,
    isLeader,
    mission: resolved.mission,
    ...(peerCard !== undefined && peerCard.length > 0 ? { peerCard } : {}),
    ...(ownSession !== undefined ? { ownSession } : {}),
    ...(lastSession !== undefined ? { lastSession } : {}),
    // T24 F3: fetchMissionDecisions is uncapped now; the old block keeps its
    // exact newest-10 behavior (digest-off pins are byte-identical).
    ...(decisions !== undefined && decisions.length > 0 ? { decisions: decisions.slice(0, 10) } : {}),
    ...(missionSummaries !== undefined && missionSummaries.length > 0 ? { missionSummaries } : {}),
    ...(rigDigest !== undefined && rigDigest.length > 0 ? { rigDigest } : {}),
    ...(ownerCard !== undefined && ownerCard.length > 0 ? { ownerCard } : {}),
    ...(away !== undefined ? { away } : {}),
  };
  return renderInjection(inj);
}

/**
 * T19b (ADR-0014 decision 1): the digest path of build(). The same one-
 * deadline parallel pattern: the shared summary/decision/card parts plus the
 * daemon open-work GET (1 s budget of its own, inside the same deadline)
 * race together; the since-away query needs the open items' summaries and
 * so runs after them, still abandoned at the deadline; the restore-map
 * pointer is a local filesystem scan. Part counts go to deps.stats (never
 * content). Mission summaries, rig digest, owner card and the old away note
 * do NOT appear here (ADR-0014 d1: dropped from this path).
 */
async function buildContinuity(a: {
  deadline: number;
  now: string;
  config: Config;
  deps: ReaderDeps;
  cwd: string | undefined;
  source: InjectionSource;
  /** v0.5.6: names the search call each harness can actually make. */
  harness?: Harness;
  resolved: Awaited<ReturnType<typeof resolveSession>>;
  prevLastSeen: string | undefined;
  ensureP: Promise<unknown>;
  peerCardPart: () => Promise<string[] | undefined>;
  ownPart: () => Promise<InjectionSessionSummary & { session: string } | undefined>;
  lastPart: () => Promise<InjectionSessionSummary & { session: string } | undefined>;
  decisionsPart: () => Promise<InjectionDecision[] | undefined>;
  /** T24 F2: the ledger-pair page-cap count once decisionsPart has answered. */
  capInfo: () => number | undefined;
}): Promise<string> {
  const { deadline, now, config, deps, resolved, ensureP } = a;
  const [peerCard, ownSession, lastSession, decisions, openWork] = await Promise.all([
    a.peerCardPart(),
    a.ownPart(),
    a.lastPart(),
    a.decisionsPart(),
    config.daemonUrl === undefined || config.sessionName === undefined
      ? Promise.resolve(undefined)
      : part(deadline, DAEMON_TIMEOUT_MS, () =>
          fetchOpenWork(config.daemonUrl as string, config.sessionName as string),
        ),
    ensureP,
  ]);
  const openItems = openWork !== undefined && openWork.ok ? openWork.items : [];
  const openIds = new Set(openItems.map((o) => o.qitemId));
  // part 4 is a SUBSET of the in-force ledger entries (no second fetch):
  // an approval whose scope names one of the open items moves under its own
  // heading and leaves part 3 - no duplicates.
  const allDec = decisions ?? [];
  // v0.6.4 R32 F-S2-A (ADR-0024 D5 + D7): the digest input never carries a
  // stale entry. fetchMissionDecisions marks an in-force entry whose based_on
  // source ended (staleSource); ask shows it marked, but the digest is a
  // surface seats ACT on, so it is withheld HERE - before the held/split, so
  // the rendered text never shows it and shownIds never count it as shown
  // (the Stop hook's used-scan reads those). Stale approvals are withheld by
  // the same filter: same D5 rule. The legacy renderInjection keeps its own
  // d.stale check; ask keeps its own marked view (the same fetch is shared).
  const freshDec = allDec.filter((d) => d.stale === undefined);
  const heldByOpen = (d: InjectionDecision): boolean =>
    d.kind === "approval" && d.scope !== undefined && openIds.has(d.scope);
  // T20c rule 1 (O4, fails safe): an approval scoped to a queue item appears
  // ONLY under "Approvals you hold", and only when that item is open for
  // this seat. Any other item-scoped approval - stale, unknown, or the
  // daemon-down case (no known open items at all) - is left out of the
  // digest COMPLETELY: it must never read as permission. Rule 3: rig- and
  // mission-scoped approvals are unchanged and stay labelled.
  const staleScopedApproval = (d: InjectionDecision): boolean =>
    d.kind === "approval" && isItemScope(d.scope) && !openIds.has(d.scope as string);
  // T24 F3 (review F3): the ten-entry cut applies to Decisions in force
  // ONLY, and AFTER the held approvals are picked - an approval for an open
  // item can no longer be crowded out by 10 newer entries. Held approvals
  // are uncapped (the render cap bounds the block either way).
  const approvals = freshDec.filter(heldByOpen);
  const decisionsInForce = freshDec
    .filter((d) => !heldByOpen(d) && !staleScopedApproval(d))
    .slice(0, 10);
  // v0.5.9 (ADR-0019 amended 2026-11-23): mark shown entries whose named files
  // changed since they were written - one local git call, only with time left.
  markChanged(a.cwd, [...decisionsInForce, ...approvals], now, deadline, deps.git);
  const leftOff = a.source === "compact" ? ownSession : lastSession;
  const away = await awayConclusions(deadline, config, deps, resolved.mission, openItems, a.prevLastSeen);
  const pointer = findRestoreMap(a.cwd, config.sessionName, Date.parse(now));
  // V1 (ADR-0019 d1): the local checkpoint shows first, compact/resume only
  // (never startup/clear); read is local, so it survives every Honcho failure.
  const checkpoint =
    a.source === "compact" || a.source === "resume"
      ? readCheckpoint(config.stateDir, config.workspace, config.peer)
      : null;
  // V4 (ADR-0019 d4): pending stale proposals, LEAD seat only, and only
  // when the local file actually holds unshown ones - the in-force re-check
  // then costs one extra pair read, inside the same deadline. A failed or
  // capped read shows nothing and consumes nothing (shown counts stay).
  // The digest is this feature's showing surface; the digest-off old block
  // is untouched.
  let staleProps: { oldId: string; oldAt: string; why: string }[] | undefined;
  let staleState: StaleState | undefined;
  let stalePicked: StaleProposal[] = [];
  let staleDropped = false;
  if (
    config.leaderPeer !== undefined &&
    config.leaderPeer === config.peer &&
    staleStateExists(config.stateDir, config.workspace)
  ) {
    const st = readStaleState(config.stateDir, config.workspace);
    if (st !== null && st.proposals.some((p) => p.shown < 3)) {
      const cur = await part(deadline, config.timeoutMs, async () => {
        const p = await fetchLedgerPair(deps.client, config.leaderPeer as string);
        if (p.capped) return null;
        const es = toEntries(p.items);
        const ends = endsToCheck(es);
        // v0.5.8: a proposal about a used approval is dropped like a retired one
        const closed =
          ends.length > 0 ? await closedRows(config.stateDir, config.workspace, ends, config.daemonUrl) : undefined;
        return currentLedger(es, closed);
      });
      if (cur !== null && cur !== undefined) {
        // v0.5.6: pick now, COUNT after render - only what the seat was shown
        const pk = pickStaleForDigest(st, new Set(cur.map((e) => e.id)), 2);
        staleState = st;
        staleDropped = pk.dropped;
        stalePicked = pk.picked;
        if (pk.picked.length > 0)
          staleProps = pk.picked.map((p) => ({ oldId: p.oldId, oldAt: p.oldAt, why: p.why }));
      }
    }
  }
  // V6 (ADR-0019 d6): the lesson suggestion, fully local (outcome log + this
  // seat's own 0600 record - no network, no model). v0.5.6: on startup,
  // compact AND resume - the pilots compact far more than they start (77 of
  // 78 digests in 48 h), so a startup-only line never reached a seat - and it
  // is recorded only once the rendered text kept it (never spent unseen).
  // At most one per digest; once shown, never again for that item.
  const lesson =
    (a.source === "startup" || a.source === "compact" || a.source === "resume") && config.sessionName !== undefined
      ? maybeLessonSuggestion(config.stateDir, config.workspace, config.sessionName, config.peer, now, false)
      : undefined;
  const { text, shown, staleShownIds, shownIds } = renderContinuityShown({
    now,
    ...(checkpoint !== null ? { checkpoint } : {}),
    ...(openItems.length > 0 ? { openWork: openItems } : {}),
    ...(leftOff !== undefined
      ? { leftOff: { summary: leftOff.summary, at: leftOff.at, session: leftOff.session } }
      : {}),
    ...(decisionsInForce.length > 0 ? { decisions: decisionsInForce } : {}),
    ...(approvals.length > 0 ? { approvals } : {}),
    ...(away.length > 0 ? { away } : {}),
    ...(pointer !== undefined ? { pointer } : {}),
    ...(peerCard !== undefined && peerCard.length > 0 ? { peerCard } : {}),
    ...(staleProps !== undefined && staleProps.length > 0 ? { staleProposals: staleProps } : {}),
    ...(lesson !== undefined ? { lesson } : {}),
    ...(a.harness !== undefined ? { harness: a.harness } : {}),
  });
  // v0.5.6: count what survived the fill budget, nothing else - by the id
  // behind each line the seat saw (review R20 F-P3: a malformed pick renders
  // no line, so position alone would charge the wrong proposal).
  if (staleState !== undefined) {
    const shownIds = new Set(staleShownIds);
    const seen = stalePicked.filter((p) => shownIds.has(p.oldId));
    markStaleShown(seen);
    if (staleDropped || seen.length > 0) writeStaleState(config.stateDir, config.workspace, staleState);
  }
  if (lesson !== undefined && shown.n_lesson === 1)
    recordLessonSuggestion(config.stateDir, config.workspace, lesson.qitemId, lesson.reason, now);
  const cappedTotal = a.capInfo();
  deps.stats?.({
    moment: "continuity",
    n_open: openItems.length,
    n_decisions: decisionsInForce.length,
    n_approvals: approvals.length,
    n_away: away.length,
    has_pointer: pointer !== undefined,
    ...(cappedTotal !== undefined ? { ledger_capped: cappedTotal } : {}),
    ...(shownIds.length > 0 ? { shown: shownIds } : {}),
    ...shown,
  });
  return text;
}

/**
 * Digest part 5 (ADR-0014 d1): up to 3 conclusions made AFTER this seat's
 * previous last_seen, semantically close to the open items' summaries
 * (queryConclusions at the configured distance, one query per summary, max
 * 3 summaries, merged and deduped by id, newest first).
 *
 * The row's fallback, stated as it requires: the server's /conclusions/query
 * filters only accept an observer/observed PAIR (unknown or single-sided
 * keys answer 422 - T16b live probe), so "by OTHER seats" cannot be
 * expressed directly. We query the SCOPE instead: observer
 * `scope.<mission>`, observed this peer - scope-level records about this
 * seat, which self-authored peer-observer rows never are. No open items (or
 * no previous last_seen to compare against) means NO query.
 */
async function awayConclusions(
  deadline: number,
  config: Config,
  deps: ReaderDeps,
  mission: string,
  openItems: { summary: string }[],
  prevLastSeen: string | undefined,
): Promise<InjectionAwayConclusion[]> {
  if (openItems.length === 0 || prevLastSeen === undefined) return [];
  const prevMs = Date.parse(prevLastSeen);
  if (!Number.isFinite(prevMs)) return [];
  const scopeObserver = `scope.${scopeFor(mission)}`;
  const got = await part(deadline, config.timeoutMs, async () => {
    const queries = openItems.slice(0, 3).map((o) => o.summary).filter((s) => s !== "");
    const byId = new Map<string, InjectionAwayConclusion>();
    for (const q of queries) {
      const r = await deps.client.queryConclusions({
        query: q,
        top_k: 3,
        distance: config.recallMaxDistance ?? 0.45,
        filters: { observer: scopeObserver, observed: config.peer },
      });
      if (!r.ok) continue; // a dead query just contributes nothing
      for (const c of r.data) {
        if (typeof c.id !== "string" || c.id === "" || byId.has(c.id)) continue;
        if (typeof c.content !== "string" || c.content.trim() === "") continue;
        const at = typeof c.created_at === "string" ? c.created_at : "";
        const t = Date.parse(at);
        if (!(Number.isFinite(t) && t > prevMs)) continue;
        byId.set(c.id, {
          content: c.content,
          at,
          source: typeof c.observer_id === "string" && c.observer_id !== "" ? c.observer_id : scopeObserver,
        });
      }
    }
    return [...byId.values()]
      .sort((x, y) => {
        const tx = Date.parse(x.at);
        const ty = Date.parse(y.at);
        return (Number.isFinite(ty) ? ty : -Infinity) - (Number.isFinite(tx) ? tx : -Infinity);
      })
      .slice(0, 3);
  });
  return got ?? [];
}

/**
 * Digest part 6 (ADR-0014 d1): the newest
 * <cwd>/.openrig/compaction/preparation/<sessionName>/<attempt>/RESTORE-MAP.md
 * whose mtime is inside the last 24 h (and not from the future). PATH ONLY -
 * the map's content never enters the block. Local filesystem, never throws.
 */
function findRestoreMap(
  cwd: string | undefined,
  sessionName: string | undefined,
  nowMs: number,
): string | undefined {
  if (sessionName === undefined || sessionName === "" || !Number.isFinite(nowMs)) return undefined;
  try {
    const dir = join(cwd ?? process.cwd(), ".openrig", "compaction", "preparation", sessionName);
    let best: { path: string; m: number } | undefined;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const p = join(dir, ent.name, "RESTORE-MAP.md");
      try {
        const st = statSync(p);
        if (best === undefined || st.mtimeMs > best.m) best = { path: p, m: st.mtimeMs };
      } catch {
        // no map in this attempt dir: ignore
      }
    }
    if (best === undefined) return undefined;
    const DAY_MS = 24 * 60 * 60_000;
    if (best.m > nowMs || nowMs - best.m > DAY_MS) return undefined;
    return best.path;
  } catch {
    return undefined; // no preparation dir at all: no pointer
  }
}

/** Entry point: never throws (S1); total failure is the empty string. */
export async function buildInjection(
  input: { source: InjectionSource; claudeSessionId?: string; cwd?: string; harness?: Harness },
  config: Config,
  deps: ReaderDeps,
): Promise<string> {
  try {
    return await build(input, config, deps);
  } catch {
    return ""; // no memory block beats a broken SessionStart
  }
}
