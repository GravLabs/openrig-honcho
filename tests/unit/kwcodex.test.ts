// K7 (v0.6.8, ADR-0028 amendment 1 C "Codex parity"): every keyword-index
// path proven on a CODEX-SHAPED seat - no HONCHO_* in the environment, config
// only through the settings file the installer writes, the same argv the
// hooks.json and the Codex MCP config carry. Offline only: temp state dirs,
// fake server, fake daemon, no network.
import { describe, expect, test } from "bun:test";
import { makeTempDir } from "../support/tempdir.ts";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addRows, openIndex } from "../../plugin/src/kwindex.ts";
import { startFakeHoncho, type FakeHoncho } from "../support/fake-honcho.ts";

const WS = "ws";
const SELF = "build";
const REPO = join(import.meta.dir, "..", "..");
const STOP = join(REPO, "plugin/bin/stop.ts");
const SS = join(REPO, "plugin/bin/session-start.ts");
const MCP = join(REPO, "plugin/bin/mcp.ts");
const RECALL = join(REPO, "plugin/bin/recall.ts");
const STATUS = join(REPO, "plugin/bin/status.ts");

const mk = async (over: { keywordOff?: boolean; slowMs?: number } = {}) => {
  const fake: FakeHoncho = await startFakeHoncho();
  if (over.slowMs !== undefined) fake.slowPattern("messages", over.slowMs);
  const dir = makeTempDir("kwcodex-");
  const settings = join(dir, "codex-settings.json");
  writeFileSync(
    settings,
    JSON.stringify({
      HONCHO_URL: fake.url,
      HONCHO_WORKSPACE: WS,
      HONCHO_PEER: SELF,
      HONCHO_STATE_DIR: dir,
      // the minimum block is the novelty path's rule; these pins show ONE
      // keyword item, so the switch is pinned off exactly as the recall-bin
      // contract pins do
      HONCHO_RECALL_NOVELTY: "off",
      ...(over.keywordOff === true ? { HONCHO_KEYWORD: "off" } : {}),
    }),
  );
  chmodSync(settings, 0o600);
  // a Codex seat's environment carries NO HONCHO_* at all
  const env: Record<string, string> = { HOME: dir };
  return {
    fake,
    dir,
    settings,
    env,
    args: ["--harness", "codex", "--settings", settings],
    seed: (pair: string, rows: { id: string; content: string }[]): void => {
      const h = openIndex(dir, WS, SELF);
      expect(h).not.toBeNull();
      addRows(h as NonNullable<typeof h>, pair, rows.map((r) => ({ ...r, created_at: "2026-12-21T00:00:00.000Z" })));
      (h as NonNullable<typeof h>).close();
    },
    lines: (): Record<string, unknown>[] => {
      const file = join(dir, "log", `${WS}.log`);
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8")
        .split("\n")
        .filter((l: string) => l.trim() !== "")
        .map((l: string) => JSON.parse(l) as Record<string, unknown>);
    },
    kwsync: (): Record<string, unknown>[] =>
      (
        readFileSync(join(dir, "log", `${WS}.log`), "utf8")
          .split("\n")
          .filter((l: string) => l.trim() !== "")
          .map((l: string) => JSON.parse(l) as Record<string, unknown>)
      ).filter((o: Record<string, unknown>) => o.hook === "kwsync"),
    cleanup: async () => {
      await fake.stop();
    },
  };
};

const spawn = async (
  bin: string,
  args: readonly string[],
  env: Record<string, string>,
  stdin: string,
): Promise<{ code: number; out: string; err: string }> => {
  const proc = Bun.spawn([process.execPath, bin, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  proc.stdin.write(stdin);
  proc.stdin.end();
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, out, err };
};

const waitFor = async (fn: () => boolean, ms = 8000): Promise<boolean> => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await Bun.sleep(50);
  }
  return fn();
};

const peerPrompt = (body: string): string =>
  [
    "From: dev-x@ws",
    "To: build@ws",
    "Sent: 10-30 09:00Z",
    "---",
    body,
    "---",
    '↩ Reply: rig send dev-x@ws "..."',
  ].join("\n");

describe("K7 Codex parity", () => {
  test("C1 the Codex Stop exits fast and silent; the detached child syncs from the settings file", async () => {
    const t = await mk();
    try {
      t.fake.addConclusion(WS, { content: "the codex stop conclusion", observer_id: SELF, observed_id: SELF, created_at: "2026-12-20T00:00:00.000Z" });
      const t0 = Date.now();
      const r = await spawn(STOP, t.args, t.env, JSON.stringify({ turn_id: "k7-1", last_assistant_message: "ship it", session_id: "k7-stop" }));
      const ms = Date.now() - t0;
      expect(r.code).toBe(0);
      expect(r.out).toBe("");
      expect(r.err).toBe("");
      expect(ms).toBeLessThan(3000); // the hook only spawns
      expect(await waitFor(() => t.kwsync().length >= 1)).toBe(true);
      expect((t.kwsync()[0] as { kw_synced?: number }).kw_synced as number).toBeGreaterThanOrEqual(1);
      expect(existsSync(join(t.dir, WS, "kwindex", `${SELF}.db`))).toBe(true);
    } finally {
      await t.cleanup();
    }
  });

  test("C2 the Codex SessionStart syncs through the detached child; stdout stays one doc", async () => {
    const t = await mk();
    try {
      t.fake.addConclusion(WS, { content: "the codex session conclusion", observer_id: SELF, observed_id: SELF, created_at: "2026-12-20T00:00:00.000Z" });
      const r = await spawn(SS, t.args, t.env, JSON.stringify({ session_id: "k7-ss", source: "startup" }));
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
      if (r.out !== "") expect(() => JSON.parse(r.out)).not.toThrow();
      expect(await waitFor(() => t.kwsync().length >= 1)).toBe(true);
      expect((t.kwsync()[0] as { kw_synced?: number }).kw_synced as number).toBeGreaterThanOrEqual(1);
    } finally {
      await t.cleanup();
    }
  });

  test("C3 rig_memory search under Codex fuses and logs kw_hits; status shows the section", async () => {
    const t = await mk();
    try {
      t.fake.addConclusion(WS, { content: "the alpha codex decision", observer_id: SELF, observed_id: SELF, created_at: "2026-12-20T00:00:00.000Z" });
      t.seed(`${SELF}>${SELF}`, [{ id: "kw-1", content: "the beta codex note" }]);
      const proc = Bun.spawn([process.execPath, MCP, ...t.args], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: t.env });
      proc.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: { query: "alpha beta" } } })}\n`,
      );
      proc.stdin.end();
      const line = await new Response(proc.stdout).text();
      const res = JSON.parse(line.trim()) as { result: { content: { text: string }[] } };
      expect(res.result.content[0].text).toContain("the beta codex note");
      expect(await waitFor(() => t.lines().some((o) => o.hook === "mcp" && (o.kw_hits as number) > 0))).toBe(true);
      const st = await spawn(STATUS, t.args, t.env, "");
      expect(st.out).toContain("keyword index:");
    } finally {
      await t.cleanup();
    }
  });

  test("C4 recall under Codex renders keyword hits and keeps the rules", async () => {
    const t = await mk();
    try {
      t.seed(`${SELF}>dev-x`, [{ id: "kw-1", content: "the deploy landed on the bridge" }]);
      const r = await spawn(RECALL, t.args, t.env, JSON.stringify({ prompt: peerPrompt("did the deploy land?"), session_id: "k7-recall", transcript_path: "", source: "startup" }));
      expect(r.code).toBe(0);
      expect(r.out).toContain("the deploy landed on the bridge");
      const ls = t.lines().filter((o) => o.hook === "recall");
      expect(ls.length).toBeGreaterThanOrEqual(1);
      expect((ls[ls.length - 1] as { kw_hits?: number }).kw_hits as number).toBeGreaterThanOrEqual(1);
    } finally {
      await t.cleanup();
    }
  });

  test("C5 the claim pointer under Codex carries kw_hits on its line", async () => {
    const t = await mk();
    // the handoff nudge carries the SENDING seat as its From (the daemon
    // wrapper around it is not the peer the recall gate reads)
    const prompt = `From: dev-y@openrig-honcho\nTo: build@openrig-honcho\nSent: 10-30 09:00Z\n---\nQueue handoff: qitem-k7-1 - check your queue. Summary: the deploy landed on the bridge\n---\n↩ Reply: rig send dev-y@openrig-honcho "..."`;
    const daemon = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req: Request) {
        const u = new URL(req.url);
        if (u.pathname.startsWith("/api/queue/outbox/list")) {
          // the delivery record the pointer gate demands: this seat, this
          // exact prompt, delivered inside the window. The stamp is in the
          // PAST: production delivers before the hook runs, so deliveredAt
          // precedes the gate's nowIso; stamping at request time made the
          // gate's `at <= now` check a same-millisecond coin flip (R45b C5).
          return Response.json([
            {
              outboxId: "ob-1",
              destinationSession: "dev-build@openrig-honcho",
              body: prompt,
              deliveredAt: new Date(Date.now() - 1000).toISOString(),
            },
          ]);
        }
        if (u.pathname.startsWith("/api/queue/")) {
          return Response.json({
            destinationSession: "dev-build@openrig-honcho",
            tags: [],
            summary: "the deploy landed on the bridge",
            body: "ignored",
          });
        }
        return Response.json({});
      },
    });
    try {
      // the pointer gate forfeits when the recall fetches answer FIRST (the
      // row read races them); a fast fake Honcho made that a coin flip, so
      // the conclusions route is slowed and the row read always wins. The
      // daemon is warmed first: a cold accept can outlast the slowed fetches
      // and hand the race to the recall path on some runs.
      // warm the daemon until it answers: a cold accept can make the row
      // read fail closed (connect) and hand the race to the recall path
      for (let w = 0; w < 40; w++) {
        try {
          const r = await fetch(`http://127.0.0.1:${daemon.port as number}/api/queue/warm`);
          if (r.ok) break;
        } catch {
          // not listening yet
        }
        await Bun.sleep(50);
      }
      // 1500 ms: longer than any daemon read can be, so the row read always
      // wins the race; the pointer's own search then wall-hits and the
      // keyword-first fusion still renders the hit (keyword is not a content
      // call, so the wall costs the pointer nothing but time)
      t.fake.slowPattern("conclusions", 1500);
      // the pointer search reads the seat's OWN pairs (self about self,
      // scope about self), not the sender's
      t.seed(`${SELF}>${SELF}`, [{ id: "kw-1", content: "the deploy landed on the bridge" }]);
      const env = { ...t.env, OPENRIG_URL: `http://127.0.0.1:${daemon.port as number}`, OPENRIG_SESSION_NAME: "dev-build@openrig-honcho" };
      const r = await spawn(RECALL, t.args, env, JSON.stringify({ prompt, session_id: "k7-ptr", transcript_path: "", source: "startup" }));
      expect(r.code).toBe(0);
      const ls = t.lines().filter((o) => o.hook === "recall" && o.event === "pointer");
      expect(ls.length).toBeGreaterThanOrEqual(1);
      expect((ls[ls.length - 1] as { kw_hits?: number }).kw_hits as number).toBeGreaterThanOrEqual(1);
    } finally {
      daemon.stop(true);
      await t.cleanup();
    }
  });

  test("C6 HONCHO_KEYWORD=off in the SETTINGS file disables everything", async () => {
    const t = await mk({ keywordOff: true });
    try {
      t.fake.addConclusion(WS, { content: "the alpha codex decision", observer_id: SELF, observed_id: SELF, created_at: "2026-12-20T00:00:00.000Z" });
      t.seed(`${SELF}>${SELF}`, [{ id: "kw-1", content: "the beta codex note" }]);
      const r = await spawn(STOP, t.args, t.env, JSON.stringify({ turn_id: "k7-off", last_assistant_message: "ship it", session_id: "k7-off" }));
      expect(r.code).toBe(0);
      await Bun.sleep(400);
      expect(t.kwsync().length).toBe(0); // no spawn at all
      expect(existsSync(join(t.dir, WS, "kwindex", `${SELF}.db`))).toBe(true); // the seed stays, untouched
      const st = await spawn(STATUS, t.args, t.env, "");
      expect(st.out).toContain("keyword index: off");
    } finally {
      await t.cleanup();
    }
  });

  test("C7 the Codex Stop never exceeds its budget because of the keyword work", async () => {
    const t = await mk({ slowMs: 6000 });
    try {
      t.fake.addConclusion(WS, { content: "slow codex conclusion", observer_id: SELF, observed_id: SELF, created_at: "2026-12-20T00:00:00.000Z" });
      const t0 = Date.now();
      const r = await spawn(STOP, [...t.args], t.env, JSON.stringify({ turn_id: "k7-budget", last_assistant_message: "ship it", session_id: "k7-budget" }));
      const ms = Date.now() - t0;
      expect(r.code).toBe(0);
      expect(ms).toBeLessThan(10000); // the 6 s slow reply plus spawn, well under 20 s
      const ls = t.lines().filter((o) => o.hook === "stop");
      expect(ls.length).toBe(1);
      expect("kw_synced" in (ls[0] as object)).toBe(false);
    } finally {
      await t.cleanup();
    }
  }, 30_000);
});