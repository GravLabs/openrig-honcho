# ADR-0030: v0.6.10 - faster releases, and plugin updates without seat restarts

Status: accepted (2026-12-24, design.architect). Owner roadmap 2026-12-24, item 3 ("release tooling"), under the
standing approval to ship each release once it is confirmed ready.

## Context

- **The release pipeline takes about an hour.**
  - The gate's nine steps run one after another: 7 to 21 minutes.
  - `release.ts` then refuses while any `honcho-bridge-scratch*` workspace is still listed. On Honcho 3.9 a
    workspace delete is a background job that waits behind the deriver queue, so v0.6.7 waited 38 minutes for 22
    accepted deletes.
- **Every plugin change to the `rig_memory` server needs an idle restart of every seat.** That's 19 seats on 5
  pilots, gated on idleness and one pilot's trading hours. A rollout takes hours. Hooks already pick up new
  code at once, because each run starts a fresh process.

## Decision

1. **Parallel gate.** The offline steps (unit split into parallel parts, scan, validate) run at the same time as
   the server steps. The server steps (contract, chaos, integration, heavy) stay sequential: they share the one
   server and the deriver. Each step keeps its own log and verdict, and the report is unchanged in shape. Unit is
   split into the same round-robin parts the architect runs by hand, and the totals must add up.
2. **Release check: accepted deletes count.** `release.ts` accepts a listed scratch workspace when the gate that
   tested the release commit recorded an accepted DELETE for it (the gate's `pendingDeletes` file).
   - It still refuses for any scratch workspace without such a record, and for any non-scratch problem.
   - The release README lists pending purges.
   - The next gate's leftovers step proves they are gone: a recorded delete still listed after 24 hours fails that
     gate.
3. **`rig_memory` without restarts.** `plugin/bin/mcp.ts` becomes a thin stdio proxy. It starts the real server
   (`plugin/bin/mcp-core.ts`, today's code) as a child and forwards JSON-RPC lines in both directions.
   - **Swap:** between calls (never during one), the proxy checks the installed plugin version in
     `.claude-plugin/plugin.json`. When it has changed, it lets in-flight requests finish, starts a new child,
     replays the `initialize` handshake to it, and retires the old one.
   - **Tool lists:** tool list changes surface on the host's next `tools/list`. The proxy sends
     `notifications/tools/list_changed` when the list differs.
   - **Errors and limits:** a child that dies is restarted once, then the proxy answers with a protocol error,
     never a hang. The proxy itself changes rarely; a release that changes it says "restart required" in its
     README.
   - **Scan:** allows exactly this one spawn shape, as for the K2 runner.
   - Codex runs the same proxy.
4. **Status** shows the running server's version next to the installed one.

## Expected (ADR-0025)

| Item | Expected |
|---|---|
| Gate | Wall time at least 40% below the v0.6.8 run (7.5 min). The same pass and fail counts as the sequential gate on the same commit. |
| Release | No purge wait: `release.ts` runs right after a green gate. |
| No restart | On the first release after v0.6.10, the pilot install needs no restarts. The operator verifies on one seat per rig that `status` shows the new server version within one call after the install. |
| Safety | No dropped or duplicated JSON-RPC response across a swap (tests with concurrent calls during a swap). A child crash is not a seat crash. |

## Rejected

- **Reloading modules inside one process** (`import` with a cache-busting query): transitive imports stay cached,
  so code would be half old and half new.
- **Skipping the purge check entirely:** leftovers would pile up unseen. The next gate proves the purge instead.
- **Running server steps in parallel:** they share one server and one deriver, and their scratch counts would mix.

## Amendment 1 (2026-12-24): gate time measured

- **Gate:** 382 s parallel against 450 s sequential on the T1 commit (15% faster). The target was at least 40%.
- **Why it fell short:** the server steps (contract, chaos, integration, heavy) are the long tail. They stay
  sequential because they share one server and its deriver.
- **Counts:** the parallel and sequential runs had the same pass and fail counts on the same commit (R51).
- **Ruling:** ship d1 as it is. The parallel gate is never slower and keeps the same verdicts.
- **Real saving:** the time saved comes from d2. `release.ts` no longer waits up to 38 minutes for scratch purges.
- **Faster server chain (not in scope):** would need a second scratch server, and the Docker stack is a hard
  limit.
