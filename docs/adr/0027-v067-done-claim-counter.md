# ADR-0027: v0.6.7 - a log-only count of "done" claims made without a command

Status: accepted (2026-12-23, design.architect). Owner GO 2026-12-23 via advisor-lead, after an internal evaluation of two
best-practice tips: "build the log-only counter in openrig-honcho's existing
Stop hook ... log only, never blocks a seat, no extra turn, no prompt text injected. Run it one week on the
pilots, then report the numbers and whether anything more is worth doing."

## Context

Seats sometimes end a turn claiming work is done or passing without evidence. In the V3 case a builder misquoted
its own test log; in a 2026-11-27 case on a pilot rig a turn asserted a reviewer's figures that appeared nowhere. A
Stop hook could block such a turn and force a verification turn. The evaluation found that a cheap check would
have missed both real cases, that blocking costs a local-engine turn per stop, and that it would break the
plugin's promise never to block a seat. Before deciding anything more, we need to know how often it happens.

## Decision

The existing Stop hook adds three fields to its one event line. They appear only when the final message claims
completion, so every other line is unchanged.

- `done_claim: 1`. The final message (`last_assistant_message`, or else the turn's last assistant text) contains a
  whole-word claim (done, fixed, pass/passes/passed/passing, green, complete/completed, verified, succeeded, "works
  now", "0 fail") that isn't closely preceded by a negation.
- `turn_cmds: N`. The number of command tool calls since the turn's prompt: `Bash` or any tool whose name contains
  "execute". It is absent when the turn can't be read: Codex Stop gets no transcript, or the transcript has no
  prompt boundary.
- `unverified_done: 1`. Set when `turn_cmds` is 0.

Nothing is printed and nothing blocks. No text reaches the log, only the counts. The scan reuses the transcript
lines the Stop already reads, so there is no new file read.

## Expected (ADR-0025), checked one week after the pilots install it

| Item | Expected |
|---|---|
| Safety | Stop runs keep exit 0 with no stdout or stderr. The Stop `ms` p95 per pilot stays within 10 ms of the week before. |
| Coverage | `done_claim` appears on Claude and Codex Stop lines. `turn_cmds` appears on Claude lines only. |
| The number | The report gives, per pilot and per seat role, the share of `done_claim` lines with `unverified_done`. It also gives a hand-read sample of up to 20 of them (counts only in the docs) to estimate how many were real unsupported claims and how many were status replies or relayed results. |
| Decision rule | If real unsupported claims are rare (under about 1 in 20 done claims), nothing more is built. Otherwise the report proposes the next step to the owner; a blocking verifier, if ever, is a separate opt-in plugin. |

## Rejected

- A blocking Stop hook, or a model-judged one (`type: "prompt"` / `"agent"`): it costs an engine turn or model call
  per stop, has a false-positive and loop risk, and breaks "never blocks a seat".
- Matching every number in the claim against this turn's tool output: it would flag relayed peer results and
  figures from earlier turns. It can be revisited if the week's data says the simple count is not enough.
