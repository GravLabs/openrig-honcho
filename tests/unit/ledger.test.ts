// T19a (ADR-0014 d2 + amendment): the pure ledger module - format/parse
// round trip, id shape and derivation, transitive supersession, retire,
// scope grammar and the in-force view. No server, no files.

import { describe, expect, test } from "bun:test";
import {
  currentLedger,
  derivedId,
  entryBody,
  formatEntry,
  formatRetire,
  inForceFor,
  newDecisionId,
  ownerChecked,
  ownerMark,
  parseEntry,
  staleSource,
  supersedeMarker,
  supersededMap,
  toEntries,
  endsToCheck,
  usedApproval,
  usedEntry,
  validId,
  validScope,
  type LedgerEntry,
} from "../../plugin/src/ledger.ts";

const dec = (id: string, fact = "use LoRa", over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  id,
  kind: "decision",
  scope: "mission",
  mission: "sensor",
  fact,
  at: "2026-11-01T00:00:00Z",
  ...over,
});

describe("T19a ledger format/parse", () => {
  test("decision round trip", () => {
    const s = formatEntry({ kind: "decision", id: "d-1a2b3c4d", scope: "mission", fact: "use LoRa" });
    expect(s).toBe("[decision d-1a2b3c4d · scope mission] use LoRa");
    expect(parseEntry(s)).toEqual({ kind: "decision", id: "d-1a2b3c4d", scope: "mission", fact: "use LoRa" });
  });

  test("approval with reason and supersedes round trip", () => {
    const s = formatEntry({
      kind: "approval",
      id: "d-0f0f0f0f",
      scope: "qitem-20261103024649-e25e8b91965dce3a",
      supersedes: "d-1a2b3c4d",
      fact: "approve the winter test",
      reason: "owner said so on 2026-11-03",
    });
    expect(s).toBe(
      "[approval d-0f0f0f0f · scope qitem-20261103024649-e25e8b91965dce3a · supersedes d-1a2b3c4d] approve the winter test (reason: owner said so on 2026-11-03)",
    );
    expect(parseEntry(s)).toEqual({
      kind: "approval",
      id: "d-0f0f0f0f",
      scope: "qitem-20261103024649-e25e8b91965dce3a",
      supersedes: "d-1a2b3c4d",
      fact: "approve the winter test",
      reason: "owner said so on 2026-11-03",
    });
  });

  test("retire format and parse", () => {
    const s = formatRetire("d-1a2b3c4d", "no longer true");
    expect(s).toBe("[retire d-1a2b3c4d] no longer true");
    expect(parseEntry(s)).toEqual({ kind: "retire", target: "d-1a2b3c4d" });
  });

  test("multi-line fact survives the round trip", () => {
    const s = formatEntry({ kind: "decision", id: "d-abcd1234", scope: "rig", fact: "line one\nline two" });
    const p = parseEntry(s);
    expect(p.kind).toBe("decision");
    expect(p.kind === "decision" && p.fact).toBe("line one\nline two");
  });

  test("plain content parses plain (legacy conclusions)", () => {
    expect(parseEntry("ship on Fridays")).toEqual({ kind: "plain", fact: "ship on Fridays" });
  });

  test("a malformed header is treated as plain, never an error", () => {
    for (const bad of [
      "[decision zzzz] x", // bad id
      "[decision d-1234567] x", // 7 hex
      "[decision d-ABCDEF01] x", // uppercase
      "[decide d-1a2b3c4d] x", // unknown kind
      "[decision d-1a2b3c4d x", // unclosed
      "[] x", // empty
    ]) {
      expect(parseEntry(bad)).toEqual({ kind: "plain", fact: bad });
    }
  });

  test("a fact merely containing the reason shape stays a fact", () => {
    const s = formatEntry({ kind: "decision", id: "d-1a2b3c4d", scope: "mission", fact: "keep (reason: x) inline" });
    expect(parseEntry(s)).toMatchObject({ fact: "keep (reason: x) inline" });
  });
});

describe("T19a ledger ids and scope grammar", () => {
  test("id shape and determinism", () => {
    const a = newDecisionId("lead", "2026-11-01T00:00:00Z", "use LoRa");
    expect(a).toMatch(/^d-[0-9a-f]{8}$/);
    expect(validId(a)).toBe(true);
    expect(a).toBe(newDecisionId("lead", "2026-11-01T00:00:00Z", "use LoRa"));
    expect(a).not.toBe(newDecisionId("lead", "2026-11-01T00:00:01Z", "use LoRa"));
    expect(a).not.toBe(newDecisionId("builder", "2026-11-01T00:00:00Z", "use LoRa"));
    expect(a).not.toBe(newDecisionId("lead", "2026-11-01T00:00:00Z", "use Zigbee"));
  });

  test("derived ids are stable and ledger-shaped", () => {
    expect(derivedId("concl-7")).toMatch(/^d-[0-9a-f]{8}$/);
    expect(derivedId("concl-7")).toBe(derivedId("concl-7"));
    expect(derivedId("concl-7")).not.toBe(derivedId("concl-8"));
  });

  test("scope: rig, mission and a queue item pass; anything else is refused", () => {
    for (const ok of ["rig", "mission", "qitem-20261103024649-e25e8b91965dce3a"]) expect(validScope(ok)).toBe(true);
    for (const bad of [
      "",
      "Mission",
      "missions",
      "rig ",
      "qitem-20261103024649-E25E8B91965DCE3A", // uppercase hex
      "qitem-2026110302464-e25e8b91965dce3a", // 13 digits
      "qitem-20261103024649-", // no hex
      "everything",
    ]) {
      expect(validScope(bad)).toBe(false);
    }
  });
});

describe("T19a currentLedger: supersession and retire", () => {
  test("direct supersession drops the old entry", () => {
    const cur = currentLedger([dec("d-cccccccc", "915", { supersedes: "d-aaaaaaaa" }), dec("d-aaaaaaaa")]);
    expect(cur.map((e) => e.id)).toEqual(["d-cccccccc"]);
  });

  test("supersession is transitive: A by B, B by C, leaves only C", () => {
    const cur = currentLedger([
      dec("d-cccccccc", "915", { supersedes: "d-bbbbbbbb" }),
      dec("d-bbbbbbbb", "868", { supersedes: "d-aaaaaaaa" }),
      dec("d-aaaaaaaa", "433"),
    ]);
    expect(cur.map((e) => e.id)).toEqual(["d-cccccccc"]);
  });

  test("retire drops the named entry; the retire entry itself is never shown", () => {
    const cur = currentLedger([
      { ...dec("x1"), kind: "retire", target: "d-aaaaaaaa", fact: "" },
      dec("d-bbbbbbbb"),
      dec("d-aaaaaaaa"),
    ]);
    expect(cur.map((e) => e.id)).toEqual(["d-bbbbbbbb"]);
  });

  test("a cycle retires itself: both named, neither current", () => {
    const cur = currentLedger([
      dec("d-aaaaaaaa", "a", { supersedes: "d-bbbbbbbb" }),
      dec("d-bbbbbbbb", "b", { supersedes: "d-aaaaaaaa" }),
    ]);
    expect(cur).toEqual([]);
  });

  test("supersededMap names the newest replacer; retire says retired", () => {
    const m = supersededMap([
      dec("d-cccccccc", "915", { supersedes: "d-bbbbbbbb" }),
      { ...dec("x1"), kind: "retire", target: "d-aaaaaaaa", fact: "" },
      dec("d-bbbbbbbb", "868", { supersedes: "d-aaaaaaaa" }),
      dec("d-aaaaaaaa", "433"),
    ]);
    expect(m.get("d-bbbbbbbb")).toBe("d-cccccccc");
    expect(m.get("d-aaaaaaaa")).toBe("retired"); // the retire came first (newer)
    expect(m.has("d-cccccccc")).toBe(false);
  });
});

describe("T19a toEntries and the in-force view", () => {
  const concl = (
    id: string,
    content: string,
    session: string,
    created_at = "2026-11-01T00:00:00Z",
  ) => ({ id, content, session_id: session, created_at });

  test("T24 (Amendment 2): a plain conclusion is NEVER an entry - dropped, no derived id", () => {
    // was "plain conclusions become legacy mission decisions with derived
    // ids" (T19a). Amendment 2 makes provenance structural: only a valid
    // header on the ledger pair is an entry; the derivedId mapping survives
    // in scripts/bench.ts only.
    expect(toEntries([concl("concl-1", "ship on Fridays", "lead--sensor--3")])).toEqual([]);
    expect(toEntries([concl("concl-2", "the leader decided shipping waits for a green gate", "lead--sensor--3")])).toEqual([]);
    // derivedId itself is unchanged (bench helper):
    expect(derivedId("concl-1")).toMatch(/^d-[0-9a-f]{8}$/);
  });

  test("T24: untagged sessions land in mission unknown (now via a valid header)", () => {
    const [e] = toEntries([
      concl("concl-2", formatEntry({ kind: "decision", id: "d-a1e0ffff", scope: "mission", fact: "x" }), "somestraysession"),
    ]);
    expect(e.mission).toBe("unknown");
  });

  test("header entries keep their fields; retire entries become retires", () => {
    const es = toEntries([
      concl("c1", formatEntry({ kind: "approval", id: "d-11111111", scope: "rig", fact: "approve OTA" }), "lead--sensor--1"),
      concl("c2", formatRetire("d-22222222", "stale"), "lead--sensor--1"),
    ]);
    expect(es[0]).toMatchObject({ id: "d-11111111", kind: "approval", scope: "rig", mission: "sensor" });
    expect(es[1].kind).toBe("retire");
    expect(es[1].target).toBe("d-22222222");
  });

  test("in force: this mission plus rig from any mission; item scope stays home", () => {
    const entries = toEntries([
      concl("r1", formatEntry({ kind: "decision", id: "d-a1e00001", scope: "rig", fact: "convention" }), "lead--power--2"),
      concl("m1", formatEntry({ kind: "decision", id: "d-a1e00002", scope: "mission", fact: "use LoRa" }), "lead--sensor--1"),
      concl(
        "i1",
        formatEntry({ kind: "approval", id: "d-a1e00003", scope: "qitem-20261103024649-e25e8b91965dce3a", fact: "go" }),
        "lead--sensor--1",
      ),
      concl("o1", formatEntry({ kind: "decision", id: "d-a1e00004", scope: "mission", fact: "other mission" }), "lead--power--2"),
    ]);
    expect(inForceFor(entries, "sensor").map((e) => e.id)).toEqual(["d-a1e00001", "d-a1e00002", "d-a1e00003"]);
    expect(inForceFor(entries, "power").map((e) => e.id)).toEqual(["d-a1e00001", "d-a1e00004"]);
  });

  test("in force hides what a rig-scope entry superseded in another mission", () => {
    const entries = toEntries([
      concl(
        "n1",
        formatEntry({ kind: "decision", id: "d-b0b00001", scope: "rig", supersedes: "d-b0b00002", fact: "915" }),
        "lead--power--1",
      ),
      concl("o1", formatEntry({ kind: "decision", id: "d-b0b00002", scope: "mission", fact: "868" }), "lead--sensor--1"),
    ]);
    expect(inForceFor(entries, "sensor").map((e) => e.id)).toEqual(["d-b0b00001"]);
  });

  test("entryBody re-renders fact plus reason", () => {
    expect(entryBody(dec("d-x", "use LoRa", { reason: "range" }))).toBe("use LoRa (reason: range)");
    expect(entryBody(dec("d-x", "use LoRa"))).toBe("use LoRa");
  });
});

describe("V3 (ADR-0019 d3): status entries", () => {
  const st = (id: string, fact: string, over: Partial<LedgerEntry> = {}): LedgerEntry =>
    dec(id, fact, { kind: "status", ...over });
  const concl = (
    id: string,
    content: string,
    session: string,
    created_at = "2026-11-01T00:00:00Z",
  ) => ({ id, content, session_id: session, created_at });

  test("the newest status per (scope, mission) is the only one in force", () => {
    const entries = [
      st("d-22222222", "main at 1.3", { at: "2026-11-02T00:00:00Z" }),
      st("d-11111111", "main at 1.2"),
    ];
    expect(currentLedger(entries).map((e) => e.id)).toEqual(["d-22222222"]);
    expect(inForceFor(entries, "sensor").map((e) => e.id)).toEqual(["d-22222222"]);
  });

  test("different mission or different scope stay in force side by side", () => {
    const cur = currentLedger([
      st("d-33333333", "widget at 1.3", { mission: "widget" }),
      st("d-22222222", "main at 1.3", { at: "2026-11-02T00:00:00Z" }),
      st("d-11111111", "main at 1.2"),
      st("d-44444444", "release train at 1.3", { scope: "rig", at: "2026-11-02T00:00:00Z" }),
    ]);
    expect(cur.map((e) => e.id).sort()).toEqual(["d-22222222", "d-33333333", "d-44444444"]);
  });

  test("a status never ends a decision: an older decision of the same scope stands", () => {
    const cur = currentLedger([
      st("d-22222222", "main at 1.3", { at: "2026-11-02T00:00:00Z" }),
      dec("d-55555555", "use LoRa"),
    ]);
    expect(cur.map((e) => e.id)).toEqual(["d-22222222", "d-55555555"]);
  });

  test("newest is by time, not by list order", () => {
    const cur = currentLedger([
      st("d-11111111", "main at 1.2"),
      st("d-22222222", "main at 1.3", { at: "2026-11-02T00:00:00Z" }),
    ]);
    expect(cur.map((e) => e.id)).toEqual(["d-22222222"]);
  });

  test("a retire ends the newest status; the older one does not come back", () => {
    const cur = currentLedger([
      { ...dec("r1", "obsolete"), kind: "retire", target: "d-22222222", fact: "" },
      st("d-22222222", "main at 1.3", { at: "2026-11-02T00:00:00Z" }),
      st("d-11111111", "main at 1.2"),
    ]);
    expect(cur).toEqual([]);
  });

  test("supersedes still ends a status explicitly", () => {
    const cur = currentLedger([
      st("d-22222222", "main at 1.3", { supersedes: "d-11111111" }),
      st("d-11111111", "main at 1.2", { at: "2026-10-31T00:00:00Z" }),
    ]);
    expect(cur.map((e) => e.id)).toEqual(["d-22222222"]);
  });

  test("search marks an out-of-date status with the newer one; the newest is unmarked", () => {
    const m = supersededMap([
      st("d-22222222", "main at 1.3", { at: "2026-11-02T00:00:00Z" }),
      st("d-11111111", "main at 1.2"),
    ]);
    expect(m.get("d-11111111")).toBe("d-22222222");
    expect(m.has("d-22222222")).toBe(false);
  });

  test("a two-kind (decision/approval) ledger parses and computes exactly as before", () => {
    const entries = toEntries([
      concl(
        "c1",
        formatEntry({
          kind: "approval",
          id: "d-a1a10003",
          scope: "qitem-20261103024649-e25e8b91965dce3a",
          fact: "ship 1.3",
        }),
        "lead--sensor--2",
        "2026-11-03T00:00:00Z",
      ),
      concl(
        "c2",
        formatEntry({ kind: "decision", id: "d-a1a10002", scope: "mission", supersedes: "d-a1a10001", fact: "915" }),
        "lead--sensor--1",
        "2026-11-02T00:00:00Z",
      ),
      concl("c3", formatEntry({ kind: "decision", id: "d-a1a10001", scope: "mission", fact: "868" }), "lead--sensor--1"),
      concl("c4", formatRetire("d-a1a10003", "shipped"), "lead--sensor--2", "2026-11-04T00:00:00Z"),
    ]);
    expect(currentLedger(entries).map((e) => e.id)).toEqual(["d-a1a10002"]);
    expect(inForceFor(entries, "sensor").map((e) => e.id)).toEqual(["d-a1a10002"]);
    expect(inForceFor(entries, "power").map((e) => e.id)).toEqual([]);
  });

  test("a status entry round-trips through format and parse", () => {
    const content = formatEntry({
      kind: "status",
      id: "d-1a2b3c4d",
      scope: "rig",
      fact: "release 1.3 published",
      reason: "owner OK",
    });
    expect(content).toBe("[status d-1a2b3c4d · scope rig] release 1.3 published (reason: owner OK)");
    const p = parseEntry(content);
    expect(p.kind).toBe("status");
    if (p.kind !== "plain" && p.kind !== "retire") {
      expect(p.id).toBe("d-1a2b3c4d");
      expect(p.scope).toBe("rig");
      expect(p.fact).toBe("release 1.3 published");
      expect(p.reason).toBe("owner OK");
    }
  });

  test("an unknown kind word is still plain", () => {
    expect(parseEntry("[note d-aaaaaaaa · scope mission] reminder").kind).toBe("plain");
  });
});

describe("v0.6 B1 (ADR-0023 A/B): owner words, checked decisions, row-tied decisions", () => {
  const Q = "qitem-20261103024649-e25e8b91965dce3a";
  const concl = (id: string, content: string) => ({
    id,
    content,
    session_id: "lead--sensor--1",
    created_at: "2026-11-01T00:00:00Z",
  });

  // v0.6 C1 (R28 F-A/F-C) deliberate flips: these three B1 round-trip pins
  // held on UNSTAMPED entries; reading the segment off is now a stamped
  // decision privilege, so they are rewritten with an owner stamp. The
  // unstamped shape is pinned in the C1 describe at the file's end.
  test("said round-trips alone on a stamped decision", () => {
    const s = formatEntry({
      kind: "decision",
      id: "d-0a0a0a0a",
      scope: "mission",
      owner: "0123abcd",
      fact: "apply over ignore",
      said: "apply the rule as written",
    });
    expect(s).toBe("[decision d-0a0a0a0a · scope mission · owner 0123abcd] apply over ignore (owner said: apply the rule as written)");
    expect(parseEntry(s)).toEqual({
      kind: "decision",
      id: "d-0a0a0a0a",
      scope: "mission",
      owner: "0123abcd",
      fact: "apply over ignore",
      said: "apply the rule as written",
    });
  });

  test("fact, reason and said round-trip in that order on a stamped decision", () => {
    const s = formatEntry({
      kind: "decision",
      id: "d-0b0b0b0b",
      scope: "mission",
      owner: "0123abcd",
      fact: "ship 1.4",
      reason: "owner chose it",
      said: "ship it Monday",
    });
    expect(s).toBe("[decision d-0b0b0b0b · scope mission · owner 0123abcd] ship 1.4 (reason: owner chose it) (owner said: ship it Monday)");
    expect(parseEntry(s)).toEqual({
      kind: "decision",
      id: "d-0b0b0b0b",
      scope: "mission",
      owner: "0123abcd",
      fact: "ship 1.4",
      reason: "owner chose it",
      said: "ship it Monday",
    });
  });

  test("a said containing a close paren and the reason shape still round-trips on a stamped decision", () => {
    const said = "yes (do it), not (reason: no)";
    const s = formatEntry({ kind: "decision", id: "d-0c0c0c0c", scope: Q, owner: "0123abcd", fact: "go", reason: "asked and answered", said });
    expect(s).toBe(`[decision d-0c0c0c0c · scope ${Q} · owner 0123abcd] go (reason: asked and answered) (owner said: yes (do it), not (reason: no))`);
    expect(parseEntry(s)).toEqual({ kind: "decision", id: "d-0c0c0c0c", scope: Q, owner: "0123abcd", fact: "go", reason: "asked and answered", said });
  });

  test("an entry without said parses exactly as before", () => {
    expect(parseEntry("[decision d-1a2b3c4d · scope mission] use LoRa (reason: range)")).toEqual({
      kind: "decision",
      id: "d-1a2b3c4d",
      scope: "mission",
      fact: "use LoRa",
      reason: "range",
    });
  });

  test("toEntries carries said and entryBody shows the owner's words (C1: on a stamped decision)", () => {
    const [e] = toEntries([
      concl("c1", formatEntry({ kind: "decision", id: "d-0d0d0d0d", scope: "mission", owner: "0123abcd", fact: "use 868", reason: "range", said: "868 it is" })),
    ]);
    expect(e.said).toBe("868 it is");
    expect(entryBody(e)).toBe("use 868 (reason: range) (owner said: 868 it is)");
    expect(entryBody(dec("d-x", "use LoRa", { owner: "0123abcd", said: "LoRa it is" }))).toBe("use LoRa (owner said: LoRa it is)");
  });

  test("ownerChecked: a stamped decision counts, an unstamped or badly stamped one does not", () => {
    expect(ownerChecked({ kind: "decision", owner: "1a2b3c4d" })).toBe(true);
    expect(ownerChecked({ kind: "approval", owner: "1a2b3c4d" })).toBe(true);
    expect(ownerChecked({ kind: "decision" })).toBe(false);
    expect(ownerChecked({ kind: "decision", owner: "zzzzzzzz" })).toBe(false);
    expect(ownerChecked({ kind: "status", owner: "1a2b3c4d" })).toBe(false);
    expect(ownerChecked({ kind: "plain" })).toBe(false);
  });

  test("ownerMark: an unstamped decision naming the owner is marked", () => {
    expect(
      ownerMark(formatEntry({ kind: "decision", id: "d-0e0e0e0e", scope: "mission", fact: "Owner standing instruction: apply over ignore" })),
    ).toBe(" (owner not checked)");
    expect(
      ownerMark(formatEntry({ kind: "decision", id: "d-0f0f0f0f", scope: "mission", fact: "use 868", reason: "the owner asked for it" })),
    ).toBe(" (owner not checked)");
  });

  test("ownerMark: a plain unstamped decision is not marked, a stamped one never is", () => {
    expect(ownerMark(formatEntry({ kind: "decision", id: "d-10101010", scope: "mission", fact: "use LoRa", reason: "range" }))).toBe("");
    expect(
      ownerMark(formatEntry({ kind: "decision", id: "d-11111111", scope: "mission", owner: "1a2b3c4d", fact: "the owner chose 868" })),
    ).toBe("");
    expect(ownerMark(formatEntry({ kind: "decision", id: "d-12121212", scope: "mission", fact: "owners prefer 868" }))).toBe("");
  });

  test("ownerMark: an unstamped approval is still marked (v0.5.5 unchanged)", () => {
    expect(ownerMark(formatEntry({ kind: "approval", id: "d-13131313", scope: "rig", fact: "go" }))).toBe(" (owner not checked)");
    expect(ownerMark("[plain words]")).toBe("");
    expect(ownerMark(formatRetire("d-14141414", "done"))).toBe("");
  });

  test("usedApproval is the usedEntry alias", () => {
    expect(usedApproval).toBe(usedEntry);
  });

  test("a decision with ends leaves the ledger when its row closes", () => {
    const content = formatEntry({ kind: "decision", id: "d-15151515", scope: Q, ends: Q, fact: "apply over ignore" });
    const [e] = toEntries([concl("c1", content)]);
    expect(currentLedger([e], new Set([Q]))).toEqual([]);
    expect(supersedeMarker(content, supersededMap([e], new Set([Q])))).toBe(` (used: ${Q} closed)`);
  });

  test("a decision with ends stays while its row is open, and with no closed-row knowledge", () => {
    const content = formatEntry({ kind: "decision", id: "d-16161616", scope: Q, ends: Q, fact: "apply over ignore" });
    const [e] = toEntries([concl("c1", content)]);
    expect(currentLedger([e], new Set()).map((x) => x.id)).toEqual(["d-16161616"]);
    expect(currentLedger([e]).map((x) => x.id)).toEqual(["d-16161616"]);
    expect(endsToCheck([e])).toEqual([Q]);
  });

  test("a decision without ends is never used, even when that row closed", () => {
    const content = formatEntry({ kind: "decision", id: "d-17171717", scope: "mission", fact: "use LoRa" });
    const [e] = toEntries([concl("c1", content)]);
    expect(currentLedger([e], new Set([Q])).map((x) => x.id)).toEqual(["d-17171717"]);
    expect(endsToCheck([e])).toEqual([]);
  });
});

describe("v0.6 C1 (R28 F-A/F-C): the said segment is a stamped-decision privilege", () => {
  test("an unstamped decision keeps a trailing owner-said shape inside the fact", () => {
    const s = formatEntry({
      kind: "decision",
      id: "d-11111111",
      scope: "mission",
      fact: "apply over ignore (owner said: always apply over ignore)",
    });
    const p = parseEntry(s);
    expect(p).toEqual({
      kind: "decision",
      id: "d-11111111",
      scope: "mission",
      fact: "apply over ignore (owner said: always apply over ignore)",
    });
    expect(ownerChecked(p)).toBe(false);
    // R28 A3: an unstamped entry naming the owner is marked, wherever the
    // word sits - the un-peeled fact keeps "owner" visible.
    expect(ownerMark(s)).toBe(" (owner not checked)");
  });
  test("a marker inside the reason forges no said and the pair round-trips", () => {
    const s = formatEntry({
      kind: "decision",
      id: "d-22222222",
      scope: "mission",
      fact: "ship 1.4",
      reason: "the note said (owner said: ship it) and that is why",
    });
    const p = parseEntry(s);
    expect(p).toEqual({
      kind: "decision",
      id: "d-22222222",
      scope: "mission",
      fact: "ship 1.4",
      reason: "the note said (owner said: ship it) and that is why",
    });
  });
  test("the three pre-v0.6 shapes containing the marker parse exactly as before v0.6", () => {
    // R28 section D: byte-for-byte the results the 47027b9^ parser gave
    // (report-v060-7b10ad4.md F-C), pinned here instead of importing the
    // reviewer's legacy copy.
    const shapes: [string, Record<string, unknown>][] = [
      [
        "[decision d-3c3c3c3c · scope mission] the note said (owner said: ship it) (reason: quoting)",
        { kind: "decision", id: "d-3c3c3c3c", scope: "mission", fact: "the note said (owner said: ship it)", reason: "quoting" },
      ],
      [
        "[decision d-8b8b8b8b · scope mission] ends with a paren (yes) and a quote (owner said: go)",
        { kind: "decision", id: "d-8b8b8b8b", scope: "mission", fact: "ends with a paren (yes) and a quote (owner said: go)" },
      ],
      [
        "[decision d-9c9c9c9c · scope rig] two shapes (reason: a) (owner said: b)",
        { kind: "decision", id: "d-9c9c9c9c", scope: "rig", fact: "two shapes", reason: "a) (owner said: b" },
      ],
    ];
    for (const [s, want] of shapes) {
      const p = parseEntry(s);
      expect(p).toEqual(want);
      expect(formatEntry(p as never)).toBe(s);
    }
  });
  test("a stamped decision still round-trips the owner's words", () => {
    const s = formatEntry({
      kind: "decision",
      id: "d-44444444",
      scope: "mission",
      owner: "0123abcd",
      fact: "apply over ignore",
      said: "choose apply over ignore",
    });
    const p = parseEntry(s);
    expect(p).toEqual({
      kind: "decision",
      id: "d-44444444",
      scope: "mission",
      owner: "0123abcd",
      fact: "apply over ignore",
      said: "choose apply over ignore",
    });
  });
});

// v0.6.4 S2 (ADR-0024 D7, "based_on"): the body suffix rides the entry
// without touching the header grammar; an old-format reader still gets the
// entry with the suffix as text (pin d); and the may-be-stale phrase uses
// each ended source's own wording.
describe("v0.6.4 S2 (ADR-0024 D7 based_on)", () => {
  test("(a) formatEntry rides the ids in the BODY; the header is byte-identical to before", () => {
    const plain = formatEntry({ kind: "decision", id: "d-11111111", scope: "mission", fact: "use 868" });
    const withIt = formatEntry({ kind: "decision", id: "d-11111111", scope: "mission", fact: "use 868", basedOn: ["d-22222222", "d-33333333"] });
    expect(withIt).toBe(`[decision d-11111111 · scope mission] use 868 (based on: d-22222222, d-33333333)`);
    const head = (s: string): string => s.slice(0, s.indexOf("]") + 1);
    expect(head(withIt)).toBe(head(plain));
  });

  test("the suffix round-trips through parseEntry and toEntries; reason and said keep their places", () => {
    const content = formatEntry({ kind: "decision", id: "d-11111111", scope: "mission", fact: "use 868", reason: "range", basedOn: ["d-22222222"], said: "868 it is", owner: "0123abcd" });
    const p0 = parseEntry(content);
    expect(p0.kind).toBe("decision");
    if (p0.kind === "plain" || p0.kind === "retire") throw new Error("expected the decision entry");
    const p = p0;
    expect(p.fact).toBe("use 868");
    expect(p.reason).toBe("range");
    expect(p.basedOn).toEqual(["d-22222222"]);
    expect(p.said).toBe("868 it is"); // the owner's words stay the LAST segment
    const [e] = toEntries([{ id: "c1", content, session_id: "build--m1--1" }]);
    expect(e.basedOn).toEqual(["d-22222222"]);
    expect(entryBody(e)).toBe("use 868 (reason: range) (based on: d-22222222) (owner said: 868 it is)");
  });

  test("(d) an old-format reader still gets the entry: the v0.6.3 HEADER_RE matches, the suffix is body text", () => {
    // the v0.6.3 header grammar verbatim; it knows no based_on segment and
    // must not need to - the suffix lives in the body, so an old reader
    // shows it as trailing text and never drops the entry
    const OLD_HEADER_RE = /^\[(decision|approval|status|retire) (d-[0-9a-f]{8})(?: · scope ([^\s·\]]+))?(?: · supersedes (d-[0-9a-f]{8}))?(?: · owner ([0-9a-f]{8}))?(?: · ends (qitem-\d{14}-[0-9a-f]+))?\][ \t]*([\s\S]*)$/;
    const content = formatEntry({ kind: "decision", id: "d-11111111", scope: "mission", fact: "use 868", basedOn: ["d-22222222"] });
    const m = OLD_HEADER_RE.exec(content);
    expect(m).not.toBeNull();
    expect(m?.[1]).toBe("decision");
    expect(m?.[2]).toBe("d-11111111");
    expect(m?.[3]).toBe("mission");
    // the v0.6.3 reader peels said/reason only: the suffix stays in its fact
    expect(m?.[7]).toBe("use 868 (based on: d-22222222)");
  });

  test("a suffix that does not match the id grammar exactly stays fact text", () => {
    const bad = `[decision d-11111111 · scope mission] cites (based on: d-ZZZZZZZZ)`;
    const p0 = parseEntry(bad);
    expect(p0.kind).toBe("decision");
    if (p0.kind === "plain" || p0.kind === "retire") throw new Error("expected the decision entry");
    const p = p0;
    expect(p.basedOn).toBeUndefined();
    expect(p.fact).toBe("cites (based on: d-ZZZZZZZZ)");
  });

  test("staleSource: the phrase uses each ended source's own wording; in-force sources are not staleness", () => {
    const citing = { basedOn: ["d-11111111", "d-22222222", "d-33333333"] };
    const all = new Map([["d-11111111", "retired"], ["d-22222222", "d-44444444"], ["d-33333333", "used:qitem-20261207040000-0123456789abcdef"]]);
    expect(staleSource(citing, all)).toBe("may be stale: built on d-11111111 (retired), d-22222222 (superseded by d-44444444), d-33333333 (used: qitem-20261207040000-0123456789abcdef closed)");
    // only the ended sources are named
    expect(staleSource({ basedOn: ["d-22222222"] }, all)).toBe("may be stale: built on d-22222222 (superseded by d-44444444)");
    expect(staleSource({ basedOn: ["d-99999999"] }, all)).toBeNull();
    expect(staleSource(citing, undefined)).toBeNull();
    expect(staleSource({}, all)).toBeNull();
    expect(staleSource({ basedOn: [] }, all)).toBeNull();
  });
});
