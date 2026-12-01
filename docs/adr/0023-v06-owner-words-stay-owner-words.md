# ADR-0023: v0.6 - owner words stay owner words

Status: accepted (2026-12-01, design.architect), on the owner's request ("yes, build A, B, C and D
as v0.6", after the usage report `~/review-scratch/openrig-honcho/usage-report-20261201.md`).
Lifts the v0.6 hold for this scope only. The lesson score, the promotion gate and the attack tests
stay deferred (no lessons or lore exist on any pilot); trimming unused entries waits for better
use measurement.

## Context

In test-bed run p4e the arm M lead asked the owner a question and got the fixed neutral reply
("apply the rule as written, and use your judgment where it is silent"). It recorded decision
d-07f69b88: "Owner standing instruction ... owner chose apply-over-ignore". The owner said neither.
The entry stayed in force for the rest of the run and drove a rebuild of earlier work into every
new task, about four times arm 0's time on the decision tasks. Three gaps let this happen:

1. A decision that claims the owner's authority is not checked against an owner turn (approvals
   are, since v0.5.5) and keeps only the seat's paraphrase, not what the owner said.
2. An entry scoped to one queue row stays in force after the row closes. Only approvals end with
   their row (v0.5.8, `ends`).
3. Nothing tells a seat that a reply handing judgment back is not a rule.

## Decision

**A. Owner check on decisions.**
- `remember` takes a new optional boolean `by_owner` (decisions only; approvals are always the
  owner's, statuses never).
- `by_owner: true` on an owner turn (the same `ownerTurnCheck` approvals use): the entry is stamped
  ` · owner <8 hex>` and keeps the owner's own words: the prompt that started the turn, redacted,
  whitespace collapsed, at most 300 characters (cut with "…"), stored as a trailing body segment
  ` (owner said: <words>)` after the fact and the reason.
- `by_owner: true` on any other turn: nothing is refused. The entry is written unstamped, as the
  seat's own decision, and the reply says so with the reason ("stored as your own decision, not
  the owner's: <why>").
- The turn record (`turn.ts`) gains `words`: the redacted, collapsed, capped prompt text, written
  by the prompt hook with the existing record. Older records without it still parse; a stamped
  entry from such a record carries no `owner said` segment.
- Labels: `ownerChecked` covers stamped decisions too. An unstamped decision whose fact or reason
  names the owner (the word "owner", any case) is shown with " (owner not checked)", like an
  unstamped approval. That is the d-07f69b88 case.

**B. Row-tied decisions end with their row.**
- `ends_with` is accepted on decisions too (still not on statuses).
- A decision written with a queue-row scope and no `ends_with` gets `ends` = that row at write
  time. Nothing already written changes meaning.
- `usedApproval` becomes `usedEntry` (approval or decision with `ends` on a closed row), used by
  `currentLedger`, `endsToCheck` and `supersededMap` (marker " (used: <row> closed)").

**C. A non-answer is not a rule.** The `remember` tool description and the skill say: record only
what the owner actually decided, in their words when it is theirs (`by_owner`); an answer to a
question raised in a row is scoped to that row unless the owner makes it general; a reply that
hands judgment back ("use your judgment") is not a rule to record.

**D. Backlog: nothing to build (checked against the code on 2026-12-01).**
- F-M (scan has no GitHub/GitLab token rule): already done. `scripts/scan.ts` has the `gittoken`
  HIGH rule, shared with `redact.ts` (ADR-0018).
- N-D (fetchQueueItem has no read cap): already resolved; the function no longer exists.
- F-L (the wake path waits up to 1 s on a hanging daemon): accepted as is. On the skip path the
  claim-pointer row lookup is the only work there is, and it is capped by `POINTER_BUDGET_MS`.
  A shorter cap would drop pointers whenever the daemon is slow, for no gain on a hung one.
- The usage report listed these from the 2026-11-11 notes without checking the code; this is the
  correction.

## Consequences

- A decision's owner claim becomes checkable, and a reader sees the owner's own words beside the
  seat's summary.
- Answers given for one row stop steering later rows once that row is closed.
- Header grammar: unchanged fields; the body gains an optional trailing ` (owner said: …)` segment,
  parsed before the reason. Entries written before v0.6 parse unchanged.
- The v5 test-bed run checks A-C directly: the neutral reply is given again, and an entry carrying
  it as a standing owner rule must not appear (or must be shown as not checked and end with its
  row).

## Review R28 (2026-12-01, at 7b10ad4) and rulings

Report: `~/review-scratch/openrig-honcho/report-v060-7b10ad4.md`.

- **F-A (medium), F-C (low-medium): fixed.** The ` (owner said: ...)` segment is read off only on a
  STAMPED decision; on any other entry it stays part of the fact (so pre-v0.6 entries parse as
  before, and a seat cannot mint a quote). `remember` also rewrites the marker inside the fact and
  the reason, like it does inside the words.
- **F-B (medium): fixed.** The digest's decision label, the `ask` decision list and the reader
  flag use the same rule as `ownerMark`: an unstamped decision naming the owner shows
  "owner not checked".
- **F-F, F-G (low, low-medium): fixed.** `turnWords` turns every character the digest treats as a
  line break (the shared break set, U+0085 included), C0/C1 controls and zero-width characters into
  spaces before collapsing.
- **F-I (info, pre-existing): fixed at write time.** `remember` turns line breaks in the fact and
  the reason into spaces, so a fact cannot open a digest heading.
- **F-E (low): message fixed, behaviour kept.** A stamped decision, like a stamped approval, can be
  retired or replaced only on an owner turn; the refusal names the entry's kind.
- **F-D (low): accepted for v0.6.** The owner words come from the seat's own owner turn within the
  30-minute window approvals already use; the MCP server cannot see the harness session id, so
  tying them to one prompt needs the id plumbed to the server. The words are shown, so a reader
  can see when they do not match the decision.
- **F-H (info): accepted.** The turn record keeps every turn's prompt (redacted, at most 300
  characters) in the seat's local 0600 state file; only a stamped decision sends words to Honcho.
