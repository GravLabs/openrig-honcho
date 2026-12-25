# Decision records

Each file records one design decision: the context, what was decided and why, and what follows from it. Newer records can amend older ones; the amending record says so. Numbering is in the order decided.

| # | Decision | Status |
|---|---|---|
| [0001](0001-plugin-and-env-interface.md) | The plugin, its env interface and its failure behaviour | accepted, 2026-10-27 |
| [0002](0002-sessions-missions-scopes.md) | Sessions, missions, scopes and the state files | accepted, 2026-10-27 |
| [0003](0003-attribution-and-redaction.md) | Sender attribution, automation and redaction | accepted, 2026-10-27 |
| [0004](0004-session-start-injection-and-tools.md) | Session-start injection and the `rig_memory` tools | accepted, 2026-10-27 |
| [0005](0005-effectiveness-scenarios.md) | Scenarios that make the memory effective | accepted, 2026-10-27 |
| [0006](0006-quality-bar.md) | Stable, reliable, observable, secure: the quality bar | accepted, 2026-10-27 |
| [0007](0007-docs-and-publishing.md) | Design doc, README, release sequence and publishing | accepted, 2026-10-28 |
| [0008](0008-in-place-install.md) | Installing into seats that already exist | accepted, 2026-10-29 |
| [0009](0009-recall-on-peer-messages.md) | Recall when work arrives from another seat (v0.2) | accepted, 2026-10-30 |
| [0010](0010-no-double-runs.md) | A seat never runs our hooks twice | accepted, 2026-10-31 |
| [0011](0011-relevant-recall.md) | Recall what is relevant, not what is newest (v0.2.2) | accepted, 2026-11-01 |
| [0012](0012-openrig-structured-sources.md) | Check the sender against OpenRig's own records (v0.2.2) | accepted, 2026-11-01 |
| [0013](0013-measuring-memory.md) | Measure memory by its effect (v0.3, phase 1) | accepted, 2026-11-04 |
| [0014](0014-continuity-digest-and-decision-ledger.md) | A continuity digest and a decision ledger (v0.3, phase 2) | accepted, 2026-11-04 |
| [0015](0015-seat-identity-lessons-citations.md) | Seat identity, lessons and citations | proposed, 2026-11-05 |
| [0016](0016-codex-seats.md) | Codex seats get the same memory | accepted, 2026-11-08 |
| [0017](0017-outcome-log-and-pull-at-the-moment.md) | Outcome log first, then seats pull memory at the moment of need (v0.5) | accepted, 2026-11-10 |
| [0018](0018-v06-order-and-store-test.md) | v0.6 order, and the store test first | accepted, 2026-11-13 |
| [0019](0019-v05-second-half.md) | The second half of v0.5, on Honcho | accepted, 2026-11-13 |
| [0020](0020-memory-report.md) | The memory report | accepted, 2026-11-24 |
| [0021](0021-v0512-seat-coverage-stale-rows-skill.md) | v0.5.12 - every seat covered, stale review as a queue row, a skill that says when | accepted, 2026-11-25 |
| [0022](0022-v0513-model-and-use-measurement.md) | v0.5.13 - record which model consumed memory, and whether what was shown was used | accepted, 2026-11-26 |
| [0023](0023-v06-owner-words-stay-owner-words.md) | v0.6 - owner words stay owner words | accepted, 2026-12-01 |
| [0024](0024-v063-retired-stays-retired.md) | v0.6.3 - retired stays retired where seats act | accepted, 2026-12-07 |
| [0025](0025-stated-expectations-and-invalid-runs.md) | Every run and every slice is judged against what was stated before it ran (INVALID verdict; Expected line per slice) | accepted, 2026-12-11 |
| [0026](0026-v065-warnings-that-are-true-and-arrive.md) | v0.6.5 - warnings that are true, and that arrive (search count, notes on any prompt, one sender-lookup retry) | accepted, 2026-12-21 |
| [0027](0027-v067-done-claim-counter.md) | v0.6.7 - a log-only count of "done" claims made without a command (Stop event fields, one-week check) | accepted, 2026-12-23 |
| [0028](0028-v068-local-keyword-index.md) | v0.6.8 - a local keyword index beside Honcho's semantic search (per-seat FTS5 cache, bounded sync at Stop, reciprocal-rank fusion in search) | accepted, 2026-12-24 |
| [0029](0029-v069-grounded-ask.md) | v0.6.9 - `ask` becomes a grounded evidence brief (in force / ended / facts / messages, no server chat), trigger description, pointer offers ask, 2 s delivery-stamp skew | accepted, 2026-12-24 |
| [0030](0030-v0610-fast-releases-and-no-restart-updates.md) | v0.6.10 - parallel gate, release accepts recorded scratch deletes, rig_memory behind a stdio proxy that swaps in new code without seat restarts | accepted, 2026-12-24 |
| [0031](0031-v07-local-fast-tier.md) | v0.7 - a rig-wide local message index written by the hooks (fast tier for recent memory, works through outages); on by default for all pilots, 14-day window | accepted, 2026-12-25 |
