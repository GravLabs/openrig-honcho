// T18c (ADR-0013 decision 3): the retrieval benchmark runner. Seeds the
// FICTIONAL stormchaser history (tests/bench/dataset/) into a fresh scratch
// workspace (deriver off, BRIEF hard limit), runs the retrieval strategies
// over the 45 job-tagged questions, scores them, prints the table and
// writes bench-report.json (git-ignored), then deletes the scratch workspace.
//
// Strategies (ADR-0013: "each strategy is scored... later strategies plug in
// through one interface"): newest (v0.2.0's newest-first list), semantic
// (v0.2.2's pair-filtered query at 0.45), semantic-novel (semantic minus
// the ids the seat already has) and - T19a2, ADR-0014 decision 2 -
// semantic-ledger (semantic minus every item NOT in force as of q.as_of,
// the ledger computed with the real plugin/src/ledger.ts over the dataset's
// supersedes links). k = 5 items shown per question.
//
// COST RULE (brief): one run is ~270 creates + ~90 queries against the
// shared model host. Run it ONLY when the architect has been told (bun run
// bench). It is NOT part of the gate.
//
// Scoring and dataset validation are exported pure functions; the math is
// pinned by tests/unit/bench-score.test.ts with a fake strategy, no server.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupScratch, scratchWorkspace, HONCHO_URL_DEFAULT } from "../tests/support/scratch.ts";
import type { HonchoClient } from "../plugin/src/honcho.ts";
import { currentLedger, derivedId, parseEntry, type LedgerEntry } from "../plugin/src/ledger.ts";
// K8 (ADR-0028 amendment 1 D): the semantic+keyword strategy runs the REAL
// plugin code - the same syncStep the hooks spawn and the same searchSnapshot
// the search tool calls - against the seeded scratch workspace.
import { syncStep } from "../plugin/src/kwsync.ts";
import { searchSnapshot } from "../plugin/src/mcp.ts";
import type { Config } from "../plugin/src/env.ts";

// ---------------------------------------------------------------- types

export type Concl = {
  id: string;
  observer: string;
  observed: string;
  session: string;
  mission: string;
  created_at: string;
  content: string;
  /** T19a2: this entry replaces the named (older, lead) dataset entry */
  supersedes?: string;
};
export type Question = {
  id: string;
  job: string;
  text: string;
  as_of: string;
  pairs: [string, string][];
  expect: string[];
  must_not: string[];
  known: string[];
};
export type Shown = { id: string; content: string };
export type StrategyResult = { shown: Shown[]; ms: number; /** K8: the fused top-10 dataset ids, for the ADR-0028 metric. */ top10Ids?: string[] };
/** The one interface later strategies (ADR-0014's digest) plug into. */
export type Strategy = {
  name: string;
  run(q: Question): Promise<StrategyResult>;
};

export const K = 5;

export function loadDataset(dir = join(import.meta.dir, "..", "tests", "bench", "dataset")): {
  conclusions: Concl[];
  questions: Question[];
} {
  const conclusions = JSON.parse(readFileSync(join(dir, "conclusions.json"), "utf8")) as Concl[];
  const questions = JSON.parse(readFileSync(join(dir, "questions.json"), "utf8")) as Question[];
  return { conclusions, questions };
}

// ---------------------------------------------------------------- scoring

export type QuestionScore = {
  answerable: boolean;
  precision: number; // expected OR not-forbidden, over shown (shown=0 -> 0)
  wrongShown: number; // must_not ids actually shown
  novelty: number; // shown not in known, over shown (known empty -> 1 when shown>0)
  chars: number;
  ms: number;
  shown: number;
};

export function scoreQuestion(q: Question, shown: Shown[], ms: number): QuestionScore {
  const ids = shown.map((s) => s.id);
  const exp = new Set(q.expect);
  const must = new Set(q.must_not);
  const known = new Set(q.known);
  const ok = ids.filter((i) => exp.has(i) || !must.has(i)).length;
  return {
    answerable: ids.some((i) => exp.has(i)),
    precision: ids.length === 0 ? 0 : ok / ids.length,
    wrongShown: ids.filter((i) => must.has(i)).length,
    novelty: ids.length === 0 ? 0 : ids.filter((i) => !known.has(i)).length / ids.length,
    chars: shown.reduce((a, s) => a + s.content.length, 0),
    ms,
    shown: ids.length,
  };
}

const mean = (xs: number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
const pct = (xs: number[], p: number): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};

export type Cell = {
  strategy: string;
  job: string;
  questions: number;
  answerAtK: number;
  precision: number;
  wrongShown: number;
  novelty: number;
  charsPerQ: number;
  p50ms: number;
  p95ms: number;
};

export function aggregate(rows: { s: QuestionScore; strategy: string; job: string }[]): Cell[] {
  const by = new Map<string, { s: QuestionScore[]; strategy: string; job: string }>();
  for (const r of rows) {
    const key = `${r.strategy} ${r.job}`;
    const g = by.get(key) ?? { s: [], strategy: r.strategy, job: r.job };
    g.s.push(r.s);
    by.set(key, g);
  }
  return [...by.values()].map((g) => {
    const ms = g.s.map((s) => s.ms);
    return {
      strategy: g.strategy,
      job: g.job,
      questions: g.s.length,
      answerAtK: mean(g.s.map((s) => (s.answerable ? 1 : 0))),
      precision: mean(g.s.map((s) => s.precision)),
      wrongShown: g.s.reduce((a, s) => a + s.wrongShown, 0),
      novelty: mean(g.s.map((s) => s.novelty)),
      charsPerQ: mean(g.s.map((s) => s.chars)),
      p50ms: pct(ms, 0.5),
      p95ms: pct(ms, 0.95),
    };
  });
}

export function formatReport(cells: Cell[]): string {
  const w = { strategy: 15, job: 11 };
  const lines = [
    `  ${"strategy".padEnd(w.strategy)}${"job".padEnd(w.job)} n   answer@k  precision  wrong  novelty   chars  p50ms  p95ms`,
  ];
  for (const c of cells) {
    lines.push(
      `  ${c.strategy.padEnd(w.strategy)}${c.job.padEnd(w.job)}${String(c.questions).padStart(2)}` +
        `   ${(c.answerAtK * 100).toFixed(0).padStart(5)}%   ${(c.precision * 100).toFixed(0).padStart(6)}%` +
        `   ${String(c.wrongShown).padStart(4)}   ${(c.novelty * 100).toFixed(0).padStart(5)}%` +
        `   ${c.charsPerQ.toFixed(0).padStart(5)}  ${c.p50ms.toFixed(0).padStart(5)}  ${c.p95ms.toFixed(0).padStart(5)}`,
    );
  }
  return lines.join("\n");
}

// ------------------------------------------------------- dataset validation

/** A "lead entry" for the ledger links: a conclusion the lead authored. */
const isLead = (c: Concl): boolean => c.observer === "lead";

/**
 * T24 (Amendment 2): ledger.toEntries dropped the legacy plain->derived-id
 * mapping for real data; the BENCHMARK still needs it (the dataset is plain
 * content with supersedes links), so the mapping lives HERE, test-helper
 * only. It must never be reached from a plugin read path.
 */
function benchEntries(
  items: { id: string; content: string; session_id?: string; created_at?: string }[],
): LedgerEntry[] {
  return items.map((c) => {
    const p = parseEntry(c.content);
    const at = typeof c.created_at === "string" ? c.created_at : "";
    const m = /^(.*)--(.*)--\d+$/.exec(typeof c.session_id === "string" ? c.session_id : "");
    const mission = m === null ? "unknown" : m[2];
    if (p.kind === "plain")
      return { id: derivedId(c.id), kind: "decision" as const, scope: "mission", mission, fact: p.fact, at };
    if (p.kind === "retire")
      return { id: c.id, kind: "retire" as const, scope: "mission", mission, fact: "", target: p.target, at };
    return {
      id: p.id,
      kind: p.kind,
      scope: p.scope,
      ...(p.supersedes !== undefined ? { supersedes: p.supersedes } : {}),
      mission,
      fact: p.fact,
      ...(p.reason !== undefined ? { reason: p.reason } : {}),
      at,
    };
  });
}

/** T19a2: the dataset ids IN FORCE as of asOf - the ledger rule is NOT
 * reimplemented here: entries are built by benchEntries (the benchmark's
 * legacy plain-content -> derived-id mapping, kept after T24), the
 * dataset's supersedes links are grafted onto those ledger ids, and
 * ledger.currentLedger does the supersession closure. Entries newer than
 * asOf do not exist yet. */
export function inForceIds(conclusions: Concl[], asOf: string): Set<string> {
  const past = conclusions.filter((c) => c.created_at <= asOf);
  const entries = benchEntries(
    past.map((c) => ({ id: c.id, content: c.content, session_id: c.session, created_at: c.created_at })),
  );
  const byLedgerId = new Map(entries.map((e) => [e.id, e]));
  for (const c of past) {
    if (c.supersedes === undefined) continue;
    const e = byLedgerId.get(derivedId(c.id));
    if (e !== undefined) e.supersedes = derivedId(c.supersedes); // validation guarantees the target
  }
  const dsByLedgerId = new Map(past.map((c) => [derivedId(c.id), c.id]));
  return new Set(currentLedger(entries).map((e) => dsByLedgerId.get(e.id) as string));
}

/** The invariants the dataset must hold before any server call; pure. */
export function validateDataset(conclusions: Concl[], questions: Question[]): string[] {
  const problems: string[] = [];
  const byId = new Map(conclusions.map((c) => [c.id, c]));
  const contents = new Set<string>();
  for (const c of conclusions) {
    if (contents.has(c.content)) problems.push(`duplicate content ${c.id}`);
    contents.add(c.content);
    // T19a2 ledger links
    if (c.supersedes !== undefined) {
      const t = byId.get(c.supersedes);
      if (t === undefined) problems.push(`${c.id} supersedes unknown ${c.supersedes}`);
      else {
        if (!isLead(c) || !isLead(t)) problems.push(`${c.id} supersedes ${t.id}: links must be lead entries`);
        if (t.created_at >= c.created_at) problems.push(`${c.id} supersedes ${t.id} but is not newer`);
      }
    }
  }
  for (const q of questions) {
    if (q.expect.length === 0) problems.push(`${q.id} no expected id`);
    for (const e of [...q.expect, ...q.must_not, ...q.known]) {
      if (!byId.has(e)) problems.push(`${q.id} unknown id ${e}`);
    }
    for (const e of q.expect) {
      const c = byId.get(e);
      if (!c) continue;
      if (!q.pairs.some(([o, ob]) => c.observer === o && c.observed === ob)) {
        problems.push(`${q.id}: ${e} not covered by pairs`);
      }
      if (c.created_at > q.as_of) problems.push(`${q.id}: ${e} newer than as_of`);
    }
  }
  return problems;
}

// ------------------------------------------------------------ real run only

/** dataset id -> shown-content lookup for the score. Strategies score on
 * DATASET ids so supersession and known-lists stay exact. */
async function buildIdMap(client: HonchoClient, conclusions: Concl[]): Promise<Map<string, string>> {
  // content -> dataset id (exact-content map, per brief)
  const contentToDataset = new Map(conclusions.map((c) => [c.content, c.id]));
  const pairs = new Map<string, [string, string]>();
  for (const c of conclusions) pairs.set(`${c.observer}|${c.observed}`, [c.observer, c.observed]);
  const map = new Map<string, string>(); // server id -> dataset id
  for (const [observer, observed] of pairs.values()) {
    const r = await client.listConclusions({
      filters: { observer_id: observer, observed_id: observed },
      size: 100,
      reverse: true,
    });
    if (!r.ok) throw new Error(`list for map failed: ${r.error}`);
    for (const it of r.data.items) {
      const ds = contentToDataset.get(it.content);
      if (ds !== undefined) map.set(it.id, ds);
    }
  }
  return map;
}

/** K8: the keyword-index context the semantic+keyword strategy needs - a
 * temp stateDir holding the index syncStep built over the seeded scratch
 * workspace, plus the server coordinates to hand searchSnapshot. */
export type KwCtx = { stateDir: string; apiKey: string; url: string; workspace: string };

function makeStrategies(
  client: HonchoClient,
  serverToDataset: Map<string, string>,
  byDatasetId: Map<string, Concl>,
  kw?: KwCtx,
): Strategy[] {
  const datasetOf = (items: { id: string; content: string }[]): Shown[] => {
    const out: Shown[] = [];
    const seen = new Set<string>();
    for (const it of items) {
      const ds = serverToDataset.get(it.id);
      if (ds === undefined || seen.has(ds)) continue; // foreign or dup: not scoreable
      seen.add(ds);
      out.push({ id: ds, content: it.content });
    }
    return out;
  };
  const notFuture = (items: Shown[], asOf: string): Shown[] =>
    items.filter((s) => (byDatasetId.get(s.id)?.created_at ?? "9999") <= asOf);

  const all = Array.from(byDatasetId.values());
  const ledgerCache = new Map<string, Set<string>>(); // as_of -> in-force ids
  const inForceAt = (asOf: string): Set<string> => {
    let s = ledgerCache.get(asOf);
    if (s === undefined) {
      s = inForceIds(all, asOf);
      ledgerCache.set(asOf, s);
    }
    return s;
  };

  const semanticCache = new Map<string, Promise<Shown[]>>();
  const semanticMerged = (q: Question): Promise<Shown[]> => {
    const key = q.id;
    let p = semanticCache.get(key);
    if (p === undefined) {
      p = (async () => {
        const merged: { id: string; content: string }[] = [];
        for (const [observer, observed] of q.pairs) {
          const r = await client.queryConclusions({
            query: q.text,
            top_k: 10,
            distance: 0.45,
            filters: { observer, observed },
          });
          if (!r.ok) throw new Error(`query failed for ${q.id}: ${r.error}`);
          merged.push(...r.data);
        }
        return datasetOf(merged);
      })();
      semanticCache.set(key, p);
    }
    return p;
  };

  const strategies: Strategy[] = [
    {
      name: "newest",
      async run(q) {
        const t = performance.now();
        const r = await client.listConclusions({ size: 50, reverse: true });
        const ms = performance.now() - t;
        if (!r.ok) throw new Error(`list failed for ${q.id}: ${r.error}`);
        return { shown: notFuture(datasetOf(r.data.items), q.as_of).slice(0, K), ms };
      },
    },
    {
      name: "semantic",
      async run(q) {
        const t = performance.now();
        const merged = await semanticMerged(q);
        const ms = performance.now() - t;
        return { shown: notFuture(merged, q.as_of).slice(0, K), ms };
      },
    },
    {
      name: "semantic-novel",
      async run(q) {
        const t = performance.now();
        const merged = await semanticMerged(q);
        const ms = performance.now() - t;
        const known = new Set(q.known);
        return { shown: notFuture(merged.filter((s) => !known.has(s.id)), q.as_of).slice(0, K), ms };
      },
    },
    {
      // T19a2 (ADR-0014 decision 2): semantic minus everything NOT in force
      // as of q.as_of. Applied to ALL questions, not filtered by job: the
      // report must show both effects - decision wrong-shown should fall,
      // history answer@k may fall, which is why search keeps superseded.
      name: "semantic-ledger",
      async run(q) {
        const t = performance.now();
        const merged = await semanticMerged(q);
        const ms = performance.now() - t;
        const inForce = inForceAt(q.as_of);
        return {
          shown: notFuture(merged.filter((s) => inForce.has(s.id)), q.as_of).slice(0, K),
          ms,
        };
      },
    },
  ];

  if (kw !== undefined) {
    const kwCfg = (peer: string): Config => ({
      enabled: true,
      url: kw.url,
      workspace: kw.workspace,
      peer,
      observeOthers: true,
      ownerPeer: "owner",
      profileWorkspace: null,
      recordAutomation: false,
      apiKey: kw.apiKey,
      stateDir: kw.stateDir,
      timeoutMs: 30_000,
      keyword: true,
    });
    strategies.push({
      // K8 (ADR-0028 amendment 1 D): the REAL fusion path - searchSnapshot
      // with fuse=true over the question's pairs, against the keyword index
      // syncStep built over the seeded workspace. Scored with the existing
      // scoring (answer@k over the fused top K); the fused top-10 feeds the
      // ADR-0028 metric computed in main.
      name: "semantic+keyword",
      async run(q) {
        const t = performance.now();
        const merged: { id: string; content: string }[] = [];
        const seen = new Set<string>();
        for (const [observer, observed] of q.pairs) {
          const about = observer === observed ? undefined : observed;
          const snap = await searchSnapshot(client, kwCfg(observer), q.text, about, 20_000, false, true);
          for (const m of snap.memories) {
            const id = String(m.id);
            if (seen.has(id)) continue;
            seen.add(id);
            merged.push({ id, content: String(m.content ?? "") });
          }
        }
        const ms = performance.now() - t;
        const ordered = notFuture(datasetOf(merged), q.as_of);
        return { shown: ordered.slice(0, K), ms, top10Ids: ordered.slice(0, 10).map((s) => s.id) };
      },
    });
  }
  return strategies;
}

async function seed(
  client: HonchoClient,
  conclusions: Concl[],
  messagesPath: string,
): Promise<{ creates: number }> {
  const msgs = JSON.parse(readFileSync(messagesPath, "utf8")) as {
    id: string;
    sender: string;
    session: string;
    mission: string;
    created_at: string;
    text: string;
  }[];
  const peers: Record<string, object> = { lead: {}, builder: {}, checker: {}, owner: {} };
  const sessions = new Set<string>([
    ...msgs.map((m) => m.session),
    ...conclusions.map((c) => c.session),
  ]);
  for (const s of sessions) {
    const r = await client.createSession(s, { peers });
    if (!r.ok) throw new Error(`createSession ${s}: ${r.error}`);
  }
  const bySession = new Map<string, typeof msgs>();
  for (const m of msgs) bySession.set(m.session, [...(bySession.get(m.session) ?? []), m]);
  for (const [s, list] of bySession) {
    const r = await client.addMessages(
      s,
      list.map((m) => ({
        peer_id: m.sender,
        content: m.text,
        created_at: m.created_at,
        metadata: { mission: m.mission, bench: "t18c" },
        configuration: { reasoning: { enabled: false } },
      })),
    );
    if (!r.ok) throw new Error(`addMessages ${s}: ${r.error}`);
  }
  let creates = 0;
  for (let i = 0; i < conclusions.length; i += 10) {
    const batch = conclusions.slice(i, i + 10);
    const rs = await Promise.all(
      batch.map((c) =>
        client.createConclusion({
          content: c.content,
          observer_id: c.observer,
          observed_id: c.observed,
          session_id: c.session,
        }),
      ),
    );
    for (const r of rs) {
      if (!r.ok) throw new Error(`createConclusion: ${r.error}`);
      creates++;
    }
  }
  return { creates };
}

async function main(): Promise<void> {
  const { conclusions, questions } = loadDataset();
  const problems = validateDataset(conclusions, questions);
  if (problems.length > 0) {
    console.error("dataset invalid:\n  " + problems.slice(0, 10).join("\n  "));
    process.exit(1);
  }
  const rig = await scratchWorkspace();
  console.log(`seeding scratch workspace ${rig.name} ...`);
  const t0 = Date.now();
  let stateDir: string | undefined; // K8: the temp keyword-index stateDir, removed in finally
  try {
    const { creates } = await seed(rig.client, conclusions, join(import.meta.dir, "..", "tests", "bench", "dataset", "messages.json"));
    console.log(`seeded ${creates} conclusions, ~120 messages in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

    const serverToDataset = await buildIdMap(rig.client, conclusions);
    if (serverToDataset.size < conclusions.length) {
      throw new Error(
        `id map incomplete: ${serverToDataset.size}/${conclusions.length} - a conclusion did not come back from the list`,
      );
    }
    const byDatasetId = new Map(conclusions.map((c) => [c.id, c]));

    // embeddings settle server-side; wait until a probe query answers (the
    // recall-query.test.ts pattern, with a longer window for 150 items).
    const probe = questions[0];
    const deadline = Date.now() + 120_000;
    for (;;) {
      const r = await rig.client.queryConclusions({
        query: probe.text,
        top_k: 5,
        distance: 0.45,
        filters: { observer: probe.pairs[0][0], observed: probe.pairs[0][1] },
      });
      if (r.ok && r.data.length > 0) break;
      if (Date.now() > deadline) throw new Error("embeddings did not settle within 120 s");
      await Bun.sleep(2000);
    }

    // K8: build the keyword index over the seeded workspace with the REAL
    // syncStep - one config per dataset observer, each looped until the
    // stream is done - into a temp stateDir the strategies then read.
    let kwCtx: KwCtx | undefined;
    try {
      const url = (process.env.HONCHO_URL ?? process.env.HONCHO_TEST_URL ?? HONCHO_URL_DEFAULT).replace(/\/+$/, "");
      const apiKey = process.env.HONCHO_API_KEY ?? "local";
      const sd = mkdtempSync(join(tmpdir(), "bench-kw-"));
      stateDir = sd;
      kwCtx = { stateDir: sd, apiKey, url, workspace: rig.name };
      const observers = [...new Set(conclusions.map((c) => c.observer))];
      for (const ob of observers) {
        const cfg: Config = {
          enabled: true,
          url,
          workspace: rig.name,
          peer: ob,
          observeOthers: true,
          ownerPeer: "owner",
          profileWorkspace: null,
          recordAutomation: false,
          apiKey,
          stateDir: sd,
          timeoutMs: 30_000,
          keyword: true,
        };
        for (let i = 0; i < 40; i++) {
          const r = await syncStep(rig.client, cfg, { maxPages: 10, wallMs: 10_000 });
          if (r.skipped === "error") throw new Error(`syncStep error for observer ${ob}`);
          if (r.done) break;
          await Bun.sleep(200);
        }
      }
      console.log(`keyword index synced over ${observers.length} observer streams into ${stateDir}`);
    } catch (e) {
      console.error(`keyword sync failed: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }

    const strategies = makeStrategies(rig.client, serverToDataset, byDatasetId, kwCtx);
    const rows: { s: QuestionScore; strategy: string; job: string }[] = [];
    const kwTop10 = new Map<string, string[]>(); // question id -> fused top-10 dataset ids
    for (const st of strategies) {
      for (const q of questions) {
        const { shown, ms, top10Ids } = await st.run(q);
        rows.push({ s: scoreQuestion(q, shown, ms), strategy: st.name, job: q.job });
        if (top10Ids !== undefined) kwTop10.set(q.id, top10Ids);
      }
      console.log(`strategy ${st.name}: done (${questions.length} questions)`);
    }
    // K8 ADR-0028 metric: questions with every expected record inside the
    // fused top 10, and the count of outdated (must_not) records shown there.
    let kwAll = 0;
    let kwOutdated = 0;
    if (kwCtx !== undefined) {
      for (const q of questions) {
        const top10 = new Set(kwTop10.get(q.id) ?? []);
        if (q.expect.every((e) => top10.has(e))) kwAll++;
        // ADR-0028 metric: outdated (must_not) records shown in the top 10 - a
        // count, lower is better (prototype 17, Honcho alone 15).
        kwOutdated += q.must_not.filter((m) => top10.has(m)).length;
      }
      console.log(
        `semantic+keyword ADR-0028 top-10: ${kwAll}/${questions.length} all-expected in top 10; outdated (must_not) records in top 10: ${kwOutdated}`,
      );
    }
    const cells = aggregate(rows);
    // overall rows per strategy
    for (const st of strategies) {
      const own = rows.filter((r) => r.strategy === st.name).map((r) => ({ s: r.s, strategy: st.name, job: "OVERALL" }));
      cells.push(...aggregate(own));
    }
    console.log(formatReport(cells));
    const outPath = join(import.meta.dir, "..", "bench-report.json");
    writeFileSync(
      outPath,
      JSON.stringify(
        {
          ranAt: new Date().toISOString(),
          k: K,
          workspace: rig.name,
          cells,
          ...(kwCtx !== undefined
            ? { kwAdr: { allExpectedInTop10: kwAll, outdatedInTop10: kwOutdated, total: questions.length } }
            : {}),
        },
        null,
        1,
      ) + "\n",
    );
    console.log(`wrote ${outPath}`);

    // sanity check (ADR-0013): semantic must beat newest on decision+history
    const g = (strat: string, job: string): number =>
      cells.find((c) => c.strategy === strat && c.job === job)?.answerAtK ?? 0;
    for (const job of ["decision", "history"]) {
      if (!(g("semantic", job) > g("newest", job))) {
        console.error(`SANITY: semantic does NOT beat newest on ${job} (${g("semantic", job)} vs ${g("newest", job)}) - suspect the benchmark first (ADR-0013).`);
      }
    }
  } finally {
    if (stateDir !== undefined) rmSync(stateDir, { recursive: true, force: true });
    console.log("cleaning up scratch workspace...");
    const how = await cleanupScratch([rig.name]);
    console.log(`scratch ${rig.name}: ${how}`);
  }
}

if (import.meta.main) {
  // cleanupScratch may poll for minutes; no bun test timeout applies here.
  void main().catch((e) => {
    console.error(`bench failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
