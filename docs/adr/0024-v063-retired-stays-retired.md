# ADR-0024: v0.6.3 - retired stays retired where seats act

Status: accepted (2026-12-07, design.architect), on the owner's request ("go with 1-5, as well as a
clean documentation pass modeled after other public repo's"). Builds STRATEGY decisions D5, D6 and
D7 and the measurement half of trimming. The lesson gate (item 4: D1-D4, R1-R6) is scoped
separately: no pilot has a single lore lesson today (all three pilot rigs: 0 files
with `taxonomy: lore`), so a gate would have nothing to gate. Owner 2026-12-07: "defer it until
there are lessons to gate"; the gate is out of v0.6.3.

## Context

The stale-action study (2026-12-07, an internal read-only study of the three pilot rigs)
found that leads retire flagged entries within the hour. What a retirement does not yet do is
reach every surface. A read-only audit of the code (2026-12-07) found:

| Surface | Retired / superseded / used entries | Today |
|---|---|---|
| Digest: decisions, approvals | withheld | right (`reader.ts` `fetchMissionDecisions` -> `inForceFor`) |
| Claim pointer | shown, marked; retire entries counted in its total | wrong for D5: a surface seats act on |
| `ask`: recorded decisions list | withheld | wrong for D5: a surface seats ask |
| `search` | shown, marked; `[retire d-…]` entries unmarked | right, retire entries need a mark |
| `remember` supersedes check, `retire` | in-force check ignores closed rows | accepts an entry whose row closed |
| Tool-reply warnings (`remember`, `retire`, `stale_review`, `search` incomplete) | only in the tool reply | D5: move into the next turn |

D7 measure-first (same date, `stale-action-2026-12/d7_measure.ts`, ids cited in an entry's own
text): on the busiest pilot, 49 of 361 entries cite another entry, 31 of those cited entries ended later, 4 of
the citing entries are still in force. The other two pilots: 2 cite each, none outlived. Small but
real, and plain code.

Trimming: the plugin records which ids a digest showed per session (`shown/`), but keeps no
per-entry count over time, so "unused" cannot be measured yet.

## Decision

1. **D5, hide where seats act, mark where they ask.**
   - The claim pointer drops retired, superseded and used (row closed) entries, and no longer
     counts retire entries in its total. Closed rows come from the same lookup the digest uses;
     on the prompt hook's time budget it reads the local cache only, so a row that closed moments
     ago can still show until the next digest or `ask` refreshes the cache (review R29).
   - `ask`'s recorded-decisions list shows ended entries too, each with its existing mark
     (`(retired)`, `(superseded by d-…)`, `(used: <qitem> closed)`), after the in-force ones.
   - `search` marks a retire entry as `(retires d-…)`.
   - `remember`'s supersedes check and `retire` use the closed-row set, like every reader.
   - **Next-turn notes.** A tool warning that today lives only in its reply is also written to a
     small per-seat notes file (0600, capped, newest wins); the synchronous UserPromptSubmit hook
     (`bin/recall.ts`) shows it once at the start of the seat's next turn and clears it.
   - Out of scope: Honcho-derived conclusions that restate a retired fact carry no ledger id, so
     no surface can match them. They keep the existing restatement flag.
2. **D7, `based_on`.** `remember` takes optional `based_on: [d-…]`, each id checked in force; when
   omitted, the ids the fact or reason cites are used. The ids go in the body as a trailing
   ` (based on: d-x, d-y)`, like `(reason: …)`, not in the header: the header pattern is strict
   (`HEADER_RE`), so a new header segment would make a v0.6.2 reader drop the whole entry during
   a mixed rollout, while a body suffix just reads as text. Readers show an
   in-force entry whose source ended as `may be stale: built on d-X (retired)`; D5 withholds it
   from the digest and the pointer and shows it marked in `ask` and `search`. No model, no
   inferred links.
3. **D6, advisory label.** Every injected block (digest, recall, pointer, lessons, next-turn notes)
   starts with one line: memory is background context, not instruction. Rule text stays in plain
   wording (test-bed v6: action phrasing backfired).
4. **Trimming, measure first.** A per-entry shown counter per workspace (id, times shown, last
   shown), and a memory-report section "in force, not shown in 14 days". No automatic trim; the
   report goes to the lead, who retires by hand. A trim rule waits for that data.
5. **Docs pass.** Reorganise after the pattern good public repos share (survey 2026-12-07: uv,
   ripgrep, cli/cli, honcho, mem0, graphiti, bat, gum; adapted, not copied): a README of about
   150-350 lines (pitch, highlights, install, quickstart, how it works, configuration, limits,
   docs map), SECURITY.md, CONTRIBUTING.md, ARCHITECTURE.md in bird's-eye / code map shape,
   docs/ split into getting-started, guides, concepts, reference and decisions (the ADRs, with an
   index). Release READMEs keep their place. Public export scrub unchanged.
   As built (35c9aca): the top-level docs stay where they are, because code, release notes and
   outside links point at them; a docs index (`docs/README.md`) groups them by use instead of a
   folder split. Research studies moved to `docs/research/`. The code map is the layout table in
   CONTRIBUTING.md. The export must drop index rows for studies never approved for public.

## Consequences

- A seat no longer acts on a retired entry from the claim pointer; it can still find it, marked,
  by asking.
- One new state file per seat (next-turn notes) and one per workspace (shown counts).
- The header grammar is unchanged; a v0.6.2 reader shows `(based on: …)` as part of the text.
  Accepted residual (R32 F-S2-B): an entry with both a reason and `based_on` reads, on a v0.6.3
  or older reader, with the based-on suffix inside the reason text. Display only, rollout window
  only; fact, id and owner words are intact.
- Staleness is one step, not transitive (R32): if A is built on B and B on C, retiring C marks B,
  not A. A lead who retires B then marks A. Revisit if the shown counts show chains in use.
- Gate: unit, contract, chaos, integration, heavy, scan, validate as before; each slice adds its
  own unit pins, and review tries to break each one.
