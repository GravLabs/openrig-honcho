// v0.6.4 S1c (ADR-0024 decision 1, the "Next-turn notes" bullet): some tool
// warnings live only in the tool's reply, which a seat may skim past. A tool
// reply that qualifies (see noteWarningFor in mcp.ts - one refusal or partial
// outcome list there) also appends ONE short redacted line to a small per-seat
// notes file; the synchronous UserPromptSubmit hook (bin/recall.ts) shows the
// pending lines once at the start of the seat's next turn and clears the file
// - shown once, never again.
//
// File: <stateDir>/<workspace>/seats/<peer>.notes.jsonl - mode 0600 inside
// the existing 0700 seats dir (the same idiom as held.ts). Cap: newest 5
// notes, each at most 300 characters; newest wins when over the cap. Writing
// must NEVER fail the tool that produced the warning: every failure here is
// swallowed, and a note that cannot be written costs only its own reminder.
//
// tsc discipline: this repo's baseline counts a literal "node:X" import as
// one error each, so the two node modules load through non-literal specifiers
// (the B2/S1a lesson) and every file function here is async.

import { redact } from "./redact.ts";
import { seatStatePath } from "./missions.ts";
import { NOTES_LABEL } from "./labels.ts";

export const NOTES_MAX_ENTRIES = 5;
export const NOTES_MAX_CHARS = 300;
/** The block header: the same marking style as the other injected blocks. */
export const NOTES_HEADER = NOTES_LABEL; // S3: aliased to the registry, value unchanged

const FS_SPEC = "node:fs";
const PATH_SPEC = "node:path";

interface FsApi {
  readFileSync(p: string, enc: "utf8"): string;
  writeFileSync(p: string, data: string, opts: { mode: number }): void;
  mkdirSync(p: string, opts: { recursive: boolean; mode: number }): void;
  renameSync(from: string, to: string): void;
  rmSync(p: string, opts: { force: boolean }): void;
}
interface PathApi {
  dirname(p: string): string;
}

let apiPromise: Promise<{ fs: FsApi; path: PathApi }> | null = null;
const api = (): Promise<{ fs: FsApi; path: PathApi }> => {
  apiPromise ??= Promise.all([import(FS_SPEC), import(PATH_SPEC)]).then(
    ([fs, path]) => ({ fs: fs as FsApi, path: path as PathApi }),
  );
  return apiPromise;
};

export const notesPath = (stateDir: string, workspace: string, peer: string): string =>
  seatStatePath(stateDir, workspace, peer).replace(/\.json$/, ".notes.jsonl");

/** The file's non-blank lines; absent, unreadable or a directory is []. */
const readLines = async (file: string): Promise<string[]> => {
  try {
    const { fs } = await api();
    return fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "");
  } catch {
    return [];
  }
};

/** Append one warning line: redacted here (a note never carries a secret
 * shape), breaks flattened to one line, capped at NOTES_MAX_CHARS, newest
 * NOTES_MAX_ENTRIES kept. Atomic temp+rename. Never throws.
 *
 * v0.6.5 B fix 2 (architect 17:17Z): returns TRUE only when the line is on
 * disk - the caller (noteWarningFor) counts only true, so noted: 1 on a
 * tool event line means SAVED, and the two-week check can compare noted
 * against notes without a phantom. */
export async function appendNote(
  stateDir: string,
  workspace: string,
  peer: string,
  text: string,
): Promise<boolean> {
  try {
    const { fs, path } = await api();
    const one = redact(text.replace(/\s+/g, " ").trim()).text.slice(0, NOTES_MAX_CHARS);
    if (one.trim() === "") return false;
    const file = notesPath(stateDir, workspace, peer);
    const lines = (await readLines(file)).slice(-(NOTES_MAX_ENTRIES - 1));
    lines.push(one);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${lines.join("\n")}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    // a note is a bonus: the tool reply stands either way
    return false;
  }
}

const asidePath = (file: string): string => `${file}.taking`;

/** The pending note lines for the next-turn block, oldest first. Absent or
 * unreadable is an empty list: a broken file shows nothing and changes
 * nothing.
 *
 * R31 F-S1c-A (v0.6.4): the file is RENAMED ASIDE first and the aside is
 * read - a tool appending a note DURING the hook run writes a fresh file at
 * the original path and is shown on a later turn, instead of having its one
 * reminder deleted unshown by the clear. A previous run's aside (it exited
 * before printing) is merged back IN FRONT of this file's lines: oldest
 * first, nothing lost, the cap keeps the newest. */
export async function takeNotes(stateDir: string, workspace: string, peer: string): Promise<string[]> {
  try {
    const { fs } = await api();
    const file = notesPath(stateDir, workspace, peer);
    const aside = asidePath(file);
    // A stranded aside from a run that exited before printing: read it back.
    // The rename below REPLACES the aside when a fresh file exists (the
    // stranded lines are already in memory and merge back in front); when no
    // fresh file exists the rename fails and the aside STAYS on disk, so a
    // run that exits before printing loses nothing - the next take finds the
    // same notes again. (Deleting the aside here instead would drop the notes
    // of exactly the run it is meant to protect.)
    const pending = (await readLines(aside)).slice();
    try {
      fs.renameSync(file, aside);
    } catch {
      // absent (or a directory in the way): nothing to take
      return pending.slice(-NOTES_MAX_ENTRIES);
    }
    const lines = await readLines(aside);
    const merged = [...pending, ...lines].slice(-NOTES_MAX_ENTRIES);
    if (merged.length === 0) return [];
    // the aside now holds exactly what this run owes the seat; clearNotes
    // removes this file and nothing else
    fs.writeFileSync(aside, `${merged.join("\n")}\n`, { mode: 0o600 });
    return merged;
  } catch {
    return [];
  }
}

/** Remove the ASIDE file after its lines were shown (shown once, never
 * again). A note appended during the run lives in the fresh file at the
 * original path and shows on a later turn - this never touches it. Never
 * throws; an aside that will not clear shows again on a later turn, which
 * is the safe direction. */
export async function clearNotes(stateDir: string, workspace: string, peer: string): Promise<void> {
  try {
    const { fs } = await api();
    fs.rmSync(asidePath(notesPath(stateDir, workspace, peer)), { force: true });
  } catch {
    // best effort
  }
}

/** The one display block for the hook; "" when there is nothing to show. */
export function renderNotesBlock(lines: string[]): string {
  if (lines.length === 0) return "";
  return [NOTES_HEADER, ...lines.map((l) => `- ${l}`)].join("\n");
}