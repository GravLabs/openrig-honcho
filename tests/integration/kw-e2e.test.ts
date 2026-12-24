// K8 (v0.6.8, ADR-0028 amendment 1 D): the keyword index end to end with the
// REAL plugin code against the live Honcho server, in ONE scratch workspace
// only (BRIEF hard limit; tests/support/scratch.ts is the single door -
// honcho-bridge-scratch*, deleted in afterAll). Seat A seeds a conclusion and
// a message; seat B's keyword index is built by spawning the REAL
// plugin/bin/kwsync-run.ts (B's env, a temp stateDir) until synced; then:
// (a) searchSnapshot (the search tool's own fusion path) in B returns the
// conclusion for a keyword-only phrase with kw_hits >= 1; (b) the recall hook
// for A's message renders it; (c) status in B shows the keyword index with
// rows >= 1 and no problem; (d) HONCHO_KEYWORD=off in B gives none of that -
// today exactly. The keyword index is per-seat (B's own observations), so A's
// fact is recorded on B's self pair; the cross-seat shape rides the message
// through recall. No workspaceChat anywhere; the deriver stays off.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { makeTempDir } from "../support/tempdir.ts";
import type { Config } from "../../plugin/src/env.ts";
import { searchSnapshot } from "../../plugin/src/mcp.ts";
import { collectStatus } from "../../plugin/src/status.ts";
import { seatStatePath } from "../../plugin/src/missions.ts";
import {
  cleanupScratch,
  SCRATCH_DISAPPEAR_WINDOW_MS,
  scratchWorkspace,
  type Scratch,
} from "../support/scratch.ts";

const REPO = join(import.meta.dir, "..", "..");
const BASE = (process.env.HONCHO_URL ?? process.env.HONCHO_TEST_URL ?? "http://localhost:8000/v3").replace(/\/+$/, "");
const KEY = process.env.HONCHO_API_KEY ?? "local";
const SESSION = "kwe--general--1";
const A = "kweatraffic";
const B = "kwebtraffic";
const PHRASE = "zhruluk";
const FACT = "The zhruluk valve torques at 42 newton-metres after every rebuild.";

let rig: Scratch | undefined;
// module scope, NOT beforeAll: the temp-dir scan forbids makeTempDir inside
// a beforeAll block under tests/
const stateDir = makeTempDir("kw-e2e-");

beforeAll(async () => {
  rig = await scratchWorkspace();
  const client = rig.client;
  const created = await client.createSession(SESSION, { peers: { [A]: {}, [B]: {} } });
  expect(created.ok).toBe(true);
  // Seat A records the fact on B's self pair (the keyword index is per-seat:
  // B's sync indexes B's own observations), plus an unrelated filler so the
  // phrase is the only keyword-only route.
  const c = await client.createConclusion({ content: FACT, observer_id: B, observed_id: B, session_id: SESSION });
  expect(c.ok).toBe(true);
  const f = await client.createConclusion({
    content: "The coffee machine on the third floor is broken again.",
    observer_id: B,
    observed_id: B,
    session_id: SESSION,
  });
  expect(f.ok).toBe(true);
  // the recall minimum block shows >= 2 items: a second matching fact
  const c2 = await client.createConclusion({
    content: "The rebuild log records every zhruluk valve torque at 42 newton-metres.",
    observer_id: B,
    observed_id: B,
    session_id: SESSION,
  });
  expect(c2.ok).toBe(true);
  const m = await client.addMessages(SESSION, [
    {
      peer_id: A,
      content: "what torque does the zhruluk valve take after a rebuild?",
      metadata: { mission: "general", bench: "k8" },
      configuration: { reasoning: { enabled: false } },
    },
  ]);
  expect(m.ok).toBe(true);
});

afterAll(async () => {
  if (rig) await cleanupScratch([rig.name]);
}, SCRATCH_DISAPPEAR_WINDOW_MS + 300_000);

const cfgB = (kw: boolean): Config => ({
  enabled: true,
  url: BASE,
  workspace: rig?.name ?? "",
  peer: B,
  observeOthers: false,
  ownerPeer: "owner",
  profileWorkspace: null,
  recordAutomation: false,
  apiKey: KEY,
  stateDir,
  timeoutMs: 20_000,
  sessionName: `${B}@${rig?.name ?? ""}`,
  keyword: kw,
});

/** Spawn the REAL sync runner for seat B once; never throws. */
const runSync = async (): Promise<void> => {
  const proc = Bun.spawn([process.execPath, join(REPO, "plugin/bin/kwsync-run.ts")], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      HOME: stateDir,
      HONCHO_STATE_DIR: stateDir,
      HONCHO_URL: BASE,
      HONCHO_API_KEY: KEY,
      HONCHO_WORKSPACE: rig?.name ?? "",
      HONCHO_PEER: B,
      HONCHO_KEYWORD: "on",
      OPENRIG_SESSION_NAME: `${B}@${rig?.name ?? ""}`,
    },
  });
  await proc.exited;
};

/** Search in B until the keyword-only phrase comes back fused, or give up. */
const searchUntilFused = async (): Promise<Awaited<ReturnType<typeof searchSnapshot>> | undefined> => {
  for (let i = 0; i < 15; i++) {
    await runSync();
    const snap = await searchSnapshot(rig!.client, cfgB(true), "zhruluk valve torque", undefined, 20_000, false, true);
    if (snap.kwHits >= 1) return snap;
    await Bun.sleep(2000);
  }
  return undefined;
};

test(
  "search in B returns seat A's conclusion for a keyword-only phrase with kw_hits >= 1",
  async () => {
    if (!rig) throw new Error("scratch workspace not created");
    const snap = await searchUntilFused();
    expect(snap).not.toBeUndefined();
    expect(snap!.kwHits).toBeGreaterThanOrEqual(1);
    expect(snap!.memories.some((m) => String(m.content).includes(PHRASE))).toBe(true);
  },
  120_000,
);

test(
  "recall in B for A's message renders the conclusion",
  async () => {
    if (!rig) throw new Error("scratch workspace not created");
    // make sure the index is warm before the recall run
    await searchUntilFused();
    // recall is semantic-only: wait for the embeddings to settle so the
    // conclusion answers the message body at the 0.45 gate
    const deadline = Date.now() + 60_000;
    for (;;) {
      const snap = await searchSnapshot(
        rig.client,
        cfgB(true),
        "what torque does the zhruluk valve take after a rebuild?",
        undefined,
        20_000,
        false,
        false,
      );
      if (snap.memories.some((m) => String(m.content).includes(PHRASE))) break;
      if (Date.now() > deadline) break;
      await Bun.sleep(2000);
    }
    // recall drops items younger than 30 min when the seat has no
    // context_start; stamp one just after the conclusion so the fresh fact
    // counts as older memory (the server ignores created_at on create).
    const stateFile = seatStatePath(stateDir, rig.name, B);
    mkdirSync(join(stateFile, ".."), { recursive: true });
    writeFileSync(
      stateFile,
      JSON.stringify({
        mission: "general",
        n: 1,
        counters: { general: 1 },
        context_start: new Date(Date.now() + 60_000).toISOString(),
      }),
    );
    const prompt = [
      `From: ${A}@${rig.name}`,
      `To: ${B}@${rig.name}`,
      "Sent: 12-24 16:40Z",
      "---",
      "what torque does the zhruluk valve take after a rebuild?",
      "---",
      `↩ Reply: rig send ${A}@${rig.name} "..."`,
    ].join("\n");
    const proc = Bun.spawn([process.execPath, join(REPO, "plugin/bin/recall.ts")], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        HOME: stateDir,
        HONCHO_STATE_DIR: stateDir,
        HONCHO_URL: BASE,
        HONCHO_API_KEY: KEY,
        HONCHO_WORKSPACE: rig.name,
        HONCHO_PEER: B,
        HONCHO_KEYWORD: "on",
        OPENRIG_SESSION_NAME: `${B}@${rig.name}`,
      },
    });
    proc.stdin.write(JSON.stringify({ prompt, session_id: "kwe-1" }));
    proc.stdin.end();
    const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    expect(code).toBe(0);
    expect(out).toContain(PHRASE);
  },
  150_000,
);

test(
  "status in B shows the keyword index with rows >= 1 and no problem",
  async () => {
    if (!rig) throw new Error("scratch workspace not created");
    await searchUntilFused();
    const rep = await collectStatus(cfgB(true), rig.client);
    expect(rep.keyword.on).toBe(true);
    expect(rep.keyword.exists).toBe(true);
    expect(rep.keyword.readable).toBe(true);
    expect(rep.keyword.rows).toBeGreaterThanOrEqual(1);
    expect(rep.keyword.problem).toBeNull();
  },
  120_000,
);

test(
  "HONCHO_KEYWORD=off in B gives none of that - today exactly",
  async () => {
    if (!rig) throw new Error("scratch workspace not created");
    const off = cfgB(false);
    const snap = await searchSnapshot(rig.client, off, "zhruluk valve torque", undefined, 20_000, false, true);
    expect(snap.kwHits).toBe(0);
    const rep = await collectStatus(off, rig.client);
    expect(rep.keyword.on).toBe(false);
  },
  60_000,
);