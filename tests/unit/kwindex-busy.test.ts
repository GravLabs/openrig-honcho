// F-R57-1 (v0.7.2): a keyword index still in the old rollback-journal mode,
// locked EXCLUSIVE by another process while openIndex runs (on a pilot: the
// detached sync runner or another seat's reader during the WAL conversion).
// The open must step aside - never rename the live file or rebuild it empty.
// Deterministic: in rollback mode an EXCLUSIVE lock blocks readers too, so
// the busy path is certain (a WAL-mode lock would not block the open).
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "../support/tempdir.ts";
import { openIndex } from "../../plugin/src/kwindex.ts";

describe("F-R57-1 kwindex busy open", () => {
  test("an exclusive lock on an old-journal index during openIndex keeps the index and its rows", async () => {
    const base = makeTempDir("kwbusy-");
    const h = openIndex(base, "ws", "seat");
    expect(h).not.toBeNull();
    h!.db.exec("CREATE TABLE IF NOT EXISTS probe_marker(x)");
    h!.db.exec("INSERT INTO probe_marker VALUES (42)");
    h!.db.close();
    const dir = join(base, "ws", "kwindex");
    const file = readdirSync(dir).find((f) => f.endsWith(".db"));
    expect(file).toBeDefined();
    const path = join(dir, file as string);
    const raw = new Database(path);
    raw.exec("PRAGMA journal_mode=DELETE;");
    raw.close();
    const holder = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const {Database}=require("bun:sqlite");const d=new Database(${JSON.stringify(path)});` +
          `d.exec("PRAGMA journal_mode=DELETE;BEGIN EXCLUSIVE;");console.log("held");` +
          `await Bun.sleep(1500);d.exec("COMMIT");d.close();`,
      ],
      { stdout: "pipe" },
    );
    await holder.stdout.getReader().read(); // the lock is held
    const h2 = openIndex(base, "ws", "seat");
    await holder.exited;
    h2?.db.close();
    expect(readdirSync(dir).filter((f) => f.includes("corrupt"))).toHaveLength(0);
    const d = new Database(path, { readonly: true });
    expect((d.query("SELECT x FROM probe_marker").get() as { x: number }).x).toBe(42);
    d.close();
  });
});
