// T8d-1 item 3: the gate's repo scan (ADR-0006 X5/X6, precision rule
// ADR-0007). `bun run scripts/scan.ts` exits 1 on any failure. Never prints a
// matched value - only file:line:kind.
//
// (a) secret scan: redact() over every tracked file (git ls-files) and every
//     file under release/ when it exists. FAIL on the high-confidence kinds
//     (anthropic, strata, jwt, pem, hex64, opaque, json-secret, gittoken - F1,
//     ADR-0018: GitHub and GitLab tokens, the redact.ts gittoken rule). assignment/
//     bearer matches whose value is code (contains ( [ . $ / { or is an
//     env-var-name token) are LISTED, not failed; any other such match fails.
//     ZONES (ADR-0007, amended a9ee84a): under .claude/skills/ (vendored
//     upstream docs) every match is LISTED, never failed. Under tests/ a
//     high-confidence match PASSES (lists) only when the line carries the
//     marker `fake-secret` - an unmarked high-confidence match FAILS, so a
//     real secret pasted into a test by accident is caught. A code-value
//     assignment/bearer match stays LISTED in tests/ too (the amendment marks
//     synthetic VALUES, not env lookups - the architect's ~42-line estimate
//     is the HIGH set); a non-code assignment/bearer match in tests/ follows
//     the same marker rule: marked LISTED, unmarked FAILED. Elsewhere the
//     base rules are strict.
// (b) zero runtime deps: no node_modules under plugin/, and no package.json
//     (tracked or under release/) with a non-empty dependency map.
// (c) exactly ONE execFile( in plugin/, in plugin/src/nudge.ts; no bare
//     exec(, no spawn(, no shell: true, no eval(, no new Function; the
//     child_process module is importable only in nudge.ts (a bare `.exec(`
//     on a RegExp - the 6 existing call sites - is not the child_process
//     surface; the import check is what closes that door). ADR-0021 d3
//     (X5 amended): the only quoted rig verbs in plugin/ are "queue","show"
//     and "queue","create" (adjacent quoted literals), and a "rig" argv
//     head (quoted "rig" followed by the argv: an array literal or the args
//     variable) outside nudge.ts fails.

import { execSync } from "node:child_process";

/** v0.5.9 (ADR-0006 X5 amended): the one git call site, guard argv included. */
const GIT_CALL = 'spawnSync("git", ["-c", "core.fsmonitor=false", ...args],';
/** K2 detached sync: the one allowed spawn( call site shape in the hooks. */
const KWSYNC_SPAWN = 'spawn([process.execPath, join(import.meta.dir, "kwsync-run.ts"), ...process.argv.slice(2)], {';
/** T2 (ADR-0030 d3): the rig_memory stdio proxy's one allowed spawn( shape -
 * the real server as a child - plus its test-only core override. */
const MCP_PROXY_SPAWN = 'spawn([process.execPath, join(import.meta.dir, "mcp-core.ts"), ...process.argv.slice(2)], {';
const MCP_TEST_SPAWN = 'spawn([process.execPath, testCore, ...process.argv.slice(2)], {';
/** R22 F-S1: git options that write files, run programs or move git elsewhere. */
const GIT_ARG_FORBIDDEN = /["'`](-c|-C|--output(=[^"'`]*)?|-o|--ext-diff|--textconv|--exec-path(=[^"'`]*)?|--git-dir(=[^"'`]*)?|--work-tree(=[^"'`]*)?|--upload-pack(=[^"'`]*)?|core\.[A-Za-z]+=[^"'`]*)["'`]/g;
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { redact } from "../plugin/src/redact.ts";

export interface Finding {
  file: string;
  line: number; // 0 = file-level finding
  kind: string;
  why: string;
}

export interface ScanResult {
  files: number;
  fails: Finding[];
  lists: Finding[];
  notes: string[];
  ok: boolean;
  summary: string;
}

const HIGH = ["anthropic", "strata", "jwt", "pem", "hex64", "opaque", "json-secret", "gittoken", "aws"];
const TESTS_PREFIX = "tests/";
const SKILLS_PREFIX = ".claude/skills/";
/** Architect ruling 04:06Z (T9): release checksums ship lowercase "<64hex>
 * <space><space><path>" lines, which the hex64 rule would fail on every
 * future gate. EXACTLY that line shape inside a file named SHA256SUMS
 * directly under release/v<something>/ is not a finding; every other line of
 * that file, and the same line anywhere else, is scanned normally. */
const SUMS_FILE = /^release\/v[^/]+\/SHA256SUMS$/;
const SUMS_LINE = /^[0-9a-f]{64}  \S+$/;
/** ADR-0007 (a9ee84a): the substring a tests/ line must carry for a synthetic
 * secret-shaped value to pass the high-confidence (and non-code low) rules. */
export const FAKE_MARKER = "fake-secret";

// Value extractors mirror redact.ts's own patterns exactly, so "matched or
// not" (redact's verdict) and "what is the value" (this scan's verdict)
// agree. Kept as factories: fresh lastIndex per line.
const assignVals = (): RegExp =>
  new RegExp(String.raw`\b[A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*\s*[=:]\s*["']?([^\s"']{8,})`, "gi");
const bearerVals = (): RegExp =>
  new RegExp(String.raw`(?:authorization:\s*(?:bearer|basic)\s+|bearer\s+)(\S{16,})`, "gi");

const isCodeValue = (v: string): boolean =>
  /[(\/[\].${]/.test(v) || /^[A-Z][A-Z0-9_]{2,}$/.test(v); // call/path/index/attr/interp or an env-var NAME token

const collect = (re: RegExp, line: string): string[] => {
  const out: string[] = [];
  let m = re.exec(line);
  while (m !== null) {
    out.push(m[1] as string);
    m = re.exec(line);
  }
  return out;
};

const walkFiles = (dir: string, prefix: string, into: Map<string, string>): void => {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name);
    const rel = `${prefix}/${e.name}`;
    if (e.isDirectory()) walkFiles(abs, rel, into);
    else if (e.isFile()) into.set(rel, abs);
  }
};

export function scanRepo(root: string): ScanResult {
  const fails: Finding[] = [];
  const lists: Finding[] = [];
  const notes: string[] = [];
  let fileCount = 0;

  const fail = (file: string, line: number, kind: string, why: string): void => {
    fails.push({ file, line, kind, why });
  };
  const list = (file: string, line: number, kind: string, why: string): void => {
    lists.push({ file, line, kind, why });
  };

  // --- gather targets: tracked files + release/ ---
  // Architect 22:45Z (review observation): a scan of nothing is not a pass.
  // A git ls-files ERROR (e.g. a non-git dir) or a ZERO file list fails the
  // scan outright - silent degradation to release/ would print PASS over an
  // unscanned tree.
  const targets = new Map<string, string>(); // rel -> abs
  let tracked: string[] = [];
  let lsFilesOk = true;
  try {
    tracked = execSync("git ls-files", { cwd: root, encoding: "utf8" }).split("\n").filter((s) => s !== "");
  } catch {
    lsFilesOk = false;
    fail("(scan)", 0, "git_ls_files", "git ls-files failed (not a git repo?) - a scan of nothing is not a pass");
  }
  if (lsFilesOk && tracked.length === 0) {
    fail("(scan)", 0, "no_tracked_files", "git ls-files returned zero files - a scan of nothing is not a pass");
  }
  for (const rel of tracked) {
    const abs = join(root, rel);
    if (existsSync(abs) && statSync(abs).isFile()) targets.set(rel, abs);
  }
  walkFiles(join(root, "release"), "release", targets);

  // --- (a) secret scan ---
  for (const [rel, abs] of targets) {
    let buf: Buffer;
    try {
      buf = readFileSync(abs);
    } catch {
      notes.push(`unreadable, skipped: ${rel}`);
      continue;
    }
    if (buf.subarray(0, 8192).includes(0)) {
      notes.push(`binary, skipped: ${rel}`);
      continue;
    }
    fileCount += 1;
    const inTests = rel.startsWith(TESTS_PREFIX);
    const skillsOnly = !inTests && rel.startsWith(SKILLS_PREFIX);
    const lines = buf.toString("utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i] as string;
      if (SUMS_FILE.test(rel) && SUMS_LINE.test(ln)) continue; // the ruled sums shape
      const marked = ln.includes(FAKE_MARKER); // ADR-0007 tests/ marker
      let counts: Record<string, number>;
      try {
        counts = redact(ln).counts;
      } catch {
        continue;
      }
      for (const k of HIGH) {
        if ((counts[k] ?? 0) > 0) {
          if (skillsOnly) list(rel, i + 1, k, "listed zone (vendored examples)");
          else if (inTests && marked) list(rel, i + 1, k, "tests/ line marked fake-secret");
          else if (inTests) fail(rel, i + 1, k, "high-confidence secret shape in tests/ without the fake-secret marker");
          else fail(rel, i + 1, k, "high-confidence secret shape");
        }
      }
      for (const k of ["assignment", "bearer"]) {
        if ((counts[k] ?? 0) === 0) continue;
        const vals = collect(k === "assignment" ? assignVals() : bearerVals(), ln);
        const placeholder = (v: string): boolean => v.startsWith("<"); // <value>, <64hex>: doc template markers
        if (skillsOnly) {
          list(rel, i + 1, k, "listed zone (vendored examples)");
        } else if (vals.length === 0) {
          list(rel, i + 1, k, "value not extractable");
        } else if (vals.some((v) => isCodeValue(v) || placeholder(v))) {
          list(rel, i + 1, k, vals.some(isCodeValue) ? "code value" : "placeholder value");
        } else if (inTests && marked) {
          list(rel, i + 1, k, "tests/ line marked fake-secret");
        } else if (inTests) {
          fail(rel, i + 1, k, "assignment/bearer match with a non-code value in tests/ without the fake-secret marker");
        } else {
          fail(rel, i + 1, k, "assignment/bearer match with a non-code value");
        }
      }
    }
  }

  // --- (b) zero runtime deps ---
  const nmWalk = (dir: string, rel: string): void => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const childRel = `${rel}/${e.name}`;
      if (e.name === "node_modules") fail(childRel, 0, "node_modules", "plugin/ must ship zero dependencies");
      else nmWalk(join(dir, e.name), childRel);
    }
  };
  nmWalk(join(root, "plugin"), "plugin");

  for (const [rel, abs] of targets) {
    if (!rel.endsWith("package.json")) continue;
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(readFileSync(abs, "utf8")) as Record<string, unknown>;
    } catch {
      notes.push(`package.json unparseable: ${rel}`);
      continue;
    }
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      const map = pkg[field];
      if (map && typeof map === "object" && Object.keys(map as object).length > 0) {
        fail(rel, 0, field, "package.json declares dependencies");
      }
    }
  }

  // --- (c) the one subprocess ---
  const subFiles = [...targets.entries()].filter(([rel]) => /(^|\/)plugin\//.test(rel) && rel.endsWith(".ts"));
  let execFileTotal = 0;
  let gitSpawnTotal = 0;
  let execFileOutsideNudge = 0;
  for (const [rel, abs] of subFiles) {
    let text = "";
    try {
      text = readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const isNudge = rel === "plugin/src/nudge.ts";
    // v0.5.9 (ADR-0006 X5 amended 2026-11-23): the second named subprocess -
    // plugin/src/changed.ts runs `git` (fixed binary, fixed verbs, no shell)
    // through exactly one spawnSync("git", ...) call site; spawnSync anywhere
    // else, or with any other binary, fails.
    const isChanged = rel === "plugin/src/changed.ts";
    // R22 F-S1: the call site is pinned with its guard argv, byte for byte,
    // and is not a method call (Bun.spawnSync is a different function).
    for (const m of text.matchAll(/\bspawnSync\s*\(/g)) {
      const at = m.index as number;
      if (!isChanged || text[at - 1] === "." || !text.slice(at).startsWith(GIT_CALL)) {
        fail(rel, lineOf(text, at), "spawn_sync", `spawnSync( is allowed only as ${GIT_CALL} in plugin/src/changed.ts (X5)`);
      } else gitSpawnTotal += 1;
    }
    // R22 F-S1: git options that write files, run programs or change where
    // git looks are forbidden in plugin/ (the guard prefix above is the one
    // allowed "-c"; it is cut out of changed.ts before this check)
    const argText = isChanged ? text.split(GIT_CALL).join("") : text;
    for (const m of argText.matchAll(GIT_ARG_FORBIDDEN))
      fail(rel, 0, "git_args", `git option ${JSON.stringify(m[0])} is forbidden in plugin/ (X5)`);
    // R22 recheck F-T3: every git(...) call in plugin/ names a read-only verb
    // as its first argv literal - log, rev-list or diff - and nothing else
    for (const m of text.matchAll(/\bgit\s*\(/g)) {
      const at = m.index as number;
      if (text[at - 1] === "." || text[at - 1] === "_") continue;
      const rest = text.slice(at);
      if (!/^git\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*\[\s*"(log|rev-list|diff)"/.test(rest))
        fail(rel, lineOf(text, at), "git_verb", "a git( call must start its argv with \"log\", \"rev-list\" or \"diff\" (X5)");
      // R22 recheck F-T4: a log or diff argv carries --no-ext-diff and --no-textconv
      const argv = /^git\s*\([^\[]*\[([^\]]*)\]/.exec(rest)?.[1] ?? "";
      if (/^\s*"(log|diff)"/.test(argv) && !(argv.includes('"--no-ext-diff"') && argv.includes('"--no-textconv"')))
        fail(rel, lineOf(text, at), "git_ext_diff", "a git log/diff argv must carry \"--no-ext-diff\" and \"--no-textconv\" (X5)");
    }
    // R22 F-S1: the other child_process entry points, in any spelling
    for (const m of text.matchAll(/\b(execSync|execFileSync|fork)\s*\(/g))
      fail(rel, lineOf(text, m.index as number), "exec_sync", `${m[1]}( is forbidden (X5)`);
    for (const m of text.matchAll(/\bexecFile\s*\(/g)) {
      execFileTotal += 1;
      void m;
      if (!isNudge) execFileOutsideNudge += 1;
    }
    // ADR-0021 d3 (X5 amended): the runner speaks exactly two queue verbs;
    // any other quoted "queue",<verb> pair in plugin/ fails, and so does a
    // "rig" argv head (quoted "rig" followed by the argv: a literal array or
    // the args variable) anywhere outside nudge.ts. A "rig" mentioned in
    // prose without an argv is not a call (see the scope comment in
    // inject.ts) and does not match.
    for (const m of text.matchAll(/"queue"\s*,\s*"([a-zA-Z-]+)"/g))
      if (m[1] !== "show" && m[1] !== "create")
        fail(rel, lineOf(text, m.index as number), "queue_verb", `the only quoted "queue" verbs in plugin/ are "show" and "create" (X5)`);
    // the create argv must declare its origin: the daily check runs from a
    // systemd timer, outside any seat, where queue create refuses without
    // --source (architect probe 2026-11-25)
    for (const m of text.matchAll(/"queue"\s*,\s*"create"/g))
      if (!text.includes('"--source"'))
        fail(rel, lineOf(text, m.index as number), "queue_source", `the "queue","create" argv must carry a quoted "--source" (the timer is not a seat, X5)`);
    if (!isNudge)
      for (const m of text.matchAll(/"rig"\s*,\s*(?:\[|args\b)/g))
        fail(rel, lineOf(text, m.index as number), "rig_call", `a "rig" argv head outside plugin/src/nudge.ts (X5)`);
    for (const m of text.matchAll(/exec\s*\(/g)) {
      const before = text[(m.index as number) - 1];
      if (before !== ".") fail(rel, lineOf(text, m.index as number), "exec", "bare exec( is forbidden (X5)");
    }
    // no dot-exemption here: Bun.spawn / child_process.spawn are real
    // subprocesses; only RegExp's .exec( needs the receiver check. The one
    // named exceptions (K2 detached sync + T2 stdio proxy, architect
    // 2026-12-24): the two hooks spawn plugin/bin/kwsync-run.ts, and
    // plugin/bin/mcp.ts spawns plugin/bin/mcp-core.ts (plus its test-only
    // core override), each with the pinned argv and options below, byte for
    // byte; any other spawn( still fails.
    const isHookSpawn = rel === "plugin/bin/stop.ts" || rel === "plugin/bin/session-start.ts";
    const isProxySpawn = rel === "plugin/bin/mcp.ts";
    for (const m of text.matchAll(/\bspawn\s*\(/g)) {
      const at = m.index as number;
      const rest = text.slice(at);
      const ok = isHookSpawn
        ? rest.startsWith(KWSYNC_SPAWN)
        : isProxySpawn
          ? rest.startsWith(MCP_PROXY_SPAWN) || rest.startsWith(MCP_TEST_SPAWN)
          : false;
      if (!ok) {
        fail(rel, lineOf(text, at), "spawn", "spawn( is forbidden (X5)");
      }
    }
    for (const m of text.matchAll(/shell\s*:\s*true/g)) fail(rel, lineOf(text, m.index as number), "shell", "shell: true is forbidden (X5)");
    for (const m of text.matchAll(/\beval\s*\(/g)) {
      const before = text[(m.index as number) - 1];
      if (before !== ".") fail(rel, lineOf(text, m.index as number), "eval", "eval( is forbidden (X5)");
    }
    for (const m of text.matchAll(/\bnew\s+Function\b/g)) fail(rel, lineOf(text, m.index as number), "new_function", "new Function is forbidden (X5)");
    // R22 F-S1: the Function constructor called without new, by any receiver
    for (const m of text.matchAll(/(?<!new\s+)\bFunction\s*\(|\[\s*["'`]Function["'`]\s*\]/g))
      fail(rel, lineOf(text, m.index as number), "new_function", "the Function constructor is forbidden (X5)");
    // R22 F-S1: any spelling - "child_process" or "node:child_process", static
    // import, require or dynamic import - is the module
    if (!isNudge && !isChanged && /["'`](node:)?child_process["'`]/.test(text)) {
      fail(rel, 0, "child_process_import", "only plugin/src/nudge.ts and plugin/src/changed.ts may import child_process (X5)");
    }
  }
  // "exactly one" only binds trees that carry the full plugin layout (the
  // nudge call site exists); stripped trees still get every forbidden check
  const fullPlugin = [...targets.keys()].some((rel) => /(^|\/)plugin\/src\/nudge\.ts$/.test(rel));
  if (fullPlugin) {
    if (gitSpawnTotal > 1) fail("plugin", 0, "git_spawn_count", `expected at most 1 spawnSync("git", ...) in plugin/, found ${gitSpawnTotal}`);
    if (execFileTotal !== 1) fail("plugin", 0, "exec_file_count", `expected exactly 1 execFile( in plugin/, found ${execFileTotal}`);
    else if (execFileOutsideNudge > 0) fail("plugin", 0, "exec_file_location", `execFile( outside plugin/src/nudge.ts: ${execFileOutsideNudge}`);
  }

  const ok = fails.length === 0;
  const summary = `scan: ${ok ? "PASS" : "FAIL"} files=${fileCount} fails=${fails.length} listed=${lists.length}${notes.length > 0 ? ` notes=${notes.length}` : ""}`;
  return { files: fileCount, fails, lists, notes, ok, summary };
}

const lineOf = (text: string, idx: number): number => {
  let n = 1;
  for (let i = 0; i < idx && i < text.length; i++) if (text[i] === "\n") n += 1;
  return n;
};

/** The ONLY printed representation of a finding - structurally cannot carry
 * a matched value, only file:line:kind. */
export const formatFinding = (f: Finding, tag: string): string => `${tag} ${f.file}:${f.line}:${f.kind}`;

export function render(r: ScanResult): string {
  const out: string[] = [];
  // `why` is a fixed phrase, never a matched value (see Finding's callers)
  for (const f of r.fails) out.push(`${formatFinding(f, "FAIL")} ${f.why}`);
  for (const f of r.lists) out.push(formatFinding(f, "LIST"));
  for (const n of r.notes) out.push(`NOTE ${n}`);
  out.push(r.summary);
  return out.join("\n");
}

if (import.meta.main) {
  const root = resolve(process.argv[2] ?? process.cwd());
  const result = scanRepo(root);
  console.log(render(result));
  process.exit(result.ok ? 0 : 1);
}
