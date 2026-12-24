// A2+A3 (v0.6.9, ADR-0029 d3 + d4): the claim pointer offers ask on
// why/history summaries, and the delivery window takes a 2 s skew. Offline
// only: the pointer pins are pure functions; the log-field pin spawns the
// recall bin against a fake Honcho and a fake daemon.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { makeTempDir } from "../support/tempdir.ts";
import { startFakeHoncho } from "../support/fake-honcho.ts";
import { pointerBlock, sanitizeQuery, whyHistorySummary } from "../../plugin/src/pointer.ts";

const ITEM = { id: "concl-1", content: "a memory about the gateway", kind: "conclusion" as const, trust: "recorded" as const };

describe("ADR-0029 d3: the pointer offers ask on why/history rows", () => {
  test("why-summary offers ask, plain summary does not", () => {
    expect(whyHistorySummary("Why did we move off SQLite?")).toBe(true);
    expect(whyHistorySummary("history of the auth gateway")).toBe(true);
    expect(whyHistorySummary("the decision before the change")).toBe(true);
    expect(whyHistorySummary("whys and histories")).toBe(false); // whole words only
    expect(whyHistorySummary("ship the gateway fix")).toBe(false);
    const withOffer = pointerBlock("gateway auth", 1, [ITEM], "claude", false, true);
    expect(withOffer).toContain('- or ask {"question": "gateway auth"} for the history');
    const without = pointerBlock("gateway auth", 1, [ITEM], "claude", false, false);
    expect(without).not.toContain("or ask");
  });

  test("the 400 cap drops the ask suffix first", () => {
    const long = "x".repeat(390);
    const withOffer = pointerBlock(long, 1, [ITEM], "claude", false, true);
    expect(withOffer).not.toContain("or ask");
    expect(withOffer).toContain("memory: 1 item");
    expect(withOffer).toBe(pointerBlock(long, 1, [ITEM], "claude", false, false));
  });

  test("sanitising holds for the ask query", () => {
    const block = pointerBlock(sanitizeQuery('say "hi" now'), 1, [ITEM], "claude", false, true);
    expect(block).toContain('- or ask {"question": "say hi now"} for the history');
  });
});

describe("ADR-0029 d3: the pointer log line carries offer_ask", () => {
  test("a why-summary row logs offer_ask 1 on the pointer line", async () => {
    const fake = await startFakeHoncho();
    const dir = makeTempDir("pointer-offer-");
    const ws = "pointer-offer-ws";
    // one memory so the pointer has a count to stand behind
    fake.addConclusion(ws, {
      content: "the gateway moved to SQLite in October",
      observer_id: "build",
      observed_id: "build",
      session_id: "build--general--1",
    });
    const prompt = [
      "From: dev-y@openrig-honcho",
      `To: build@${ws}`,
      "Sent: 12-24 18:00Z",
      "---",
      "Queue handoff: qitem-offer-1 - check your queue. Summary: why did we move off SQLite",
      "---",
      '↩ Reply: rig send dev-y@openrig-honcho "..."',
    ].join("\n");
    const daemon = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req: Request) {
        const u = new URL(req.url);
        if (u.pathname.startsWith("/api/queue/outbox/list")) {
          return Response.json([
            {
              outboxId: "ob-1",
              destinationSession: `build@${ws}`,
              body: prompt,
              deliveredAt: new Date(Date.now() - 1000).toISOString(),
            },
          ]);
        }
        if (u.pathname.startsWith("/api/queue/")) {
          return Response.json({
            destinationSession: `build@${ws}`,
            tags: [],
            summary: "why did we move off SQLite",
            body: "ignored",
          });
        }
        return Response.json({});
      },
    });
    try {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", "plugin/bin/recall.ts")], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          HOME: dir,
          HONCHO_STATE_DIR: dir,
          HONCHO_URL: fake.url,
          HONCHO_API_KEY: "local",
          HONCHO_WORKSPACE: ws,
          HONCHO_PEER: "build",
          HONCHO_KEYWORD: "off",
          OPENRIG_SESSION_NAME: `build@${ws}`,
          OPENRIG_URL: `http://127.0.0.1:${daemon.port as number}`,
        },
      });
      proc.stdin.write(JSON.stringify({ prompt, session_id: "po-1" }));
      proc.stdin.end();
      const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
      expect(code).toBe(0);
      expect(out).toContain("or ask");
      const log = join(dir, "log", `${ws}.log`);
      const lines = (await Bun.file(log).text()).split("\n").filter((l) => l !== "");
      const pointer = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((e) => e.event === "pointer");
      expect(pointer).toBeDefined();
      expect(pointer!.offer_ask).toBe(1);
    } finally {
      daemon.stop(true);
      await fake.stop();
    }
  }, 60_000);
});