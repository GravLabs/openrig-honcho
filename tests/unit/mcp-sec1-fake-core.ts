// S1 F-SEC1-7 pin helper: a fake core that emits one over-long line on the
// first initialize, then answers normally. The proxy must drop the long line
// (class only) and keep serving.
import { readFileSync } from "node:fs";
const versionFile = process.env.FAKE_VERSION_FILE ?? "";
const marker = (() => {
  try {
    return (JSON.parse(readFileSync(versionFile, "utf8")) as { version?: string }).version ?? "";
  } catch {
    return "";
  }
})();
const send = (o: unknown): void => process.stdout.write(JSON.stringify(o) + "\n");
let first = true;
let buf = "";
const dec = new TextDecoder();
for await (const chunk of process.stdin) {
  buf += dec.decode(chunk, { stream: true });
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim() === "") continue;
    const m = JSON.parse(line) as { id?: number; method?: string };
    if (m.id === undefined || m.id === null) continue;
    if (m.method === "initialize" && first) {
      first = false;
      // one over-long line, no newline until after it
      process.stdout.write("x".repeat(17 * 1024 * 1024) + "\n");
      send({
        jsonrpc: "2.0",
        id: m.id,
        result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: marker } },
      });
      continue;
    }
    if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "t-" + marker }] } });
    else send({ jsonrpc: "2.0", id: m.id, result: {} });
  }
}