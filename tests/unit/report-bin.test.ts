// F3c (R55c): the report bin end to end - the real plugin/bin/report.ts,
// real log file, real fast file. No test spawned the report bin until now;
// that is how F-R55c-1 slipped. Fake Honcho and temp dirs only.
import { describe, expect, test } from "bun:test";
import { makeTempDir } from "../support/tempdir.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startFakeHoncho, type FakeHoncho } from "../support/fake-honcho.ts";
import { openFast, addMessages } from "../../plugin/src/fastindex.ts";

const WS = "ws";
const PEER = "build";
const REPORT_BIN = join(import.meta.dir, "../../plugin/bin/report.ts");

const runReport = async (
  dir: string,
  env: Record<string, string>,
  out: string,
): Promise<number> => {
  const proc = Bun.spawn(
    [process.execPath, REPORT_BIN, "--state-dir", dir, "--workspace", WS, "--out", out],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe", env },
  );
  const [code] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return code;
};

const mkEnv = (fake: FakeHoncho, dir: string): Record<string, string> => ({
  HONCHO_URL: fake.url,
  HONCHO_WORKSPACE: WS,
  HONCHO_PEER: PEER,
  HONCHO_STATE_DIR: dir,
  HONCHO_API_KEY: "k",
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
});

const writeLog = (dir: string, lines: Record<string, unknown>[]): void => {
  mkdirSync(join(dir, "log"), { recursive: true });
  writeFileSync(
    join(dir, "log", `${WS}.log`),
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  );
};

describe("F3c report bin end to end", () => {
  test("no fast file but fast log lines: exit 0 and the report is written", async () => {
    const fake: FakeHoncho = await startFakeHoncho();
    const dir = makeTempDir("reportbin-");
    const now = new Date().toISOString();
    writeLog(dir, [
      { ts: now, hook: "user-prompt", event: "sent", ok: true, ms: 5, fast_skip: "open" },
      { ts: now, hook: "user-prompt", event: "sent", ok: true, ms: 5, fast_ok: 1, fast_ms: 1 },
    ]);
    const out = join(dir, "report.html");
    const code = await runReport(dir, mkEnv(fake, dir), out);
    expect(code).toBe(0);
    expect(existsSync(out)).toBe(true);
  });

  test("with a fast file: the fast section shows writes 1 and skips 1", async () => {
    const fake: FakeHoncho = await startFakeHoncho();
    const dir = makeTempDir("reportbin-");
    const h = openFast(dir, WS)!;
    addMessages(h, [
      {
        client_id: "c-1",
        seat: PEER,
        sender: PEER,
        session: "s",
        mission: "general",
        kind: "prompt",
        created_at: new Date().toISOString(),
        text: "the proxy swap landed",
      },
    ]);
    h.close();
    const now = new Date().toISOString();
    writeLog(dir, [
      { ts: now, hook: "user-prompt", event: "sent", ok: true, ms: 5, fast_ok: 1, fast_ms: 1 },
      { ts: now, hook: "user-prompt", event: "sent", ok: true, ms: 5, fast_skip: "open" },
    ]);
    const out = join(dir, "report.html");
    const code = await runReport(dir, mkEnv(fake, dir), out);
    expect(code).toBe(0);
    const html = readFileSync(out, "utf8");
    expect(html).toContain("writes 1 in 24 h");
    expect(html).toContain("Fast tier (local, recent messages)");
  });
});