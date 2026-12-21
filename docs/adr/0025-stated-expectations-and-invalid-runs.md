# ADR-0025: Every run and every slice is judged against what was stated before it ran

Status: accepted (2026-12-11, design.architect), on the owner's request ("go for it") after the
SearchEvo read. Process only: no plugin code changes. Amends ADR-0006 (the gate) and ADR-0013 (measuring memory) as stated below.

## Context

Two gaps showed up in the same week.

- **Spoiled runs.** Gate, test-bed and judge runs share the Honcho server, its delete queue and the
  local engine. A run can fail, or pass, for reasons that have nothing to do with the change under test:
  an engine hold, a deriver backlog, a stalled scratch delete, a model id that returns 404 (the stale
  check failed open that way on 2026-12-06). We have handled each case by hand. The rule was never
  written down, so each one needed a judgment call.
- **Unstated targets.** The v0.6.4 usage check (2026-12-10, 2.5 days after install) found most new
  features unused. Without a stated target there was no way to say whether that meant "too early" or
  "not working".

SearchEvo (arXiv 2612.15230, read in full) uses a three-state gate (Accept, Reject, Invalidate) and has
the optimizer write down the expected signal before each run. Both apply to us without its loop.

## Decision

### 1. Three verdicts, not two

Every gate run, review run, test-bed run, benchmark and judge run ends in one of:

- **PASS** or **FAIL**, as today, only when the run was clean.
- **INVALID**: an infrastructure fault touched the run. Faults include an engine hold or engine change
  inside the run window, a model error (4xx/5xx, timeout) on any judged item, a Honcho request failure
  or a deriver or delete-queue stall past the gate's own waits, a capped (partial) ledger read, and a
  grading-boundary crossing (the run spans two engine profiles).

An INVALID run is repaired and re-run. It never counts as a pass or a fail, and it is never mixed into
a comparison. The report names the fault and its time. A reviewer who sees a fault says INVALID
instead of judging around it; architect review rule 4 (no PASS without a quoted run) applies to the
re-run.

### 2. Each slice states its expected signal before it is built

Every slice in a release ADR adds one line, **Expected:** the usage signal that should move, by how
much, and by when, read from sources we already have (hook logs, ledger, outcome log, report). A slice
that changes no observable behaviour says "Expected: none (safety or display only)".

The usage report checks each stated line, with one of:

- **met**;
- **not yet** (the window has not passed);
- **missed**, with a reason from the data. A missed slice is reviewed: kept, changed or removed
  (ADR-0013, O8 "every change earns its place").

Targets are set before the build and never changed after seeing the data; a new target is a new line
with a new date.

### 3. v0.6.4, stated now, checked 2026-12-21 (two weeks after install)

These lines are set after the install but before any usage data beyond the 2.5-day check. They are
treated as stated on 2026-12-11.

| Slice | Expected by 2026-12-21 |
|---|---|
| S1b ask lists ended entries | At least 1 `ask` call on any pilot that returns an ended section. If `ask` stays at 0 calls, the feature is unreachable rather than failed: say so. |
| S1c next-turn tool notes | Every tool warning in the logs is followed by a delivered note on that seat's next turn (target 100%; 0 warnings = not testable). |
| S2 `based_on` | Used on at least 1 in 10 new decisions across pilots; no chain is required. |
| S3 advisory labels | Every injected block starts with a label (100%); no change in injection failures. |
| S4 report "not shown in 14 days" | For each active pilot, the list shrinks or its entries are retired or re-shown; a pilot with no activity is excluded. |

## Consequences

- Test-bed and gate reports gain one status value. Old reports stay as written.
- Each release ADR gets one Expected line per slice; the usage report gets one table.
- Nothing changes for build and review rows except that review may answer INVALID.
- Cost: minutes per release.

## Rejected

- The SearchEvo loop itself (a model rewriting the plugin on a practice set): there is no fixed task set
  or score for team memory, and it conflicts with the project's recursion limits.
- Automatic INVALID detection in code: the faults are already visible in the logs; write the rule
  first and automate it only if it is missed by hand.
