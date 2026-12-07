# Contributing

Thanks for your interest. This file covers how to run the tests, what a change needs before it
lands, and how design decisions are made.

## Setup

You need [Bun](https://bun.sh). The plugin has no other runtime dependencies.

```bash
git clone https://github.com/GravLabs/openrig-honcho
cd openrig-honcho
bun test tests/unit tests/property   # offline
```

## Test suites

| Suite | Command | Needs |
|---|---|---|
| Unit and property | `bun test tests/unit tests/property` | Nothing |
| Contract | `bun test tests/contract` | A Honcho server (read-only) |
| Integration, chaos, soak | `bun test tests/integration` and so on | A Honcho server |
| Everything | `bun run gate` | A Honcho server and `@openrig/cli` |

The server suites read the server from `HONCHO_TEST_URL` (or `HONCHO_URL`), default
`http://localhost:8000/v3`. Bun loads a git-ignored `.env`, for example
`HONCHO_TEST_URL=http://my-honcho:8000/v3`.

**Tests that write to a server write only to workspaces named `honcho-bridge-scratch-*`**, with
the deriver off, and delete them afterwards. A new test must get its workspace name from the
shared `scratchName()` helper in `tests/support/scratch.ts`. Never point a test at a workspace that holds real memory.

The envelope contract test needs `@openrig/cli` installed (or `OPENRIG_CLI_DIR`). Set
`OPENRIG_CONTRACT_SKIP=1` on a machine without OpenRig.

## Before you open a pull request

- Run the unit and property suites, and the integration suite if you touched hooks, the client
  or the installers.
- Add no new TypeScript errors (`bunx tsc --noEmit`, compared with the same run on `main`).
- Never commit a secret, even in a test. Use made-up values of the same shape. `scripts/scan.ts`
  checks every committed file and fails the gate on a match.
- If you change what a seat sees or what is stored, update [the user guide](docs/USER-GUIDE.md)
  and add a line to [the changelog](CHANGELOG.md).
- Keep hooks inside their time budgets. A hook must never block or crash a seat: on any failure
  it logs and lets the turn go on.

## Releases

A release is cut only from a commit that `bun run gate` passed. The gate writes
`gate-report.json`, and `bun run scripts/release.ts <version>` refuses without a passing one. It
writes `release/<version>/` with a `SHA256SUMS` file.

## Design decisions

A change that alters behaviour, storage, an interface or a boundary gets a decision record in
[docs/adr/](docs/adr/README.md). Copy the shape of a recent one: context, decision, consequences,
and the check that proves it. Keep the record short and say which earlier records it amends.

Code is written for this project. Other memory systems are studied, never copied; the
[research notes](docs/README.md#research) say what was learned from each.

## Project layout

| Path | What |
|---|---|
| `plugin/hooks/`, `plugin/bin/` | Hook registration and entry points, the `rig_memory` server, installers, `status` |
| `plugin/src/` | Core: client, recording, recall, digest, ledger, redaction |
| `plugin/skills/` | The `rig-memory` skill seats load |
| `tests/` | Unit, property, contract, chaos, integration and soak suites |
| `scripts/` | The gate, secret scan, release, benchmarks and measures |
| `docs/` | User guide, architecture, design, strategy, evaluation, decisions, research |

## Code of conduct

Be direct, be kind, and argue from evidence.
