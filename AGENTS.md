# Agent guidelines for lacrew

Open source core of [LaCrew](https://lacrew.xyz): onchain org chart, budgets, escalation, and governance for AI agent teams.

Sibling private repo: `lacrew.xyz` (hosted cloud). Anything users must trust to verify non-custody lives here. Convenience-only cloud plumbing stays private.

## Stack

| Layer        | Tech                                                                   |
| ------------ | ---------------------------------------------------------------------- |
| Contracts    | Solidity 0.8.x, Foundry, OpenZeppelin; Ethereum Sepolia → Base mainnet |
| Packages     | TypeScript, pnpm workspaces, Turborepo                                 |
| Chain        | viem                                                                   |
| Data         | Supabase or Docker Postgres + Drizzle (`@lacrew/db`)                   |
| Orchestrator | Node 22+, Hono/Fastify, QueueProvider + pg-boss (BullMQ later)         |
| Docs         | Fumadocs (Next.js static export → GitHub Pages)                        |

## Commands

| Task            | Command                       |
| --------------- | ----------------------------- |
| Install         | `pnpm install`                |
| Build all       | `pnpm build`                  |
| Test (TS)       | `pnpm test`                   |
| Contracts build | `cd contracts && forge build` |
| Contracts test  | `cd contracts && forge test`  |
| Format          | `pnpm format`                 |

## Architecture (enforcement path)

1. **OrgRegistry** — tree of human roots, manager agents, worker agents.
2. **Treasury** — holds funds; streams allowances downward. Leaves never pull from treasury directly.
3. **IPolicyModule** — `check(agent, target, value, data) → ALLOW | ESCALATE | DENY`. Modules stack; first DENY wins; ESCALATE climbs the tree.
4. **EscalationRouter** — pending intents + parent approval / recurse.
5. **GovernanceModule** — constitutional actions only (hire/fire, budgets, policy upgrades). Low-tier: allow-listed actions only (agent hire), quorum + yes > no + a short delay. High-tier: timelock + human veto (the outgoing root cannot veto its own `rotateRoot` once another seated Human voted yes: `OutgoingRootVetoIgnored`; a `GovernanceModule.rotateRoot` proposal's quorum is capped at the non-root human weight, and the rotation converts an agent seat on the new root). With a second human seated, `setTiming`, shortening `lowTierDelay`, allow-listing a low-tier selector and `setQuorumHumanYes` are governance only. Each proposal is decided on the seats, quorum and unanimity bar snapshotted at `propose` (`proposalSnapshots`, `seatAt`); a seat granted later cannot vote on it (`NotSeatedAtProposal`).
6. **Orchestrator** (off-chain) — runs agents, proposes intents, holds only short-lived session keys.

Wallet infrastructure is wrapped via adapters (AgentKit, Safe, etc.), not reinvented.

## Repo layout rules

- Put shared types/ABIs in `@lacrew/core`.
- SDK and orchestrator consume `@lacrew/core`; cloud imports `@lacrew/sdk` and `@lacrew/orchestrator`.
- Adapters are separate packages under `packages/adapters/`.
- Comments on unfinished work must use `TODO:` and mark stubs with `Mocked` so they are greppable.

## Code conventions

- Comments describe current logic only — no "previously" / "instead of" history in comments.
- Prefer small, story-sized commits.
- Do not commit secrets, private keys, or funded mnemonic material.
- Mock data and stubs are fine in Phase 0; label them clearly.

## Security posture

Enforcement is onchain. The orchestrator must remain replaceable and non-custodial: session keys only, scoped and expiring. Never move root-key material into this repo or the cloud.

## Related docs

Product brief and engineering plan live in the parent workspace (`lacrew.md`). Protocol white paper content should land in `apps/docs` as it firms up.
