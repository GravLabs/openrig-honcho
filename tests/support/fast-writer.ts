// F1 concurrency helper: one writer process. argv: stateDir workspace seat
// count. Inserts `count` rows with distinct client ids and exits.
import { openFast, addMessages } from "../../plugin/src/fastindex.ts";

const [stateDir, ws, seat, countS] = process.argv.slice(2);
const count = Number(countS);
const h = openFast(stateDir, ws);
if (h === null) {
  throw new Error("openFast failed");
}
const rows = Array.from({ length: count }, (_, i) => ({
  client_id: `${seat}-${i}`,
  seat,
  sender: seat,
  session: `${seat}--general--1`,
  mission: "general",
  kind: "prompt",
  created_at: new Date().toISOString(),
  text: `writer ${seat} message ${i}`,
}));
const n = addMessages(h, rows);
h.close();
console.log(String(n));