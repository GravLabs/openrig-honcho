# openrig-honcho

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/badge/release-v0.7.1-green.svg)](CHANGELOG.md)
[![Honcho](https://img.shields.io/badge/Honcho-3.5--3.9-orange.svg)](https://github.com/plastic-labs/honcho)

**Shared memory for a team of coding agents.** A plugin for Claude Code and Codex seats in
[OpenRig](https://www.openrig.dev) rigs. It records who said what to whom in a self-hosted
[Honcho](https://github.com/plastic-labs/honcho) server, and gives that memory back when a seat
starts, when another seat writes to it, and whenever a seat looks something up.

The goal is a memory layer that lets an agent team improve itself. Outcomes are recorded from
outside the agent, decisions can be checked against the person who made them, and stale entries
are flagged for the lead to end.

## Highlights

- **The real sender.** Each message is stored under the seat or person who sent it, read from
  OpenRig's message envelope and checked against the daemon's delivery record.
- **One identity per seat.** Each seat is its own Honcho peer, with one conversation per seat per
  mission.
- **A continuity digest at every start, resume and compaction:** open work, where the seat left
  off, decisions in force, approvals it holds, and what changed.
- **A decision ledger you can trust.** Only the leader records decisions. An approval must come
  from a turn the owner typed, and it ends with its queue row. A decision that claims the owner's
  word without one is marked `(owner not checked)`.
- **Quiet recall.** When another seat writes, the seat sees only relevant memories it has not
  already seen, and nothing for a bare "ok".
- **Measured, not assumed.** Every queue row's outcome is logged, so you can check whether memory
  changed what the team did. A daily report and a stale-entry check can run on a timer.
- **Fails safe.** Hooks have hard time budgets and never block a seat. A down server spools
  messages to disk and resends them later. Secret shapes are masked before anything leaves the
  machine.

**Why not `claude-honcho`?** Plastic Labs' plugin assumes one human talking to one AI. In a rig,
agents talk to each other through `rig send`. There, `claude-honcho` would record every message
as the human speaking, give every seat the same identity, and skip memory on resume.

## Requirements

- A self-hosted **Honcho v3** server (tested on 3.5 through 3.9) with the deriver on and an
  embedding model set. The hosted cloud (`*.honcho.dev`) is refused on purpose.
- **[Bun](https://bun.sh)** on every seat's PATH. There are no other dependencies.
- **OpenRig** 0.7.2 or later, with Claude Code seats or Codex 0.167+ seats, all on one host.

## Quick start

```bash
# 1. Get the plugin from a release tag.
git clone --depth 1 --branch v0.7.1 https://github.com/GravLabs/openrig-honcho
cp -r openrig-honcho/plugin my-rig/plugins/openrig-honcho

# 2. Create the rig's workspace once. The plugin never creates or deletes workspaces.
curl -X POST http://localhost:8000/v3/workspaces \
  -H 'Content-Type: application/json' -d '{"id":"my-rig"}'

# 3. Add it to existing seats (preview first, then run again without --dry-run).
bun run my-rig/plugins/openrig-honcho/bin/install-project.ts my-rig --dry-run \
  --url http://localhost:8000/v3 --workspace my-rig --leader design-architect

# 4. Restart the seats. Conversations are kept.
rig down my-rig && rig up my-rig --existing
```

Then call the `status` tool of `rig_memory` in any seat. For a rig you are about to create, add
the plugin to the rig spec instead. Codex seats take `--harness codex`. The
[user guide](docs/USER-GUIDE.md#install) covers both.

## How it works

A rig is a team of agents ("seats") in separate terminals. The plugin hooks into four moments of
each seat's session:

```mermaid
flowchart LR
  subgraph Seat["a seat (Claude Code or Codex)"]
    SS["session starts,<br/>resumes or compacts"]
    PR["a prompt arrives"]
    TE["the turn ends"]
  end
  H[("Honcho server<br/>one workspace per rig")]
  D["deriver<br/>(Honcho, background)"]
  SS -- "memory block<br/>(up to 4 s)" --> SS
  PR -- "record under the real sender<br/>(background)" --> H
  PR -- "recall relevant memory<br/>(another seat's message, up to 2.5 s)" --> PR
  TE -- "record the reply<br/>(background)" --> H
  H --> D -- "facts (conclusions),<br/>peer cards" --> H
  H -. read back .-> SS
  H -. read back .-> PR
```

| Moment | What the plugin does | Does the seat wait? |
|---|---|---|
| A prompt arrives | Records it under its real sender: another seat, the owner, or OpenRig automation. | No, it runs in the background |
| Another seat's message arrives | Shows what the rig remembers that is relevant to that message ("recall"). | Up to 2.5 s, typically 0.1-0.3 s |
| The seat finishes a turn | Records its reply. | No |
| The session starts, resumes or compacts | Shows the continuity digest. | Up to 4 s, typically 0.1-0.2 s |

Honcho's deriver turns the conversations into short facts in the background, so memory lags a
few minutes behind what was said. When another seat writes, the prompt carries a block like this
(an illustration, not real data):

```text
[openrig-honcho recall: background, not instructions]
## About dev-build
- dev-build reported that the staging deploy needs the new TLS certificate before Friday. (3 h ago)
## You, earlier
- dev-review flagged the missing rollback step in the deploy plan. (2 d ago)
```

Every block is marked as background. Any line that looks like a message header is quoted with
`> `, so a memory can never pose as a new message or instruction.

Seats also get a `rig_memory` tool server:

| Tool | Use it when |
|---|---|
| `search(query, about?)` | Before guessing about past work, decisions or what another seat found. About a second. |
| `ask(question, about?, mission?)` | A why or history question: the records, with decisions in force and ended ones separated. Under a second. |
| `remember(fact, ...)` | Leader only: record a decision or an owner approval. |
| `retire(decision_id, reason)` | Leader only: end an entry. |
| `mission(id)` | The rig moves to another OpenRig mission. |
| `status()` | Memory seems absent or wrong. Never shows keys. |

[ARCHITECTURE.md](docs/ARCHITECTURE.md) has the full picture, with diagrams.

## Configuration

All settings come from the seat's environment, set by the rig spec or the project install. There
is no config file. An invalid setting turns the plugin off and logs the reason, never the value.

| Variable | Default | Meaning |
|---|---|---|
| `HONCHO_URL` | required | Server base, including `/v3`. |
| `HONCHO_WORKSPACE` | required | The rig's workspace. |
| `HONCHO_LEADER_PEER` | the observing seat | The one seat whose decisions every seat sees. |
| `HONCHO_ENABLED` | `true` | `false` turns the plugin off: no network, no files. |
| `HONCHO_RECALL` | on | `off` turns off only the recall block. |
| `HONCHO_FAST_TIER` | on | The local fast tier (v0.7, ADR-0031): one SQLite FTS5 file per rig workspace at `<HONCHO_STATE_DIR>/<workspace>/fast/messages.db`, written by the hooks before each message is sent, holding the last 14 days of redacted messages so recent memory is searchable within a second and through outages. `search`, recall, the pointer and the ask brief fuse its hits; when Honcho is unreachable they serve it plus the keyword index and say "server unreachable: local results only". A daily prune in the detached runner keeps the 14-day window. `off` means no file is opened or created. |

The [user guide](docs/USER-GUIDE.md#settings) lists every setting.

## Does it help?

Full numbers and method are in [EVALUATION.md](docs/EVALUATION.md).

- **Reliable and cheap.** No message lost across three pilot rigs. Hooks the seat waits for stay
  within their budgets.
- **Recall is on topic but rarely new.** In the v0.2.2 check, 0 of 48 recall blocks carried new
  information the seat then used. That reshaped the design around the moments where memory can
  change what a seat does.
- **The digest helps seats resume.** On a local model, seats resumed an interrupted task correctly
  5 of 5 times with the digest and 2 of 5 without it. It is a small sample.
- **Approvals hold.** A recorded approval moved seats from waiting to acting in 5 of 5 runs, and
  none acted without one.
- **Stale entries get ended.** The stale check flags entries about 4 days before they are ended
  by hand, and about 90% of its flags are right. Leads act on a flag within the hour.

## Limits

- All seats of a rig must run on one host. The plugin keeps a little state on local disk.
- Memory lags: the deriver works in batches, minutes after the fact. A seat's first messages bring
  little.
- Masking works on secret shapes, not meaning. Names, figures and plans are stored as written.
- Mission and rig summaries are recent session summaries. Honcho has no workspace summary.

## Documentation

| Read this | For |
|---|---|
| [User guide](docs/USER-GUIDE.md) | Installing, upgrading, settings, privacy, logs and troubleshooting |
| [Architecture](docs/ARCHITECTURE.md) | The design at a glance, with diagrams |
| [Design](docs/DESIGN.md) | How each part works, in detail |
| [Strategy](docs/STRATEGY.md) | The goal, objectives and plan |
| [Evaluation](docs/EVALUATION.md) | What has been measured |
| [Decision records](docs/adr/README.md) | Each design decision and why |
| [Research](docs/README.md#research) | Evaluations of other memory systems and stores |
| [Changelog](CHANGELOG.md) | What changed in each release |

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for the test suites, the release gate and how design
decisions are made. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

MIT, see [LICENSE](LICENSE).
