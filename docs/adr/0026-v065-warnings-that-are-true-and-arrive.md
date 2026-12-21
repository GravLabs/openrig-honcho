# ADR-0026: v0.6.5 - warnings that are true, and that arrive

Status: accepted (2026-12-21, design.architect), on the owner's request ("yes, build v0.6.5 and ask the
leads to review"). Fixes what the v0.6.4 usage check (ADR-0025) found. The check covered five pilots,
2026-12-07 to 2026-12-21.

## Context

- **False warning.** Every `search` on a rig with a leader says "search incomplete: 4 of 5 calls
  returned". `searchSnapshot` counts the ledger-marks job in `total` but never as finished. No result is
  lost, but 33 of 46 tool warnings in the window were this one. The false count also hides a real case:
  when the marks read fails, retired entries come back unmarked and nothing says so.
  `fetchLedgerPair` answers a failed first page as an empty ledger, so the caller cannot tell.
- **Late warning.** The next-turn notes (ADR-0024) reached the next prompt 15 times out of 45. The recall
  hook takes the notes, then exits without printing when the prompt is from the owner, another rig or
  automation, or has nothing to search.
- **Unverified senders.** 57 of 127 (45%) of checked peer messages to Codex seats are logged
  `unverified`. OpenRig's delivery stamp lands at about the end of our hook (median +0.03 s), against
  0.36 s before it for verified ones. This looks like a race; it is correlation, not proof.

## Decision

1. **A: the search count counts content calls only.** `total` and `unfinished` cover the conclusion
   pairs and the message search. The marks read gets its own state. If it failed, hit the wall or was
   capped, the reply adds one separate line: ended entries may be shown without their mark.
   `fetchLedgerPair` gains an optional `failed` field for a failed first page; no other caller changes
   behaviour. Both lines are next-turn notes.
   **A2 (added after review R35, F-R35-1).** The claim pointer uses the same snapshot and stays silent when
   the marks read fails, so a retired decision can reach a seat as live, on a surface seats act on. When
   the marks state is not ok and the pointer lists at least one decision or approval, the block carries one
   short line saying ended entries may be included. The entries are not dropped: most are still in force.
   The line is added on top of the block's 400-character cap, so it never pushes out a title.
2. **B: pending notes print on any prompt.** Every exit of `bin/recall.ts` after `takeNotes` goes through
   one path that prints pending notes. With no notes pending, stdout and the log line stay
   byte-identical. Unchanged: duplicate runs, recall switched off, plugin off, unparseable input.
   The event line of a run that printed notes carries `notes: <count>`, and the tool's own event line
   carries `noted: 1` when it saved one, so the next check reads both from the log.
3. **C: one retry of the sender lookup.** In the async writer hook only, a lookup that answered but found
   no match waits 1 s and asks once more. The event line carries `verify_retry: "hit"` or `"miss"`.
   A failed lookup (`unchecked`) is not retried. Verification stays in shadow mode: the recorded sender
   does not change. The synchronous recall hook gets no wait.

## Expected (ADR-0025), checked two weeks after the pilots install it

| Slice | Expected |
|---|---|
| A | No "search incomplete" line on a search whose calls all returned. Any that appear match a logged failure or timeout. |
| A2 | None (safety only). |
| B | At least 95% of lines with `noted: 1` are followed by a `notes` line on that seat's next prompt run (prompts listed as unchanged in B excluded). |
| C | `unverified` falls from 45% to 10% or less of checked peer messages on Codex seats. If retries mostly log `miss`, the race explanation is wrong and the retry is removed. |

## Not in this release

- No automatic trimming of entries nobody is shown. The leads of three pilot rigs
  review their lists once, by hand (owner, 2026-12-21).
- `ask` was never called in the window. It stays as is; seats use `search`.

## Accepted residual

- Tools other than `search` still save a warning by matching reply text, so an `ask` answer that quotes a
  warning can be saved as one (R35, N-R35-1). `ask` had no calls in the window.

- If a hook's stdout is broken, its pending notes are lost, not kept: the runtime reports the write error
  only after the notes are cleared (slice B probes). The seat sees nothing from that hook either way, and
  a synchronous write would change the output path three hooks share.

## Rejected

- Counting the marks read as a finished call: the count would be right, but a failed marks read would
  still look like a missing search result.
- Polling the outbox until it matches: more daemon load for a value that is only logged.
