# ADR-0031: v0.7 - a local fast tier for recent rig memory

Status: **accepted** (2026-12-25, owner: "yes, build v0.7, on by default for all pilots"). Proposed 2026-12-24, amended with P3 results 2026-12-25. Owner roadmap 2026-12-24, item 4: "design and a measured
prototype first", with the numbers going to the owner BEFORE any build. This record is the design. Its
Prototype section lists what to measure. Nothing here is built until the owner decides on those numbers.

## Context

- **Memory becomes searchable late.**
  - A message reaches Honcho within a second of the hook that sends it.
  - It turns into searchable facts only after Honcho's deriver has processed it. That takes minutes normally, and
    hours after an engine outage (59 jobs queued on 2026-12-23).
  - Until then, `search`, recall and the claim pointer cannot see it. Honcho's own message search needs
    embeddings, so it waits on the same engine.
- **Outages blank out fresh memory.**
  - When the engine or the server is down, new messages wait in the spool.
  - Nothing from that period is searchable until the backlog drains.
- **The keyword index (ADR-0028) only follows Honcho.**
  - It holds conclusions per seat, synced from Honcho after the deriver has run.
  - It inherits the deriver's lag and covers no raw messages.
- **Every seat of a rig shares one machine and one state directory.** The hooks already hold each message in
  full, after redaction, at the moment they send it.

## Decision (proposed)

1. **One rig-wide message index.** A SQLite FTS5 file at `<stateDir>/<ws>/fast/messages.db` (0700/0600).
   - One row per message: id (the hook's own id), seat, session, mission, role (prompt or reply), created_at,
     and the redacted text.
   - Rows are written by the hooks that already send messages: the user-prompt and Stop hooks, Claude and Codex.
   - It is the same text, after the same redaction, that goes to Honcho.
2. **The write is part of the hook, bounded.**
   - One INSERT with WAL, `synchronous=NORMAL` (P1: the default FULL syncs each commit and costs 17 ms p50 on
     the pilots' disk), and a short busy timeout (50 ms).
   - NORMAL can lose the last commits on a power cut, never corrupt the file. Honcho stays the record.
   - On timeout or error, the hook logs `fast_skip` and carries on. Honcho stays the record, so a missed row
     costs freshness, never correctness.
   - No new process and no network.
3. **Reads add a third ranked list.** `search`, recall, the claim pointer and the `ask` brief query the fast tier
   beside Honcho and the keyword index, and fuse by RRF as in ADR-0028.
   - **Visibility:** each seat sees only what Honcho search would already show it. All seats share the
     workspace's message search today, so the fast tier adds no new visibility.
   - **Leader ledger:** "In force" stays ledger-only (ADR-0029). The fast tier never supplies a decision in
     force.
   - **Labels:** fast-tier hits are labelled as messages, never as facts.
4. **Recent only.**
   - The fast tier keeps the last 14 days. A daily prune runs from the Stop hook's detached runner (the K2
     pattern).
   - Honcho stays the long-term tier.
   - Duplicates are dropped by id when Honcho returns the same message.
5. **Works through outages.** When Honcho is unreachable, search and recall serve from the fast tier and the
   keyword index, and say "server unreachable: local results only".
6. **Switch and status.**
   - `HONCHO_FAST_TIER` (on by default once shipped).
   - `status` shows: rows, size, newest row age, and the skip count in the last 24 h.

## What the prototype must measure (go/no-go numbers for the owner)

| Question | How | Go if |
|---|---|---|
| Write cost in the hook | Bench: 6 concurrent writers at pilot message rates and at 10x, on the real disk | p95 added ≤ 10 ms, p99 ≤ 50 ms, no lost rows below the busy timeout |
| Size | Replay 14 days of each pilot's real messages (read-only from Honcho) into a local prototype file, then delete it | busiest rig ≤ 200 MB |
| Query speed | `query` p95 over the replayed files, with real bench-style queries | p95 ≤ 50 ms |
| Freshness | On a scratch workspace: time until a new message is findable by `search` today vs the fast tier | today's figure measured; fast tier ≤ 1 s |
| Quality | A "recent" bench: 20 questions whose answer is in a message from the last hour (scratch workspace), plus the 45-question bench for regressions | recent ≥ 18/20 (today's figure measured); 45-bench no worse than 44/45, outdated no worse |
| Outage | Scratch: stop reaching the server (bad URL), then ask recent questions | answers from the fast tier, clearly labelled |

Hard limits for the prototype:
- writes only to `honcho-bridge-scratch*` workspaces;
- pilot messages are only read, into a local file that is deleted after measuring, and reported as counts;
- no stack change.

## Rejected

- **Writing raw messages into the per-seat keyword index:** each seat would need every other seat's messages,
  which is N copies of the same rows. One rig file is smaller and has one writer path.
- **A local embedding model for the fast tier:** it would need the engine the outage case is about. Keywords
  plus Honcho's semantic tier cover both cases.
- **A daemon that owns the index:** a new long-running process with its own failure modes. Hooks plus
  SQLite WAL need none.
- **More deriver workers:** a Honcho stack change, which is off-limits here. Owner and operator only.

## Owner decisions

- **Default:** on for all pilots (`HONCHO_FAST_TIER` defaults to on).
- **Retention:** 14 days everywhere. The owner left this open; the architect's recommendation stands.

## Prototype results

**P1, write cost (2026-12-24, an internal prototype script):**

| Disk, mode | p50 | p95 | p99 at pilot rate / 10x | busy | lost |
|---|---|---|---|---|---|
| tmpfs, WAL default | 0.8 ms | 1.0 ms | 1.1 / 1.1 ms | 0 | 0 |
| pilots' NVMe disk, WAL default (FULL) | 17 ms | 24 ms | 31 / 25 ms | 0 | 0 |
| pilots' NVMe disk, WAL + `synchronous=NORMAL` | 0.8 ms | 1.0 ms | 1.2 / 17 ms | 0 | 0 |

**Setup:** 6 spawned writer processes, with an FTS reader running every 2 s (reader p95 0.2 ms).

**Result:** the go criterion (p95 ≤ 10 ms, p99 ≤ 50 ms, no loss) is met only with `synchronous=NORMAL`, which
this record now specifies.


**P2, size and query speed (2026-12-24, read-only replay of each pilot's last 14 days into a temporary file,
deleted after; counts only):**

| Pilot | Messages, 14 days | Index size | Query p50 / p95 |
|---|---|---|---|
| Pilot A (busiest) | 2,656 | 4.7 MB | 0.27 / 0.67 ms |
| Pilot B | 453 | 1.1 MB | 0.10 / 0.19 ms |
| Pilot C | 342 | 0.7 MB | 0.10 / 0.22 ms |
| Pilot D | 335 | 0.5 MB | 0.13 / 0.26 ms |
| Pilot E | 315 | 0.5 MB | 0.10 / 0.22 ms |
| Pilot F | 142 | 0.2 MB | 0.12 / 0.16 ms |

**Result:** far inside both criteria (busiest rig ≤ 200 MB; query p95 ≤ 50 ms). Size is not a reason to shorten
the 14-day window.

**Query sample caveat:** the query samples are 2-word OR queries drawn from the messages themselves (8 to 136 per
pilot). The real bench queries come in P3.

**P3 and P3b, freshness, recent questions, outage, regression (2026-12-25, scratch workspaces,
an internal prototype script):**

| Measure | Today's search | Fast tier | Fused |
|---|---|---|---|
| A new message findable by its exact text (p50 / p95) | 0.8 / 1.1 s | 0.75 / 1.1 s (measured from before the send) | - |
| 20 natural questions on fresh messages, at 1, 5, 15 and 30 min | 0/20 at every timing | 20/20 | 20/20 |
| Same 20 with the server unreachable | 0/20 | 20/20, 0.2 ms | - |
| 45-question bench, same seed | 42/45, outdated 15 | - | 42/45, outdated 15 (identical misses) |

**P3c, the same question on live pilots (read-only, 2026-12-25 ~01:59Z):**
- **Sample:** 20 messages 27-109 minutes old on two pilots (a third had none in the last two
  hours), each searched with 3 keywords taken from it.
- **Today's real `search` tool:** found 13 of 20.
- **Fast tier over the pilot's last 14 days:** had it in the top 10 for 20 of 20.
- **Bias:** keyword queries favour the fast tier, so this gap is an upper bound.
- **My calls:** the search calls appear in those pilots' logs at about 01:59Z; exclude them from usage counts.

**Correction to the Context section:**
- **Exact text:** Honcho's message search finds a new raw message by its exact text within about a second. "Minutes
  to hours before it is searchable" is true of derived facts, not of raw messages.
- **Measured gap:**
  - recent messages missed by today's search for ordinary queries: 7 of 20 on live pilots, 20 of 20 on fresh
    scratch workspaces;
  - nothing at all during an outage. The engine goes down for every planned hold, and Honcho's semantic search
    needs it for the query embedding.
- **No harm:** fusing the fast tier in changed nothing on the 45-question bench.

