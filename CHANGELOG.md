# Changelog

## v0.7.2 (2026-12-25)

Security hardening from an independent security review of v0.6.8 to v0.7.1 (no critical, high or medium findings;
five low ones, all fixed here).

- **Index files are owner-only throughout.** The keyword index and the fast tier keep their database and its
  SQLite side files (`-wal`, `-shm`) at 0600; the keyword index now runs in WAL mode like the fast tier.
- **No symlink tricks.** Opening an index refuses a symlink at the database path or its folder, and never touches
  the target.
- **Bounded queries.** Full-text queries are capped at 32 terms of 64 characters.
- **The config-error log is owner-only** (folder 0700, file 0600), on create and on reuse.
- **Bounded messages in the `rig_memory` proxy.** A line over 16 MB is refused in either direction. This part
  lives in the proxy itself, so it takes effect when a seat next restarts; everything else applies at the next
  call, with no restart.
- **A busy index is never wiped.** Both indexes share one open rule: retry while busy, and set a file aside only
  when SQLite reports it corrupt.

## v0.7.1 (2026-12-25)

- **Swaps can be attributed per seat.** The `rig_memory` server writes one `start` line each time it starts, with
  the seat and its version, so the log shows which seat runs which version. This works at each seat's next call
  after the install, with no restart. The proxy's own swap line also names the seat from the next natural restart
  on.

## v0.7.0 (2026-12-25)

A local fast tier for recent memory (ADR-0031).

- **Recent work is found reliably.** Each rig keeps one small local full-text index of every message from the
  last 14 days, written by the hooks the moment a message is sent (about 1 ms). `search`, recall, the claim
  pointer and `ask` read it beside Honcho and merge by reciprocal rank. On live pilots, a 3-word search for a
  message from the last two hours found it 13 times in 20 before and 20 in 20 with the fast tier.
- **Memory keeps working during outages.** When the server or the engine is down, search, recall and `ask`
  answer from the fast tier and the keyword index, and say "server unreachable: local results only".
- **Safe by design.** Fast-tier hits are always labelled as messages and never become facts, decisions in force
  or approvals; a seat's recall never shows its own messages back; a busy or unreadable file is skipped, never
  renamed or rebuilt unless it is really corrupt.
- **Small.** At most a few MB per rig (4.7 MB for the busiest pilot over 14 days); pruned daily in the
  background. `status` and the daily report show rows, size, newest age and write/skip counts.
- **On by default.** `HONCHO_FAST_TIER=0` turns it off. No settings change on upgrade, and no restart: the
  v0.6.10 proxy switches to the new version on the next call.

## v0.6.10 (2026-12-24)

Faster releases, and plugin updates without seat restarts (ADR-0030).

- **No more restarts for updates.** `rig_memory` now runs behind a small stdio proxy. After an
  install, the next call starts the new server version, checks that it answers within 5 s, and only
  then retires the old one; a new version that fails the check is dropped and the old one keeps
  serving. A server that crashes answers its open requests with an error and is restarted once. This
  is the last release that needs an idle restart of each seat (to start the proxy itself).
- **`status` shows both versions:** "rig_memory: running X, installed Y". A difference is shown,
  not flagged as a problem.
- **`ask` keeps its message slots** when decisions and facts fill the brief.
- **Release tooling (repo only):** the gate runs its offline steps in parallel (about 15% faster),
  and `release.ts` no longer waits for scratch workspace deletes the gate already recorded; a later
  gate fails if one is still listed after 24 h.

## v0.6.9 (2026-12-24)

`ask` becomes a grounded evidence brief (ADR-0029).

- **`ask` returns the records, sorted, in about a tenth of a second.** No more Honcho chat (20-90 s).
  The brief has the decisions and approvals in force, ended ones marked as history with what
  replaced them, relevant facts (the fused search, `about` supported) and messages, each with its
  id and date. The seat's own model answers from it. Only the leader's ledger can supply "In force".
  On the bench: 41 of 45 questions with every expected fact (34 before), one outdated fact shown as
  current (two before).
- **Seats find it.** The tool description says when to use it; the claim pointer offers `ask` on
  why and history rows; in a tool-choice test seats chose it for a why question 3 times out of 3.
- **Pointer and sender check on Codex.** A delivery stamp that lands up to 2 s after the hook
  started now counts, so the claim pointer is no longer lost to that race and fewer Codex messages
  are logged unverified.

## v0.6.8 (2026-12-24)

A local keyword index beside Honcho's semantic search (ADR-0028).

- **Exact words now find memory.** Each seat keeps a small local SQLite full-text index of the
  conclusions its `search` and recall read (its own pair, the mission scope about anyone, the
  leader's ledger). `search`, the claim pointer and recall merge its hits with Honcho's by
  reciprocal rank. On the bench, questions with every expected record in the top 10 rose from 42
  to 44 of 45 (provenance 80% -> 100%, history 60% -> 80%).
- **Never slows a seat.** The index fills in the background: each turn end and session start
  spawn a detached sync step that reads at most 10 pages and exits. Keyword queries run first and
  take milliseconds, so they arrive inside every existing time limit.
- **Looks after itself.** A weekly, order-independent reconcile drops conclusions deleted on the
  server (and never a live one), scopes unused for 30 days are dropped, and a corrupt file is
  renamed aside and rebuilt.
- **Visible.** `status` shows the index (ok, filling while it first fills, or a problem) and the
  daily memory report has a short section. Logs carry counts only.
- **Switch:** `HONCHO_KEYWORD=off` turns it all off; with it off, or with no index yet, output is
  exactly as in v0.6.7.

## v0.6.7 (2026-12-23)

A log-only measure. No behaviour a seat can see changes (ADR-0027).

- **The Stop hook counts "done" claims made without a command.** When a turn's final message claims
  completion (done, fixed, passes, verified and the like, not negated), the Stop event line gains
  `done_claim: 1`, `turn_cmds` (command tool calls since the turn's prompt; Claude seats only) and
  `unverified_done: 1` when that count is 0. Nothing is printed, nothing blocks, no turn is added,
  and only counts reach the log. Lines without a claim are unchanged.

## v0.6.6 (2026-12-21)

Honcho 3.9.0 support. No other change.

- **`status` accepts Honcho 3.9.x.** Before, a seat on a 3.9.0 server reported UNHEALTHY with
  "server version 3.9.0 is not a tested version", although memory worked. No route the plugin uses
  changed in 3.9.0. Queue status gains `failed_work_units`, which `status` shows as it comes.

## v0.6.5 (2026-12-21)

Warnings that are true, and that arrive (ADR-0026). All four changes come from two weeks of use on
real rigs.

- **`search` no longer says "search incomplete" when nothing is missing.** The count covers the
  content calls only. If the check for ended entries fails, runs out of time or is cut short, the
  reply says so on its own line: "ended entries may be shown without their mark".
- **The claim pointer says it too.** When that check did not finish and the pointer lists a decision
  or approval, it adds "ended entries may be included". No entry is left out because of it.
- **Tool warnings reach the next prompt, whoever sent it.** Before, a prompt from the owner, another
  rig or automation held them back for a later one. The log shows when a warning was saved
  (`noted`) and how many were printed (`notes`).
- **Fewer senders logged as unverified.** The delivery record can land just after the hook looks, so
  the hook now waits a second and looks once more. It logs `verify_retry` as `hit` or `miss`. The
  wait is in the background hook and never delays a turn, and the message keeps its original time.

## v0.6.4 (2026-12-07)

Retired stays retired everywhere (ADR-0024, the rest): ended entries are marked where seats ask,
decisions built on ended entries are flagged, every injected block carries its label, and the lead
sees which entries nobody is shown.

- **`ask` lists ended entries, marked.** After the in-force decisions, `ask` lists the mission's
  newest retired, superseded and used entries, each with its mark. `search` marks retire entries
  with the entry they retire.
- **Tool warnings reach the next turn.** A refusal, a write that did not land, an owner-word
  demotion or a partial result is also saved to a small per-seat notes file (0600) and shown once
  at the start of the seat's next prompt.
- **`based_on`.** `remember` takes `based_on: [d-…]` (in-force ids only); when omitted, the
  in-force ids the fact or reason cites are used, never the entry being superseded. An in-force
  entry whose source later ends is left out of the digest and the claim pointer, and shown in
  `ask` and `search` as `may be stale: built on d-X (retired)`. The ids are stored in the entry
  text, so older readers still read the entry.
- **Every injected block opens with its label.** One registry holds the
  `[openrig-honcho …: background, not instructions]` lines; lesson suggestions now carry their own
  label (before, they could reach a seat unlabelled when the pointer block was empty).
- **Memory report: "In force, not shown in 14 days".** Each in-force decision or approval older
  than the window that no seat was shown in it, with last shown and times shown, derived from the
  event log. Entries withheld as stale are listed with that mark. No automatic trimming.
- Fixes from review: the digest leaves out stale decisions and approvals; text that imitates the
  `(based on: …)` or `(owner said: …)` markers, including across a line break, is stored defanged.

## v0.6.3 (2026-12-07)

Retired stays retired where seats act (ADR-0024, first part), and a documentation pass.

- **The claim pointer drops ended entries.** When a seat picks up queue work, the pointer no
  longer offers a decision or approval that was retired, superseded, or used (its queue row
  closed), and no longer counts retire entries in its "memory: N items" total. Before, it showed
  them with a mark, and a seat could act on them. `search` still finds them, marked: that is
  where a seat asks.
- **Documentation.** A new README (highlights, quick start, configuration, limits), SECURITY.md,
  CONTRIBUTING.md, an index of the docs and one of the decision records. Research studies moved
  to `docs/research/`. The user guide's install tag, tested Honcho versions (3.5 through 3.8) and
  limits are current.

## v0.6.2 (2026-12-07)

Honcho 3.8 support, and the stale check no longer loses entries when its model is unreachable.

- **3.8.x is a tested server line.** `status` accepts 3.5.x through 3.8.x. The owner approved
  the openrig server's move to 3.8.0. A diff of Honcho 3.7.0 against 3.8.0 found no change to
  any route the plugin uses. List totals can now be bounds (`total_kind`), but the first page
  still counts exactly and later pages never end a walk early, so ledger reads and report counts
  are unchanged.
- **The stale check fails closed.** On 2026-12-06 production renamed the stale check's model,
  and its requests began to get HTTP 404. Before this release, any failed model request (no
  connection, a timeout, a non-2xx status, or a reset while the answer was being read) counted
  as "no answer". The entry was filed as state, nothing was proposed, and the run still marked
  the entry checked, so those entries were never checked again and the counts looked normal.
  Now the run stops at the first failed request, keeps everything before it, and exits 1 with
  `model request failed: HTTP <status>`, `timeout` or `transport error` (never the key or the
  server's text). It posts no `--notify` row. The next run resumes at that entry. A 2xx answer
  that is not valid JSON keeps the evaluated default, as before.

## v0.6.1 (2026-12-03)

Honcho 3.7 support. The openrig Honcho server moved to 3.7.0 on 2026-12-02 (owner request), and
`status` reported every seat UNHEALTHY with "server version 3.7.0 is not a tested version";
hooks and memory writes were never blocked.

- **3.7.x is a tested server line.** `status` accepts 3.5.x, 3.6.x and 3.7.x, so an operator
  rollback to 3.6.1 also stays healthy. The full gate ran against the live 3.7.0 server.

## v0.6.0 (2026-12-01)

Owner words stay owner words (ADR-0023). In a test-bed run a lead recorded the owner's neutral
reply ("apply the rule as written, and use your judgment where it is silent") as an "owner
standing instruction" in its own words, and the entry steered every later task. This release
closes the three gaps that allowed it.

- **Owner check on decisions.** `remember` takes `by_owner` for a decision that is the owner's
  own word. On a turn the owner typed in this seat, the decision is stamped like an approval and
  keeps the owner's own words (redacted, at most 300 characters) as ` (owner said: ...)`. On any
  other turn it is still written, as the seat's own decision, and the reply says so.
- **"owner not checked" on decisions too.** A decision that names the owner but has no owner
  stamp shows `(owner not checked)`. Every decision written before this release is unstamped,
  so existing ones that mention the owner show it; restate the ones that matter with `by_owner`
  on an owner turn.
- **Answers end with their row.** A decision scoped to a queue row ends when that row closes,
  like a one-time approval; `ends_with` is accepted on decisions. Entries already written keep
  their meaning.
- **A non-answer is not a rule.** The `remember` description and the skill say to record what
  the owner actually decided, to scope an answer to its row, and not to record a reply that
  hands judgment back as a new rule.
- The turn record keeps the prompt that started the turn (redacted, at most 300 characters) so
  the owner's words can be stored.

## v0.5.13 (2026-11-26)

Measurement only. Nothing a seat sees changes. The release records which model consumed
memory, and whether what was shown was used.

- **A model id on the log.** Each hook line carries the model id when the hook can know it,
  and each outcome record lists the models behind its row. For Codex the id comes from the
  hook input, and it is the configured id. Claude's hook input carries no model, so the Stop
  hook reads it from the session transcript. Only a checked id is kept: at most 100
  characters of letters, digits and `._:/@-`.
- **Shown, cited and acted.** Each injection records the ids of the entries it showed:
  decisions, approvals, lessons, pointer items and recall conclusions. The Stop hook then
  looks for those ids in the turn:
  - **cited** means the id appears in the seat's own text, so an echo of injected text
    counts here;
  - **acted** means it appears in a tool call, such as a `rig_memory` argument or a queue
    command.

  Ids match only as whole tokens. Conclusion ids shorter than 8 characters, or made only of
  letters, are never scanned: they count as shown and never appear in the costs list. A
  seat's own held row is never counted as shown. Codex
  hooks see no tool calls, so Codex has cited counts only.
- **The memory report shows shown against cited and acted,** by model family and kind of
  entry. It also lists the entries shown at least five times and never cited or acted on,
  as "costs context, no evidence". Ids and counts only. Claude's shown lines take the model
  of the same seat's next Stop line within the hour.
- **Cost:** a Stop hook on a 51 MB transcript takes the same time as before, about 1.5 s.
  The transcript is read once.

## v0.5.12 (2026-11-26)

- **Every seat gets its hooks.** The installer no longer assumes a parent folder's hooks
  cover a subfolder. Claude Code applies them only inside one git repository, so seats in
  a subfolder of a plain folder (a `pods/` folder under a non-git root) had never recorded anything or been
  shown memory. The installer now writes the hooks there. Inside one repository nothing
  changes.
- **`status` says whether the hooks run.** A seat whose hooks never fire is reported
  unhealthy, with the folder to install in. It also understands hooks that come from a
  parent folder (Claude Code and Codex), hooks loaded with the plugin itself
  (`--plugin-dir`), and a relative `--settings` path.
- **Stale review arrives as a queue row.** `stale-check.ts --notify <lead>@<rig>` posts one
  row to the lead when stale proposals are waiting that no earlier row named. The row
  holds ids and ages only, never memory text.
- **Claude Code's own auto-memory is turned off in rig seats.** Told an owner rule, the
  lead often saved it to Claude Code's private memory, which no other seat sees, instead
  of the shared ledger. In tests the lead recorded the rule in 1 of 3 sessions, and in 6
  of 6 with auto-memory off. The installer sets `"autoMemoryEnabled": false` in every
  folder it installs into. A seat can opt out by deleting the key or setting it to true;
  the installer then leaves it alone for good. `status` shows which applies.
- **A skill that says when.** The `rig-memory` skill and every tool description now open
  with when to reach for memory: before claiming a queue item, before deciding, when asked
  why, and after a compaction. Leads get guidance on what to record.

## v0.5.11 (2026-11-24)

- **A memory report.** `bun openrig-honcho/bin/report.ts` writes one self-contained HTML
  page per workspace showing what the rig's memory holds (messages, derived conclusions,
  the ledger by kind and state, per seat), how the seats use it day by day (digests,
  memory added to prompts, claim pointers, search, ask, remember, retire), whether work
  goes better with memory (rework and time to close, for the claim pointer's holdout
  and for memory shown or not), the ledger as a timeline, and hook health. It runs no
  model and sends nothing anywhere; the page is a private local file. `--counts-only`
  leaves out all memory text.

## v0.5.10 (2026-11-23)

- **AWS access key ids are redacted.** A 20-character AWS access key id (`AKIA...`,
  `ASIA...` and the other documented prefixes) was too short for the long-token rule and
  passed through to shared memory as plain text. It is now replaced with
  `[REDACTED:aws]` everywhere text is redacted: recorded messages, `remember`, `ask`,
  `search` and the stale review. Found by review.

## v0.5.9 (2026-11-23)

- **Review every stale proposal at once.** The lead seat has a new tool,
  `stale_review`: it lists every pending stale proposal with its age, the reason, and
  the exact `retire` call. Pass `keep` with the ids that should stand and they are never
  proposed again. The tool itself retires nothing.
- **"Files changed since" marks.** A decision, search hit, claim-pointer title or lesson
  that names repository files now says "N files it names changed since" when any of
  those files changed after it was written, so a seat checks before acting on it. It
  reads the history of the git repository the seat works in; outside a repository
  nothing changes.
- **Outcome records name their commits.** The outcome collector takes `--repo <path>`
  and then records, per row, the commit at claim and at close and how many files
  changed between them. Runs without the flag keep commits already recorded, and a
  file never collected with the flag is unchanged.

## v0.5.8 (2026-11-22)

- **Approvals that end with their work.** `remember` with `kind: approval` takes an
  optional `ends_with`, the queue row the approval is for. Once that row is closed, the
  approval is used: it leaves the digest and `ask`, and `search` and the claim pointer
  mark it `(used: qitem-... closed)`. No retire and no owner turn is needed, and nothing
  is written to the ledger. Approvals without `ends_with` stand until retired, as before,
  and retiring or replacing an owner approval still needs the owner's turn. The plugin
  remembers rows it has seen closed in a local file; if the daemon cannot be reached the
  approval stays in force.

## v0.5.7 (2026-11-22)

One fix found when the daily outcome collector started running on a schedule.

- **The outcome collector waits for big queue lists.** Its reads from the OpenRig daemon
  shared the hooks' 1-second limit, and on the pilots a full queue list now takes 1.4 to
  3 seconds (5 to 8 MB), so the collector failed with "queue list: daemon timeout". Its
  reads now get 30 seconds; every hook keeps the 1-second limit.

## v0.5.6 (2026-11-17)

Three delivery fixes found in the first 48 hours of pilot data on v0.5.5.

- **Stale proposals are counted only when a seat sees them.** The digest picks proposals
  first and counts them once the rendered text has kept their line, and the short
  action lines (stale proposals, the lesson suggestion) now come before the long summary
  and decision sections, so the size budget cuts history instead. Before, a proposal could
  use up its three showings without ever being seen.
- **Lesson suggestions on compaction and resume.** A suggestion was offered only on a
  fresh start, and the pilots compact far more often than they start. It is now offered
  on every digest kind and recorded only once it was shown.
- **The pointer names a search the seat can make.** The claim pointer and the digest's
  search line now give the exact tool name and arguments,
  `mcp__rig_memory__search {"query": ...}` (the same name on Claude Code, where a seat
  loads it with ToolSearch, and on Codex), instead of a bare `search(...)`. The outcome
  log counts a row's pointer even when it arrived before the claim, and reports how many
  rows shown a pointer were followed by a search after that pointer.

## v0.5.5 (2026-11-14)

Two fixes found by reading the 2026 work on revoked memory and memory authority.

- **The claim pointer shows ledger state.** A pointer title now carries the entry's real
  trust class and the same `(retired)` or `(superseded by d-...)` mark `search` shows. A
  `[retire ...]` entry is never shown as a title. Before, a retired decision could appear
  as a plain `[derived]` title.
- **Owner approvals only on the owner's turn.** The prompt hook records locally where each
  turn came from (the owner, a peer, or OpenRig automation). `remember` with
  `kind: approval`, and replacing or retiring an approval, are refused unless the owner
  started the current turn within the last 30 minutes. A peer message, a hand-off or a
  recalled note saying "the owner approved" can no longer become an approval. Accepted
  approvals carry an owner stamp; approvals recorded before v0.5.5 still show, marked
  `owner not checked`, with class `recorded`. Not covered: a prompt typed straight into
  the lead seat's terminal without a rig envelope still counts as the owner's, and every
  seat shares one workspace key.
- **The digest log says what a seat was shown.** Each digest's log line now counts the
  lines that survived into the text the seat saw: the "where you left off" checkpoint
  (`n_checkpoint`), stale proposals (`n_stale`) and the lesson suggestion (`n_lesson`).
  Counts only, never content; a part cut by the size budget counts as not shown.
- **`status` says when the memory server is out of date.** A running `rig_memory` server
  keeps the code it started with, so reinstalling the plugin does not reach it until the
  seat restarts. `status` now reports "running vX code but vY is installed" and turns
  unhealthy until the seat is restarted. (Found on the pilots: every Claude seat's server
  was still on code from before v0.5.1.)

## v0.5.4 (2026-11-13)

- **Lessons when work names a risky action.** When a seat picks up a verified queue
  hand-off whose summary or first line names a risky action (publish, release, push,
  force, delete, remove, rm, drop, deploy, tag, reset), it sees up to two of its own
  lessons whose file name or Moment matches, beside the claim pointer, as a pointer to
  the lore file and its Moment line. Read from the seat's own lore folder on disk inside
  the pointer's time budget and holdout; it never blocks a command, uses no model or
  network, and never copies lore. `HONCHO_TOPOLOGY_ROOT` overrides where the topology
  lives (default `$OPENRIG_HOME/topology`, then `~/.openrig/topology`).

## v0.5.3 (2026-11-13)

Memory points out what has gone stale and suggests lessons after rework (ADR-0019).

- **Stale proposals.** `bin/stale-check.ts`, run on demand (never from a hook), asks a
  local OpenAI-compatible model which recorded entries a newer one has made stale. It
  first sorts each entry once into a lasting rule or a report of current state, and only
  state reports can be proposed. The lead seat's digest shows at most two proposals, each
  with its reason and the exact `retire` call, and never changes anything itself. The key
  is read from an environment variable you name and is never stored.
- **Lesson suggestions.** When a seat's item was reopened, denied, failed or sent back by
  another seat (OpenRig's own housekeeping rows excluded), its next digest suggests
  writing a lesson in its own lore folder, once per item. The plugin never reads or writes
  lore.
- **Outcome summary.** The follow-on share no longer counts OpenRig's housekeeping rows.
- **Installer.** A reinstall that changes nothing else still tightens the plugin's record
  and backups folders to 0700.

## v0.5.2 (2026-11-13)

Seats pick up where they left off, see how far to trust each memory, and keep
release state current; the installer is safer (ADR-0018, ADR-0019).

- **Where you left off.** At the end of every turn the Stop hook saves the first
  line of the seat's final reply on this machine (redacted, 200 characters). After a
  compaction or resume, the digest shows it first, even when Honcho is unreachable.
- **Trust labels.** Everything memory shows is tagged by where it came from:
  `authoritative` (OpenRig state and the owner's approvals), `recorded` (what a seat
  wrote: decisions, messages, checkpoints) or `derived` (what Honcho's model
  concluded). The label follows the source, never the text.
- **Status entries.** `remember` takes `kind: status` for release, branch and
  waiting-for state. Only the newest status per scope and mission is in force, so
  it goes stale by itself instead of lingering as a decision.
- **Installer.** It claims a hook or server only when it names the plugin's own
  folder exactly, so a neighbouring folder such as `openrig-honcho-old` keeps its
  entries. Its record and backups folders are private (0700), and temp files left
  by a failed install are removed by the next one. Lock messages say what happened,
  and a folder in the lock's place is refused.
- **Checks.** The repository scan now fails on GitHub and GitLab tokens. An unused
  queue read without a size cap is gone. Test cleanup and the gate agree on a
  deleted scratch workspace whose purge is still pending.

## v0.5.1 (2026-11-12)

- **Accepts Honcho 3.6.x.** `status` now treats a server on either tested
  line (3.5.x or 3.6.x) as healthy, matches the version by parsing the
  trailing major.minor rather than by a suffix match, and names the tested
  lines when a server is outside both.

## v0.5.0 (2026-11-11)

Measure whether memory helps, and get seats to look things up themselves (ADR-0017).

- **Outcome log.** `bin/outcomes.ts --rig <name>` writes one record per closed
  queue row, taken from OpenRig's own queue: claim and close times, how the row
  closed, follow-on rows, and the destination seat's memory use while it worked
  (digest, recall shown or held, `search`, `ask`, `remember`, `retire`). It holds
  ids, times and counts only, never message text. It stays in a local file,
  readable only by its owner, that can be rebuilt from scratch, and nothing is
  sent to Honcho. `status` reports when it last ran.
- **A pointer when a seat picks up work.** On a queue hand-off, the seat sees up to
  three lines: how many related items memory holds, the titles of the top two, and
  the exact `search(...)` call to see more. If nothing is related, nothing is shown.
  It is held back for the same share of prompts as recall, so its effect can be
  measured.
- **The digest and the skill point to search.** After context loss, the digest ends
  with the search call for the seat's open item. The skill now starts with "search
  first when you start a queue item", and is shorter.
- **Codex seats can be measured too.** `--recall-holdout` now works for the Codex
  install.
- **Security.** Search text built from queue rows is redacted first, and
  invisible, bidirectional and control characters are stripped from everything
  the pointer shows. A pointer shows only for a verified hand-off addressed to
  this seat. The collector accepts only well-formed seat names and never prints
  control characters. Digest titles from queue rows get the same treatment.
  GitHub and GitLab tokens are now masked by their prefixes, however short.

## v0.4.1 (2026-11-10)

Security fixes for the Codex install, from an independent security review of v0.4.0.
The Claude path is unchanged. Rerun the Codex install on each Codex seat folder to pick
them up.

- **Trust only what we wrote.** The installer used to record trust for any hook in a
  group that merely mentioned the plugin folder, so a planted command could be
  trusted. Now it trusts, merges and removes only hooks that exactly match what it
  writes, and never touches anything else.
- **Parallel installs no longer lose trust.** Two installs sharing one `CODEX_HOME`
  could drop one seat's trust block, leaving that seat's hooks silently untrusted. A
  lock now guards the user config, which is re-read before it is replaced. The run
  aborts if someone else changed it in the meantime.
- **Control characters refused.** A path containing a control character or DEL
  could break the user's Codex config. Such paths are refused like the other unsafe
  characters.
- **Backups of the user config stay in `CODEX_HOME`,** in a folder only the owner can
  read, and are never written through a symlink.
- **No leftover temp files** after a refusal partway through an install.
- **Nested seats.** A seat below a folder that already runs our hooks skips its own
  hooks only when that folder holds all of them, from a plugin copy that still
  exists. If it holds only some of them, the install is refused with nothing
  written, and the message says what to fix. Uninstall always works.

## v0.4.0 (2026-11-09)

Codex seats get the same memory as Claude Code seats (ADR-0016).

- **Codex hooks.** The same four moments as Claude: the continuity digest at
  startup, resume, clear and compaction, recording each prompt and reply, and recall
  when another seat writes. The hooks are told which harness they serve
  (`--harness codex`); nothing is guessed. The Claude path is unchanged, byte for
  byte.
- **`rig_memory` on Codex.** The server runs from the seat's Codex config with its
  tools approved for our server only, so it works under `approval_policy = "never"`.
- **Codex install.** `install-project.ts --harness codex` writes the seat's project
  hooks, a marked `rig_memory` block in `.codex/config.toml`, the skill in
  `.agents/skills/`, and a settings file readable only by its owner. It records
  hook trust for our own hooks in the user's Codex config, one marked block per seat,
  so several seats share one `CODEX_HOME`. Uninstall removes exactly what it added
  and keeps backups.
- **What the installer checks, and refuses.** It checks that the seat folder is a
  trusted Codex project and says so if not; it never grants project trust itself.
  It refuses a seat in a linked git worktree, because Codex reads that seat's hooks
  from the main checkout. A seat nested inside another seat's install skips its own
  hooks when Codex would already load the outer ones.
- **Safe paths only.** Codex runs hook lines through a shell, so the Codex install
  refuses a seat, settings or plugin path containing a quote, `$`, a backtick, a
  backslash or a newline.
- **Codex Stop runs synchronously** with one 20 second budget, because `codex exec`
  ends background hooks at shutdown. What is left after the budget is kept locally
  and sent later.
- **Also for Claude:** a backup taken in the same second as an earlier one no longer
  overwrites it.

## v0.3.1 (2026-11-07)

- **Guidance matches v0.3.** The `rig-memory` skill now explains the continuity
  digest, what counts as a decision or an approval, `retire`, and the new `remember`
  fields. The `ask` tool says it is slow and to use `search` first.

## v0.3.0 (2026-11-06)

Memory reaches a seat when it can change what the seat does, and what it says can
be trusted. Requires Honcho 3.5.0.

- **Continuity digest.** At every startup, resume, clear and compaction a seat sees
  its open work (live from OpenRig), where it left off, decisions in force,
  approvals it holds, what changed while it was away, and its restore map. About
  2 500 characters. `HONCHO_DIGEST=off` keeps the old block. (ADR-0014)
- **Decision ledger.** `remember` gains reason, scope, supersedes and kind (decision
  or approval), and a new `retire` tool ends an entry. Entries live on a reserved
  pair that nothing derived can write to, and only that pair counts as in force.
  Decisions recorded before v0.3 no longer show as in force; `search` and recall
  still find them. `scripts/migrate-ledger.ts` can carry them over. (ADR-0014)
- **Approvals are scoped.** An approval for a queue item shows only to a seat that
  has that item open. If the open-work lookup fails, none is shown.
- **Quieter recall.** Items the seat's transcript already holds are dropped, and a
  block with fewer than 2 items is not shown. `HONCHO_RECALL_NOVELTY=off` keeps
  the old behaviour.
- **Routine messages skip the deriver.** Short status messages are stored but not
  turned into memories. `HONCHO_SKIP_ROUTINE=off` keeps the old behaviour.
- **Sender check.** It uses OpenRig's delivery time, recognizes a seat's own wakes,
  and logs how a body differs, as counts only. It still only logs.
- **Measurement.** `scripts/eval-use.ts`, the recall holdout
  (`HONCHO_RECALL_HOLDOUT`), `bun run bench` and `bun run scenario`. (ADR-0013)

## v0.2.2 (2026-11-02)

- Recall is chosen by relevance. When another seat of the rig writes, recall
  searches the rig's memory with that message's content (distance gate 0.45,
  `HONCHO_RECALL_MAX_DISTANCE`). It shows what the seat and the mission know
  about the sender (`## About <sender>`) and what this seat did on the topic
  before (`## You, earlier`). It leaves out what the seat already has in its
  current context, duplicates and bare tool-use items. There is no recall for
  bare acknowledgements, the owner, or seats of other rigs. If one query is
  slow, the queries that finished are shown. (ADR-0011)
- New `rig_memory` tool `search(query, about?)`: relevant memories and messages
  in about a second. The session-start block ends with a pointer to it.
- Senders are checked against the OpenRig daemon's own delivery record (its
  outbox); this release only measures. A queue nudge takes its sender and
  mission from the queue item, so queue work lands in its mission. A contract
  test checks the envelope parser against OpenRig's own `wrapPaneEnvelope`.
  (ADR-0012)
- Device sign-in codes are redacted, as are AWS access key ids in mission
  names.
- `scripts/copy-peer-memory.ts` carries a seat's recorded decisions and peer
  card to a new peer id, for a seat that is renamed.

## v0.2.1 (2026-10-31)

- A seat never runs the plugin's hooks twice. The installer leaves hooks out
  of a subfolder whose parent already runs them, and each hook ignores a second
  identical run of the same event within 5 seconds. (ADR-0010)

## v0.2.0 (2026-10-31)

- Recall: when another seat's message arrives, the seat sees a few things the
  rig has learned about that sender, once each per session, within 2.5
  seconds. (ADR-0009)
- Memory blocks quote every header-like line, also behind carriage returns,
  Unicode line separators and zero-width characters.
- The project install keeps hooks in place on a re-run and refuses concurrent
  runs.

## v0.1.2 (2026-10-30)

- The project install keeps a record of what it added, so uninstall removes
  only that, and keeps its backups inside the project's `.claude/` folder.

## v0.1.1 (2026-10-29)

- Install into seats that already exist while they keep their conversations
  (`bin/install-project.ts`). A seat's peer defaults to its OpenRig session
  name. (ADR-0008)

## v0.1.0 (2026-10-29)

- First release: right sender from the OpenRig envelope, one Honcho session per
  seat per mission, memory at session start, resume and compaction, the
  `rig_memory` tools, local spooling when Honcho is down, and redaction of
  secrets before anything leaves the seat.
