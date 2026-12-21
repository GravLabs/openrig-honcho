// T16f: the minimal fake OpenRig daemon for src/daemon.ts client tests.
// Serves ONLY the routes the client calls (shapes from the read-only 0.7.2
// probes: outbox list = PLAIN ARRAY, queue item = the show document; O1 adds
// the list state split and <id>/transitions).
// Not a Honcho fake - that stays tests/support/fake-honcho.ts.

export interface FakeDaemonOpts {
  /** body for GET /api/queue/outbox/list (default: the empty array).
   * ADR-0026 d3 (slice C): a function is called with the outbox-fetch call
   * index (0-based), so a test can make the record appear on a LATER fetch
   * (the late-delivery-stamp shape the retry exists for). */
  outbox?: unknown | ((call: number) => unknown);
  /** status for GET /api/queue/outbox/list (default 200). An array is
   * indexed by the outbox-fetch call index, clamped to its last element -
   * [200, 500] answers ok once, then fails (slice C pin C5). */
  outboxStatus?: number | number[];
  /** body for GET /api/queue/list (default: the empty array) - T25 */
  queueList?: unknown;
  /** O1: body for GET /api/queue/list?state=done (falls back to queueList) */
  queueListDone?: unknown;
  /** O1: body for GET /api/queue/list with no state (falls back to queueList) */
  queueListAll?: unknown;
  /** O1: body for GET /api/queue/<id>/transitions; a function is called
   * with the id (default: the empty array) */
  transitions?: unknown | ((qitemId: string) => unknown);
  /** body for GET /api/queue/<id> (default: the empty object) */
  item?: unknown;
  itemStatus?: number;
  /** artificial latency applied to every response (timeout tests) */
  delayMs?: number;
}

export interface FakeDaemon {
  /** base URL with no trailing slash, e.g. http://127.0.0.1:41234 */
  url: string;
  close(): void;
}

export async function startFakeDaemon(opts: FakeDaemonOpts = {}): Promise<FakeDaemon> {
  let outboxCalls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (opts.delayMs !== undefined && opts.delayMs > 0) {
        await new Promise((r) => setTimeout(r, opts.delayMs));
      }
      if (path === "/api/queue/outbox/list") {
        const call = outboxCalls++;
        const ob = opts.outbox;
        const body = typeof ob === "function" ? ob(call) : ob;
        const st = opts.outboxStatus;
        const status =
          Array.isArray(st) ? (st[Math.min(call, st.length - 1)] ?? 200) : (st ?? 200);
        return Response.json(body ?? [], { status });
      }
      if (path === "/api/queue/list") {
        const q = new URL(req.url).searchParams;
        if (!q.has("destination") && q.get("state") === "done") {
          return Response.json(opts.queueListDone ?? opts.queueList ?? []);
        }
        if (!q.has("destination") && !q.has("state")) {
          return Response.json(opts.queueListAll ?? opts.queueList ?? []);
        }
        return Response.json(opts.queueList ?? []);
      }
      const trMatch = /^\/api\/queue\/([^/]+)\/transitions$/.exec(path);
      if (trMatch !== null) {
        const t = opts.transitions ?? [];
        return Response.json(typeof t === "function" ? t(decodeURIComponent(trMatch[1])) : t);
      }
      if (path.startsWith("/api/queue/") && path.length > "/api/queue/".length) {
        const it = opts.item ?? {};
        if (typeof it === "function") {
          const v = it(decodeURIComponent(path.slice("/api/queue/".length)));
          return v === null ? Response.json({ detail: "not found" }, { status: 404 }) : Response.json(v);
        }
        return Response.json(it, { status: opts.itemStatus ?? 200 });
      }
      return Response.json({ detail: "not found" }, { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    close: () => server.stop(true),
  };
}

/** The URL of a daemon that was up and is now gone (connection-refused tests). */
export async function deadDaemonUrl(): Promise<string> {
  const d = await startFakeDaemon();
  const url = d.url;
  d.close();
  return url;
}
