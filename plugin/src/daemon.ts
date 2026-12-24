// T16f (ADR-0012 decisions 2-3): the minimal OpenRig daemon client for the
// ASYNC WRITER PATH only - the recall hook never calls it (decision 4). The
// URL arrives from the caller (Config.daemonUrl); no URL means no lookup.
// Never throws: every failure becomes a kind, and callers may log only the
// class. One 1 s budget per call (decision 2), except the outcome collector's reads (COLLECTOR_TIMEOUT_MS).
//
// Real shapes (read-only probes against the installed 0.7.2, 2026-11-01):
// - GET {url}/api/queue/outbox/list?senderSession=<s>&limit=<n> answers a
//   PLAIN ARRAY, newest first. Keys used: outboxId, senderSession,
//   destinationSession, body (the FULL envelope typed into the pane),
//   tsDispatched (camelCase ISO Z - the ADR text writes ts_dispatched; both
//   spellings are accepted by matchesOutboxEntry). Queue nudges ride as
//   outboxId "wake-intent-<qitemId>" with senderSession daemon@kernel.
// - GET {url}/api/queue/<qitemId> answers the same document
//   `rig queue show` prints (sourceSession, tags, ...).

/** ADR-0012 decision 2: the one lookup budget. */
export const DAEMON_TIMEOUT_MS = 1000;

/** v0.5.7: the outcome collector's budget per read. The collector is an
 * on-demand command, never a hook, and its list reads are legitimately large:
 * live 2026-11-22, GET /api/queue/list took 1.4-3 s (4.9-7.7 MB), so the
 * hooks' 1 s budget failed every run. Hooks keep DAEMON_TIMEOUT_MS. */
export const COLLECTOR_TIMEOUT_MS = 30_000;

export interface DaemonFailure {
  ok: false;
  /** no-url: never issued a request; timeout: aborted at the budget;
   * network: fetch rejected; http: non-2xx; parse: body not the shape;
   * too-big: body exceeded the caller's maxBytes (O8 item 3, R17). */
  kind: "no-url" | "timeout" | "network" | "http" | "parse" | "too-big";
  status?: number;
}

export interface OutboxEntry {
  outboxId: string;
  senderSession?: string;
  destinationSession?: string;
  /** the full typed body, envelope included */
  body?: string;
  tsDispatched?: string;
  /** the ADR's snake_case spelling, tolerated (live 0.7.2 is camelCase) */
  ts_dispatched?: string;
  /** T22 (live 0.7.2 probe): the daemon's own delivery stamp. A wake-intent
   * row's tsDispatched is its STAGE time (committed with the queue row) and
   * can precede delivery by hours; deliveredAt is when the bytes actually
   * landed in the pane. */
  deliveredAt?: string;
}

/** One GET with the shared 1 s budget and failure kinds. Shared by all
 * daemon readers in this file (O1: the collector reuses the same budget).
 * With maxBytes (O8 item 3, R17) the response is capped: content-length is
 * rejected cheaply when present, and the streamed body is cut off past the
 * cap even when it lies or is absent - JSON.parse then never sees a body
 * bigger than maxBytes. Callers without a cap keep today's behaviour; the
 * collector's list reads are legitimately large and stay uncapped. */
export async function getJson(
  url: string,
  maxBytes?: number,
  timeoutMs: number = DAEMON_TIMEOUT_MS,
): Promise<{ ok: true; json: unknown } | DaemonFailure> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return { ok: false, kind: "http", status: res.status };
    if (maxBytes === undefined) {
      try {
        return { ok: true, json: await res.json() };
      } catch {
        return { ok: false, kind: "parse" };
      }
    }
    const declared = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, kind: "too-big" };
    }
    if (res.body === null) return { ok: false, kind: "parse" };
    const reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done === true) break;
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        // Release the connection best-effort; the abort timer is the backstop.
        await reader.cancel().catch(() => {});
        return { ok: false, kind: "too-big" };
      }
      parts.push(chunk.value);
    }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      buf.set(p, off);
      off += p.byteLength;
    }
    try {
      return { ok: true, json: JSON.parse(new TextDecoder().decode(buf)) };
    } catch {
      return { ok: false, kind: "parse" };
    }
  } catch {
    return { ok: false, kind: ctrl.signal.aborted ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }
}

/** The sender's newest `limit` outbox entries; a PLAIN ARRAY on the wire. */
export async function fetchOutbox(
  daemonUrl: string | undefined,
  senderSession: string,
  limit = 20,
): Promise<{ ok: true; entries: OutboxEntry[] } | DaemonFailure> {
  if (daemonUrl === undefined || daemonUrl === "") return { ok: false, kind: "no-url" };
  const r = await getJson(
    `${daemonUrl}/api/queue/outbox/list?senderSession=${encodeURIComponent(senderSession)}&limit=${limit}`,
  );
  if (!r.ok) return r;
  if (!Array.isArray(r.json)) return { ok: false, kind: "parse" };
  const entries = r.json.filter(
    (e): e is OutboxEntry =>
      typeof e === "object" && e !== null && typeof (e as OutboxEntry).outboxId === "string",
  );
  return { ok: true, entries };
}

// T19b (ADR-0014 decision 1): the digest's open-work part. One unfiltered
// destination fetch, filtered here - the wire answer for
// GET {url}/api/queue/list?destination=<s> is a PLAIN ARRAY of queue docs
// (live probe 2026-11-04 21:40Z): keys used qitemId, state, tsUpdated /
// tsCreated (camelCase ISO Z), body (the FULL brief), destinationSession.
// A single `state=` param does filter server-side (probe: state=pending
// answered []), but the three kept states would mean three 1 s calls, so
// ONE call and client-side keep. Never throws, same kinds, same budget.
const OPEN_STATES: Record<string, number> = { "in-progress": 0, blocked: 1, pending: 2 };

export interface OpenWorkItem {
  qitemId: string;
  /** first non-empty body line, capped - the body is the full brief */
  summary: string;
  state: string;
  /** tsUpdated, else tsCreated, else "" (age label then renders bare) */
  at: string;
}

function summarizeQueueBody(body: unknown): string {
  if (typeof body !== "string") return "";
  for (const ln of body.split("\n")) {
    const t = ln.trim();
    if (t !== "") return t.length <= 120 ? t : `${t.slice(0, 119)}…`;
  }
  return "";
}

/**
 * The queue items OPEN for one seat: destination is this session, state is
 * in-progress, blocked or pending. In-progress first, then blocked, then
 * pending; within a state newest (at) first; max 5. A missing/garbage entry
 * is dropped, never fatal.
 */
export async function fetchOpenWork(
  daemonUrl: string | undefined,
  sessionName: string,
  limit = 5,
): Promise<{ ok: true; items: OpenWorkItem[] } | DaemonFailure> {
  if (daemonUrl === undefined || daemonUrl === "") return { ok: false, kind: "no-url" };
  const r = await getJson(`${daemonUrl}/api/queue/list?destination=${encodeURIComponent(sessionName)}`);
  if (!r.ok) return r;
  if (!Array.isArray(r.json)) return { ok: false, kind: "parse" };
  const items: OpenWorkItem[] = [];
  for (const e of r.json) {
    if (typeof e !== "object" || e === null) continue;
    const d = e as {
      qitemId?: unknown;
      state?: unknown;
      destinationSession?: unknown;
      summary?: unknown;
      body?: unknown;
      tsUpdated?: unknown;
      tsCreated?: unknown;
    };
    if (typeof d.qitemId !== "string" || d.qitemId === "") continue;
    if (typeof d.state !== "string" || !(d.state in OPEN_STATES)) continue;
    if (d.destinationSession !== sessionName) continue;
    const at =
      typeof d.tsUpdated === "string"
        ? d.tsUpdated
        : typeof d.tsCreated === "string"
          ? d.tsCreated
          : "";
    // T25 (architect 22:17Z): queue rows carry their own summary, written
    // for exactly this line - prefer it when it is a usable non-empty string,
    // else the first non-empty body line as before. Same 120-char cap and
    // quoting either way (summarizeQueueBody is the single rule).
    const usable = typeof d.summary === "string" && d.summary.trim() !== "";
    items.push({
      qitemId: d.qitemId,
      summary: summarizeQueueBody(usable ? d.summary : d.body),
      state: d.state,
      at,
    });
  }
  items.sort((a, b) => {
    const o = OPEN_STATES[a.state] - OPEN_STATES[b.state];
    if (o !== 0) return o;
    const ta = Date.parse(a.at);
    const tb = Date.parse(b.at);
    return (Number.isFinite(tb) ? tb : -Infinity) - (Number.isFinite(ta) ? ta : -Infinity);
  });
  return { ok: true, items: items.slice(0, limit) };
}

/** Trailing whitespace (spaces, tabs, CR/LF): the outbox stores the typed
 * body, hook stdin may carry a trailing newline. Leading side stays exact. */
export function trimTrailing(s: string): string {
  return s.replace(/\s+$/, "");
}

/** The delivery stamp is valid and within the last 10 minutes (the same
 * basis and window matchesOutboxEntry uses) - split out for T22b so a
 * near-miss record can be proven in-window WITHOUT its body matching. */
export function deliveryInWindow(entry: OutboxEntry, nowIso: string): boolean {
  const ts = entry.deliveredAt ?? entry.tsDispatched ?? entry.ts_dispatched;
  if (typeof ts !== "string") return false;
  const at = Date.parse(ts);
  const now = Date.parse(nowIso);
  if (!Number.isFinite(at) || !Number.isFinite(now)) return false;
  // A3 (ADR-0029 d4): a delivery stamp up to 2 s after the hook's clock
  // passes (the measured Codex race, ADR-0026/R46); the lower bound holds.
  return at <= now + 2000 && now - at <= 10 * 60_000;
}

/**
 * T22b (architect 02:13Z 11-06): when the sender, destination and window
 * all match but the body differs, the LOG records the shape of the
 * difference and nothing else - stored length, delivered length, first
 * differing offset, and the CLASS of the character there. Never a
 * character, never text. offset = first differing code-unit index, or the
 * shorter length when one is a prefix of the other, or -1 when equal. The
 * class is of the DELIVERED char at the offset (what this hook received),
 * or the stored char when the delivered text ended there.
 */
export interface BodyShape {
  stored_len: number;
  delivered_len: number;
  offset: number;
  char_class: string;
}

export function bodyMismatchShape(stored: string, delivered: string): BodyShape {
  const n = Math.min(stored.length, delivered.length);
  let offset = -1;
  for (let i = 0; i < n; i++) {
    if (stored[i] !== delivered[i]) {
      offset = i;
      break;
    }
  }
  if (offset === -1 && stored.length !== delivered.length) offset = n;
  const ch =
    offset >= 0 ? (offset < delivered.length ? delivered[offset] : stored[offset]) : "";
  const charClass =
    ch === ""
      ? "none"
      : ch === "\n" || ch === "\r"
        ? "newline"
        : ch.trim() === ""
          ? "space"
          : /\p{L}/u.test(ch)
            ? "letter"
            : /\p{N}/u.test(ch)
              ? "digit"
              : "other";
  return { stored_len: stored.length, delivered_len: delivered.length, offset, char_class: charClass };
}

/**
 * ADR-0012 decision 2's match, pure: destinationSession is this seat's
 * session name; the body equals the raw prompt after trimming trailing
 * whitespace on BOTH; the delivery stamp is valid and within the last 10
 * minutes. T22: the stamp's basis is deliveredAt when the daemon provides
 * it, else tsDispatched (or the snake_case spelling) as before - a
 * wake-intent row's tsDispatched is its stage time, not its delivery (2026
 * -11-05 probe: 207-minute gap), so anchoring on it made every late wake
 * land unverified. A future stamp never matches (no clock-skew grace: shadow
 * mode prefers an honest unverified).
 */
export function matchesOutboxEntry(
  entry: OutboxEntry,
  sessionName: string,
  prompt: string,
  nowIso: string,
): boolean {
  if (entry.destinationSession !== sessionName) return false;
  if (typeof entry.body !== "string" || trimTrailing(entry.body) !== trimTrailing(prompt)) return false;
  return deliveryInWindow(entry, nowIso);
}

/**
 * O7 N5 (second security pass): is this exact prompt backed by OpenRig's
 * delivery record? The writer's verification (ADR-0012 decision 2) as a
 * yes/no: fetch the SENDER's newest outbox entries and find one whose
 * destination is this seat, whose body equals this raw prompt (both
 * trailing-trimmed) and whose delivery stamp is inside the 10-minute
 * window. Any failure - no url, HTTP error, timeout, parse, no entry -
 * answers false (fail closed: no record means not delivered).
 */
export async function outboxDelivered(
  daemonUrl: string | undefined,
  senderSession: string,
  sessionName: string,
  prompt: string,
  nowIso: string,
): Promise<boolean> {
  const res = await fetchOutbox(daemonUrl, senderSession);
  if (!res.ok) return false;
  return res.entries.some((e) => matchesOutboxEntry(e, sessionName, prompt, nowIso));
}

/**
 * O2 (ADR-0017 decision 7): the row view the claim-time pointer needs:
 * tags + the summary field, capped. The daemon answers the same full
 * document as `rig queue show`; only these fields leave this function -
 * the body never does in bulk (it must never be shown, and the pointer's
 * query is shown in the exact search call). V5 added one bounded exception,
 * `firstBodyLine` (the same O7 N3 400-char slice, capped 200): the row's
 * risk text. It is never shown and never logged - the shown surfaces are
 * the summary query and the seat's own lesson Moment lines.
 */
/** O8 item 3 (R17): the pointer row read is capped so a huge body cannot
 * make JSON.parse scale - the hook fails closed to ordinary recall past
 * this size instead. 256 KB is far above any real row (the largest brief
 * on this host is a few KB) and well inside the 1 s daemon budget. */
const POINTER_ROW_MAX_BYTES = 256 * 1024;

export async function fetchQueuePointerRow(
  daemonUrl: string | undefined,
  qitemId: string,
): Promise<{ ok: true; sourceSession?: string; destinationSession: string; tags: string[]; summary: string; querySource: string; firstBodyLine: string } | DaemonFailure> {
  if (daemonUrl === undefined || daemonUrl === "") return { ok: false, kind: "no-url" };
  const r = await getJson(`${daemonUrl}/api/queue/${encodeURIComponent(qitemId)}`, POINTER_ROW_MAX_BYTES);
  if (!r.ok) return r;
  if (typeof r.json !== "object" || r.json === null) return { ok: false, kind: "parse" };
  const doc = r.json as { sourceSession?: unknown; destinationSession?: unknown; tags?: unknown; summary?: unknown; body?: unknown };
  const tags = Array.isArray(doc.tags) ? doc.tags.filter((t): t is string => typeof t === "string") : [];
  // O2 (brief): the BODY is never read here. The shown search call carries
  // the query, and body words must never be shown, so the query source is
  // tags + the row's own summary field only (an empty summary means tags
  // only; empty tags and empty summary means no pointer).
  let summary = typeof doc.summary === "string" ? doc.summary.trim() : "";
  if (summary.length > 200) summary = summary.slice(0, 200);
  // O3 (brief item 5, architect 21:03Z): rows created without a summary
  // fall back to the FIRST LINE of the body ("O2: the claim-time memory
  // pointer") as the query source - the one place a body line is read,
  // never logged, never stored, sanitised by the caller's sanitizeQuery.
  // V5 (ADR-0019 decision 5) reads that same bounded first line ALWAYS, as
  // the row's risk text (a brief names a risky action in its body line).
  // It is never shown and never logged: the pointer shows its own summary
  // query; lessons show only their own Moment line; the log carries counts.
  // O7 N3 (second security pass): never split() the whole body - a 150 MB
  // one built a 75 M-element array (~2.6 s) and blew the synchronous
  // hook's budget. Bound the read first: 400 chars, cut at the first
  // newline, trim, cap 200. Output-identical to the old code (the cap
  // lives inside the 400-char window). Honest scope (O8 item 3, R17
  // note): this slice itself no longer scales with the body, but the
  // WHOLE JSON was still parsed before reaching here (0.57 s at 80 MB).
  // The response cap on the getJson above closes that: beyond 256 KB the
  // read fails closed (kind too-big) before any parse.
  let firstBodyLine = "";
  if (typeof doc.body === "string") {
    const head = doc.body.slice(0, 400);
    const nl = head.indexOf("\n");
    const first = (nl === -1 ? head : head.slice(0, nl)).trim();
    firstBodyLine = first.length > 200 ? first.slice(0, 200) : first;
  }
  const querySource = summary !== "" ? summary : firstBodyLine;
  return {
    ok: true,
    ...(typeof doc.sourceSession === "string" && doc.sourceSession !== ""
      ? { sourceSession: doc.sourceSession }
      : {}),
    // O4 L3 (security pass on 90f2ae6): the pointer's addressee check needs
    // the row's destination. "" (absent/odd) fails the bin's equality gate,
    // so a row that does not name a seat gets no pointer - fail closed.
    destinationSession: typeof doc.destinationSession === "string" ? doc.destinationSession.trim() : "",
    tags,
    summary,
    querySource,
    firstBodyLine,
  };
}

// O1 (ADR-0017 decision 1): the outcome collector's two read-only reads.
// Live probe 2026-11-10 (0.7.2, read-only): GET /api/queue/list?state=done
// &limit=2000 answers a PLAIN ARRAY of the FULL queue docs (body included,
// claimedAt, closureReason, closureTarget, handedOffFrom/To present); the
// rig is client-side from the destinationSession suffix (no rig= param -
// probe: ?rig=... is ignored). GET /api/queue/<id>/transitions answers a
// PLAIN ARRAY of {transitionId, qitemId, state, ts, closureReason,
// closureTarget, actorSession, transitionNote}.

/** Queue docs for a server-side state filter; plain array, full docs. */
export async function fetchQueueListByState(
  daemonUrl: string | undefined,
  state: string,
  limit = 5000,
): Promise<{ ok: true; docs: Record<string, unknown>[] } | DaemonFailure> {
  if (daemonUrl === undefined || daemonUrl === "") return { ok: false, kind: "no-url" };
  const r = await getJson(
    `${daemonUrl}/api/queue/list?state=${encodeURIComponent(state)}&limit=${limit}`,
    undefined,
    COLLECTOR_TIMEOUT_MS,
  );
  if (!r.ok) return r;
  if (!Array.isArray(r.json)) return { ok: false, kind: "parse" };
  const docs = r.json.filter(
    (e): e is Record<string, unknown> =>
      typeof e === "object" && e !== null && typeof (e as Record<string, unknown>).qitemId === "string",
  );
  return { ok: true, docs };
}

/** Every queue doc, all states (probe 2026-11-10: no state param answers
 * the full set; state=all matches nothing and must NOT be used). */
export async function fetchQueueListAll(
  daemonUrl: string | undefined,
  limit = 5000,
): Promise<{ ok: true; docs: Record<string, unknown>[] } | DaemonFailure> {
  if (daemonUrl === undefined || daemonUrl === "") return { ok: false, kind: "no-url" };
  const r = await getJson(`${daemonUrl}/api/queue/list?limit=${limit}`, undefined, COLLECTOR_TIMEOUT_MS);
  if (!r.ok) return r;
  if (!Array.isArray(r.json)) return { ok: false, kind: "parse" };
  const docs = r.json.filter(
    (e): e is Record<string, unknown> =>
      typeof e === "object" && e !== null && typeof (e as Record<string, unknown>).qitemId === "string",
  );
  return { ok: true, docs };
}

/** One item's append-only transition log, oldest first as answered. */
export async function fetchTransitions(
  daemonUrl: string | undefined,
  qitemId: string,
): Promise<{ ok: true; transitions: Record<string, unknown>[] } | DaemonFailure> {
  if (daemonUrl === undefined || daemonUrl === "") return { ok: false, kind: "no-url" };
  const r = await getJson(`${daemonUrl}/api/queue/${encodeURIComponent(qitemId)}/transitions`, undefined, COLLECTOR_TIMEOUT_MS);
  if (!r.ok) return r;
  if (!Array.isArray(r.json)) return { ok: false, kind: "parse" };
  const transitions = r.json.filter(
    (e): e is Record<string, unknown> => typeof e === "object" && e !== null,
  );
  return { ok: true, transitions };
}

/** O1/ADR-0017 decision 6: the seat's current in-progress qitem id, or null
 * when none or unknown. One state-filtered call; callers cache. Never
 * throws; a failure is just "unknown" (null). */
export async function fetchCurrentItem(
  daemonUrl: string | undefined,
  sessionName: string,
): Promise<string | null> {
  if (daemonUrl === undefined || daemonUrl === "") return null;
  const r = await getJson(
    `${daemonUrl}/api/queue/list?destination=${encodeURIComponent(sessionName)}&state=in-progress`,
  );
  if (!r.ok || !Array.isArray(r.json)) return null;
  for (const e of r.json) {
    if (typeof e !== "object" || e === null) continue;
    const d = e as Record<string, unknown>;
    if (d.destinationSession !== sessionName) continue;
    if (d.state !== "in-progress") continue;
    if (typeof d.qitemId === "string" && d.qitemId !== "") return d.qitemId;
  }
  return null;
}

/** v0.5.8: one row's queue state ("done" once closed) and, for a closed row,
 * how it closed - a hand-off names the row the work moved to. The hooks' 1 s
 * budget and the pointer row's size cap; the body is never read. */
export async function fetchQueueState(
  daemonUrl: string | undefined,
  qitemId: string,
): Promise<{ ok: true; state: string; closureReason?: string; closureTarget?: string } | DaemonFailure> {
  if (daemonUrl === undefined || daemonUrl === "") return { ok: false, kind: "no-url" };
  const r = await getJson(`${daemonUrl}/api/queue/${encodeURIComponent(qitemId)}`, POINTER_ROW_MAX_BYTES);
  if (!r.ok) return r;
  if (typeof r.json !== "object" || r.json === null) return { ok: false, kind: "parse" };
  const d = r.json as { state?: unknown; closureReason?: unknown; closureTarget?: unknown };
  if (typeof d.state !== "string") return { ok: false, kind: "parse" };
  return {
    ok: true,
    state: d.state,
    ...(typeof d.closureReason === "string" ? { closureReason: d.closureReason } : {}),
    ...(typeof d.closureTarget === "string" ? { closureTarget: d.closureTarget } : {}),
  };
}
