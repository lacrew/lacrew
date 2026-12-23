# LaCrew

**Protocol spec:** [SPEC.md](./SPEC.md) (v0.1 draft) — the normative interface surface, invariants, and conformance rules.

**Payroll, budgets, and approvals for AI agent teams.**

> Your agents. Their budgets. Your keys.

LaCrew is an open source protocol and platform for organizing AI agents the way you organize a company. Every agent is a node in an onchain org chart with its own smart account, a streaming allowance, and a policy that defines what it can do on its own.

[Website](https://lacrew.xyz) · [Documentation](https://lacrew.github.io/lacrew/) · [Quickstart](https://lacrew.github.io/lacrew/quickstart/) · [Crew templates](https://lacrew.xyz/templates)

## What's in this repo

| Path                    | Purpose                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `contracts/`            | Solidity contracts (Foundry): OrgRegistry, Treasury, EscalationRouter, GovernanceModule, PolicyModules |
| `packages/core`         | Shared TypeScript types, ABIs, constants                                                               |
| `packages/sdk`          | Typed client for org state, intents, escalations, sessions                                             |
| `packages/db`           | Drizzle + Postgres (Supabase or Docker)                                                                |
| `packages/orchestrator` | Agent runtime: pg-boss queue, session keys, intent proposal                                            |
| `packages/adapters/*`   | Wallet and agent-framework adapters                                                                    |
| `apps/cli`              | Scaffold an org, run a crew locally, self-host                                                         |
| `apps/docs`             | Protocol docs — Fumadocs, published at [lacrew.github.io/lacrew](https://lacrew.github.io/lacrew/)     |
| `examples/`             | Starter crew templates                                                                                 |

The hosted cloud ([lacrew.xyz](https://lacrew.xyz)) is a separate private repo. It depends on these packages; it does not fork them.

## Status

Phase 0 — scaffolding and spec. Contracts and packages contain mock / stub implementations marked clearly. Do not use with real funds.

## Quickstart

**[QUICKSTART.md](./QUICKSTART.md)** walks the local Anvil path in about ten minutes, with the expected output after every command: one spend under an agent's cap that passes alone, and one above it that escalates to a human. It is also published on the docs site as [Quickstart](https://lacrew.github.io/lacrew/quickstart).

```bash
git clone https://github.com/lacrew/lacrew.git && cd lacrew
pnpm local
```

The Sepolia path is coming soon. For self-hosting beyond the local loop, see [apps/docs/content/self-host.md](./apps/docs/content/self-host.md).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
