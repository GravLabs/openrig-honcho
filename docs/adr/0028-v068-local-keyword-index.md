# ADR-0028: v0.6.8 - a local keyword index beside Honcho's semantic search

Status: accepted (2026-12-24, design.architect). The owner chose "Plan a local index for v0.6" on 2026-11-24 and
said "1 yes" on 2026-12-24 to measuring first and then building. Amended the same day, after the owner asked for
a complete and thorough integration ("yes do all of it"): see "Amendment 1" below, which widens decisions 1, 2
and 5. Shipping to the pilots or GitHub needs the owner's OK again.

## Context

`search` asks Honcho for semantically close conclusions, one pair at a time, at distance 0.45. On the fictional
bench that misses records whose wording differs from the question's meaning space, mostly history and provenance
questions: 42 of 45 questions get every expected record in the top 10. Fusing Honcho's ranks with a keyword
ranking over the same pairs fixed most of them.

The 2026-12-24 measurement (row 596f8e36), on the busiest pilot seat (two search pairs plus the ledger,
102,063 conclusions):

- **First full sync:** 61 s, made of 1,022 list requests (pages of at most 100, about 47 ms each).
- **SQLite FTS5 index** (porter, unicode61): 36.5 MB.
- **Keyword query time:** p50 15 ms, p95 66 ms.
- **Growth:** 2 to 560 conclusions a day.
- **Incremental listing:** `conclusions/list` accepts `filters.created_at.gte`, so a sync can ask for just the
  new conclusions.
- **Bench rerun:**

  | | All expected found | Outdated in top 10 |
  |---|---|---|
  | Honcho alone | 42 of 45 | 15 |
  | Fused, reciprocal rank k=60 | 44 of 45 | 17 |

  The remaining miss shares no word with its answer.

## Decision

1. **A per-seat local index.** It lives at `<stateDir>/<workspace>/kwindex/<peer>.db`, in a 0700 directory,
   with the file at 0600.
   - One FTS5 table holds `id`, `pair`, `created_at` and `content`.
   - A plain table of ids makes inserts idempotent.
   - One cursor per pair records the last `created_at` and the ids already taken at that time.

   The index is a cache: deleting it only means a slower first sync.

   It indexes the pairs `search` reads without `about`: self about self, the mission scope about self, and the
   leader about the ledger peer. Content is stored as Honcho returns it; the plugin redacts before writing, so
   nothing new is exposed.
2. **Sync off the hot path, in bounded steps.** At the end of each Stop run, after the reply is recorded, one
   sync step runs.
   - It reads at most 10 pages, oldest first from each pair's cursor (`created_at.gte`), within a 2 s wall.
   - Under Codex, whose Stop runs in the foreground, it only uses time left in the existing 20 s budget, and
     never more than 2 s.
   - A failed or cut step keeps its cursor, and the next Stop continues from there.
   - The biggest seat finishes its first sync in about 100 Stop runs; a typical seat in 5 to 30.
   - The step adds one count field to the Stop line: `kw_synced`, the rows added.
3. **Fusion in `search`.** When the index holds rows for a pair, `search` also runs a keyword query on that pair
   (an OR of the question's content words, `bm25` order, 20 per pair, `created_at` no later than now).
   - It merges the keyword list with Honcho's list by reciprocal rank (k = 60).
   - The result keeps today's cap, labels, trust classes and ledger marks.
   - A keyword-only hit is shown with its indexed content.
   - With an empty or unreadable index, `search` behaves exactly as today.
   - The search event line gains `kw_hits` (count).
4. **A switch.** `HONCHO_KEYWORD` defaults to `on`. `off` turns off both the sync and the fusion. Legacy bin pins
   set it to off.
5. **Out of scope:** recall, the digest, `ask`, the claim pointer and `about` pairs. Each can follow once the
   index has proven itself in `search`.

## Amendment 1 (2026-12-24): complete integration

The owner asked for every read path where keyword matching helps, a full lifecycle and thorough testing. This
replaces decision 5 and widens decisions 1 and 2.

**A. Read paths**
- **`search`, with and without `about`:** fused as in decision 3.
- **Claim pointer:** it runs `searchSnapshot`, the same retrieval as `search`, so it gets the fusion through
  that shared code. Its 1 s wall stays.
- **Recall:** for another seat's message, the hook also runs the keyword query on the same two pairs it already
  reads (this seat about the sender, and the scope about the sender). It fuses by reciprocal rank before its
  existing filters (novelty, shown-once, the 1,500-character cap). It stays inside its 2.5 s wall; a local
  query takes milliseconds.
- **Still out:** the continuity digest (open work and ledger state, not search results) and `ask` (Honcho's
  server-side reasoning). The digest's "away" part may follow later, if the two-week check shows value.

**B. What is indexed**
- Every pair whose observer is this seat or the current mission scope (`scope.<mission>`), whatever it
  observes, plus the ledger pair.
- That covers `search` with `about`, recall and the pointer.
- Expected size for the busiest seat: 80 to 110 MB.
- The pair list comes from the conclusions themselves: the sync lists by observer and records each row's
  observed id. No pair is guessed.

**C. Lifecycle**
- **Sync points:** a bounded step at Stop (decision 2), plus one at SessionStart after the digest is printed,
  using only time left in that hook's 4 s budget and never delaying the digest.
- **Concurrency:** WAL mode, a 2 s busy timeout, one writer at a time through a lock file in the kwindex
  folder (the plugin's existing `lock.ts`), and readers never wait on a writer. A step that can't get the lock
  skips silently.
- **Deletions:** once a week per seat, a reconcile step compares ids page by page against the server, in
  bounded steps, and deletes rows the server no longer lists.
- **Mission switch:** a new scope observer starts its own cursor. The old scope's rows stay but are no longer
  queried. The weekly step drops scopes unused for 30 days.
- **Codex parity:** the same steps run inside Codex's Stop budget, using only the time that is left. Codex's
  SessionStart gets the same catch-up.
- **`status`:** a `keyword index` line shows rows, pairs, last sync, lag (newest server row against the
  cursor), size and an ok or problem verdict. A missing or corrupt index is a problem only when the switch is
  on.
- **Memory report:** a short per-seat section with the same numbers.
- **Install and uninstall:** the installer creates nothing; the index appears on first use. Uninstall and
  `HONCHO_KEYWORD=off` leave the files; `status` names their path so the operator can delete them.
- **Corruption:** an index SQLite can't open is renamed aside (`.corrupt-<time>`) and rebuilt from empty.
  `status` reports it once.

**D. Testing before the pilots**
- **Unit and chaos:**
  - a corrupt file, a full disk (simulated), two writers at once, a writer killed mid-transaction;
  - an empty index, a mission switch, a deleted conclusion.
- **Integration:** against the live server on scratch workspaces only. Sync, cursor resume, `created_at.gte`
  paging and reconcile.
- **Bench:** a rerun with the real plugin code paths, at least 44 of 45. A `bench` strategy `semantic+keyword`
  is added to `scripts/bench.ts`.
- **End to end:** one real hand-off on a scratch rig (the pointer e2e recipe). Seat A writes, seat B gets a
  keyword-only hit in recall, the claim pointer counts it, and `search` shows it.
- **Review and gate:** dev-review reviews each slice in a pinned worktree, the architect reruns every check
  before committing, and then the full gate.
- **After install:** the two-week Expected check below, plus a hand-read of keyword-only hits a seat acted on.

**E. Build slices** (each one reviewed, then committed by the architect)

| Slice | What it adds |
|---|---|
| K1 | Storage module |
| K2 | Pair discovery and bounded sync step: Stop and SessionStart, lock, cursor resume |
| K3 | Fusion in `search`, which also covers the claim pointer; `HONCHO_KEYWORD`; `kw_*` log fields |
| K4 | Fusion in recall |
| K5 | Weekly reconcile, mission-switch handling, corruption rename and rebuild |
| K6 | `status` line and memory-report section |
| K7 | Codex parity: Stop budget and SessionStart |
| K8 | Bench strategy and the scratch-rig end-to-end run |

Then the gate and release v0.6.8.

**F. Speed fixes in the same release** (owner, 2026-12-24, after the latency review: pilots since 12-10 show
recall p95 1.6 s and the claim pointer p95 1.02 s against its 1 s wall)

- Recall and `search` run their per-pair Honcho queries in parallel, not one after another. They go into K3 and
  K4.
- The local keyword query runs first, so a slow Honcho answer still leaves keyword hits inside the wall.
- Expected: recall p95 under 1 s, and the pointer p95 under 0.8 s (under its wall), checked with the two-week
  table.

## Expected (ADR-0025), checked two weeks after the pilots install it

| Item | Expected |
|---|---|
| Quality | The bench fused run keeps at least 44 of 45 with every expected record in the top 10. |
| Speed | `search` p95 per pilot rises by no more than 100 ms. The Stop `ms` p95 stays within 2.5 s on Claude and within the 20 s budget on Codex, with no Codex Stop cut by the new step. |
| Coverage | Every seat's index finishes its first sync within 3 days of the install. Index size stays under 60 MB for the busiest seat. |
| Use | Share of `search` calls and recall blocks with `kw_hits` above 0, per pilot. Count of claim pointers whose count rose because of keyword hits. These are reported as numbers; no target. |
| Recall | Recall p95 stays within its 2.5 s wall. Recall blocks per message do not rise by more than 20% (keyword hits must not flood recall). |
| Health | `status` shows the index ok on every seat. No index rebuilt more than once. Reconcile runs weekly. |

## Accepted residual

- **Deleted conclusions:** a conclusion deleted in Honcho stays in the index until the index is rebuilt.
  Deleting the file rebuilds it. Ledger marks still come from the live ledger read.
- **Vocabulary gaps:** a question with no words in common with its answer is not helped.

## Rejected

- **A server-side keyword search:** Honcho has none we can call.
- **Listing the pairs inside `search` itself:** that would take 50 to 1,000 requests, far outside its wall.
- **Syncing in the prompt hooks:** they sit on the seat's critical path. Recall only queries the index; it never syncs.
