// K5b (v0.6.8, fix for R45 F-R45-1): the order-independent reconcile - a
// whole-pass seen-ids sweep that deletes only when the seen count reaches
// the server total for created_at <= pass_start. The paged fake is dev-
// review's G2 probe shape (wt-r45/tests/r45), ported as pins. Offline only.
import { describe, expect, test } from "bun:test";
import { makeTempDir } from "../support/tempdir.ts";
import type { Config } from "../../plugin/src/env.ts";
import { createClient } from "../../plugin/src/honcho.ts";
import { addRows, getMeta, openIndex, openIndexRO, setMeta as setMetaKw } from "../../plugin/src/kwindex.ts";
import { reconcileStep } from "../../plugin/src/kwsync.ts";

const WS = "ws";
const SELF = "build";
const T = (d: number): string => new Date(Date.UTC(2026, 11, 20, 0, 0, 0) + d * 86_400_000).toISOString();

interface SRow {
  id: string;
  observer: string;
  observed: string;
  at: string;
}

const makeFake = (opts: { failPages?: Set<number>; shuffle?: SRow[] } = {}) => {
  const rows: SRow[] = [];
  const failPages = opts.failPages ?? new Set<number>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req: Request) {
      const url = new URL(req.url);
      if (url.pathname.includes("/conclusions/list")) {
        const body = (await req.json().catch(() => null)) as {
          filters?: { observer_id?: string; observed_id?: string; created_at?: { gte?: string; lte?: string } };
        } | null;
        const size = Number(url.searchParams.get("size") ?? 100);
        const page = Number(url.searchParams.get("page") ?? 1);
        if (failPages.has(page)) return Response.json({ error: "boom" }, { status: 500 });
        const f = body?.filters ?? {};
        let items = rows.filter(
          (r) => r.observer === f.observer_id && (f.observed_id === undefined || r.observed === f.observed_id),
        );
        const gte = f.created_at?.gte;
        const lte = f.created_at?.lte;
        if (gte !== undefined) items = items.filter((r) => r.at >= gte);
        if (lte !== undefined) items = items.filter((r) => r.at <= lte);
        if (opts.shuffle !== undefined) {
          const order = new Map(opts.shuffle.map((r, i) => [r.id, i]));
          items = items.slice().sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
        }
        const start = (page - 1) * size;
        const slice = items.slice(start, start + size);
        return Response.json({
          items: slice.map((r) => ({
            id: r.id,
            content: `content ${r.id}`,
            observer_id: r.observer,
            observed_id: r.observed,
            created_at: r.at,
          })),
          total: items.length,
          page,
          size,
          pages: Math.max(1, Math.ceil(items.length / size)),
        });
      }
      return Response.json([]);
    },
  });
  return {
    rows,
    server,
    add: (id: string, at: string, observer = SELF, observed = SELF): void => {
      rows.push({ id, observer, observed, at });
    },
    heal: (): void => failPages.clear(),
    stop: (): void => void server.stop(true),
  };
};

const mk = async (fake: ReturnType<typeof makeFake>) => {
  const dir = makeTempDir("kwb-");
  const config: Config = {
    enabled: true,
    url: `http://127.0.0.1:${fake.server.port as number}/v3`,
    workspace: WS,
    peer: SELF,
    observeOthers: false,
    ownerPeer: "owner",
    profileWorkspace: null,
    recordAutomation: true,
    apiKey: "k",
    stateDir: dir,
    timeoutMs: 2000,
  };
  const client = createClient({ url: config.url, workspace: WS, apiKey: "k", timeoutMs: 2000 });
  return {
    dir,
    config,
    client,
    seed: (pair: string, rows: { id: string; created_at: string }[]): void => {
      const h = openIndex(dir, WS, SELF);
      expect(h).not.toBeNull();
      addRows(h as NonNullable<typeof h>, pair, rows.map((r) => ({ ...r, content: `content ${r.id}` })));
      (h as NonNullable<typeof h>).close();
    },
    rows: (pair: string): string[] => {
      const h = openIndexRO(dir, WS, SELF);
      if (h === null) return [];
      const out = (h.db.query("SELECT id FROM c WHERE pair = ? ORDER BY id").all(pair) as { id: string }[]).map(
        (r) => r.id,
      );
      h.close();
      return out;
    },
    lastReconcile: (): string | null => {
      const h = openIndex(dir, WS, SELF);
      const v = getMeta(h as NonNullable<typeof h>, "last_reconcile");
      (h as NonNullable<typeof h>).close();
      return v;
    },
  };
};

const BUDGET = { maxPages: 10, wallMs: 5000 };

describe("K5b order-independent reconcile", () => {
  test("B1 the G2 probe: shuffled pages delete the gone row and NO live row", async () => {
    const rows: SRow[] = [];
    for (let i = 0; i < 120; i++) rows.push({ id: `s-${i}`, observer: SELF, observed: SELF, at: T(i) });
    const shuffle = rows
      .slice()
      .sort((a, b) => ((a.id.charCodeAt(2) * 31) % 97) - ((b.id.charCodeAt(2) * 31) % 97));
    const fake = makeFake({ shuffle });
    for (const r of rows) fake.rows.push(r);
    const t = await mk(fake);
    try {
      const first100 = shuffle.slice(0, 100).map((r) => Date.parse(r.at));
      const gMidAt = new Date(Math.min(...first100) + 3_600_000).toISOString();
      t.seed(`${SELF}>${SELF}`, [
        ...rows.map((r) => ({ id: r.id, created_at: r.at })),
        { id: "g-mid", created_at: gMidAt },
      ]);
      const r = await reconcileStep(t.client, t.config, BUDGET);
      expect(r.done).toBe(true);
      expect(r.incomplete).toBeUndefined();
      expect(r.reconciled).toBe(1); // only the server-gone row
      const survivors = t.rows(`${SELF}>${SELF}`);
      expect(survivors).not.toContain("g-mid");
      expect(survivors.length).toBe(120); // every live row survived
    } finally {
      fake.stop();
    }
  }, 60_000);

  test("B2 300 rows at ONE created_at across three pages: no live row dies", async () => {
    const fake = makeFake();
    for (let i = 0; i < 300; i++) fake.add(`s-${String(i).padStart(3, "0")}`, T(0));
    const t = await mk(fake);
    try {
      const ids = Array.from({ length: 300 }, (_, i) => `s-${String(i).padStart(3, "0")}`);
      t.seed(`${SELF}>${SELF}`, [
        ...ids.map((id) => ({ id, created_at: T(0) })),
        { id: "g-1", created_at: T(0) },
        { id: "g-2", created_at: T(0) },
      ]);
      const r = await reconcileStep(t.client, t.config, BUDGET);
      expect(r.done).toBe(true);
      expect(r.reconciled).toBe(2); // the two gone rows, nothing live
      const survivors = t.rows(`${SELF}>${SELF}`);
      expect(survivors.length).toBe(300);
      expect(survivors).not.toContain("g-1");
      expect(survivors).not.toContain("g-2");
    } finally {
      fake.stop();
    }
  }, 60_000);

  test("B3 a live row that lands on a later page mid-pass is never deleted", async () => {
    const fake = makeFake();
    for (let i = 0; i < 120; i++) fake.add(`s-${i}`, T(i));
    const t = await mk(fake);
    try {
      // the moving row sits at an EARLY timestamp but the server serves it
      // late (page 2): the pass sees it there and keeps it
      fake.add("mover", T(0));
      t.seed(`${SELF}>${SELF}`, [
        ...Array.from({ length: 120 }, (_, i) => ({ id: `s-${i}`, created_at: T(i) })),
        { id: "mover", created_at: T(0) },
      ]);
      const r = await reconcileStep(t.client, t.config, BUDGET);
      expect(r.done).toBe(true);
      expect(r.reconciled).toBe(0);
      expect(t.rows(`${SELF}>${SELF}`)).toContain("mover");
    } finally {
      fake.stop();
    }
  }, 60_000);

  test("B4 a pass whose seen count falls short deletes nothing and restarts", async () => {
    const fake = makeFake();
    for (let i = 0; i < 5; i++) fake.add(`s-${i}`, T(i));
    const t = await mk(fake);
    try {
      t.seed(`${SELF}>${SELF}`, Array.from({ length: 5 }, (_, i) => ({ id: `s-${i}`, created_at: T(i) })));
      // a hand-started pass whose start sits exactly on a server row: the
      // seen count (at < pass_start) falls one short of the server total
      // (at <= pass_start), so the pass completes INCOMPLETE and deletes
      // nothing
      const passStart = new Date(Date.now() + 3_600_000).toISOString();
      const h = openIndex(t.dir, WS, SELF);
      setMetaKw(h as NonNullable<typeof h>, `pass:${SELF}`, passStart);
      setMetaKw(h as NonNullable<typeof h>, `passpage:${SELF}`, "1");
      h!.close();
      fake.add("tie", passStart);
      const r1 = await reconcileStep(t.client, t.config, BUDGET);
      expect(r1.done).toBe(true);
      expect(r1.incomplete).toBe(true); // seen < total: nothing deleted
      expect(r1.reconciled).toBe(0);
      expect(t.lastReconcile()).toBeNull(); // an incomplete pass does not set it
      expect(t.rows(`${SELF}>${SELF}`).length).toBe(5);
      // the next run starts a fresh pass that sees the tie row and completes
      const r2 = await reconcileStep(t.client, t.config, BUDGET);
      expect(r2.done).toBe(true);
      expect(r2.incomplete).toBeUndefined();
      expect(r2.reconciled).toBe(0);
      expect(t.lastReconcile()).not.toBeNull();
    } finally {
      fake.stop();
    }
  }, 60_000);

  test("B5 a failed page deletes nothing and the pass resumes", async () => {
    const fake = makeFake({ failPages: new Set([2]) });
    for (let i = 0; i < 150; i++) fake.add(`s-${i}`, T(i));
    const t = await mk(fake);
    try {
      t.seed(`${SELF}>${SELF}`, [
        ...Array.from({ length: 150 }, (_, i) => ({ id: `s-${i}`, created_at: T(i) })),
        { id: "g-1", created_at: T(0) },
      ]);
      const r1 = await reconcileStep(t.client, t.config, BUDGET);
      expect(r1.done).toBe(false); // page 2 failed
      expect(r1.reconciled).toBe(0);
      expect(t.rows(`${SELF}>${SELF}`)).toContain("g-1"); // nothing deleted mid-pass
      fake.heal();
      const r2 = await reconcileStep(t.client, t.config, BUDGET);
      expect(r2.done).toBe(true);
      expect(r2.reconciled).toBe(1);
      expect(t.rows(`${SELF}>${SELF}`)).not.toContain("g-1");
    } finally {
      fake.stop();
    }
  }, 60_000);

  test("B6 rows newer than the pass start are never touched", async () => {
    const fake = makeFake();
    for (let i = 0; i < 5; i++) fake.add(`s-${i}`, T(i));
    const t = await mk(fake);
    try {
      t.seed(`${SELF}>${SELF}`, [
        ...Array.from({ length: 5 }, (_, i) => ({ id: `s-${i}`, created_at: T(i) })),
        { id: "fresh", created_at: new Date(Date.now() + 3_600_000).toISOString() },
      ]);
      const r = await reconcileStep(t.client, t.config, BUDGET);
      expect(r.done).toBe(true);
      expect(r.reconciled).toBe(0);
      expect(t.rows(`${SELF}>${SELF}`)).toContain("fresh");
    } finally {
      fake.stop();
    }
  }, 60_000);
});