// F1 (v0.7, ADR-0031): the fast-tier module and its write path. Temp dirs
// only (makeTempDir), fake server only, no network. The module is total by
// contract: openFast returns null on any error and query returns [] on any
// error; nothing throws.
import { describe, expect, test } from "bun:test";
import { makeTempDir } from "../support/tempdir.ts";
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../plugin/src/env.ts";
import { createClient } from "../../plugin/src/honcho.ts";
import { openFast, openFastRO, addMessages, query, prune, stats, type FastRow } from "../../plugin/src/fastindex.ts";
import { recordPrompt, type WriterDeps } from "../../plugin/src/writer.ts";
import { startFakeHoncho } from "../support/fake-honcho.ts";

const WS = "ws";
const SELF = "build";

const row = (n: number, over: Partial<FastRow> = {}): FastRow => ({
  client_id: `c-${n}`,
  seat: SELF,
  sender: "dev-build",
  session: "build--general--1",
  mission: "general",
  kind: "prompt",
  created_at: new Date(Date.now() - n * 1000).toISOString(),
  text: `message number ${n} about the bridge proxy`,
  ...over,
});

describe("F1 fastindex module", () => {
  test("creates <stateDir>/<workspace>/fast at 0700 and messages.db at 0600", () => {
    const base = makeTempDir("fast-");
    const h = openFast(base, WS);
    expect(h).not.toBeNull();
    const dir = join(base, WS, "fast");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "messages.db")).mode & 0o777).toBe(0o600);
    h?.close();
  });

  test("tightens an existing 0755 dir and 0644 db file", () => {
    const base = makeTempDir("fast-");
    const dir = join(base, WS, "fast");
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    const db = join(dir, "messages.db");
    writeFileSync(db, "");
    chmodSync(db, 0o644);
    const h = openFast(base, WS);
    expect(h).not.toBeNull();
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(db).mode & 0o777).toBe(0o600);
    h?.close();
  });

  test("corrupt db file -> renamed aside and rebuilt, never throws", () => {
    const base = makeTempDir("fast-");
    const dir = join(base, WS, "fast");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "messages.db"), "not a database");
    const h = openFast(base, WS);
    expect(h).not.toBeNull();
    expect(h?.rebuilt).toBe(true);
    expect(addMessages(h!, [row(1)])).toBe(1);
    expect(readdirSync(dir).filter((f) => f.startsWith("messages.db.corrupt-")).length).toBe(1);
    h?.close();
  });

  test("insert, idempotent re-insert, query ranks, stats", () => {
    const base = makeTempDir("fast-");
    const h = openFast(base, WS)!;
    const r1 = row(1);
    expect(addMessages(h, [r1, row(2)])).toBe(2);
    expect(addMessages(h, [r1])).toBe(0); // idempotent
    const hits = query(h, "bridge proxy");
    expect(hits.length).toBe(2);
    expect(hits[0].client_id).toBe("c-1");
    const st = stats(h);
    expect(st.rows).toBe(2);
    expect(st.bytes).toBeGreaterThan(0);
    expect(st.newest_at).toBe(r1.created_at);
    h.close();
  });

  test("prune boundary: older than 14 days gone, newer kept", () => {
    const base = makeTempDir("fast-");
    const h = openFast(base, WS)!;
    const old = new Date(Date.now() - 15 * 86_400_000).toISOString();
    const fresh = new Date(Date.now() - 13 * 86_400_000).toISOString();
    addMessages(h, [row(1, { created_at: old }), row(2, { created_at: fresh })]);
    expect(prune(h, 14)).toBe(1);
    expect(stats(h).rows).toBe(1);
    expect(query(h, "bridge proxy").map((x) => x.client_id)).toEqual(["c-2"]);
    h.close();
  });

  test("openFastRO on a missing file returns null; RO open sees rows", () => {
    const base = makeTempDir("fast-");
    expect(openFastRO(base, WS)).toBeNull();
    const h = openFast(base, WS)!;
    addMessages(h, [row(1)]);
    const ro = openFastRO(base, WS);
    expect(ro).not.toBeNull();
    expect(stats(ro!).rows).toBe(1);
    ro?.close();
    h.close();
  });
});

describe("F1 write path (recordBody)", () => {
  const mk = async (over: Partial<Config> = {}, url?: string) => {
    const fake: { url: string } = url !== undefined ? { url } : await startFakeHoncho();
    const dir = makeTempDir("fast-writer-");
    const client = createClient({ url: fake.url, workspace: WS, apiKey: "k", timeoutMs: 500 });
    const config: Config = {
      enabled: true,
      url: fake.url,
      workspace: WS,
      peer: SELF,
      observeOthers: false,
      ownerPeer: "owner",
      profileWorkspace: null,
      recordAutomation: true,
      apiKey: "k",
      stateDir: dir,
      timeoutMs: 500,
      fastTier: true,
      ...over };
    const deps: WriterDeps = { client, now: () => "2026-12-25T02:00:00.000Z" };
    return { fake, dir, config, deps };
  };

  test("writes the fast tier before send; sent outcome carries fast_ok/fast_ms", async () => {
    const { dir, config, deps } = await mk();
    const out = await recordPrompt({ prompt: "the proxy swap landed", claudeSessionId: "c1" }, config, deps);
    expect(out.action).toBe("sent");
    expect((out as { fast_ok?: number }).fast_ok).toBe(1);
    expect(typeof (out as { fast_ms?: number }).fast_ms).toBe("number");
    const h = openFastRO(dir, WS)!;
    expect(stats(h).rows).toBe(1);
    h.close();
  });

  test("server unreachable: the write still lands in the fast tier (spooled)", async () => {
    const { dir, config, deps } = await mk({}, "http://127.0.0.1:1/v3");
    const out = await recordPrompt({ prompt: "outage message about the deriver", claudeSessionId: "c1" }, config, deps);
    expect(out.action).toBe("spooled");
    const h = openFastRO(dir, WS)!;
    expect(stats(h).rows).toBe(1);
    h.close();
  });

  test("switch off writes nothing and adds no fast fields", async () => {
    const { dir, config, deps } = await mk({ fastTier: false });
    const out = await recordPrompt({ prompt: "switch off message", claudeSessionId: "c1" }, config, deps);
    expect(out.action).toBe("sent");
    expect((out as { fast_ok?: number }).fast_ok).toBeUndefined();
    expect(existsSync(join(dir, WS, "fast"))).toBe(false);
  });

  test("6 spawned writers, 0 lost", async () => {
    const base = makeTempDir("fast-conc-");
    const procs = Array.from({ length: 6 }, (_, i) =>
      Bun.spawn([process.execPath, join(import.meta.dir, "../support/fast-writer.ts"), base, WS, `seat${i}`, "20"], {
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const outs = await Promise.all(procs.map((p) => p.exited.then(async () => new Response(p.stdout).text())));
    expect(outs.map((s) => s.trim())).toEqual(Array(6).fill("20"));
    const h = openFastRO(base, WS)!;
    expect(stats(h).rows).toBe(120);
    h.close();
  });

  test("unwritable fast dir: the hook still succeeds with fast_skip", async () => {
    const { dir, config, deps } = await mk();
    // the stateDir itself unwritable: mkdirSync fails, openFast returns null
    chmodSync(dir, 0o500);
    const out = await recordPrompt({ prompt: "unwritable message", claudeSessionId: "c1" }, config, deps);
    expect(out.action).toBe("sent");
    expect((out as { fast_skip?: string }).fast_skip).toBe("open");
    chmodSync(dir, 0o700);
  });
});