# LaCrew

**Protocol spec:** [SPEC.md](./SPEC.md) (v0.1 draft) — the normative interface surface, invariants, and conformance rules.

**Payroll, budgets, and approvals for AI agent teams.**

> Your agents. Their budgets. Your keys.

LaCrew is an open source protocol and platform for organizing AI agents the way you organize a company. Every agent is a node in an onchain org chart with its own account, a streaming allowance, and a policy that defines what it can do on its own.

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

- **Works today on a local Anvil chain:** the policy stack, onchain spend caps, and escalation up the org chart. A spend above an agent's cap waits for its manager, and climbs toward the human root when it is above the manager's limits too. [QUICKSTART.md](./QUICKSTART.md) runs one capped spend and one escalation in about ten minutes.
- **Internal audit, November 2026:** 22 findings from our own review: 21 fixed, 1 withdrawn. Findings and fix PRs are in [docs/security/audit-2026-11.md](./docs/security/audit-2026-11.md). It is not a third-party audit. Later rehearsals found further root-rotation limits, with fixes planned before any mainnet deployment.
- **Not there yet:** no external audit, no public testnet deployment, no mainnet deployment. Session keys are EOAs, not ERC-4337 accounts. Known gaps are described in [SECURITY.md](./SECURITY.md) and the [security model](./apps/docs/content/protocol/security.md).
- **Do not use with real funds.** Run it on Anvil or throwaway test keys only.

## Quickstart

**[QUICKSTART.md](./QUICKSTART.md)** walks the local Anvil path in about ten minutes, with the expected output after every command: one spend under an agent's cap that passes alone, and one above it that escalates to the agent's manager. It is also published on the docs site as [Quickstart](https://lacrew.github.io/lacrew/quickstart).

```bash
git clone https://github.com/lacrew/lacrew.git && cd lacrew
pnpm local
```

The Sepolia path is coming soon. For self-hosting beyond the local loop, see [apps/docs/content/self-host.md](./apps/docs/content/self-host.md).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
