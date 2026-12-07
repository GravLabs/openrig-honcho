# agentmemory evaluation, 2026-12

Owner, 2026-12-07: evaluate every popular memory system not yet tested. Same harness, dataset and judge as [the November bake-off](backend-eval-2026-11.md). Run by a design-architect subagent; the November method applies unchanged.

Scripts: `c9_agentmemory.py`, `c9_supersede_check.py`. Results: `results/c9_agentmemory.json`
(`memory_recall`), `results/c9_agentmemory_smart.json` (smart search + expand),
`results/w2_agentmemory.json`, `results/c9_supersede_check.json`.

## Verdict

No. It scores the same as Honcho on our questions (93.3%), slightly below the plain hybrid store
(97.8%), and offers nothing worth moving for. Three ideas are worth adapting.

## Repo confirmed

- https://github.com/rohitg00/agentmemory, 30,796 stars, Apache-2.0, top result for "agentmemory" by
  stars. Tested release v0.9.35 (2026-12-06) from npm, source read at that tag. TypeScript on a separate
  Rust runtime (iii v0.25.1) that it downloads itself.

## How it stores and retrieves

- Set up the way its Claude Code integration works: messages captured as prompt events in their
  session, with that session's seat as the agent; observer notes saved as notes, with the observing seat
  as the agent; each session ended after its last record.
- By default it keeps records as given and searches them with keyword plus vector ranking: close to our
  plain hybrid store. Reads make no model call (one embedding per query).
- Session summaries and consolidated facts are produced by the model but are not in the search index;
  consolidation produced nothing in this run.
- **Automatic versioning:** a new note sharing more than 70% of its words with an older one replaces
  it, with no model involved. In this run it hid 33 of the 150 notes: distinct dated status notes from
  one seat that differed by 2-5 words. No question used them, so the score is unaffected, but the rule
  hides distinct records.

## Numbers

Same 270 records, 45 questions and judge as before.

| Read path | Answered | Outdated shown as current | Expected records in top 10 | Peer + provenance | Read p50 / p95 |
|---|---|---|---|---|---|
| `memory_recall` | 93.3% | 0 | 91.1% | 100% | 48 / 54 ms |
| `memory_smart_search` + expand | 93.3% | 0 | 91.1% | 100% | 77 / 83 ms (two calls) |

For comparison: plain hybrid store 97.8%, Honcho 93.3%, Hindsight 95.6%, OpenViking 60.0%
([OpenViking](openviking-eval-2026-12.md), [Hindsight](hindsight-eval-2026-12.md)).

- **Misses:** two were retrieval misses; in the third the right record was in the top 10 but the judge
  did not credit it.
- **Write cost:** 8 chat calls (one summary per session), about 12 s of model time, 270 embedding calls.
- **Footprint:** 3.5 MB store; five processes (engine, two downloaded workers, its own Node); about 2 GB
  on disk with caches. Install and first start must go online. Counts identical after a restart.
- **Real ledger (197 entries, counts only):** all 197 came back text-identical, no model calls.
- The peer + provenance score is 100% only because the record text names the seats: each row carries a
  single agent tag, with no sender/receiver or observer/observed pair. Weaker than Honcho's peers.

## Telemetry

- agentmemory itself: no analytics library; no outbound connection while running (sampled every 15 s
  through the run, and every 0.2 s through a restart plus 150 s).
- The iii engine binary carries a telemetry client that is on by default (a heartbeat 120 s after start,
  then every 6 h, with device and machine ids). agentmemory switches it off with an environment flag,
  and the engine log confirmed it off. Running iii alone, or a future agentmemory without that flag,
  would send it.
- Install and first start contact the npm registry, GitHub, the vendor's worker registry (again
  whenever the data folder is empty) and nodejs.org.

## Worth borrowing (our own design, no code taken)

1. When a seat saves a note that nearly repeats an earlier one, suggest linking it as a new version,
   rather than replacing silently.
2. Two-step recall: a compact hit list first, full text only for the hits the agent asks for.
3. Cap how many hits one session contributes before filling the rest of the top 10.

## Deciding reasons

Retrieval is our plain hybrid store's with a heavier runtime; who-said-what is weaker than Honcho's; its
silent near-duplicate replacement hides distinct team records; its model work does not reach recall.
