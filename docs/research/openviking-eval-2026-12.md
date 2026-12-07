# OpenViking evaluation, 2026-12

Owner, 2026-12-07: evaluate every popular memory system not yet tested. Same harness, dataset and judge as [the November bake-off](backend-eval-2026-11.md). Run by a design-architect subagent; the November method applies unchanged.

Scripts: `c8_openviking.py`. Results: `results/c8_openviking.json` (their plugin's recall),
`results/c8_openviking_find.json` (plain top 10), `results/w2_openviking.json`.

## Verdict

No as a backend; borrow three ideas. It answered 60% of the 45 questions, against 93-98% for Honcho,
the plain store, Mem0, HippoRAG 2 and Hindsight.

## Repo confirmed

- https://github.com/volcengine/OpenViking, 43,279 stars, top result for "openviking" by stars.
  Licence AGPL-3.0 (as Honcho), their Claude Code plugin included. Tested at server release v0.5.7
  (2026-12-01).

## How it stores and retrieves

- **Store:** every item is a Markdown file in a virtual filesystem; the model writes a short summary of
  each file and folder in the background. Storage, vector index and a SQLite task queue run in one server
  process, no Docker.
- **Memory:** turns go into a session. A commit hands the session to the model, which fills fixed
  categories (profile, entities, events, preferences) by adding, editing or deleting memory files. Each
  commit leaves an audit file of what changed.
- **Retrieve:** vector search only. A separate keyword mode exists but is not fused with it; the
  reranker is off by default.
- **Sharing:** memory belongs to one user, so a rig would be one user. There is no notion of who sent a
  message.

## Numbers

Same 270 records, 45 questions and judge as before.

| Candidate | Answered | Outdated shown as current | Peer + provenance questions | Read p50 / p95 |
|---|---|---|---|---|
| Plain hybrid store | 97.8% | 0 | 100% | 44 / 47 ms |
| Honcho (plugin reads) | 93.3% | 0 | 90.9% | 41 / 45 ms |
| Hindsight, default | 95.6% | 0 | 100% | 4,270 / 4,468 ms |
| OpenViking, their plugin's recall | 60.0% | 3 | 45.5% | 43 / 52 ms |
| OpenViking, plain top 10 | 64.4% | 2 | 54.5% | 23 / 30 ms |

- **Why it scores low:** losses happen at write time. Only 110 of the 270 records survive in the store
  (40 of the 150 seat notes); 20 of the 45 facts the questions need are kept word for word. Of the 18
  failed questions, 16 need a fact that is not stored at all. Its extractor keeps what matters about one
  user and drops a team's routine notes.
- **Write cost:** 48 model calls, 123 s of model time for 270 records, the cheapest of the candidates that
  use a model at write time, for the same reason it scores low.
- **Footprint:** about 0.95 GB installed, mostly cloud SDK packages; 10 MB of data; 525-572 MB memory
  running; data survived a restart with identical counts.
- **Real ledger (197 entries, counts only):** stored as plain files with no model calls, all 197 listed
  back identical by hash.
- **Caveat:** the vendor tunes its prompts for its own hosted models; a stronger extraction model than our
  local one might keep more.

## Telemetry

None found: connections sampled every 15 s during the run showed none leaving the machine, and the
package contains no analytics library; tracing and metrics export are off unless configured. If we ever
used their tooling: their Claude Code plugin installs from the vendor's site and adds a self-updating
plugin source; the bundled `litellm` fetches a price list from GitHub when loaded (switched off for the
run; not checked whether the server loads it).

## Fit for a shared team memory

Poor. A rig is either one user with the sender only in message text, or separate users who share
nothing. Authority over decisions and approvals would stay in our code either way.

## Worth borrowing (our own design, no code taken)

1. An audit record per memory update: added, changed (before and after), deleted, and proposed changes
   refused with the reason. Fits the lesson gate and the stale check.
2. Event memories that keep the original messages word for word under a one-line summary.
3. A recall block with a fixed number of slots per kind of memory, short summaries first, detail only
   if space remains, no repeats across turns. Relevant to ADR-0024 decision 4 (trimming).

## Deciding reasons

It loses most of a team's records at write time, so no read setting can bring them back; and it has no
model of who sent what, which gives less than Honcho's one identity per seat.
