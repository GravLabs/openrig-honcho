# Documentation

Start with the [project README](../README.md) for what the plugin is and a quick start.

## Using the plugin

| Document | Read it for |
|---|---|
| [User guide](USER-GUIDE.md) | Install, upgrade, uninstall, every setting, the tools, data and privacy, logs, troubleshooting |
| [Security](../SECURITY.md) | What leaves the machine, what is masked, and how to report a vulnerability |
| [Changelog](../CHANGELOG.md) | What changed in each release |

## How it is built

| Document | Read it for |
|---|---|
| [Architecture](ARCHITECTURE.md) | The design at a glance, with diagrams, and the roadmap |
| [Design](DESIGN.md) | Each component in detail: recording, sessions, injection, failure behaviour, security |
| [Decision records](adr/README.md) | Every design decision, with its context and why |
| [Contributing](../CONTRIBUTING.md) | Tests, the release gate and how decisions are made |

## Why it is built this way

| Document | Read it for |
|---|---|
| [Strategy](STRATEGY.md) | The goal (a team memory that improves itself), objectives and plan |
| [Evaluation](EVALUATION.md) | What has been measured on the pilot rigs, and the method |

## Research

Studies behind specific decisions. Each one states the question, the method and the result. They
are kept as written at the time; later decisions may supersede their recommendations.

| Study | Question |
|---|---|
| [Memory landscape](research/MEMORY-LANDSCAPE.md) | How other memory systems compare with our goal |
| [Backend evaluation](research/backend-eval-2026-11.md) | Is Honcho the right store, against graph and other approaches? |
| [Hindsight evaluation](research/hindsight-eval-2026-12.md) | Would Hindsight serve team memory better than Honcho? (no: borrow two ideas) |
| [OpenViking evaluation](research/openviking-eval-2026-12.md) | Would OpenViking serve team memory better than Honcho? (no: it drops most team records at write time; borrow three ideas) |
| [agentmemory evaluation](research/agentmemory-eval-2026-12.md) | Would agentmemory serve team memory better than Honcho? (no: same score, weaker who-said-what; borrow three ideas) |
| [Store test](research/store-test-2026-11.md) | Does Graphiti as a second layer earn its place? |
| [Stale-proposal evaluation](research/stale-proposals-eval-2026-11.md) | Can a model propose which entries have gone stale? |
| [Tool-choice evaluation](research/tool-choice-eval-2026-11.md) | Does a model reach for the right `rig_memory` tool at the right moment? |
| [Test bed plan](research/testbed-plan-2026-11.md) | How to run controlled before-and-after comparisons on real work |
