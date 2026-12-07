# Hindsight evaluation, 2026-12

Owner, 2026-12-07: evaluate every popular memory system not yet tested. Same harness, dataset and judge as [the November bake-off](backend-eval-2026-11.md). Run by a design-architect subagent; the November method applies unchanged.


Same harness, data, judge and scoring as the November bake-off (docs/research/backend-eval-2026-11.md).
Scripts: `c7_hindsight.py`, `c7_latency.py`. Results: `results/c7_hindsight.json` (default config),
`results/c7_hindsight_rrf.json` (reranker off), `results/w2_hindsight.json`, `results/c7_latency*.json`.

## Repo confirmed

- https://github.com/hindsightai/hindsight (`vectorize-io/hindsight` redirects there; the company was renamed
  from Vectorize to Hindsight AI). "Hindsight: Agent Memory That Learns", 65,266 stars on 2026-12-06,
  top result for "hindsight" by stars. Licence MIT (server, client). Last release v1.3.1, 2026-12-02.
  Evaluated at tag v1.3.1 (931ace5).
- The vendor cites a paper and benchmark reproductions; paper not read, so no claim from it is used here.

## How it stores and retrieves

- **Store:** Postgres + pgvector (embedded "pg0" Postgres 18 here, no Docker). Memory lives in isolated
  **banks**. `retain` sends each item through the LLM, which extracts facts, entities, dates and links;
  facts are split into **world** facts and **experiences** (first person of the bank's own agent).
  A background **consolidation** pass merges facts into **observations**: deduplicated beliefs that keep
  their source fact ids and a proof count, and are refined rather than overwritten when new evidence comes.
  Optional **mental models / pages**: standing questions whose answers the server rewrites in the
  background and serves as a plain read. `chunks` mode stores text verbatim with no LLM call.
- **Retrieve:** `recall` runs four searches in parallel (vector, BM25, entity/temporal/causal graph, time
  range), fuses them by reciprocal rank, then reranks with a local cross-encoder (`hs-rerank-1`, 114M) and
  trims to a token budget. `reflect` is an agentic answer over mental models, observations and facts (our
  `ask`).
- **Multi-writer:** a bank is shared by whoever writes to it; attribution is caller-supplied tags, metadata
  and a `context` line describing the speaker. Recall can filter by tags.

## Configuration used (documented setup for our data)

One bank for the rig with a retain mission for team memory; default `concise` extraction, observations on;
each record retained with its record time as `timestamp`, `document_id` = dataset id, tags
`seat:`/`session:`/`mission:` as provenance with `observation_scopes: "shared"` (the docs' and their own
coding-agent plugin's setting when tags are provenance). Recall: `query_timestamp` = as_of, budget mid,
4096 tokens, then as_of applied by record time (mentioned_at) as for the other candidates that return
record times, top 10. Models: the local chat model (the same as November),
our embedding model, both behind a local proxy that
held the key (Hindsight only got a dummy key), at most 2 calls at once, thinking off.

## Numbers, side by side with November

W1/W3/W6 (45 questions; one question = 2.2 points, so a few points between the top candidates is noise):

| Candidate | All 45 answered | Outdated as current | Expected records in top 10 | continuity | decision | history | lesson | W3 | Read p50 / p95 |
|---|---|---|---|---|---|---|---|---|---|
| Plain hybrid store | 97.8% | 0 | 95.6% | 100 | 100 | 80 | 100 | 100% | 44 / 47 ms |
| Honcho (plugin reads) | 93.3% | 0 | 93.3% | 100 | 100 | 60 | 100 | 90.9% | 41 / 45 ms |
| Honcho + BM25 fusion (offline test) | - | - | 100% | - | - | 100 | - | 100% (prov.) | - |
| Mem0 2.2 | 97.8% | 1 | - | 100 | 100 | 80 | 100 | 100% | 122 / 177 ms |
| Cognee 1.6 | 88.9% | 1 | - | 81.8 | 81.8 | 100 | 85.7 | 100% | 877 / 1,177 ms |
| HippoRAG 2 | 100% | 0 | 97.8% | 100 | 100 | 100 | 100 | 100% | 588 / 959 ms + 1 model call |
| Graphiti 0.31 | 66.7% | 3 | - | 27.3 | 81.8 | 20 | 85.7 | 100% | 42 / 45 ms |
| **Hindsight 1.3.1, default (CPU reranker)** | **95.6%** | **0** | **95.6%** | 81.8 | 100 | 100 | 100 | **100%** | **4,270 / 4,468 ms** |
| **Hindsight 1.3.1, reranker off (RRF only)** | **91.1%** | **1** | **91.1%** | 81.8 | 100 | 80 | 100 | 90.9% | **65 / 77 ms** |

Reads made no chat calls (one embedding per query). Latency probe (`c7_latency*.json`, 10 questions):
budget low/mid or 1k tokens changes nothing; the ~4.2 s is the CPU cross-encoder scoring ~95 candidates.

W5/W7 (write cost and footprint):

| Candidate | Model calls to store 270 records | Model time | Embedding calls | Stored | Disk | Install | Restart keeps data | Telemetry default |
|---|---|---|---|---|---|---|---|---|
| Plain store | 0 | 0 s | 9 | 270 verbatim | 1.3 MB | stdlib | yes | none |
| Mem0 | 270 | 199 s | 608 | 171 facts | 6 MB | 144 MB | yes | ON |
| Cognee | 229 | 915 s | 1,364 | 227 docs + graph | 140 MB | 1.3 GB | yes | ON |
| HippoRAG 2 | 454 | 380 s | 104 | 270 + triples | 15 MB | 6.9 GB | yes | none found |
| Graphiti | 1,455 | 921 s | 1,324 | 270 + facts | 1.7 MB | 223 MB | yes | ON |
| **Hindsight** | **334** (retain + consolidation) | **620 s** (322 s wall at 2 in flight) | **355** | 164 world + 94 experience facts + 213 observations, 12,601 links | 108 MB database (+ 96 MB Postgres binaries, 251 MB reranker/HF cache) | 2.5 GB venv with CPU-only torch (`hindsight-api-slim[local-ml,embedded-db]`) | yes (270/270 documents, all counts identical after restart) | none (see below) |

Server RSS 1.4-1.6 GB (API + text2date worker + embedded Postgres ~37 MB). One process, no Docker.

W2 (the busier pilot's ledger, 197 entries, counts only): a `chunks`-mode bank, listed back by tag:
197/197 listed, 197 text-identical by hash, 0 chat calls. Exact.

Caveats: one judge on the local model, 45 questions. Note 94 records became "experience" facts although no
record is the bank's own first person: the world/experience split assumes one agent per bank.

## Run notes

The first full run's write phase and its 45 recalls completed (22:42) but the process then sat in the W2
wait loop: my harness waited for `pending_consolidation == 0` on the ledger bank, which has observations
off, and Hindsight's stats still count every memory there as pending consolidation (a quirk; harness fixed).
It was stopped; the answers had been held only in memory, so the 45 recalls were rerun query-only against
the same retained bank after a server restart (which also proved persistence) and scored. W2 was checked
by listing the already-stored ledger bank. All Hindsight processes (API, text2date worker, pg0 Postgres)
were stopped afterwards; data stays under `work/hindsight/` (fictional and ledger scratch only).

## Telemetry

- No analytics in the Python server or client: no PostHog/Sentry/Segment/Scarf or similar found in
  `hindsight-api-slim`, `hindsight-client`, `hindsight-embed`. OpenTelemetry tracing is opt-in (off unless
  an OTLP endpoint is set); `/metrics` is a local Prometheus endpoint.
- Outbound traffic seen: `3.166.152.65:443` (CLOSE-WAIT) is `server-3-166-152-65.mia50.r.cloudfront.net`,
  one of the addresses `huggingface.co` resolves to. On every start the server asks the Hugging Face Hub to
  resolve the reranker model (`hindsight-ai/hs-rerank-1`; "Fetching 10 files" and the HF unauthenticated
  warning in the server log at each start). Model fetches, not analytics; HF_HUB_DISABLE_TELEMETRY=1 was
  set. `HF_HUB_OFFLINE=1` after the first download would stop it.
- Off by default, reachable only by configuration: hosted decision models / inference at
  `inference.hindsight.ai` (provider `hindsight`), a Vectorize file-parsing API (parser `iris`), the
  Hindsight Cloud API. The LLM-wrapper package defaults to Hindsight Cloud unless given a server URL. The
  optional control-plane UI is Next.js and its images do not set `NEXT_TELEMETRY_DISABLED` (not used here).

## Multi-writer / multi-agent fit

- Many seats, one memory: yes, one bank per rig, concurrent writers fine.
- Sender attribution: only what we put in tags/metadata/context. There is no peer model (Honcho's
  observer/observed pairs, per-seat representation). A per-seat profile would be a tag-scoped observation
  set or a mental model per seat that we define and keep current.
- Authority: observations are LLM-merged beliefs; like Honcho's derived facts they can absorb quoted text,
  so the ledger and in-force rules would stay in our code exactly as today (chunks mode holds them exactly).

## What we could borrow (described, not copied)

1. **Fusion as the default read:** vector + BM25 + entity/time links fused by rank. Confirms the November
   keyword-fusion result; the incremental local keyword index stays the open item.
2. **Beliefs that keep their evidence:** each consolidated item lists its source records and a support
   count, is refined rather than replaced, keeps its history, and is deleted and rebuilt when a source is
   removed. A good shape for proposed lessons and for the stale check's "what does this rest on".
3. **Standing questions answered ahead of time:** a defined question ("where did seat X leave off",
   "what is X like") answered in the background and served as a plain read, no model call at read time.
   Fits the digest's 4 s budget and would replace the peer cards that produced nothing in W4.
4. **Provenance is not a consolidation boundary:** tag for filtering, but merge derived knowledge per rig
   (their default per-tag-set scoping silently splits beliefs per session).
5. **A small local judgment model** for yes/no steps (is this new, does this matter) to keep load off the
   shared engine. Idea only; not tested.

## Verdict: borrow ideas, do not adopt

- **Not better where it counts, at a higher cost.** In its documented setup it answers 95.6% with no
  outdated fact shown, inside noise of the plain hybrid store (97.8%) and below Honcho with BM25 fusion,
  but each read takes ~4.3 s on CPU (the recall hook has 1 s), and with the reranker off it drops to 91.1%,
  no better than Honcho today. Writing costs 334 model calls for 270 records on the shared engine.
- **No gain on the multi-seat part.** Attribution, per-seat views and authority would all be our code on
  top of tags, so a switch rewrites storage for nothing Honcho or a plain store lacks. It is the
  cleanest operationally (MIT, no telemetry, one process with embedded Postgres), and its evidence-backed
  observations and pre-answered standing questions are worth adapting.
