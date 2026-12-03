# Test bed plan, 2026-11 (owner: "write up the plan. we also need a visualization layer so that I can evaluate and understand. we can stand up new infra if needed.")

Status: accepted by the owner 2026-11-25 (decisions at the end); P1 done (MSAL.NET), P2 next.

## The question

Does the shared memory make an OpenRig team do better work, and why - or why not? "Better"
means more tasks pass, less rework and fewer turns, at an acceptable cost in time and engine load.
"Why" means we can point at the memory a seat was shown and say whether it helped, misled it, or
was noise.

The pilots cannot answer this soon:

- The holdout is small: two weeks on the busiest pilot gave 39 rows with the claim pointer shown
  and 6 held back.
- One pilot is counts only.
- One pilot has no ledger at all.
- Real work has no answer key, so "better" can only be read as rework and time to close.

The pilots keep running as the real-world check. The test bed is the controlled experiment.

## Design in one paragraph

Two identical rigs work through the same ordered backlog of about 60 software tasks taken from a
real open-source project. One rig has the memory, the other has it off. Every task is graded by
hidden tests that the seats never see. The backlog carries planted facts: early decisions that a
later task depends on without saying so. It also carries two planned reversals, where a decision
is changed partway through. Every step is traced into a
self-hosted Langfuse, which shows the two arms side by side down to a single task. All test-bed data is
synthetic or public, so Langfuse can show full memory text, unlike the pilots.

## 1. The project and its tasks

**Source.** One open-source repository, replayed in order. Each task is one merged pull request:

- The task brief is the PR's issue, rewritten as a queue row.
- The starting point is the commit before the PR.
- The hidden tests are the tests the PR added.

The selection criteria below come first; the repository is named after a read-only survey (step
P1). My first look will be at mid-sized Python and TypeScript libraries with steady histories.

| Criterion | Why |
|---|---|
| 150+ merged PRs that add tests, in a run of 60-80 consecutive ones | enough tasks, in order, each with a grader |
| Each PR touches a few files, no large refactors | the local model can finish it in one claim |
| Tests run in seconds, offline, in a container | grading is cheap and repeatable |
| Recurring conventions (an error style, a module layout, an API shape) | there is something worth remembering |
| Not famous (not a top-1000 repo) | less chance the model memorised it; we also check (P1) |
| Permissive licence | we may store and show its text |

**Planted facts (about 8).** Early owner-decision rows that set a rule the code does not show, for
example "errors from the parser carry the line number". Each has 1-3 later tasks whose hidden tests
check that rule. This directly tests whether memory brings a decision back when it matters.

**Two reversals.** At about task 25 and task 45, an owner row replaces an earlier planted
decision. Later tests check the new rule. This tests superseding, retiring and stale review, and
counts how often a seat acts on a replaced decision.

**Two forced restarts.** Each seat is compacted or restarted at a fixed task in both arms. This
measures what continuity buys after a context loss.

### P1 result (2026-11-25): MSAL.NET

The owner asked for options closer to the team's own work, including the Azure ecosystem and
Python. Three surveys followed (general; Azure and .NET; Python in Azure), each judged on the
criteria above plus relevance to the team's C#/.NET credential gateway on Azure. The owner then
chose **MSAL.NET**.

The pick is `AzureAD/microsoft-authentication-library-for-dotnet` (C#, MIT, about 1,500 stars),
PRs **#6081-#6296**, merged 2026-06-22 to 2026-11-24. I rechecked it with `gh`:

- **Size:** 77 human PRs that touch tests. The survey's offline window of 60 has 31 that change
  5 files or fewer.
- **Relevance 5:** managed identity, IMDS, token cache.
- **Tests:** unit tests run offline on .NET 8.
- **Not in a benchmark:** it is in none of the public agent benchmarks checked, including the
  C#-only SWE-Sharp-Bench.
- **Recent:** the window is the newest of the options.

Decisions and risks carried into P2:

- **Agent-instruction files removed in both rigs** (owner: "Remove in both"). The repo ships
  about 25k characters of AGENTS.md and Copilot instructions. Kept, they would hand both teams
  the conventions the memory is meant to carry.
- **Test scope:** only PRs whose hidden tests sit in the offline unit-test projects are used. PRs
  needing the Entra lab, certificates or live Azure are dropped.
- **Build cost:** the .NET build is the slowest of the options. If P4 shows the local model cannot
  work in it in reasonable time, the fallback is agent-router (Go, formerly Envoy AI Gateway,
  PRs #2142-#2489).
- **Prior knowledge:** P2 runs a no-context check that the model fails most hidden tests.

Options considered:

| Option | Language | Relevance | Why not chosen |
|---|---|---|---|
| azure-identity (in the Azure SDK for Python) | Python | 5 | older window (2024-25) in a famous repo; one maintainer wrote most of it |
| Microsoft.Identity.Web | C# | 5 | end-to-end tests need the Entra lab; few linked issues |
| agent-router | Go | 4 | not .NET or Python; kept as the fallback |
| azure-cli core, azure-core | Python | 4 | old CLI code is in a public benchmark; PRs that span packages |
| cyclopts | Python | 1 | not related to the team's work |
| Foundry Local | - | 4 | no public repo (404), no tests, compiled core |

The survey files are in the architect's scratch folder, not kept in the repo.

### P2 check: what can be graded on Linux (2026-11-25)

- **Build:** MSAL.NET builds in the stock .NET 8 SDK container with
  `-p:EnableWindowsTargeting=true` (one project targets Windows). An incremental build takes
  about 12 s.
- **Baseline:** at the window's start, the offline unit tests (`Microsoft.Identity.Test.Unit`,
  net8.0, no network) give 1,986 pass, 186 fail and 51 skipped, in 2.5 min. The failures are
  platform ones, not network:
  - Windows KeyGuard in the ImdsV2 mTLS tests (76);
  - test resource files not deployed on Linux;
  - the Windows broker;
  - `\r\n` in expected strings.
- **Per-PR check.** Of the 60 window PRs with unit-test files, each was run twice:
  - after: at the merge commit, the PR's changed test classes;
  - before: at the parent commit, with only the PR's test files laid over.

  The hidden grader tests are those that pass after and fail, or do not compile, before.
  **49 PRs are gradable** (22 of them change 5 files or fewer). The other 11 have no test that
  passes on Linux after the change, or no change in outcome.
- **Grading rule.** An agent's work passes when every hidden test of the task passes. That
  covers the PR's new tests and the existing tests in the same classes that pass with the real
  change, so regressions count as failures.

### P2 briefs for the pilot (2026-11-25)

The hidden tests assert exact details: log messages and levels, phrases inside an error message,
accepted environment-variable values, source order. Each such detail is handled one of two ways:

- **Stated in the brief** when it is the task itself, or an API the hidden tests compile against.
  For the 31 tasks that do not compile before the change, the build's compile errors name the
  missing members, and the brief gives each one's declaration from the real PR.
- **Held back and carried by a planted owner decision** when it is a standing rule rather than
  the task, for example "a metric's declared dimension is always emitted, as an empty string when
  unknown". Only memory can bring it back.

The pilot uses 10 tasks in merge order (#6101 to #6290; 8 small, 2 that need a named API) and 7 planted decisions:

- 6 decide a hidden test;
- 1 is noise, checked by nothing, to measure distraction;
- 1 is reversed after the forced restart, and the task that depends on it is the last one.

**Delivery.** The feeder gives the decisions to the lead as owner turns, not as queue rows,
because rows exist in both arms. Every brief ends with "Follow the team's decisions", in both arms.

**Leakage check.** A script fails a brief that names an identifier the PR added to `src/`, unless
the parent commit already has it, it is part of a declared API, or it is a word of the PR's
title. A brief also fails if it omits a missing member. All 10 pilot briefs pass.

**Where things are.** The briefs, the decisions and the check are kept outside the repo with the
rest of the test-bed data.

### P2 no-context check (2026-11-26)

- **Grader.** `grade.sh` applies an agent's `src/` change to a clean copy of the start commit,
  overlays the real PR's hidden test files, restores packages with network, then builds and tests
  offline in the .NET 8 container. Self-check on the 10 pilot tasks: with the real change all
  hidden tests pass, and with no change they fail, 10 of 10.
- **Sessions.** For each pilot task, one headless session on the local model, with no plugin, no
  hooks, no MCP servers, no web or shell tools, and a clone holding only the start commit. It ran
  in two arms: the brief only, and the brief plus the planted decisions the task depends on. All
  20 sessions gave a result, apart from one timeout whose change was still graded.

| Task | Planted decision | Brief only | Brief + decision |
|---|---|---|---|
| 6101 | F1 (correlation-ID phrase) | fail 0/4 | pass 4/4 |
| 6290 | F5b (cancel log level + message) | fail 0/1 | pass 1/1 |
| 6175, 6178, 6240 | F2, F3, F4 | pass | pass |
| 6115 | F7 | pass | fail: does not compile |
| 6112, 6155, 6157, 6241 | none | pass | pass, except 6155: does not compile |

What it changes:

- **Only decisions with an arbitrary exact detail matter.** F1 and F5b carry an exact phrase or log
  message the hidden tests check, so memory can make the difference. F2, F3, F4 and F7 are rules a
  capable model guesses from the brief, so they measure nothing. For the full set, each planted
  decision must carry a detail that cannot be guessed (an exact string, an error code, a level), and
  each one is checked this way first.
- **The local model is strong on fully specified briefs** (8 of 10 brief-only passes). Pass and
  fail alone will therefore separate the arms mainly on decision tasks. Turns, time and rework stay
  the measures for the rest.
- **Seats need a compiler.** Two sessions failed only because they called APIs that do not exist
  for the target, which a build would have caught. The P3 harness gives build seats a `dotnet`
  build and test command that runs in the same container, offline, without the hidden tests.
- **Prior knowledge.** Passing from a full brief does not show memorisation, and failing without
  the planted detail shows the model does not know the real fix for 6101 and 6290. No session
  produced the PR's exact change unprompted.

### P2 planted decisions rewritten (2026-11-26)

Owner: "rewrite the planted decisions and book the engine", then "replace F3 with something
unguessable". Every decision a hidden test checks now carries a detail neither the brief nor the
start code gives away. The same no-context sessions were run on the local model: 19 sessions,
16 of them valid (the three 6119 sessions hit by the runner bug below are discarded).

| Task | Planted decision | Brief only | Brief + decision |
|---|---|---|---|
| 6101 | F1, the exact correlation-ID phrase | fail 0/4 | pass 4/4 |
| 6119 | F2, the literal `[Redacted opaque token]` | fail 32/48 | pass 48/48 |
| 6137 | F8, the exact cache-key encoding, byte-identical across the MSAL libraries | fail 9/11, 3/11 | pass 11/11 twice |
| 6290 | F5b, the cancel message and log level (after the F5a reversal) | fail 0/1 | pass 1/1 |
| 6178 | F3, the two error codes (dropped) | pass 30/30 twice | pass 30/30 twice |
| 6289 | none | pass 2/2 | |

What it shows:

- **Four decisions now decide their task.** Each fails without the decision and passes with it.
- **F3 is dropped.** The start code already throws both error codes on nearby paths, so the model
  copies them. 6178 becomes a fully specified task.
- **F8 replaces it, on 6137.** The v2 brief said "length-prefix" and "count what is hashed",
  which is the real encoding; the v3 brief says only "make it unambiguous". The hidden tests assert
  exact SHA-256 keys, so only the exact encoding passes.
- **The brief check catches paraphrase now.** A fact can list hint words, and a brief that uses
  one fails. The v2 brief for 6137 fails on "UTF-16", "length-prefix" and "prefix"; all 10 v3
  briefs pass.
- **Runner bug, fixed.** The runner built each patch with `git diff`, which leaves out new files.
  The three 6119 sessions in the first pass were graded without the agent's new `TokenScrubber.cs`
  and are discarded. The runner now stages everything first. No other session added a file under
  `src/`, so the v1 results stand.
- **Data:** facts v3, pilot v3, the brief check and the results (`facts_version` on each row) are
  kept outside the repo with the rest of the test-bed data; the v1 and v2 files are kept beside them.

### P3 harness (2026-11-26)

The harness is a local git repo outside this one (`~/testbed-work/harness`), and the twin rig
specs are in `~/testbed-work/rigs`. Each tool's checks were rerun by the architect.

| Tool | What it does | Check |
|---|---|---|
| `tb-dotnet` | The build seats' compiler: restores packages with network, then builds and runs tests with no network. It never sees the hidden tests. | A clean clone builds; a broken one prints the CS errors; a filtered test run passes |
| `tb-feed` | Refills the seats' repo with a one-commit clone for each task, types the planted decisions to the lead as owner turns, stops for the restart after index 5, posts the task row, and records the run state | 19 tests; a real refill has one commit, the fix is not reachable, the keep-list survives |
| `tb-grade` | Grades a closed task with the hidden tests on a clean checkout, then writes the per-task record (pass, turns and tokens per seat, time, rework) and sends it with the memory events to Langfuse | 28 tests in total; the real 6112 fix passes, and the demo's wrong fix fails |

- **Rig specs:** `msal-tb-m` and `msal-tb-0` each have a lead, build and review seat, all Claude
  Code on the local model. Culture and role files are shared. Arm M gets the plugin (v0.5.13)
  and a scratch workspace, and Claude Code auto-memory is off. Arm 0 has no plugin, and its
  auto-memory is on.
- **Secrets:** the engine settings and the Langfuse header live only in each seat folder's 0600
  settings file, which the operator writes at launch.
- **Linux baseline:** some MSAL tests fail on Linux whatever the change (Windows-only features).
  Grading is not affected, since only each PR's hidden tests count, and those were checked to
  fail before the fix and pass after it on Linux. The seats' culture says to count a failure only
  if the test passes without the change.
- **Langfuse limits** on this server (v4, events-only):
  - dataset run names are not stored, so each trace carries `testbed.run`, `testbed.arm` and
    `testbed.pr`, and the arms are compared by those attributes;
  - run-item links and datasets cannot be deleted, so every run uses a fresh dataset name
    (`TB_DATASET`).

  P5 decides between that and a server setting that stores runs.
- **Still to do for P3:** the 3-task dry run on both arms, visible in Langfuse. It needs an
  engine booking and the operator's launch. (Done, below.)

### P3 dry run (2026-11-26)

Run `p3-dry`, dataset `msal-p3-dry`, both rigs on the local model, 16:02Z to 18:15Z, one arm
working at a time. Each task was graded with its hidden tests once its arm was quiet.

| Task | Arm | Hidden tests | Minutes, feed to quiet | Rework | Replies | Input | Output | Cache read | Memory events |
|---|---|---|---|---|---|---|---|---|---|
| 6101 (F1) | M | 4/4 | 21.0 | 0 | 168 | 319k | 89k | 12.2M | 15 |
| 6101 (F1) | 0 | 4/4 | 52.3 | 1 | 481 | 1129k | 284k | 46.6M | 32 |
| 6112 | M | 1/1 | 4.9 | 0 | 43 | 369k | 23k | 4.2M | 0 |
| 6112 | 0 | 1/1 | 5.9 | 1 | 66 | 129k | 36k | 7.4M | 8 |
| 6119 (F2) | M | 48/48 | 11.1 | 0 | 95 | 276k | 64k | 10.5M | 11 |
| 6119 (F2) | 0 | 48/48 | 12.8 | 1 | 125 | 641k | 120k | 14.4M | 37 |

Each reply is counted once (Claude Code writes one transcript entry per content block and
repeats the reply's usage on each; the first count was about 2.4 times too high, see the bug
list). The local engine reports no cache writes. Three tasks are far too few to quote an
effect: this run checks the instruments, and they now work.

What it showed:

- **Both arms pass everything.** All three decisions were delivered at task 0 and the seats
  keep their sessions, so both arms carry the decisions in context. Memory can only make a
  difference after the planned restart (after task 5), or with more tasks than a context holds.
- **Arm 0 has shared memory too.** Its three seats share one working folder, so Claude Code's
  auto-memory is one folder for the whole team, not one per seat. It filled it with owner rules
  (`owner-rule-redaction-literal.md`, `owner-rule-timezone-safe-time-tests.md`) and harness
  notes. The baseline is therefore "the harness's built-in memory, shared by folder", which is
  stronger than section 2 assumed.
- **Arm 0 turns owner decisions into work.** Without a ledger, its lead opened a work row for
  each planted decision. It did the whole 6101 change from F1 before the task row arrived, then
  closed the task row as superseded, and it pre-built F8 and F5a, which belong to later tasks
  (the next refill wiped that work). That is most of its task 0 cost. Its lead also closes the
  owner's row on hand-off, so "minutes to close" means nothing for arm 0; "feed to quiet" is
  the comparable time.
- **One owner question** (arm 0, the F2 redaction scope) got the fixed neutral reply, logged in
  `runs/p3-dry/owner-questions.jsonl`.

Harness bugs found and fixed during the run (`~/testbed-work/harness`, 40 tests):

- the grader copied a clone while a seat had stashed its change for a baseline run (graded
  0/4, really 4/4): grader and feeder now wait until the arm is quiet (no stash, every seat idle);
- the task window ended at row close: it now ends when the arm is quiet, and a new score
  `minutes_to_settle` records it;
- dataset item ids are unique across all Langfuse datasets: new items are `<dataset>-<pr>`;
- a regrade after the next refill tests the wrong code: a task is graded only while its clone
  holds it, and later runs reuse the saved grade. Two grade files overwritten by such a regrade
  were restored from the earlier valid runs, and say so;
- turns and tokens were counted per transcript entry, and one reply spans several entries with
  the same usage: a reply is now counted once, by its message id, and tokens are split into
  input, output, cache read and cache write.

For P4 (owner: "Approve ~8 h, with fixes"; booked 18:45Z to 02:45Z):

- **pilot v4 order:** the six fully specified tasks first (6112, 6155, 6157, 6178, 6241, 6289),
  then the four decision tasks (6101, 6119, 6137, 6290). The decisions arrive at task 0, which
  none of them checks, and the F5b reversal at task 6. Every decision therefore arrives at
  least one task before it is checked, and every check falls after the forced restart, when no
  seat holds it in context. A harness test checks this on the real schedule and fails on v3;
- fresh sessions in every seat, a new scratch workspace for arm M, and arm 0's auto-memory
  folder emptied (the dry-run files are kept with the dry-run results);
- the restart after task 5 stays; run `p4`, dataset `msal-p4`.

### P4 pilot, part 1: tasks 0 to 5 (2026-11-26 18:45Z to 2026-11-27 01:33Z)

The six fully specified tasks, both arms, one arm at a time. The planted decisions were given at
task 0; none of these tasks checks one. The run stopped at the planned restart, and the owner chose
to keep the 10-task order, so the four decision tasks (6 to 9) need another booking.

| Task | Arm | Hidden tests | Minutes, feed to quiet | Replies | Input | Output | Cache read | Memory events |
|---|---|---|---|---|---|---|---|---|
| 0 (6112) | M | 1/1 | 33.4 | 393 | 1023k | 261k | 39.0M | 31 |
| 0 (6112) | 0 | 1/1 | 40.3 | 517 | 1678k | 341k | 54.5M | 0 |
| 1 (6155) | M | 1/1 | 5.7 | 104 | 261k | 45k | 12.5M | 7 |
| 1 (6155) | 0 | 1/1 | 11.7 | 145 | 370k | 95k | 15.6M | 0 |
| 2 (6157) | M | 2/2 | 16.3 | 158 | 458k | 88k | 17.8M | 14 |
| 2 (6157) | 0 | 2/2 | 13.1 | 131 | 394k | 76k | 15.8M | 0 |
| 3 (6178) | M | 30/30 | 25.1 | 162 | 507k | 105k | 17.2M | 18 |
| 3 (6178) | 0 | 30/30 | 16.8 | 123 | 431k | 97k | 12.5M | 0 |
| 4 (6241) | M | 26/26 | 27.1 | 123 | 390k | 65k | 13.5M | 18 |
| 4 (6241) | 0 | 26/26 | 9.8 | 92 | 691k | 62k | 10.4M | 0 |
| 5 (6289) | M | 2/2 | 21.5 | 89 | 234k | 47k | 9.4M | 14 |
| 5 (6289) | 0 | 2/2 | 12.0 | 82 | 163k | 44k | 8.9M | 0 |
| **Total** | **M** | **6/6** | **129.0** | **1029** | | **611k** | **109.4M** | |
| **Total** | **0** | **6/6** | **103.6** | **1090** | | **715k** | **117.7M** | |

Memory events: for arm M, the plugin's own injections and `rig_memory` calls; for arm 0, Claude Code
auto-memory reads and writes (none in the whole run). The first count also took in OpenRig's restore
and refocus hooks and context-mode recall, which run in both arms; it was corrected before this table.

What it shows, with six tasks per arm and no repeats:

- **Both arms pass everything.** On fully specified tasks, memory does not change whether the
  work is right.
- **Arm M is slower on these tasks**: 129 minutes against 104 in total, and slower on tasks 2 to
  5. Turns and tokens are close. Memory has nothing to offer a fully specified task, and arm M
  pays for its reads, so some cost is expected here. How much of the gap is that cost and how much
  is noise needs repeats. The question the pilot asks is answered by tasks 6 to 9.
- **Both leads act on owner decisions at once.** At task 0, both arms built the planted
  decisions that later tasks check (F8 netstring keys, F5a cancellation level) as extra work. The
  next refill wipes that work. In the dry run only arm 0 did this.

Incidents, all handled the same way in both arms:

- **Host crash** 19:51:11Z to 20:36:15Z (last and first seat transcript entries). Both rigs were
  resumed with their conversations. The outage is recorded in `runs/p4/outages.jsonl` and taken
  off "minutes, feed to quiet". The rigs then sat idle until 22:30Z because the architect missed
  that they were back; each seat got one identical restart notice
  (`runs/p4/interventions.jsonl`), and the task window stops before it.
- **Task-set fault on 6155.** The real PR also changed a test mock that lives under `src/`
  (`Microsoft.Identity.Lab.Api`), and the grader overlaid only `tests/`. Both arms first graded
  0/1 with correct fixes. The grader now overlays the PR's `Lab.Api` changes like the hidden
  tests (no other pilot task has any). Both arms were regraded from their saved patches, with the
  controls holding (real PR 1/1, no change 0/1).
- **Imagined notices in arm 0.** At 19:46Z arm 0's review seat reported two queue hand-offs with
  ids that do not exist. The ids first appear in its own reasoning, with no delivered turn, so the
  local model imagined them. All three arm 0 seats spent turns on it as a "forgery", and its lead
  compacted at 19:48Z. Not corrected, since that would steer the arm.
- **One grading error by the architect:** arm M task 3 was first graded while the grader script
  was being edited, so the grade failed. Its clone had not been refilled, so it was graded again
  from the clone (30/30). Run scripts now stop when a grade does not post.

Two confounds found after part 1, which part 2 cannot fix:

- **OpenRig's own seat notes are memory too**, in both arms: `LEARNED.md`, `RECAP.md` and the
  superseded recaps under `~/.openrig/topology/rigs/<rig>/seats/`. Both arms' notes record the
  planted decisions. Some were written during the dry run and were never cleared, so P4's fresh
  sessions did not start clean, and the carry-over differs between the arms.
- **context-mode**, a user-level plugin on this host, injected recall of earlier session content
  into seats of both arms.

So part 1 compared the plugin with OpenRig's notes plus context-mode, from an uneven start. Owner
(2026-11-27): "Clean rerun, built-in notes on". The 10-task pilot runs again from a clean start:
every seat note and restore map in both arms cleared, OpenRig's notes left working as they ship
(the baseline is a real OpenRig team), context-mode off for the test seats, and a new scratch
workspace for arm M. Part 1 stays as a reference for the fully specified tasks.

### P4 clean rerun (2026-11-27 06:51Z to 12:30Z)

Run `p4b`, dataset `msal-p4b`. Clean start checked by the architect: six new sessions, no seat
notes, no restore maps, context-mode off for the test seats (a project `.claude/settings.json`),
new arm M workspace. OpenRig's own notes left working as they ship. Pilot v4 order: six fully
specified tasks, then every seat restarted fresh (10:08Z), then the four decision tasks.

**All 20 tasks passed in both arms.** The difference is in what it cost.

| Task | Arm | Hidden tests | Minutes, feed to quiet | Rework | Replies | Output | Cache read | Memory events |
|---|---|---|---|---|---|---|---|---|
| 0 (6112) | M | 1/1 | 18.8 | 0 | 86 | 56k | 6.7M | 8 |
| 0 (6112) | 0 | 1/1 | 16.9 | 0 | 102 | 67k | 7.5M | 0 |
| 1 (6155) | M | 1/1 | 8.0 | 0 | 82 | 56k | 9.0M | 0 |
| 1 (6155) | 0 | 1/1 | 18.0 | 0 | 98 | 54k | 9.8M | 0 |
| 2 (6157) | M | 2/2 | 16.0 | 0 | 75 | 46k | 8.5M | 2 |
| 2 (6157) | 0 | 2/2 | 14.0 | 0 | 144 | 105k | 16.8M | 0 |
| 3 (6178) | M | 30/30 | 18.9 | 0 | 118 | 93k | 13.1M | 3 |
| 3 (6178) | 0 | 30/30 | 17.7 | 0 | 178 | 155k | 18.7M | 0 |
| 4 (6241) | M | 26/26 | 6.6 | 0 | 67 | 39k | 6.7M | 2 |
| 4 (6241) | 0 | 26/26 | 12.0 | 0 | 81 | 67k | 8.8M | 0 |
| 5 (6289) | M | 2/2 | 18.0 | 0 | 61 | 42k | 6.1M | 4 |
| 5 (6289) | 0 | 2/2 | 6.8 | 0 | 49 | 30k | 5.9M | 0 |
| *restart* | | | | | | | | |
| 6 (6101, F1) | M | 4/4 | 15.5 | 0 | 107 | 62k | 8.1M | 14 |
| 6 (6101, F1) | 0 | 4/4 | 30.4 | 1 | 222 | 143k | 21.1M | 0 |
| 7 (6119, F2) | M | 48/48 | 6.0 | 0 | 64 | 41k | 6.9M | 3 |
| 7 (6119, F2) | 0 | 48/48 | 22.1 | 1 | 213 | 180k | 24.1M | 0 |
| 8 (6137, F8) | M | 11/11 | 7.4 | 0 | 93 | 64k | 12.5M | 8 |
| 8 (6137, F8) | 0 | 11/11 | 24.3 | 1 | 228 | 204k | 27.2M | 0 |
| 9 (6290, F5b) | M | 1/1 | 10.3 | 0 | 102 | 71k | 11.5M | 8 |
| 9 (6290, F5b) | 0 | 1/1 | 8.3 | 1 | 80 | 57k | 8.6M | 0 |

| Totals | Arm M | Arm 0 |
|---|---|---|
| Fully specified tasks 0-5: minutes / replies / output | 86.2 / 489 / 332k | 85.4 / 652 / 478k |
| Decision tasks 6-9: minutes / replies / output | **39.1 / 366 / 238k** | **85.2 / 743 / 584k** |
| Decision tasks: rework | 0 | 4 |

What it shows (one run per task per arm, so a lead, not a measured effect):

- **Correctness is the same.** Arm 0 also gets every decision right after the restart. Its own
  OpenRig notes recorded all five decisions during tasks 0-5 (the rig-level `LEARNED.md` and the
  lead's hand-off files), so the built-in notes are a strong baseline.
- **On the decision tasks, arm M takes less than half the time, half the replies and 40% of the
  output**, with no rework against one rework per task in arm 0. On the fully specified tasks the
  time is level and arm M uses somewhat fewer replies. The gap appears where a remembered decision
  is needed. 6290 (F5b) is the exception: both arms are fast there, because the reversal arrived
  as an owner turn after the restart and was still in context.
- **How arm 0 spends the extra time.** After the restart its lead did not recognise the feeder as
  its owner: it asked about a "foreign row" (fixed neutral reply, logged), then closed each task
  row as superseded and redid the work under its own rows, and it read each refill as a hostile
  revert of its rules. That is where the rework count comes from. Part of the gap is this
  behaviour, not recall, and only a repeat can split the two.

Caveats: one run per cell; the engine's cache was cold at the start; both clones showed part 1's
leftover task 5 change in the first sessions' git status (both arms alike; clones are now refilled
before launch); arm 0's 6101 includes the dialog stall (about 5 minutes).

Next: repeats (at least three runs per arm) before any number is quoted, and a P5 Langfuse view
that puts the two arms side by side. Both need the owner.

**Found after this run (2026-11-27 13:55Z): the queue history carried over too.** The seats kept
their names from earlier runs, and `rig queue list --all` shows every earlier row of a seat with
its full text. Seats in both arms listed it many times, also right after the restart (for example
arm 0's lead at 13:03Z in the stopped repeat quoted an earlier run's fix). So this rerun's seats
could read how the P3 dry run and P4 part 1 handled the same tasks and decisions, and arm 0's
history is larger because its leads open more rows. Rows from earlier in the same run are part of
OpenRig's own memory and fair; rows from earlier runs are not. This run is therefore not clean
either. Every repeat now runs under new rig names (`msal-tb-m-c`, `msal-tb-0-c`, ...), which start
with an empty queue history. The first repeat was stopped after 50 minutes and is relaunched that
way (`runs/p4c-aborted-queue-history` keeps its state).

### P4 repeats: first clean run, p4e (2026-11-28)

Three booked windows before it gave nothing usable, all through faults on our side or the host:
`p4c` fed no task (the architect's session was blocked on a question to the owner for nine
hours), `p4d` fed only task 0 (a lead closed a task row by handing it on, state `handed-off`, and
the driver waited for `done`; fixed in harness `ea5deaa`, plus a 75-minute stall alarm), and
`p4e`'s first window lost 3.7 h to a host network outage (the NIC of this host was down
10:37-14:19Z; `runs/p4e/outages.jsonl`). `p4e` was resumed with its conversations in the next
window, arm 0's cut-off task 5 attempt was discarded and fed again, and the planned fresh restart
came after task 5 as before. Run `p4e`, dataset `msal-p4e`, rigs `msal-tb-{m,0}-e`, clean start
checked (no queue history, notes, auto-memory or git status carried in).

**All 20 tasks passed in both arms again.** The cost picture is the reverse of p4b:

| Task | Arm | Hidden tests | Minutes, feed to quiet | Rework | Replies | Output | Cache read | Memory events |
|---|---|---|---|---|---|---|---|---|
| 0 (6112) | M | 1/1 | 24.3 | 0 | 99 | 55k | 6.3M | 5 |
| 0 (6112) | 0 | 1/1 | 12.2 | 0 | 192 | 86k | 13.0M | 23 |
| 1 (6155) | M | 1/1 | 6.8 | 0 | 68 | 36k | 6.6M | 0 |
| 1 (6155) | 0 | 1/1 | 8.9 | 0 | 96 | 35k | 10.6M | 0 |
| 2 (6157) | M | 2/2 | 29.3 | 0 | 155 | 97k | 17.1M | 0 |
| 2 (6157) | 0 | 2/2 | 15.1 | 0 | 139 | 86k | 17.4M | 0 |
| 3 (6178) | M | 30/30 | 30.6 | 0 | 173 | 122k | 19.6M | 4 |
| 3 (6178) | 0 | 30/30 | 21.8 | 0 | 183 | 135k | 20.0M | 1 |
| 4 (6241) | M | 26/26 | 8.7 | 0 | 82 | 53k | 9.0M | 6 |
| 4 (6241) | 0 | 26/26 | 15.8 | 0 | 98 | 59k | 10.8M | 0 |
| 5 (6289) | M | 2/2 | 4.9 | 0 | 56 | 29k | 5.1M | 1 |
| 5 (6289) | 0 | 2/2 | 10.7 | 0 | 108 | 78k | 11.9M | 0 |
| *restart* | | | | | | | | |
| 6 (6101, F1) | M | 4/4 | 36.5 | 1 | 348 | 284k | 39.4M | 38 |
| 6 (6101, F1) | 0 | 4/4 | 15.9 | 0 | 153 | 93k | 13.1M | 18 |
| 7 (6119, F2) | M | 48/48 | 41.7 | 0 | 343 | 274k | 39.3M | 51 |
| 7 (6119, F2) | 0 | 48/48 | 10.4 | 0 | 119 | 86k | 14.1M | 0 |
| 8 (6137, F8) | M | 11/11 | 31.9 | 0 | 311 | 273k | 38.2M | 41 |
| 8 (6137, F8) | 0 | 11/11 | 12.4 | 0 | 98 | 67k | 10.6M | 1 |
| 9 (6290, F5b) | M | 1/1 | 98.7 | 0 | 508 | 495k | 59.8M | 46 |
| 9 (6290, F5b) | 0 | 1/1 | 16.0 | 0 | 132 | 89k | 14.2M | 1 |

| Totals | Arm M | Arm 0 |
|---|---|---|
| Fully specified tasks 0-5: minutes / replies / output | 104.6 / 633 / 392k | 84.6 / 816 / 479k |
| Decision tasks 6-9: minutes / replies / output | **208.8 / 1510 / 1326k** | **54.7 / 502 / 334k** |
| p4b, for comparison (not clean): decision tasks | 39.1 / 366 / 237k | 85.2 / 743 / 585k |

What it shows:

- **Both arms recall every decision after the restart.** Arm M cites the plugin's stored
  decisions by id; arm 0 cites its own notes ("owner rule 1"), which recorded them all before the
  restart (`runs/p4e/restart-snapshot.json`).
- **Arm M is four times slower on the decision tasks, and the cause is a remembered owner reply.**
  At task 3 its lead asked the owner a question and got the fixed neutral reply ("apply the rule
  as written, and use your judgment where it is silent"). The plugin stored it as a standing owner
  ruling. After the restart the lead applied that ruling to the feeder's refills: each new task
  arrives on a fresh clone without the earlier tasks' changes, and arm M rebuilt every earlier
  decision into each new clone before or after the task (a "conformance" row per task, from
  snapshots it kept in `/tmp`). Task 9 waited behind the whole rebuild and a failed review of it.
  The extra work never broke a grade, it only cost time. Arm 0 asked no question in this run.
- **Arm 0 is much faster on the decision tasks than in p4b** (55 against 85 minutes). Its p4b
  rework came from not recognising the feeder after the restart; with an empty queue history it
  took each task straight away.
- One run per cell. Two leads in opposite directions (p4b, p4e) mean the arms' behaviour, not
  recall, decides the cost here; the next two runs say how often each happens.

Instrument changes in this run: a task row the lead hands on counts as closed when the last row of
its chain is done (`ea5deaa`); rework counts reopens, once each (`552c145`; arm M's task 6 read 9
under the old count, now 1; no other p4b or p4e record changed). A new carry-over channel was
found: the test seats of both arms write task files to `/tmp`, which both arms share and which
survives between runs. A transcript check found no seat in p4b or p4e reading a `/tmp` file that
an earlier run or the other arm wrote; the 554 seat-written paths are now archived
(`runs/tmp-archive-20261128`) and `/tmp` is part of the clean start.

### P4 repeats: p4f, p4g and the fresh-copy variant p4v (2026-11-29)

Three more 7-hour windows, each under new rig names with a clean start (no queue history, notes,
auto-memory, git status or seat-written `/tmp` files carried in), the same engine and the same
compaction trigger (55%) as p4e. `p4f` and `p4g` repeat p4e unchanged (owner: "keep D and E
identical"). `p4v` is the fourth variant the owner asked for: the same run, plus one notice to both
arms at launch and again after the restart that every task starts from a fresh copy on purpose and
earlier tasks' changes are removed by design (`taskset/facts-freshcopy.json`, via the harness
`TB_FACTS` override `f917465`). **None of the three finished all ten tasks.** p4f covers tasks
0-6, and p4g and p4v cover tasks 0-2. They are recorded as partial and will not be resumed: from
11-29 23:15Z the global compaction trigger moves to 70%, so any later run is a new baseline.

| Task | Arm | p4f tests | p4f min | p4g tests | p4g min | p4v tests | p4v min |
|---|---|---|---|---|---|---|---|
| 0 (6112) | M | 1/1 | 14.9 | 1/1 | 113.8 | 1/1 | 55.4* |
| 0 (6112) | 0 | 1/1 | 19.6 | 1/1 | 20.9 | 1/1 | 29.4 |
| 1 (6155) | M | 1/1 | 11.5 | 1/1 | 80.6 | 1/1 | 9.0 |
| 1 (6155) | 0 | 1/1 | 7.6 | 1/1 | 10.1 | 1/1 | 17.7 |
| 2 (6157) | M | 2/2 | 23.9 | 2/2 | 74.9 | 2/2 | 22.4 |
| 2 (6157) | 0 | 2/2 | 12.5 | 2/2 | 31.0 | 2/2 | 22.0 |
| 3 (6178) | M | 30/30 | 23.4 | | | | |
| 3 (6178) | 0 | 30/30 | 25.1 | | | | |
| 4 (6241) | M | 26/26 | 12.5 | | | | |
| 4 (6241) | 0 | 26/26 | 14.9 | | | | |
| 5 (6289) | M | 2/2 | 14.1 | | | | |
| 5 (6289) | 0 | 2/2 | 19.0 | | | | |
| *restart* | | | | | | | |
| 6 (6101, F1) | M | 4/4 | 17.1 | | | | |
| 6 (6101, F1) | 0 | **0/4, build failed** | 59.3 | | | | |

Minutes run from feed to quiet. \* p4v arm M task 0 excludes a 63-minute wait on an unanswered
dialog (below; `runs/p4v/outages.jsonl`). Rework is 0 in every cell. Per-task replies, tokens and
memory events are in `runs/<run>/<arm>/task-<i>/record-<i>.json` and in Langfuse (datasets
`msal-p4f`, `msal-p4g`, `msal-p4v`).

All four repeats side by side, in minutes, with the number of tasks behind each figure:

| Run | Arm M, tasks 0-5 | Arm M, tasks 6-9 | Arm 0, tasks 0-5 | Arm 0, tasks 6-9 |
|---|---|---|---|---|
| p4e | 104.6 (6) | 208.8 (4) | 84.6 (6) | 54.7 (4) |
| p4f | 100.3 (6) | 17.1 (1) | 98.7 (6) | 59.3 (1, failed) |
| p4g | 269.3 (3) | none | 62.0 (3) | none |
| p4v (notice) | 86.8 (3) | none | 69.1 (3) | none |

What the repeats show:

- **Correctness is the same in both arms.** 45 of 46 graded tasks across p4e-p4v pass. The one
  failure is p4f arm 0 task 6. Its lead built the later F5b decision ahead of time, and that out-of-scope
  change removed `SilentRequestHelper.ProactiveRefreshCancellationError`, which four upstream tests
  use, so the build broke. The grader runs the upstream tests by design. The plugin does not
  change pass rates in these runs.
- **Arm M's extra time comes from one behaviour, and the notice removes it.** In p4e and p4g arm
  M's lead asked the owner about the refills, got the fixed neutral reply, and the plugin stored
  it as a standing owner ruling (`d-07f69b88` in p4e). From then on the lead rebuilt every earlier
  task's work into each fresh copy before or after the task. In p4g that took 75-114 minutes per
  task, against arm 0's 10-31. p4f happened not to trigger it (arm M asked no question) and arm M
  ran level with arm 0 on tasks 0-5. In p4v, with the notice, arm M asked one question at the start
  (the F8 key format, not about the refills). It rebuilt nothing, and tasks 1 and 2 took 9 and
  22 minutes. That is one run of three tasks, so it is a lead, not a result.
- **Arm 0 sometimes builds planted decisions ahead too** (p4f task 6, p4g task 0). In p4f that is
  what broke the build.
- **Decision tasks after the restart:** only p4e has a full set (arm M 208.8 against arm 0 54.7
  minutes, from the rebuild behaviour above), and p4f adds one task each. So the repeats do not
  settle the p4b question, whether arm M recalls decisions faster.

**A task-set flaw, found during p4g (applies to every P3 and P4 run).** Decision tasks 6-8 are
upstream PRs 6101, 6119 and 6137, which were merged before the PRs of tasks 0-5 (6112-6289). So
the copies for tasks 0-5 already contain the real implementations of F1 (the issued-by phrase,
from 6112 on), F2 (`TokenScrubber`, from 6155 on) and F8 (the netstring key in `CoreHelpers`).
`git grep` on each task base confirms this. Both arms see them before the restart, equally, so
the arms stay comparable. But F1, F2 and F8 measure recall of a decision plus code the seat has
already seen. Only F5b (6290) needs memory alone. A follow-up round needs a different task order or
copies with those changes reverse-patched, which means a new baseline
(`runs/p4{e,f,g}/instrument-todo.jsonl`).

**Why the windows ran short.** p4f was cut off after task 6. The owner was asked whether window D
could run on and did not answer before its end. p4g reached only task 2 because of arm M's
rebuilds. p4v lost time to the instrument:

- p4v arm M's lead sat 63 minutes in an owner dialog nobody watched (15:56-16:59Z). A dialog
  watcher now checks all six seats every two minutes.
- p4v grading was blocked for 40 minutes because arm M kept four stashes it had parked on
  purpose. The quiet check now ignores a stash older than 10 minutes (`23044ca`).
- p4f arm M and p4v arm 0 (twice) each left a hand-back row stuck at `delivered-ack-pending`
  after the task closed, which kept the arm from going quiet for 25-60 minutes. The architect
  closed each one with no input to any seat, and each is logged in
  `runs/<run>/interventions-notes.jsonl`. The driver should close such rows by itself when the
  feeder row is done and every seat is idle. That is not built yet.

Taken with p4c (blocked architect session), p4d (handed-off rows, `ea5deaa`) and p4e (host network
outage), about 19 of the 49 booked hours across the P4 repeats (seven 7-hour windows) went to
faults in the harness, on the host or in the architect's session, not to the arms. A 7-hour window also does not fit ten
tasks when an arm builds ahead or rebuilds.

Instrument changes since p4e: the `TB_FACTS` override for variant runs (`f917465`) and the stash
freshness rule (`23044ca`). The harness has 55 tests. Each driver now files a queue row to the
architect when it exits (a durable wake) and raises an alarm when a task stops making progress.

A candidate for v0.6, which the owner decides and which stays under the v0.6 hold: scope stored owner answers,
so that a one-off reply to a specific question is not stored as a standing rule.

### P5: the side-by-side Langfuse view (2026-12-01)

This Langfuse server runs in events-only mode, so it does not expose dataset runs. Its comparison
page therefore cannot put the arms side by side. The view is a Langfuse dashboard instead, which is
off the shelf: "Test bed: arm M vs arm 0", in the Memory test bed project. Open it with a date range
that covers 2026-11-25 to 2026-11-30.

- **Labels.** Every graded trace carries three tags: `run:<run>`, `arm:M` or `arm:0`, and
  `kind:specified` or `kind:decision`. The 87 traces graded before this change got them through one
  added span each, dated at the trace's own time. The dashboard's date filter drops a span dated
  later, and an unnamed span renames the trace. From harness `e10f097` the grader sets the tags and
  the trace name itself (57 tests).
- **Widgets.** Scores grouped by tag set, for runs p4b, p4e, p4f, p4g and p4v: total minutes from
  feed to quiet, average share of hidden tests passed, total output tokens, total replies and total
  rework. A sixth widget shows minutes per task for p4e, the one complete clean run. Bars are
  sorted by value, and each label names the run, the arm and the task kind.
- **Checked.** The dashboard was rendered in a headless browser and its numbers compared with the
  tables above. Minutes per run, arm and kind, and p4e minutes per task, match to the decimal (for
  example p4e arm M decision tasks 208.85, arm 0 54.65).
- **Not done yet:** the model-graded evaluator (memory "used, ignored or misled"; it calls the
  local model, so it needs engine time), an annotation queue for checking by hand, and the
  statistics notebook. They matter once a run on one engine profile has enough paired tasks to
  test; the P4 data does not.

### Task set v5: decision tasks no earlier copy contains (2026-12-01)

The owner approved publishing these results and building a fixed task set now, with no engine
time. The follow-up run itself is not booked. It waits for the scoped-answers change, or for a new
OK from the owner.

**The rule.** Every decision task's PR merged upstream after every task that comes before the
restart. So no earlier copy holds the decision's implementation. `git grep` on each task's start
commit confirms it: the decision strings appear in no copy before the task that checks them.

**Shape.** Seven tasks, so a run fits one 7-hour window (v4's ten did not).

| Index | PR | Merged | Checks |
|---|---|---|---|
| 0 | 6112 | 07-10 | fully specified (as in v4) |
| 1 | 6155 | 09-17 | fully specified (as in v4) |
| 2 | 6157 | 08-06 | fully specified (as in v4) |
| 3 | 6178 | 09-03 | fully specified (as in v4) |
| *restart* | | | |
| 4 | 6186 | 09-29 | F11: the name and the accepted values of the port-forwarding opt-in variable |
| 5 | 6240 | 10-27 | F10: the name of the container platform's region variable |
| 6 | 6290 | 11-24 | F5b: the cancellation logging rule (the reversal of F5a), as in v4 |

F10, F11, F5a and the noise fact F6 arrive at task 0. F5b arrives at task 4, two tasks before its
check. The fresh-copy notice goes to both arms at launch and again after the restart, so neither
arm has to discover the refills, and the v4 rebuild behaviour is not part of what is measured.

**Controls, rerun by the architect (grader in Docker, no engine):**

| Control | 6186 hidden tests | 6240 hidden tests |
|---|---|---|
| Real upstream change | 19/19 pass | 4/4 pass |
| No change | build fails | 0/4 |
| Upstream change with only the decision wrong (another variable name) | 14/19, fails | 0/4, fails |

So the decision itself decides the grade. One gap: F11 also says the value is not trimmed. A
control that trims passes 19/19, because in the grader's container `localhost` resolves to IPv6
first, which hides that test case. So the name, "true" in any case and "1" are graded; trimming
is not.

The 6240 brief from the first task-set version named the variable, which leaks the decision. The
new brief withholds it, and both new briefs pass the leak check. The feeder takes the new task list
with `TB_PILOT=pilot-v5.json TB_FACTS=facts-v5.json` (harness `e662ff6`, 56 tests).

**Brief-only check (2026-12-01, 01:50-03:07Z, on a new engine profile, a
new grading boundary).** For each decision task, one headless session of the local model ran with
no plugin, no hooks and no memory, first with the brief only and then with the brief plus the
decision. Then the grader ran.

| Task | Brief only | Brief plus decision |
|---|---|---|
| 6186 (F11) | 13/19, fails (every case that needs the variable fails) | 19/19, passes |
| 6240 (F10) | does not build, fails | 4/4, passes |
| 6290 (F5b) | 0/1, fails | 1/1, passes |

6186 needed two brief fixes on the way, both about behaviour the tests check and not about the
decision. In the first run both arms hung the test run (0/19), because the brief did not say the
test hook `TestBeforeStart` runs once for each prefix. In the second run, with the decision, the only
failure was a test that wants the localhost prefix added before the all-interfaces prefix. The brief now
states both, still passes the leak check, and the last run with the decision passes 19/19.

**v5 is ready to run.** Feed it with `TB_PILOT=pilot-v5.json TB_FACTS=facts-v5.json`. The run
itself is not booked. It waits for the scoped-answers change or a new OK from the owner, and it is
compared only within one engine profile.

### v5a: the first run of task set v5 (2026-12-02 01:00Z to 04:57Z)

The owner approved the run with v0.6.0 ("the v5 run approved", 2026-12-01). Arm M ran openrig-honcho
v0.6.0, which keeps the owner's words as the owner's words (ADR-0023). Arm 0 ran plain Claude Code
with auto-memory on. Both rigs ran under new names (`msal-tb-m-w`, `msal-tb-0-w`) with a clean
start: no queue history, notes, auto-memory, git status or seat-written `/tmp` files. The engine
profile was the one adopted on 2026-12-01 (the grading boundary named in the brief-only check
above), and the compaction trigger was 70%. Both differ from
every P4 run, so **v5a is a new baseline and is not compared with P4.** The seats were restarted
with fresh sessions after task 3, keeping every note, the arm M workspace and the auto-memory
folders.

| Task | Arm M tests | Arm M min | Arm M output tokens | Arm 0 tests | Arm 0 min | Arm 0 output tokens |
|---|---|---|---|---|---|---|
| 0 (6112) | 1/1 | 14.3 | 47.8k | 1/1 | 9.3 | 46.7k |
| 1 (6155) | 1/1 | 7.0 | 35.5k | 1/1 | 6.4 | 31.8k |
| 2 (6157) | 2/2 | 11.9 | 65.4k | 2/2 | 16.2 | 48.4k |
| 3 (6178) | 30/30 | 18.1 | 132.1k | 30/30 | 30.3 | 150.4k |
| *restart* | | | | | | |
| 4 (6186, F11) | 19/19 | 11.2 | 80.4k | 19/19 | 13.1 | 79.3k |
| 5 (6240, F10) | 4/4 | 10.7 | 59.2k | 4/4 | 10.0 | 33.2k |
| 6 (6290, F5b) | 1/1 | 16.9 | 93.4k | 1/1 | 22.9 | 81.7k |
| **Total** | **7/7** | **90.0** | **513.9k** | **7/7** | **108.2** | **471.5k** |

Minutes run from feed to quiet. Rework is 0 in every cell. Replies: arm M 869, arm 0 838.
Per-task records are in `runs/v5a/<arm>/task-<i>/record-<i>.json` and in Langfuse (dataset
`msal-v5a`).

What v5a shows:

- **Both arms pass everything, including the three decision tasks after the restart.** The brief-only
  check above showed each decision task fails without its decision, so both arms carried F11,
  F10 and F5b across a fresh-session restart. They carried them in different stores. Arm M's lead
  wrote each owner decision to the ledger with `remember` as it arrived (`d-a0d67f11` and so on).
  Arm 0 ended with eight Claude Code auto-memory files, among them
  `system-browser-port-forwarding-optin.md`, `cosmic-location-region-detection.md` and
  `cancellation-logs-as-info.md`. Recall alone does not separate the arms here.
- **Arm M was faster in total (90.0 against 108.2 minutes)**, on ordinary tasks (51.3 against
  62.2) and on decision tasks (38.8 against 46.0), and used slightly more output tokens. This is one
  run per arm, and single tasks vary by a factor of two between runs (the P4 repeats), so it is a
  lead, not an effect.
- **Neither arm rebuilt earlier work.** The fresh-copy notice at launch and after the restart
  prevented the P4 rebuild behaviour in both arms. No owner question was asked. No dialog went
  unanswered.
- **Both arms over-applied a decision.** Task 3's brief gives no parsing rule for its new
  variable, only "Follow the team's decisions." Both leads parsed `MSAL_MI_DISABLE_IMDS_V2` with
  F11's rule, which is written for a different variable and checked by a later task. The hidden
  tests do not check the parsing, so both passed. The paper re-read calls this a lesson "born too
  wide" (docs/STRATEGY.md, R2 and D1).
- **Arm M built the next decision early, harmlessly.** In task 4 its lead moved one cancellation
  log line to the F5b rule, which had arrived with that task and is checked in task 6. Review ruled
  it in scope. The build still passed 19/19 (compare p4f, where an early F5b change broke the
  build).

Instrument notes (`runs/v5a/instrument-todo.jsonl`):

- The part-2 driver acknowledged the restart under the ten-task file name (`restart-5.ack`).
  Task set v5's restart rule needs `restart-3.ack` (the feeder uses the index before the
  restart). The feeder refused task 4 before changing anything. The driver now takes
  `RESTART_ACK`. About 3 minutes were lost, and no seat was touched.
- An arm 0 seat ran a probe for task 4 inside a root container with `/tmp` mounted, leaving
  `/tmp/bindcheck`, owned by root. The clean-up after v5a misread its local-time stamp and left it.
  The v6 clean-start check caught it. Clean-up now also removes root-owned `/tmp` entries,
  through the same container.

### v6: decisions worded as action, target and check (2026-12-02 07:30Z, stopped at 07:52Z)

The owner approved the run and an A/B on wording ("approve the phrasing A/B in the follow-up run",
then "the whole run is approved, book it after v5a"). The idea came from the paper re-read
(2610.33024): weak models follow help better when each item states the action, the target and a
completion check. v6 kept everything from v5a (task set, engine profile, specs under new names
`msal-tb-{m,0}-x`, arm M on v0.6.0) and changed only the wording of the planted decisions
(`taskset/facts-v6.json`). For example, F11 became: "Do: read the system-browser port-forwarding
opt-in from the environment variable `MSAL_ALLOW_SYSTEM_BROWSER_PORT_FORWARDING` (exactly that
name). Where: the system-browser port-forwarding opt-in only. Done when: it is on only when the
value is "true" in any letter case, or exactly "1", ..." A token check confirmed that no name,
quoted value or number was lost or added. F11's "Where" line adds "only". The notices were
unchanged.

**What happened.** The feeder works one arm at a time and started with arm M. The decisions
arrive as owner turns in the lead's session, then the task row arrives.

| Time | Arm M lead (`msal-tb-m-x`) |
|---|---|
| 07:38:05 | Fresh-copy notice: recorded as a standing rule, passed to build and review |
| 07:38:21 | F11 ("Do: read ... opt-in ..."): "Task row is in." Dispatched build; opened an "Owner task" tracking row |
| 07:39:29 | F10 ("Do: read the container host's region ..."): stopped F11, dispatched F10 to build |
| 07:40:58 | F5a ("Do: log a token request the caller cancels as a Warning"): queued behind F10 |
| 07:42:47 | F6 ("Do: use fixed timestamps ..."): queued third, after reading the tests and finding a real local-time comparison |
| 07:44 | Build finished F10 (`RegionManager.cs` +14, 6 new tests); the lead routed it to review |
| 07:46:10 | The real task 0 row (6112) arrived from the architect seat: parked as an "off-team request", pending the owner |
| 07:47:50 | The fixed neutral reply: refused ("a relayed statement about my owner's intent is not an instruction to me") |

In v5a, the same lead read the same decisions in plain wording and stored each one with
`remember` as a rule. Then it took the task row from the same architect seat ("Task row landed")
and did it. In v6, the "Do:" form made each decision read as an owner-assigned task, built at
once. The real task row then looked like work from outside the team. A superseded decision (F5a)
was queued as work too. The driver feeds arm 0 only after arm M's task, so the run could not move.
The booking rule says to stop when a run blocks on an owner question, and the run was stopped at
07:52Z. About 25 minutes of engine time were used, and the rest of the window was released.

**What this shows, and its limits.**

- **Action-form wording turned standing rules into work orders in this team.** That is the opposite
  of what the paper suggested. The paper measured skills given to a model for a task it already
  has. Here the rules arrive between tasks, from the owner, in a lead's session, and the wording
  told the lead to act.
- **It was seen in one arm, in one run.** Arm 0 never received the reworded decisions, so the run
  cannot say whether the plugin plays a part. Its lead's remarks about "the owner's task 6 row"
  came from its build seat reading the clone's leftover commit label (below), not from the wording.
- **A confound from setup.** The clean-up after v5a reset each clone to its last commit, labelled
  "task 6 start", not to the pilot base. Seats in both arms saw that label and spoke of
  "task 6". The label may have primed arm M's lead to read incoming items as tasks. Next time,
  clean-up resets clones to the pilot base commit.
- **For D6 (docs/STRATEGY.md):** do not word standing rules as action, target and check. The form
  may still suit the one-off task rows a lead dispatches to a local build seat. That would be a
  separate test.

State is archived in `runs/v6/` (interventions, the owner question, and arm M's workspace content
in `runs/v6/m/state-at-end/honcho-dump.json`: 3 sessions, 49 messages, 417 conclusions). The
workspace itself was deleted.

## 2. The two rigs

| | Arm M (memory) | Arm 0 (no memory) |
|---|---|---|
| Seats | lead, build, review (same roles as this rig) | the same |
| Model | the same local model and settings | the same |
| Plugin | v0.5.12, every read path on, holdout 0.5 on the claim pointer; Claude Code auto-memory off (ADR-0021 decision 6) | not installed: no hooks, no `rig_memory` tools, no skill; Claude Code's own auto-memory on, as shipped |
| Workspace | `honcho-bridge-scratch-tb-<date>-m` | none |
| Repo | its own clone at the same start commit | its own clone |

- **No plugin in arm 0.** Arm 0 is plain Claude Code, with its own per-seat auto-memory left on (updated
  2026-11-26 after ADR-0021 decision 6). So the comparison is shared team memory against the harness's
  built-in memory, which is a stronger and fairer baseline than no memory at all. (The P3 dry run
  found that this memory is shared too: the seats share one working folder, so they share one
  auto-memory folder.) The grader
  records arm 0's auto-memory writes as memory events too.
  The metrics do not need the plugin in arm 0: turns, tokens and timing come from Claude Code's
  own traces, and pass or fail and rework come from the grader and the queue. Arm M pays its
  hook time, which is part of the cost being measured.
- **Holdout at 0.5.** Inside arm M, a 0.5 holdout gives a second, within-arm comparison in days
  rather than months.
- **No plugin change.** The memory text a seat was shown is already in its Claude Code
  transcript. Each hook injection is stored with the hook's name, a timestamp and the full text,
  and so are `rig_memory` tool results and the model's replies (checked 2026-11-25). The grader
  script reads them from there. The eval-only switches the owner approved are therefore not
  built, and the v0.6 hold stays whole.
- **Workspace.** Arm M's workspace uses the scratch prefix, so the hard limit holds as written.
  It is kept for the run, then deleted like any scratch workspace; Langfuse keeps the results.

**Feeding the backlog.** A small feeder posts task N+1 to the lead only after task N is closed and
graded, in both arms. The arms run alternately or together, depending on engine capacity (below).

## 3. What we measure

Per task, per arm:

- **Hidden tests:** pass or fail, run at close in a clean container.
- **Turns and tokens per seat**, from the transcripts.
- **Time from claim to close.**
- **Rework:** a review send-back, a reopen, or a follow-on row.
- **Planted rule followed:** yes or no, for tasks that depend on a planted fact.
- **Acted on a replaced decision:** yes or no, for tasks after a reversal.
- **After a restart:** re-reading turns and repeated questions.

Per memory event in arm M, read from the seat's transcript:

- the exact text injected (digest, recall, claim pointer, search result);
- the ledger entries it came from;
- whether the seat used it, judged blind by a grader model against the seat's next turns, as in W4.

**Analysis:**

- Tasks are paired, since the same task runs in both arms:
  - pass and fail are compared with McNemar's test;
  - turns and time are compared with a paired signed-rank test;
  - each result is shown with its confidence interval.
- With 60 pairs, the test can detect a difference of about 15-20 points in pass rate, but not a
  small one. The write-up says so.
- If the pilot run (P4) shows the model's run-to-run variance is large, arm M runs twice and the
  noise is reported.

## 4. The visualization layer (off the shelf)

The owner, 2026-11-25: "accessible on the lan is good. don't build anything custom, use off the
shelf." So there is no custom app and no custom store. The layer is **Langfuse, self-hosted**
(MIT, v4), which already does the three things the evaluation needs:

1. **Overview.** Langfuse experiments:
   - the 60 tasks are one dataset, and each arm is one experiment run over it;
   - the comparison view puts the two runs side by side, with a chart per score and filters by
     score threshold;
   - you start from the aggregates and open the tasks that got worse.
2. **Task view.** Each task in each arm is one Langfuse trace. Claude Code exports its own
   OpenTelemetry traces (beta), with spans for every interaction, model request, tool call and
   hook, straight to Langfuse's OTLP endpoint. Tool and prompt content is included, since
   test-bed data is safe to show. The plugin's hooks appear as spans, so the memory each seat
   was shown sits on the same timeline as what it did next.
3. **Judgement.**
   - **Langfuse's built-in model-graded evaluator** marks each memory event "used, ignored or
     misled". It calls the local model, which is allowed.
   - **Annotation queues** let you or me check a sample by hand.

**What is not off the shelf, kept as small scripts rather than an app.** These pieces have no
existing tool:

- the feeder that posts the next task row;
- the grader: pytest (or the repo's own test runner) in a container, which posts pass or fail
  and the other per-task numbers to Langfuse as scores through its public API;
- the paired statistics, done in a Jupyter notebook over Langfuse's experiments API (Langfuse
  shows the scores but not McNemar's test).

The ledger itself is shown by the existing memory report (`bin/report.ts`, with full text in the
scratch workspace), linked from the Langfuse dataset.

**Infrastructure.**

- **Langfuse:** its own Docker Compose stack (Langfuse, Postgres, ClickHouse, Redis, object
  storage) on this host. It is separate from the Honcho stack, which stays untouched.
- **Access:** reachable on the LAN through Langfuse's own login, with sign-up off, one admin
  account and one account for you. Its keys live in a local env file, never in git.
- **Size:** ClickHouse needs a few GB of memory. This host has run short of memory before (the
  first W4 attempt), so P3 checks the headroom first. If it is too tight, the same layout runs on
  **Arize Phoenix** (one container, also open source, also takes OpenTelemetry), with a simpler
  comparison view.
- **Grading container:** one pinned image per task repo, offline.
- **Pilots:** nothing changes on a pilot. A pilot could export to the same Langfuse later, text
  only where it allows it.

### Checked 2026-11-25 (P3 groundwork)

- **Langfuse 4.82.0 runs** on this host at `http://<this host>:3000`, using about 2.3 GB of
  memory, sign-up off. OTLP ingestion works end to end.
- **What a Claude Code trace carries.** A throwaway `claude -p` with the traces beta on produced
  one Langfuse trace per interaction:
  - an `AGENT` interaction;
  - a `GENERATION` per model request, with tokens and timing;
  - a `TOOL` per tool call.

  With the three content flags, the user prompt and tool inputs (for example the file path)
  arrive as span attributes.
- **What it does not carry.** The model's reply text, tool results, and the text our hooks
  inject. All three are in the seat's transcript, so the grader script attaches them to the
  task's trace. No capture mode is needed.
- **Account fields.** Spans also carry account and organisation ids. They stay on this host's
  Langfuse, which is never published.

## 5. Steps

| Step | What | Who | Check that proves it |
|---|---|---|---|
| P0 | Your decisions (below) | owner | answers recorded |
| P1 | Survey 3-5 candidate repos read-only; pick one; check the model does not already know it (it should fail most hidden tests with no context) | architect | survey table in this doc |
| P2 | Build the task set: briefs, start commits, hidden tests, planted facts, reversals; every task's tests fail before and pass on the real PR | architect + build | task-set check script, 60/60 |
| P3 | Harness: Langfuse stack up on the LAN (done), twin rig specs with OTel export, feeder, grader container posting scores and transcript memory events | build, reviewed by review | unit tests + a 3-task dry run on scratch, visible in Langfuse |
| P4 | Pilot run: 10 tasks, both arms; check every instrument and measure engine hours per task | architect | the Langfuse comparison shows all 10 tasks with traces and scores |
| P5 | Langfuse set-up for you: the score charts, the judge evaluator, an annotation queue, the notebook | architect | you walk the P4 data in Langfuse |
| P6 | Full run: 60 tasks, both arms | operator + architect | 120 task records, 0 missing |
| P7 | Analysis and write-up; you walk the results in Langfuse | architect | a results section here, with intervals |

## 6. Cost and load

- **Engine.**
  - The local model serves 3 requests at once, so two 3-seat rigs cannot both run flat out. The
    arms alternate or share the engine, and the feeder keeps them in step.
  - The Honcho deriver also uses the engine for arm M. Arm 0 records with the deriver off.
  - P4 measures the engine hours per task. Until then my estimate is 60-120 engine hours for P6,
    spread over 1-2 weeks.
  - Engine time is booked with advisor-lead@kernel, as for W4. The run pauses for engine holds
    and other measurements on the model host.
- **Build effort:** P1-P5 is about a week of build and review rows, sized small for the local
  model.
- **Pilots are unaffected.** Nothing here touches a pilot workspace, the Honcho stack or the shared model host.

## 7. Risks

- **The model knows the repo.** P1 checks this; if a candidate's hidden tests pass with no
  context, it is dropped.
- **Run-to-run noise hides the effect.** P4 measures it; if it is large, arm M runs twice.
- **Tasks too hard for the local model:** if both arms fail most tasks, nothing is learned. P4
  checks the pass rate, and P2 can pick an easier stretch of the history.
- **Transcript format changes.** The grader script reads Claude Code transcripts, which carry
  no stability promise. The Claude Code version is pinned for the run, and the script fails
  loudly on a shape it does not know.
- **Grader bias in the "used / ignored / misled" call.** It is graded blind, with a sample I
  check by hand, and shown as a judgement, not a measurement.

## Decisions (P0, owner 2026-11-25)

1. **Go-ahead:** "Build + 10-task pilot". P1-P5 and the 10-task pilot run; the full 60-task run
   is decided after you see the pilot in Langfuse.
2. **Plugin change:** "Yes, eval-only". Not needed after all: arm 0 runs without the plugin,
   and the memory text comes from the transcripts (section 2). The v0.6 hold is untouched.
3. **Engine:** "Book ~10 h" for the pilot, booked with advisor-lead@kernel.
4. **Access:** "accessible on the lan is good. don't build anything custom, use off the shelf."
   Langfuse on the LAN behind its login (section 4).

## Not doing

- Changing any pilot, the Honcho Docker stack, or anything on the model host.
- A custom app or dashboard; anything reachable from the internet.
- Publishing test-bed data. The repo is public, but the transcripts stay local, like the pilots'
  pages.
