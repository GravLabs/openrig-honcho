// F-R57b-1 (v0.7.2): the kwindex handle's close() must really close the
// connection (the S1b refactor left it closing a removed variable, so the
// ReferenceError was swallowed and every openIndex leaked its connection).
import { describe, expect, test } from "bun:test";
import { makeTempDir } from "../support/tempdir.ts";
import { openIndex, openIndexRO } from "../../plugin/src/kwindex.ts";

describe("F-R57b-1 kwindex close", () => {
  test("close() closes the read-write handle: a query after close throws", () => {
    const h = openIndex(makeTempDir("kwclose-"), "ws", "seat");
    expect(h).not.toBeNull();
    h!.db.query("SELECT 1").get();
    h!.close();
    expect(() => h!.db.query("SELECT 1").get()).toThrow();
  });
  test("close() closes the read-only handle too", () => {
    const base = makeTempDir("kwclose-ro-");
    openIndex(base, "ws", "seat")!.close();
    const r = openIndexRO(base, "ws", "seat");
    expect(r).not.toBeNull();
    r!.close();
    expect(() => r!.db.query("SELECT 1").get()).toThrow();
  });
});
