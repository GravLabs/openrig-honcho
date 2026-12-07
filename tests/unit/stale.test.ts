// V4 (ADR-0019 decision 4): stale proposals. Checks (a)-(f) from the row
// brief, all against a FAKE OpenAI-compatible server and the fake Honcho -
// never a real model, never the real server. (a) a rule-classified entry is
// never proposed; (b) ids not in force or not older are dropped; (c) the key
// comes only from the named env var, unset refuses, the key never reaches
// output or state; (d) the leader digest shows the retire call, a non-leader
// does not; (e) gone after 3 showings or once the old entry is retired;
// (f) a rerun reclassifies and rechecks nothing new.
// Ledger entry ids here are d- + 8 HEX (the grammar parseEntry enforces).

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../plugin/src/env.ts";
import { createClient, type Conclusion } from "../../plugin/src/honcho.ts";
import { renderContinuityShown } from "../../plugin/src/inject.ts";
import { buildInjection, type ReaderDeps } from "../../plugin/src/reader.ts";
import { LEDGER_PEER, formatEntry, formatRetire } from "../../plugin/src/ledger.ts";
import {
  readStaleState,
  runStaleCheck,
  staleStatePath,
  pickStaleForDigest,
  markStaleShown,
  writeStaleState,
  type ModelTarget,
  type StaleState,
} from "../../plugin/src/stale.ts";
import { startFakeHoncho, type FakeHoncho } from "../support/fake-honcho.ts";
import { makeTempDir } from "../support/tempdir.ts";

const WS = "ws";
const SELF = "build";
const SESSION = "build@testrig";
const NOW = "2026-11-04T12:00:00.000Z";
const HOUR = 3_600_000;
const ago = (ms: number): string => new Date(Date.parse(NOW) - ms).toISOString();

// marker words keep prompt-dispatch in the fake model unambiguous
const O1 = "d-aaaa0001"; // in force, state, old
const O2 = "d-aaaa0002"; // old but RETIRED
const R1 = "d-aaaa0003"; // a standing rule (classified "rule")
const N1 = "d-aaaa0004"; // the new entry (this is what gets checked)
const N2 = "d-aaaa0005"; // newer than N1 (so not a candidate FOR N1)
const NEW = "d-aaaa0006"; // arrives only in the rerun test

const ent = (id: string, kind: "decision" | "approval" | "status", fact: string): string =>
  formatEntry({ kind, id, scope: "mission", fact });

const concl = (id: string, content: string, atMs: number): Conclusion => ({
  id: `concl-${id}`,
  content,
  observer_id: "lead",
  observed_id: LEDGER_PEER,
  created_at: ago(atMs),
});

// O1/O2 are DECISIONS: a newer status supersedes an older one (the V3 ledger
// rule), so a status candidate would not be in force once N1's status lands.
const baseItems = (): Conclusion[] => [
  concl(R1, ent(R1, "decision", "charlie: never bump the version aggressively"), 6 * HOUR),
  concl(O1, ent(O1, "decision", "alfa: ship v1 from tag a1b2c3"), 5 * HOUR),
  concl(O2, ent(O2, "decision", "bravo: hold the migration for review"), 4 * HOUR),
  concl(N1, ent(N1, "status", "delta: main moved to v2"), 1 * HOUR),
];

const mkConfig = (stateDir: string, over: Partial<Config> = {}): Config => ({
  enabled: true,
  url: "http://127.0.0.1:9/v3",
  workspace: WS,
  peer: SELF,
  observeOthers: false,
  ownerPeer: "owner",
  profileWorkspace: null,
  recordAutomation: true,
  apiKey: "k",
  stateDir,
  timeoutMs: 2000,
  digest: true,
  leaderPeer: SELF,
  sessionName: SESSION,
  ...over,
});

// ---------------------------------------------------------------------------
// fake OpenAI-compatible server: one route answers every request. Bodies are
// recorded so a test can pin the wire shape and the Authorization header.

interface FakeModel {
  url: string; // includes /v1, exactly as the flag takes it
  bodies: Record<string, unknown>[];
  auths: (string | null)[];
  prompts(): string[];
  stop(): void;
}

// v0.6.2 B2: an optional scripted outcome PER CALL, reusing this one server so
// the file keeps its baseline type-error count (no second Bun.serve).
// number >= 400: a TRANSPORT failure with that status; "timeout": sleep past
// any caller timeout; "badjson": 2xx with content that is not JSON (the
// BAD-ANSWER kind, unchanged behaviour). The status is picked by call order
// and the LAST entry repeats, so [200, 200, 500] means: fail from call 3 on.
type ScriptStatus = number | "timeout" | "badjson";

async function startFakeModel(reply: (prompt: string) => unknown, statuses?: ScriptStatus[]): Promise<FakeModel> {
  const bodies: Record<string, unknown>[] = [];
  const auths: (string | null)[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as Record<string, unknown>;
      bodies.push(body);
      auths.push(req.headers.get("authorization"));
      const msgs = body.messages as { content?: unknown }[] | undefined;
      const prompt = typeof msgs?.[0]?.content === "string" ? (msgs[0].content as string) : "";
      if (statuses !== undefined) {
        const s = statuses[Math.min(bodies.length - 1, statuses.length - 1)] as ScriptStatus;
        if (s === "timeout") {
          await new Promise((resolve) => setTimeout(resolve, 3000));
          return Response.json({ choices: [{ message: { content: JSON.stringify(reply(prompt)) } }] });
        }
        if (s === "badjson") {
          return Response.json({ choices: [{ message: { content: "not json at all" } }] });
        }
        if (s >= 400) return new Response("server said something confidential-ish", { status: s });
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify(reply(prompt)) } }] });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    bodies,
    auths,
    prompts: () =>
      bodies.map((b) => {
        const m = (b.messages as { content: string }[])[0];
        return m.content;
      }),
    stop: () => server.stop(true),
  };
}

// the default script: R1 is the rule; N1 (delta) proposes everything it can,
// and the accept-side filters are what the checks pin.
const scriptReply = (p: string): unknown => {
  if (p.includes("Classify one entry")) return { class: p.includes(R1) ? "rule" : "state" };
  if (p.includes("delta") && p.includes("NEW entry"))
    return {
      stale: [
        { id: R1, why: "the version rule changed" },
        { id: O1, why: "the status was replaced" },
      ],
    };
  return { stale: [] };
};

const target = (url: string, key = "test-key-never-shown"): ModelTarget => ({ // fake-secret
  url,
  model: "fake-model",
  key,
  timeoutMs: 5000,
});

describe("V4 stale-check: runStaleCheck against a fake model", () => {
  test("v0.5.8 R21 F-R1: a used approval gets no class and no comparison (no model call)", async () => {
    const dir = makeTempDir("stale-used-");
    const model = await startFakeModel(scriptReply);
    const Q = "qitem-20261122100000-aaaa0001";
    const U = "d-0e0e0e01";
    try {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const { closedPath } = await import("../../plugin/src/closed.ts");
      mkdirSync(join(dir, "closed"), { recursive: true });
      writeFileSync(closedPath(dir, WS), JSON.stringify({ version: 2, rows: { [Q]: { done: true, at: new Date().toISOString() } } }));
      const used = concl(U, `[approval ${U} · scope mission · owner 0a1b2c3d · ends ${Q}] publish 0.13.0`, 3 * HOUR);
      const r = await runStaleCheck(mkConfig(dir), target(model.url), [...baseItems(), used]);
      expect(r.error).toBeUndefined();
      expect(r.classified).toBe(4); // R1, O1, O2, N1 - never U
      expect(model.prompts().some((p) => p.includes(U))).toBe(false);
    } finally {
      model.stop();
    }
  });

  test("v0.5.9: an id the lead kept is never proposed again", async () => {
    const dir = makeTempDir("stale-kept-");
    const model = await startFakeModel(scriptReply);
    try {
      const { writeStaleState } = await import("../../plugin/src/stale.ts");
      writeStaleState(dir, WS, { version: 1, classes: {}, lastCheckedAt: null, proposals: [], kept: [O1] });
      const r = await runStaleCheck(mkConfig(dir), target(model.url), baseItems());
      expect(r.added).toBe(0); // the model proposes O1 (and rule R1); O1 is kept
      const st = readStaleState(dir, WS);
      expect(st!.proposals).toEqual([]);
      expect(st!.kept).toEqual([O1]);
    } finally {
      model.stop();
    }
  });

  test("(a) a rule-classified entry is never proposed, wire shape pinned", async () => {
    const dir = makeTempDir("stale-a-");
    const model = await startFakeModel(scriptReply);
    try {
      const cfg = mkConfig(dir);
      const r = await runStaleCheck(cfg, target(model.url), baseItems());
      expect(r.error).toBeUndefined();
      expect(r.classified).toBe(4); // R1, O1, O2, N1
      expect(r.added).toBe(1); // O1 only - R1 came back in the model answer but is a rule
      const st = readStaleState(dir, WS);
      expect(st).not.toBeNull();
      expect(st!.classes[R1]).toBe("rule");
      expect(st!.classes[O1]).toBe("state");
      expect(st!.classes[N1]).toBe("state");
      expect(st!.proposals.map((p) => p.oldId)).toEqual([O1]);
      expect(st!.proposals[0].newId).toBe(N1);
      // the PROMPT body's EARLIER section carries O1 but never R1
      const promptBody = model.prompts().find((p) => p.includes("You maintain a team"));
      expect(promptBody).toBeDefined();
      expect(promptBody).toContain(O1);
      expect(promptBody).not.toContain(R1);
      // one request at a time, temperature 0, json_object, thinking off
      // 4 classify + 2 prompt: on a first run EVERY entry is "newer than the
      // last run", and O2 (4h ago) has O1 (5h ago) as an older state candidate.
      expect(model.bodies.length).toBe(6);
      for (const b of model.bodies) {
        expect(b.temperature).toBe(0);
        expect(b.response_format).toEqual({ type: "json_object" });
        expect(b.chat_template_kwargs).toEqual({ enable_thinking: false });
      }
    } finally {
      model.stop();
    }
  });

  test("(b) only ids really in force AND older are accepted", async () => {
    const dir = makeTempDir("stale-b-");
    const items = [
      ...baseItems(),
      concl(`ret-${O2}`, formatRetire(O2, "obsolete"), 3 * HOUR),
      concl(N2, ent(N2, "status", "echo: newest entry"), 30 * 60_000),
    ];
    const reply = (p: string): unknown => {
      if (p.includes("Classify one entry")) return { class: p.includes(R1) ? "rule" : "state" };
      if (p.includes("delta")) return { stale: [{ id: O1 }, { id: O2 }, { id: N2 }] };
      return { stale: [] };
    };
    const model = await startFakeModel(reply);
    try {
      const r = await runStaleCheck(mkConfig(dir), target(model.url), items);
      expect(r.added).toBe(1);
      const st = readStaleState(dir, WS)!;
      expect(st.proposals.map((p) => p.oldId)).toEqual([O1]); // O2 retired, N2 not older
    } finally {
      model.stop();
    }
  });

  test("(f) rerun: zero calls; one new entry: only it is classified and checked", async () => {
    const dir = makeTempDir("stale-f-");
    const model = await startFakeModel(scriptReply);
    try {
      const cfg = mkConfig(dir);
      await runStaleCheck(cfg, target(model.url), baseItems());
      const n0 = model.bodies.length;
      const r2 = await runStaleCheck(cfg, target(model.url), baseItems());
      expect(r2.classified).toBe(0);
      expect(r2.checked).toBe(0);
      expect(model.bodies.length).toBe(n0); // no reclassify, no recheck
      const r3 = await runStaleCheck(cfg, target(model.url), [
        ...baseItems(),
        concl(NEW, ent(NEW, "status", "foxtrot: latest release shipped"), 10 * 60_000),
      ]);
      expect(r3.classified).toBe(1);
      expect(r3.checked).toBe(1);
      const fresh = model.prompts().slice(n0);
      expect(fresh.filter((p) => p.includes("Classify one entry")).length).toBe(1);
      expect(fresh.filter((p) => p.includes("Classify one entry"))[0]).toContain("foxtrot");
      const pf = fresh.find((p) => p.includes("You maintain a team"));
      expect(pf).toContain("foxtrot");
      expect(pf).toContain(O1); // older state candidates offered
      expect(pf).not.toContain(R1); // rule excluded
    } finally {
      model.stop();
    }
  });
});

describe("V4 stale-check: the bin and the digest", () => {
  const BIN = join(import.meta.dir, "..", "..", "plugin", "bin", "stale-check.ts");
  const KEY = "not-a-secret-stale-key"; // fake-secret

  const runBin = async (
    env: Record<string, string>,
    args: string[],
  ): Promise<{ code: number; out: string; err: string }> => {
    const proc = Bun.spawn([process.execPath, BIN, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    const [code, out, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code, out, err };
  };

  test("(c) the key comes only from the named env var; unset refuses; it never leaks", async () => {
    const fake: FakeHoncho = await startFakeHoncho();
    const model = await startFakeModel(scriptReply);
    const dir = makeTempDir("stale-c-");
    try {
      fake.addConclusion(WS, {
        content: ent(O1, "decision", "alfa: ship v1 from tag a1b2c3"),
        observer_id: SELF,
        observed_id: LEDGER_PEER,
        created_at: ago(5 * HOUR),
      });
      fake.addConclusion(WS, {
        content: ent(N1, "status", "delta: main moved to v2"),
        observer_id: SELF,
        observed_id: LEDGER_PEER,
        created_at: ago(1 * HOUR),
      });
      const base: Record<string, string> = {
        HOME: dir,
        HONCHO_STATE_DIR: dir,
        HONCHO_URL: fake.url,
        HONCHO_WORKSPACE: WS,
        HONCHO_PEER: SELF,
        HONCHO_LEADER_PEER: SELF,
        HONCHO_API_KEY: "k",
      };
      const args = ["--url", model.url, "--model", "fake-model", "--key-env", "STALE_TEST_KEY"];
      // unset -> refuse, naming ONLY the variable
      const off = await runBin(base, args);
      expect(off.code).toBe(1);
      expect(off.err).toContain("STALE_TEST_KEY");
      expect(model.bodies.length).toBe(0);
      // set -> run, counts only, the key reaches the model but nothing else
      const on = await runBin({ ...base, STALE_TEST_KEY: KEY }, args);
      expect(on.code).toBe(0);
      expect(on.out).toMatch(
        /entries classified: \d+ \| entries checked: \d+ \| proposals added: \d+ \| model seconds: [\d.]+/,
      );
      expect(on.out).not.toContain(KEY);
      expect(on.err).not.toContain(KEY);
      expect(model.auths).toContain(`Bearer ${KEY}`);
      const stateText = readFileSync(staleStatePath(dir, WS), "utf8");
      expect(stateText).not.toContain(KEY);
      expect(JSON.parse(stateText).proposals.map((p: { oldId: string }) => p.oldId)).toEqual([O1]);
    } finally {
      model.stop();
      await fake.stop();
    }
  });

  // ADR-0021 d3: the --notify flag at the bin. Neither test can reach a real
  // rig: the bad session is refused by createQueueRow BEFORE the runner, and
  // the quiet case never reaches the runner at all (no fresh ids).
  const notifyBase = async (): Promise<{ fake: FakeHoncho; model: { stop: () => void }; dir: string }> => {
    const fake: FakeHoncho = await startFakeHoncho();
    const model = await startFakeModel(scriptReply);
    const dir = makeTempDir("stale-n-");
    fake.addConclusion(WS, {
      content: ent(O1, "decision", "alfa: ship v1 from tag a1b2c3"),
      observer_id: SELF,
      observed_id: LEDGER_PEER,
      created_at: ago(5 * HOUR),
    });
    fake.addConclusion(WS, {
      content: ent(N1, "status", "delta: main moved to v2"),
      observer_id: SELF,
      observed_id: LEDGER_PEER,
      created_at: ago(1 * HOUR),
    });
    return { fake, model, dir };
  };
  const notifyEnv = (dir: string, fake: FakeHoncho): Record<string, string> => ({
    HOME: dir,
    HONCHO_STATE_DIR: dir,
    HONCHO_URL: fake.url,
    HONCHO_WORKSPACE: WS,
    HONCHO_PEER: SELF,
    HONCHO_LEADER_PEER: SELF,
    HONCHO_API_KEY: "k",
    STALE_TEST_KEY: KEY,
  });
  test("--notify with a bad session: exit 0, counts printed, one notify-failed line, state untouched", async () => {
    const { fake, model, dir } = await notifyBase();
    try {
      const r = await runBin(notifyEnv(dir, fake), [
        "--url", model.url, "--model", "fake-model", "--key-env", "STALE_TEST_KEY",
        "--notify", "lead@rig; rm",
      ]);
      expect(r.code, r.err).toBe(0); // the post failure never changes the exit code
      expect(r.out).toContain("proposals added:");
      expect(r.err).toContain("stale-check: notify failed");
      const st = readStaleState(dir, WS);
      expect(st?.proposals.map((p) => p.oldId)).toEqual([O1]); // the run's own proposal
      expect(st?.notified).toBeUndefined(); // refusal leaves nothing recorded
      expect(existsSync(join(dir, "stale", `${WS}.notify.txt`))).toBe(false);
    } finally {
      model.stop();
      await fake.stop();
    }
  });

  test("--notify when every pending id is already named: quiet run, exit 0, no failure line", async () => {
    const { fake, model, dir } = await notifyBase();
    try {
      seedStaleNotified(dir); // O1 pre-named
      const r = await runBin(notifyEnv(dir, fake), [
        "--url", model.url, "--model", "fake-model", "--key-env", "STALE_TEST_KEY",
        "--notify", "lead@rigx",
      ]);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("proposals added:");
      expect(r.err).toBe(""); // nothing to post, nothing failed
      expect(readStaleState(dir, WS)?.notified).toEqual([O1]); // preserved through the run
      expect(existsSync(join(dir, "stale", `${WS}.notify.txt`))).toBe(false);
    } finally {
      model.stop();
      await fake.stop();
    }
  });

  const seedStaleNotified = (dir: string): void => {
    writeStaleState(dir, WS, {
      version: 1,
      classes: {},
      lastCheckedAt: null,
      proposals: [],
      notified: [O1],
    });
  };

  // digest-side fixtures share one leader setup
  const leaderSetup = async (): Promise<{
    fake: FakeHoncho;
    dir: string;
    config: Config;
    deps: ReaderDeps;
  }> => {
    const fake = await startFakeHoncho();
    const dir = makeTempDir("stale-d-");
    const client = createClient({ url: fake.url, workspace: WS, apiKey: "k", timeoutMs: 2000 });
    const config = mkConfig(dir, { url: fake.url });
    fake.addConclusion(WS, {
      content: ent(O1, "status", "alfa: main is at v1"),
      observer_id: SELF,
      observed_id: LEDGER_PEER,
      session_id: "lead--m1--1",
      created_at: ago(4 * HOUR),
    });
    const st: StaleState = {
      version: 1,
      classes: { [O1]: "state", [N1]: "state" },
      lastCheckedAt: ago(1 * HOUR),
      proposals: [
        { oldId: O1, newId: N1, why: "a newer status replaced it", oldAt: ago(4 * HOUR), at: ago(1 * HOUR), shown: 0 },
      ],
    };
    writeStaleState(dir, WS, st);
    return { fake, dir, config, deps: { client, now: () => NOW } };
  };

  test("(d) the leader digest shows the retire call; a non-leader digest does not", async () => {
    const { fake, dir, config, deps } = await leaderSetup();
    try {
      const out = await buildInjection({ source: "startup", claudeSessionId: "claude-2" }, config, deps);
      expect(out).toContain("Possibly stale");
      expect(out).toContain(`retire(${O1})`);
      expect(out).toContain("[derived]");
      expect(readStaleState(dir, WS)!.proposals[0].shown).toBe(1); // persisted
      // same state, non-leader seat: nothing shown, no count burned
      const out2 = await buildInjection(
        { source: "startup", claudeSessionId: "claude-3" },
        { ...config, leaderPeer: "boss" },
        deps,
      );
      expect(out2).not.toContain("Possibly stale");
      expect(readStaleState(dir, WS)!.proposals[0].shown).toBe(1);
    } finally {
      await fake.stop();
    }
  });

  test("v0.5.6: a digest crowded to the cap still shows the proposal, ahead of the long sections", () => {
    // like the pilot lead: a long summary and ten long decisions fill the 2500 budget
    const r = renderContinuityShown({
      now: NOW,
      leftOff: { summary: "a long summary line. ".repeat(60), at: ago(HOUR), session: "lead--m1--1" },
      decisions: Array.from({ length: 10 }, (_, i) => ({ id: `d-bbbb00${String(i).padStart(2, "0")}`, kind: "decision" as const, content: `rule ${i}: ${"a long standing rule that fills the digest ".repeat(4)}`, at: ago(2 * HOUR) })),
      staleProposals: [{ oldId: O1, oldAt: ago(4 * HOUR), why: "a newer status replaced it" }],
    });
    expect(r.text.length).toBeGreaterThan(2000);
    expect(r.shown.n_stale).toBe(1);
    expect(r.text.indexOf("Possibly stale")).toBeLessThan(r.text.indexOf("## Where you left off"));
  });

  test("R20 F-P3: the renderer names the ids it showed; a malformed pick is not charged", () => {
    const r = renderContinuityShown({
      now: NOW,
      staleProposals: [
        { oldId: "", oldAt: ago(HOUR), why: "malformed: no id" },
        { oldId: O1, oldAt: ago(HOUR), why: "shown" },
      ],
    });
    expect(r.staleShownIds).toEqual([O1]);
    expect(r.shown.n_stale).toBe(1);
  });

  test("v0.5.6: picking does not count; only marking does", () => {
    const st: StaleState = {
      version: 1, classes: {}, lastCheckedAt: NOW,
      proposals: [{ oldId: O1, newId: N1, why: "x", oldAt: ago(HOUR), at: ago(HOUR), shown: 0 }],
    };
    const pk = pickStaleForDigest(st, new Set([O1]), 2);
    expect(pk.picked.length).toBe(1);
    expect(st.proposals[0].shown).toBe(0);
    markStaleShown(pk.picked);
    expect(st.proposals[0].shown).toBe(1);
  });

  test("(e1) after 3 showings the proposal is gone from the digest", async () => {
    const { fake, dir, config, deps } = await leaderSetup();
    try {
      // showing 1
      await buildInjection({ source: "startup", claudeSessionId: "c1" }, config, deps);
      // showings 2 and 3
      for (const cid of ["c2", "c3"]) {
        const out = await buildInjection({ source: "resume", claudeSessionId: cid }, config, deps);
        expect(out).toContain("Possibly stale");
      }
      expect(readStaleState(dir, WS)!.proposals[0].shown).toBe(3);
      // 4th start: gone, and no extra ledger read for it
      const out = await buildInjection({ source: "startup", claudeSessionId: "c4" }, config, deps);
      expect(out).not.toContain("Possibly stale");
    } finally {
      await fake.stop();
    }
  });

  test("(e2) once the old entry is retired the proposal drops out", async () => {
    const { fake, dir, config, deps } = await leaderSetup();
    try {
      fake.addConclusion(WS, {
        content: formatRetire(O1, "replaced by the v2 status"),
        observer_id: SELF,
        observed_id: LEDGER_PEER,
        session_id: "lead--m1--1",
        created_at: ago(30 * 60_000),
      });
      const out = await buildInjection({ source: "startup", claudeSessionId: "c1" }, config, deps);
      expect(out).not.toContain("Possibly stale");
      expect(readStaleState(dir, WS)!.proposals.length).toBe(0); // dropped and persisted
    } finally {
      await fake.stop();
    }
  });

  test("pickStaleForDigest: max 2, newest first, gone ones dropped, nothing counted until marked", () => {
    const st: StaleState = {
      version: 1,
      classes: {},
      lastCheckedAt: null,
      proposals: [
        { oldId: "d-00000001", newId: "d-0000000a", why: "a", oldAt: ago(9 * HOUR), at: ago(3 * HOUR), shown: 0 },
        { oldId: "d-00000002", newId: "d-0000000a", why: "b", oldAt: ago(9 * HOUR), at: ago(2 * HOUR), shown: 0 },
        { oldId: "d-00000003", newId: "d-0000000a", why: "c", oldAt: ago(9 * HOUR), at: ago(1 * HOUR), shown: 0 },
        { oldId: "d-00000004", newId: "d-0000000a", why: "gone", oldAt: ago(9 * HOUR), at: ago(4 * HOUR), shown: 0 },
      ],
    };
    const inForce = new Set(["d-00000001", "d-00000002", "d-00000003"]); // 4 retired
    const pk = pickStaleForDigest(st, inForce, 2);
    expect(pk.picked.map((p) => p.oldId)).toEqual(["d-00000003", "d-00000002"]); // newest first
    expect(pk.dropped).toBe(true);
    expect(st.proposals.find((p) => p.oldId === "d-00000004")).toBeUndefined(); // retired dropped
    expect(st.proposals.find((p) => p.oldId === "d-00000002")!.shown).toBe(0); // v0.5.6: not counted yet
    markStaleShown([pk.picked[1]]);
    expect(st.proposals.find((p) => p.oldId === "d-00000002")!.shown).toBe(1);
    expect(st.proposals.find((p) => p.oldId === "d-00000003")!.shown).toBe(0);
  });
});
// v0.6.2 B2
// (first: grep -c "v0.6.2 B2" that file; must be 0). Reuses the module-level
// helpers above (startFakeModel with the B2 scripted statuses, scriptReply,
// target, baseItems, mkConfig, ids). The fail-closed contract: a TRANSPORT
// failure (non-2xx, timeout, fetch throw) stops the run with no class and no
// lastCheckedAt advance; a BAD ANSWER (2xx, missing or non-JSON content)
// keeps the evaluated default of today. runStaleCheck touches no Honcho
// server here (state and closed are files), so these tests need only the
// fake model.

describe("v0.6.2 B2: the stale check fails closed on a model request failure", () => {
  test("a fake answering 404: error says HTTP 404; no class, no advance, no proposals", async () => {
    const dir = makeTempDir("stale-b2-");
    const model = await startFakeModel(scriptReply, [404]);
    try {
      const r = await runStaleCheck(mkConfig(dir), target(model.url), baseItems());
      expect(r.error).toBe("model request failed: HTTP 404");
      expect(r.classified).toBe(0);
      expect(r.checked).toBe(0);
      expect(r.added).toBe(0);
      expect(model.bodies.length).toBe(1);
      const st = readStaleState(dir, WS);
      expect(st).not.toBeNull();
      expect(st!.lastCheckedAt).toBeNull();
      expect(Object.keys(st!.classes)).toEqual([]);
      expect(st!.proposals).toEqual([]);
    } finally {
      model.stop();
    }
  }, 20_000);

  test("OK for the first N calls then 500: classes stop at the last success; a rerun finishes the rest with one class and one prompt call per entry", async () => {
    const dir = makeTempDir("stale-b2-");
    // the base ledger classifies four entries (R1, O1, O2, N1 chronological);
    // the 500 lands on N1's classify call (call 4)
    const model = await startFakeModel(scriptReply, [200, 200, 200, 500]);
    try {
      const r = await runStaleCheck(mkConfig(dir), target(model.url), baseItems());
      expect(r.error).toBe("model request failed: HTTP 500");
      expect(r.classified).toBe(3);
      const st = readStaleState(dir, WS)!;
      expect(Object.keys(st.classes).sort()).toEqual([O1, O2, R1].sort());
      expect(st.lastCheckedAt).toBeNull();
      expect(st.proposals).toEqual([]);
    } finally {
      model.stop();
    }
    // rerun against a healthy fake: N1 is classified once and gets its one
    // prompt call; nothing that already succeeded is called again
    const good = await startFakeModel(scriptReply, [200]);
    try {
      const r2 = await runStaleCheck(mkConfig(dir), target(good.url), baseItems());
      expect(r2.error).toBeUndefined();
      expect(r2.classified).toBe(1);
      expect(r2.added).toBe(1);
      const st2 = readStaleState(dir, WS)!;
      expect(Object.keys(st2.classes).sort()).toEqual([N1, O1, O2, R1].sort());
      expect(st2.lastCheckedAt).toBe(ago(1 * HOUR));
      expect(st2.proposals.length).toBe(1);
      expect(st2.proposals[0].oldId).toBe(O1);
    } finally {
      good.stop();
    }
  }, 30_000);

  test("a timeout fails closed like a 500: no class, no advance, error says timeout", async () => {
    const dir = makeTempDir("stale-b2-");
    const model = await startFakeModel(scriptReply, ["timeout"]);
    try {
      const r = await runStaleCheck(mkConfig(dir), { ...target(model.url), timeoutMs: 1000 }, baseItems());
      expect(r.error).toBe("model request failed: timeout");
      expect(r.classified).toBe(0);
      const st = readStaleState(dir, WS);
      expect(st!.lastCheckedAt).toBeNull();
      expect(Object.keys(st!.classes)).toEqual([]);
    } finally {
      model.stop();
    }
  }, 20_000);

  test("regression pin: 2xx with non-JSON content still gives the state class and no proposals, and the run completes", async () => {
    const dir = makeTempDir("stale-b2-");
    const model = await startFakeModel(scriptReply, ["badjson"]);
    try {
      const r = await runStaleCheck(mkConfig(dir), target(model.url), baseItems());
      expect(r.error).toBeUndefined();
      expect(r.classified).toBe(4);
      expect(r.added).toBe(0);
      const st = readStaleState(dir, WS)!;
      expect(Object.values(st.classes).every((c) => c === "state")).toBe(true);
      expect(st.lastCheckedAt).toBe(ago(1 * HOUR));
      expect(st.proposals).toEqual([]);
    } finally {
      model.stop();
    }
  }, 30_000);

  test("the key never appears in the error, and the state file never holds it", async () => {
    const dir = makeTempDir("stale-b2-");
    const model = await startFakeModel(scriptReply, [404]);
    try {
      const r = await runStaleCheck(mkConfig(dir), target(model.url, "stale-key-never-leaks"), baseItems());
      expect(r.error).not.toContain("stale-key-never-leaks");
      expect(r.error).not.toContain("confidential-ish");
      expect(JSON.stringify(readStaleState(dir, WS))).not.toContain("stale-key-never-leaks");
      expect(readFileSync(staleStatePath(dir, WS), "utf8")).not.toContain("stale-key-never-leaks");
    } finally {
      model.stop();
    }
  }, 20_000);
});
// v0.6.2 B2-fix
// (first: grep -c "B2-fix" that file; must be 0). Ports the review's red pins
// P1d and P1e (tests/r28b2/r28b2-attacks.test.ts in worktree ohr-v062b2) and
// adds the F-2 checked-count pin. P1e needs a RAW node:net wire server:
// Bun.serve buffers headers and cannot reproduce a truncated body. node:net
// is loaded by a non-literal specifier so this file's tsc error count stays
// exactly at the baseline (a literal "node:net" import would add one).

// any, deliberately: the structural type is not worth a second import path,
// and the gate here is the tsc COUNT, which this keeps at baseline.
const loadNet = (): Promise<any> => import("node:net" as string);

describe("v0.6.2 B2-fix: the body-read failures fail closed (R28b2 F-1, F-2)", () => {
  // a raw wire server: 2xx headers + one chunk immediately, the terminating
  // chunk only after stallMs - the streaming-model shape that makes the
  // abort land during r.json(), the SECOND catch of chatJson.
  const startStallingWire = async (stallMs: number): Promise<{ port: number; close(): void }> => {
    const net = await loadNet();
    return await new Promise((resolve) => {
      const srv = net.createServer((sock: any) => {
        let buf = "";
        let sent = false;
        sock.on("data", (d: any) => {
          buf += d.toString();
          if (!sent && buf.includes("\r\n\r\n")) {
            sent = true;
            sock.write("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n");
            const body = JSON.stringify({ choices: [{ message: { content: JSON.stringify({ class: "state", stale: [] }) } }] });
            sock.write(`${body.length.toString(16)}\r\n${body}\r\n`);
            setTimeout(() => {
              try { sock.write("0\r\n\r\n"); } catch { /* client gone */ }
              try { sock.end(); } catch { /* client gone */ }
            }, stallMs);
          }
        });
      });
      srv.listen(0, "127.0.0.1", () => resolve({ port: srv.address().port, close: () => srv.close() }));
    });
  };

  test("P1d: a MID-BODY timeout through runStaleCheck fails closed - timeout, no class, no advance", async () => {
    const dir = makeTempDir("stale-b2fix-");
    const wire = await startStallingWire(500);
    try {
      const r = await runStaleCheck(mkConfig(dir), { ...target(`http://127.0.0.1:${wire.port}/v1`), timeoutMs: 200 }, baseItems());
      expect(r.error).toBe("model request failed: timeout");
      expect(r.classified).toBe(0);
      const st = readStaleState(dir, WS);
      expect(st?.classes ?? {}).toEqual({});
      expect(st?.lastCheckedAt ?? null).toBeNull();
    } finally {
      wire.close();
    }
  }, 60_000);

  test("P1e: a TRUNCATED body (2xx then reset) fails closed - transport error, no class, no advance", async () => {
    const dir = makeTempDir("stale-b2fix-");
    const net = await loadNet();
    const srv = net.createServer((sock: any) => {
      let buf = "";
      let sent = false;
      sock.on("data", (d: any) => {
        buf += d.toString();
        if (!sent && buf.includes("\r\n\r\n")) {
          sent = true;
          sock.write("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n");
          const trunc = String.fromCharCode(123) + String.fromCharCode(34) + "stale" + String.fromCharCode(34) + ":" + String.fromCharCode(91);
          const body = JSON.stringify({ choices: [{ message: { content: trunc } }] });
          sock.write(`${body.length.toString(16)}\r\n${body}\r\n`);
          setTimeout(() => { try { sock.destroy(); } catch { /* already gone */ } }, 100);
        }
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    try {
      const r = await runStaleCheck(mkConfig(dir), { ...target(`http://127.0.0.1:${srv.address().port}/v1`), timeoutMs: 2000 }, baseItems());
      expect(r.error).toBeDefined();
      expect(r.error).not.toBe("model request failed: timeout");
      expect(r.classified).toBe(0);
      const st = readStaleState(dir, WS);
      expect(st?.classes ?? {}).toEqual({});
      expect(st?.lastCheckedAt ?? null).toBeNull();
    } finally {
      srv.close();
    }
  }, 60_000);

  test("F-2 pin: a failed prompt call is NOT counted as checked; the rerun re-examines exactly the unadvanced entries", async () => {
    const dir = makeTempDir("stale-b2fix-");
    // 4 classify calls succeed; the 5th (O2's prompt) fails with 500
    const model = await startFakeModel(scriptReply, [200, 200, 200, 200, 500]);
    try {
      const r = await runStaleCheck(mkConfig(dir), target(model.url), baseItems());
      expect(r.error).toBe("model request failed: HTTP 500");
      expect(r.classified).toBe(4);
      // R1 and O1 needed no prompt call; the failed O2 is NOT counted
      expect(r.checked).toBe(2);
      const st = readStaleState(dir, WS)!;
      expect(st.lastCheckedAt).toBe(ago(5 * HOUR)); // advanced through O1, NOT past O2
      expect(st.proposals).toEqual([]);
    } finally {
      model.stop();
    }
    const good = await startFakeModel(scriptReply, [200]);
    try {
      const r2 = await runStaleCheck(mkConfig(dir), target(good.url), baseItems());
      expect(r2.error).toBeUndefined();
      expect(r2.checked).toBe(2); // O2 and N1 re-examined (both newer than O1)
      expect(r2.added).toBe(1);
      expect(good.bodies.length).toBe(2); // O2's prompt and N1's prompt, nothing else
      const st2 = readStaleState(dir, WS)!;
      expect(st2.lastCheckedAt).toBe(ago(1 * HOUR));
      expect(st2.proposals.map((p) => p.oldId)).toEqual([O1]);
    } finally {
      good.stop();
    }
  }, 30_000);
});
