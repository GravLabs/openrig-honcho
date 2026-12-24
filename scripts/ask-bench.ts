// A4 (v0.6.9, ADR-0029 Expected table): bench the REAL plugin ask against the
// 2026-12-24 ask bench. Variants: A honcho chat (workspace chat, low, as_of) |
// B search today | C search+keyword | D grounded answer over C | E the REAL
// plugin ask (callAsk through the MCP handler) judged as context with the
// same W1 judge. Scratch workspace only (deleted at the end). Model: local
// engine, one call at a time. Key from env (STALE_KEY), never printed.
// Run: set -a; . ~/.config/openrig-honcho/stale.env; set +a; bun run
// scripts/ask-bench.ts <out.json> [questionCount]. NOT in the gate.
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { cleanupScratch, scratchWorkspace } from "../tests/support/scratch.ts";
import { loadDataset, inForceIds, type Question } from "./bench.ts";
import { derivedId, LEDGER_PEER } from "../plugin/src/ledger.ts";
import { handleLine } from "../plugin/src/mcp.ts";
import { syncStep } from "../plugin/src/kwsync.ts";
import type { Config } from "../plugin/src/env.ts";

const REPO = join(import.meta.dir, "..");
const OUT = process.argv[2];
// The judge's OpenAI-compatible endpoint comes from the environment (R50 N-R50-3):
// ASK_BENCH_LLM_URL, e.g. http://<model-host>:8080/v1/chat/completions. Never hard-coded.
const LLM = process.env.ASK_BENCH_LLM_URL ?? "";
if (LLM === "") {
  console.error("set ASK_BENCH_LLM_URL to the judge model's chat-completions URL");
  process.exit(2);
}
// The judge model id comes from the environment too (ASK_BENCH_MODEL).
const MODEL = process.env.ASK_BENCH_MODEL ?? "";
if (MODEL === "") {
  console.error("set ASK_BENCH_MODEL to the judge model id");
  process.exit(2);
}
const KEY = process.env.STALE_KEY ?? "";
const ONLY = process.argv[3] ? Number(process.argv[3]) : 45;
// A4b: which variants run (default all); E and C are the fair pair
const VARIANTS = (process.argv[4] ?? "ABCDE").split("");

async function llm(prompt: string, max = 600, json = false): Promise<string> {
  for (let a = 0; a < 5; a++) {
    try {
      const r = await fetch(LLM, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
        signal: AbortSignal.timeout(180000),
        body: JSON.stringify({
          model: MODEL,
          messages: [{ role: "user", content: prompt }],
          max_tokens: max,
          temperature: 0,
          chat_template_kwargs: { enable_thinking: false },
          ...(json ? { response_format: { type: "json_object" } } : {}),
        }),
      });
      if (r.ok) return (await r.json()).choices[0].message.content as string;
    } catch {}
    await Bun.sleep(5000 * (a + 1));
  }
  throw new Error("llm failed");
}

const JUDGE = (q: Question, ctx: string, exp: string[], bad: string[]) =>
  `You grade a memory system's answer context. Question (asked as of ${q.as_of}): ${q.text}\n\nCONTEXT returned by the memory system:\n<<<\n${ctx.slice(0, 7000) || "(nothing returned)"}\n>>>\n\nEXPECTED facts (each should be stated or clearly implied by the context):\n${exp.map((t, k) => `${k + 1}. ${t}`).join("\n") || "(none)"}\n\nOUTDATED facts (must NOT be presented as currently true; mentioning them as past/replaced is fine):\n${bad.map((t, k) => `${k + 1}. ${t}`).join("\n") || "(none)"}\n\nAnswer JSON only: {"expected": [true|false for each expected fact, in order], "outdated_as_current": [true|false for each outdated fact, in order]}`;

async function judge(q: Question, ctx: string, byId: Map<string, string>) {
  const exp = q.expect.map((i) => byId.get(i)!);
  const bad = q.must_not.map((i) => byId.get(i)!);
  for (let a = 0; a < 3; a++) {
    try {
      const j = JSON.parse(await llm(JUDGE(q, ctx, exp, bad), 200, true));
      const e = (j.expected ?? []).slice(0, exp.length).map(Boolean);
      const b = (j.outdated_as_current ?? []).slice(0, bad.length).map(Boolean);
      if (e.length === exp.length && b.length === bad.length)
        return { all: e.every((x: boolean) => x), outdated: b.filter((x: boolean) => x).length };
    } catch {}
  }
  return { all: false, outdated: 0, failed: true };
}

const STOP = new Set(
  "a an the is are was were be been of to in on for and or not no do does did what which who whom when where why how still any it its this that with from by at as we our you your i me my has have had".split(" "),
);
const ftsQ = (t: string) =>
  t
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map((w) => `"${w}"`)
    .join(" OR ");

const { conclusions, questions } = loadDataset();
const byId = new Map(conclusions.map((c) => [c.id, c.content]));
const meta = new Map(conclusions.map((c) => [c.id, c]));
const db = new Database(":memory:");
db.run(
  "CREATE VIRTUAL TABLE c USING fts5(id UNINDEXED, observer UNINDEXED, observed UNINDEXED, created_at UNINDEXED, content, tokenize='porter unicode61')",
);
const ins = db.prepare("INSERT INTO c VALUES (?,?,?,?,?)");
for (const x of conclusions) ins.run(x.id, x.observer, x.observed, x.created_at, x.content);

const rig = await scratchWorkspace();
console.log("scratch", rig.name);
const stateDir = mkdtempSync(join(tmpdir(), "ask-bench-"));
const rows: Record<string, unknown>[] = [];
const p50 = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length * 0.5)] ?? 0;
};
const p95 = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(0.95 * s.length))] ?? 0;
};
try {
  const msgs = JSON.parse(readFileSync(join(REPO, "tests/bench/dataset/messages.json"), "utf8")) as {
    id: string;
    sender: string;
    session: string;
    mission: string;
    created_at: string;
    text: string;
  }[];
  const peers: Record<string, object> = { lead: {}, builder: {}, checker: {}, owner: {}, [LEDGER_PEER]: {} };
  for (const s of new Set([...msgs.map((m) => m.session), ...conclusions.map((c) => c.session)])) {
    const r = await rig.client.createSession(s, { peers });
    if (!r.ok) throw new Error("createSession");
  }
  const bySession = new Map<string, typeof msgs>();
  for (const m of msgs) bySession.set(m.session, [...(bySession.get(m.session) ?? []), m]);
  for (const [s, list] of bySession) {
    const r = await rig.client.addMessages(
      s,
      list.map((m) => ({
        peer_id: m.sender,
        content: m.text,
        created_at: m.created_at,
        metadata: { mission: m.mission, bench: "ask" },
        configuration: { reasoning: { enabled: false } },
      })),
    );
    if (!r.ok) throw new Error("addMessages");
  }
  for (let i = 0; i < conclusions.length; i += 10) {
    const rs = await Promise.all(
      conclusions.slice(i, i + 10).map((c) =>
        rig.client.createConclusion({
          content: c.content,
          observer_id: c.observer,
          observed_id: c.observed,
          session_id: c.session,
        }),
      ),
    );
    for (const r of rs) if (!r.ok) throw new Error("createConclusion");
  }
  // A4b: seed the dataset's DECISIONS as ledger entries on the ledger pair
  // (leader = the dataset's lead peer), with the supersedes header, so the
  // plugin's own ledger code marks ended entries for variant E. A-D read the
  // plain conclusions and never see the ledger pair, so they are unchanged.
  const isDecision = (c: (typeof conclusions)[number]): boolean =>
    c.supersedes !== undefined ||
    conclusions.some((o) => o.supersedes === c.id) ||
    c.content.startsWith("Decision:");
  let ledgerSeeded = 0;
  for (const c of conclusions.filter(isDecision)) {
    const head = `[decision ${derivedId(c.id)} · scope mission${
      c.supersedes !== undefined ? ` · supersedes ${derivedId(c.supersedes)}` : ""
    }]`;
    const r = await rig.client.createConclusion({
      content: `${head} ${c.content}`,
      observer_id: "lead",
      observed_id: LEDGER_PEER,
      session_id: c.session,
    });
    if (!r.ok) throw new Error("createConclusion ledger");
    ledgerSeeded++;
  }
  console.log("ledger entries seeded:", ledgerSeeded);
  const c2id = new Map(conclusions.map((c) => [c.content, c.id]));
  const srv = new Map<string, string>();
  for (const key of new Set(conclusions.map((c) => `${c.observer}|${c.observed}`))) {
    const [o, s] = key.split("|");
    const r = await rig.client.listConclusions({ filters: { observer_id: o, observed_id: s }, size: 100, reverse: true });
    if (!r.ok) throw new Error("list");
    for (const it of r.data.items) {
      const d = c2id.get(it.content);
      if (d) srv.set(it.id, d);
    }
  }
  for (const dl = Date.now() + 120000; ;) {
    const q = questions[0];
    const r = await rig.client.queryConclusions({
      query: q.text,
      top_k: 5,
      distance: 0.45,
      filters: { observer: q.pairs[0][0], observed: q.pairs[0][1] },
    });
    if (r.ok && r.data.length > 0) break;
    if (Date.now() > dl) throw new Error("embeddings");
    await Bun.sleep(2000);
  }
  const base = (process.env.HONCHO_URL ?? process.env.HONCHO_TEST_URL ?? "").replace(/\/+$/, "");
  const h = { Authorization: "Bearer " + (process.env.HONCHO_API_KEY ?? "local"), "Content-Type": "application/json" };
  const askCfg = (peer: string, about: string | undefined): Config => ({
    enabled: true,
    url: base,
    workspace: rig.name,
    peer,
    observeOthers: true,
    ownerPeer: "owner",
    profileWorkspace: null,
    recordAutomation: false,
    apiKey: process.env.HONCHO_API_KEY ?? "local",
    stateDir,
    timeoutMs: 20_000,
    sessionName: `${peer}@${rig.name}`,
    keyword: true,
    leaderPeer: "lead", // A4b: the ledger pair rides the search and the brief
  });
  // E: the REAL plugin ask through the MCP handler, one call per pair (the
  // same pair mapping the K8 bench strategy uses), briefs concatenated.
  const askBrief = async (q: Question): Promise<{ text: string; ms: number }> => {
    const t = Date.now();
    const parts: string[] = [];
    for (const [observer, observed] of q.pairs) {
      const about = observer === observed ? undefined : observed;
      const line = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "ask", arguments: { question: q.text, ...(about !== undefined ? { about } : {}) } },
      });
      const frame = JSON.parse((await handleLine(line, { config: askCfg(observer, about), client: rig.client })) as string) as {
        result?: { content?: { text?: string }[] };
      };
      parts.push(frame.result?.content?.[0]?.text ?? "");
    }
    return { text: parts.join("\n\n"), ms: Date.now() - t };
  };
  // A4c: settle the embeddings for THIS question's pair before querying it -
  // a pair queried before its conclusions are embedded returns empty and
  // would be scored as a miss that is not the plugin's.
  // A4c: settle on the QUESTION'S OWN pair and its OWN expected record -
  // a non-empty probe exits before the expected conclusion is embedded, and
  // an unsettled pair scores as a miss that is not the plugin's. C queries
  // the same settled state, so both variants see the same server.
  const settle = async (q: Question): Promise<void> => {
    const want = new Set(q.expect);
    for (const dl = Date.now() + 45_000; ;) {
      const [o, sb] = q.pairs[0];
      const r = await rig.client.queryConclusions({ query: q.text, top_k: 5, distance: 0.45, filters: { observer: o, observed: sb } });
      if (r.ok && r.data.some((it) => want.has(c2id.get(it.content) ?? ""))) return;
      if (Date.now() > dl) return;
      await Bun.sleep(2000);
    }
  };
  // A4c: majority-of-3 judging for E and C; single-run numbers kept beside
  const judgeMajority = async (q: Question, ctx: string): Promise<{ all: boolean; outdated: number; single: boolean }> => {
    const runs: { all: boolean; outdated: number }[] = [];
    for (let i = 0; i < 3; i++) runs.push(await judge(q, ctx, byId));
    return {
      all: runs.filter((r) => r.all).length >= 2,
      outdated: runs.map((r) => r.outdated).sort((a, b) => a - b)[1],
      single: runs[0].all,
    };
  };
  // A4d: fill E's keyword index with the REAL syncStep before the questions -
  // one config per observer stream E reads (every pair observer plus the
  // ledger peer, whose rows ride the search via leaderPeer), each looped
  // until done, as the K8 bench strategy in scripts/bench.ts does. Without
  // this E ran on semantic search alone.
  let kwSynced = 0;
  {
    const observers = [...new Set([...questions.flatMap((q) => q.pairs.map(([o]) => o)), "lead"])];
    for (const ob of observers) {
      const cfg = askCfg(ob, undefined);
      for (let i = 0; i < 40; i++) {
        const r = await syncStep(rig.client, cfg, { maxPages: 10, wallMs: 10_000 });
        if (r.skipped === "error") throw new Error(`syncStep error for observer ${ob}`);
        kwSynced += r.added;
        if (r.done) break;
        await Bun.sleep(200);
      }
    }
    console.log(`keyword index synced over ${observers.length} observer streams, ${kwSynced} rows added`);
  }
  for (const q of questions.slice(0, ONLY)) {
    await settle(q);
    const inForce = inForceIds(conclusions as never, q.as_of);
    const line = (id: string) =>
      `[${id}] (${meta.get(id)!.created_at.slice(0, 10)}${inForce.has(id) ? "" : ", ENDED - replaced or retired"}) ${byId.get(id)}`;
    // B: search today (semantic top 5 per pair, <= as_of)
    const sem: string[] = [];
    for (const [o, s] of q.pairs) {
      const r = await rig.client.queryConclusions({ query: q.text, top_k: 5, distance: 0.45, filters: { observer: o, observed: s } });
      if (r.ok) for (const it of r.data) {
        const d = srv.get(it.id);
        if (d && !sem.includes(d) && meta.get(d)!.created_at <= q.as_of) sem.push(d);
      }
    }
    // C: + keyword, RRF k=60, top 10
    const fts: string[] = [];
    const m = ftsQ(q.text);
    if (m)
      for (const [o, s] of q.pairs)
        fts.push(
          ...(db.query("SELECT id FROM c WHERE c MATCH ? AND observer=? AND observed=? AND created_at<=? ORDER BY bm25(c) LIMIT 20").all(m, o, s, q.as_of) as { id: string }[]).map((r) => r.id),
        );
    const sc = new Map<string, number>();
    sem.forEach((id, i) => sc.set(id, (sc.get(id) ?? 0) + 1 / (61 + i)));
    fts.forEach((id, i) => sc.set(id, (sc.get(id) ?? 0) + 1 / (61 + i)));
    const fused = [...sc.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]).slice(0, 10);
    const ctxB = sem.map(line).join("\n");
    const ctxC = fused.map(line).join("\n");
    // A: honcho ask (workspace chat, low, as_of)
    let ansA = "";
    const want = (v: string): boolean => VARIANTS.includes(v);
    let msA = 0;
    if (want("A")) {
      const t = Date.now();
      try {
        const r = await fetch(`${base}/workspaces/${rig.name}/chat`, {
          method: "POST",
          headers: h,
          signal: AbortSignal.timeout(90000),
          body: JSON.stringify({ query: q.text, reasoning_level: "low", as_of: q.as_of }),
        });
        const j = (await r.json()) as { content?: string };
        ansA = r.ok ? String(j.content ?? "") : `(error ${r.status})`;
      } catch {
        ansA = "(timeout)";
      }
      msA = Date.now() - t;
    }
    // D: grounded answer over C
    let ansD = "";
    let msD = 0;
    if (want("D")) {
      const t = Date.now();
      ansD = await llm(
        `You answer a teammate's question from the team's memory records ONLY. Today is ${q.as_of}.\nQuestion: ${q.text}\n\nRecords (id, date, and ENDED if a later decision replaced or retired it):\n${ctxC || "(none)"}\n\nRules: use only these records; cite the ids you rely on in brackets; a record marked ENDED is history, never the current state - say what replaced it if a record shows that; if the records do not answer, say "not in memory". Answer in at most 4 sentences.`,
        400,
      );
      msD = Date.now() - t;
    }
    // E: the real plugin ask, judged as context
    const e = want("E") ? await askBrief(q) : { text: "", ms: 0 };
    const jA = want("A") ? await judge(q, ansA, byId) : { all: true, outdated: 0 };
    const jB = await judge(q, ctxB, byId);
    const jC = want("C") ? await judgeMajority(q, ctxC) : { all: true, outdated: 0, single: true };
    const jD = want("D") ? await judge(q, ansD, byId) : { all: true, outdated: 0 };
    const jE = want("E") ? await judgeMajority(q, e.text) : { all: true, outdated: 0, single: true };
    const cites = [...ansD.matchAll(/\[([a-z]-\d{3})\]/g)].map((x) => x[1]);
    const badCite = cites.filter((c) => !fused.includes(c)).length;
    rows.push({ q: q.id, job: q.job, A: jA, B: jB, C: jC, D: jD, E: jE, msA, msD, msE: e.ms, cites: cites.length, badCite });
    console.log(q.id, "Csingle", jC.single ? 1 : 0, "Esingle", jE.single ? 1 : 0);
    console.log(q.id, q.job, "A", jA.all ? 1 : 0, "B", jB.all ? 1 : 0, "C", jC.all ? 1 : 0, "D", jD.all ? 1 : 0, "E", jE.all ? 1 : 0, "msA", msA, "msD", msD, "msE", e.ms);
    writeFileSync(OUT, JSON.stringify(rows, null, 1));
  }
  const msE = rows.map((r) => (r as { msE: number }).msE);
  const summary = {
    A: rows.filter((r) => (r as { A: { all: boolean } }).A.all).length,
    B: rows.filter((r) => (r as { B: { all: boolean } }).B.all).length,
    C: rows.filter((r) => (r as { C: { all: boolean } }).C.all).length,
    D: rows.filter((r) => (r as { D: { all: boolean } }).D.all).length,
    E: rows.filter((r) => (r as { E: { all: boolean } }).E.all).length,
    Esingle: rows.filter((r) => (r as { E: { single: boolean } }).E.single).length,
    Csingle: rows.filter((r) => (r as { C: { single: boolean } }).C.single).length,
    Eoutdated: rows.reduce((a, r) => a + (r as { E: { outdated: number } }).E.outdated, 0),
    p50msE: p50(msE),
    p95msE: p95(msE),
    total: rows.length,
  };
  console.log("SUMMARY", JSON.stringify(summary));
  writeFileSync(OUT, JSON.stringify({ rows, summary }, null, 1));
} finally {
  rmSync(stateDir, { recursive: true, force: true });
  console.log("cleanup:", await cleanupScratch([rig.name], { heavy: true }));
}