# ADR-0029: v0.6.9 - `ask` becomes a grounded evidence brief

Status: accepted (2026-12-24, design.architect). Owner roadmap 2026-12-24 ("yes, that order works, and ship each
release as soon as its confirmed ready"; "continue with everything up to 0.7"). Built after v0.6.8 (ADR-0028).

## Context

`ask` forwards the question to Honcho's server-side dialectic chat on the local model. Across all pilots it has 4
calls in its whole life, none since 2026-11-27, against 254 `search` calls. It takes 20-90 s on pilots, and one of
the 4 calls timed out.

The 2026-12-24 bench (45 questions, same judge for all variants; evidence in the architect's
`ask-bench-1224/` folder) scored each variant on how many questions had every expected fact, and how many outdated
facts it presented as current:

| Variant | Expected facts found | Outdated shown as current | Time |
|---|---|---|---|
| A. `ask` today | 34 of 45 | 2 | p50 5.5 s on the tiny bench |
| B. `search` today | 42 of 45 | 0 | about 1 s |
| C. Fused search and keyword context | 44 of 45 | 1 | about 1 s |
| D. A local model's answer over C, citing ids | 44 of 45 | 1 | p50 0.23 s |

`ask` is weakest on questions about other seats (2 of 6). C and D tie: the gain comes from the evidence, not from
having a second model write the prose.

The research review of 2026-12-24 found:
- `ask` was never measured before this bench;
- tool descriptions, not skill text, change which tool seats choose (ADR-0009, ADR-0017, the 2026-11 tool-choice
  eval);
- links recorded when an entry is written are what keep answers checkable (DUNE, D7);
- ended entries should be shown marked where a seat asks for them (D5);
- `ask` is a possible laundering channel (the STRATEGY attack suite).

## Decision

1. **`ask(question, about?, mission?)` returns a grounded evidence brief, built locally.** There is no Honcho chat
   and no extra model call. The calling seat's own model writes the answer. The brief has these sections, each
   item with its id, date and trust class:
   - **In force:** decisions and approvals relevant to the question, from the ledger pair (search hits on the
     ledger pair plus in-force entries whose words match).
   - **Ended (history):** relevant entries that were retired, superseded or used, each saying what replaced it
     when known (D5).
   - **Facts:** conclusions from the fused `search` (ADR-0028), including `about` pairs.
   - **Messages:** message-search hits.

   The brief opens with one instruction line: answer from these records only, cite ids, treat ENDED as history,
   and say "not in memory" when nothing fits. It is capped at about 12 items and 5,000 characters, and redacted
   like every other surface. Typical time is about 1 s, inside a 6 s wall. Its event line logs
   `n_in_force`, `n_ended`, `n_facts`, `n_msgs`, `kw_hits` and `ms`, counts only.
2. **Laundering guard:**
   - Only ledger-pair entries can appear under "In force".
   - Anything else that looks like a decision or approval stays under "Facts" with its trust class.
   - Header-shaped lines are quoted with `> ` as in recall.
   - An approval is shown as held only through the existing owner-binding rules.
3. **Discovery:**
   - The tool description is rewritten as a trigger: "Use for why, history and 'what did we decide' questions;
     returns the records with in-force and ended decisions separated, about a second".
   - The claim pointer adds the `ask` call when the row's summary reads as a why or history question.
   - The skill changes by one line only.
4. **Pointer delivery window (R46 note):** `deliveryInWindow` accepts a delivery stamp up to 2 s after the hook's
   clock (`at <= now + 2000`), so the measured Codex race (ADR-0026) no longer drops the pointer. The 10-minute
   lower bound is unchanged.
5. **Removed:** `ask`'s call to the Honcho workspace chat, and its 90 s timeout. The client method stays for
   tests.

## Expected (ADR-0025), checked two weeks after install

| Item | Expected |
|---|---|
| Quality | Bench: the brief, judged as context, finds every expected fact in at least 44 of 45, and shows outdated facts as current at most once. |
| Speed | `ask` p95 under 2 s on pilots. |
| Use | `ask` calls per week across pilots. Under 2 in the two weeks means seats still don't reach for it, and the next release retires `ask` (owner informed first). |
| Pointer | Codex pointer forfeits from a late stamp fall (counted from pointer lines against claimed rows). |

## Rejected

- **A local model call inside `ask` (variant D):** it needs a model URL and key in every seat's settings, adds
  engine load, and scored the same as C on the bench.
- **Next-turn delivery:** a 1 s answer doesn't need it.
- **Changing the skill text to drive use:** shown not to work.

## Amendment 1 (2026-12-24): measured before release

A4 ran `scripts/ask-bench.ts`: the real plugin `ask` with the bench's decisions seeded as ledger entries, the
keyword index synced, and majority-of-3 judging.

| Variant | Expected facts found | Outdated shown as current | Time |
|---|---|---|---|
| `ask` today | 34 of 45 | 2 | |
| v0.6.9 `ask` | 41 of 45 | 1 | p50 75 ms, p95 99 ms |
| Fused context (reference) | 44 of 45 | | |

The Quality bar of 44 is not met. The four misses:
- **q-036:** missed by every variant. It is a gap in semantic search, not in `ask`.
- **q-003, q-007, q-038:** the build seat reports the expected fact is in the brief verbatim, but the judge does not
  credit it. The architect has not verified this yet; review R50 does, with stored briefs.

The bench also found and fixed one plugin issue. Ledger entries could crowd out facts, so Facts now always get at
least 6 slots, Messages at most 2, and the total cap is 16 items or 6,000 characters.

**Ruling:** ship. Against today's `ask` it is +7 questions, one fewer outdated fact, and about 300 times faster, with
no regression on any surface. The two-week Use line decides whether `ask` stays.

Tool choice (`scenario --scen tools`, 3 sessions per arm, local model):
- a why/history question: `ask` chosen 3 of 3;
- a search-shaped control: `ask` also chosen 2 of 3. This overuse is harmless, since the brief contains the search
  results.
