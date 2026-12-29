---
title: "Security model"
description: "What a stolen agent key, a compromised orchestrator or a bad policy can and cannot do, and which protections are not built yet."
---

Users do not buy composability. They buy **"my agents cannot rug me."**

> **Honesty check:** ERC-4337 accounts are **not** implemented yet. Session keys are ephemeral EOAs from `SessionRegistry` (TTL, `maxValue`, optional `allowedTarget`, root revoke). `EscalationRouter.propose` takes the agent itself or a valid session key, with `value ≤ maxValue` and a matching target when one is pinned. Until a registry is wired only the agent itself may propose, and a wired registry cannot be cleared. `resolve` comes from the awaiting approver's own address: the orchestrator signs for manager seats with an EOA key, and a root can be a passkey-owned Safe that approves through its own `execTransaction`. See root [`SECURITY.md`](https://github.com/lacrew/lacrew/blob/main/SECURITY.md).

## Threat → intended bound

| Threat                   | Intended blast radius                                                                               | Code today                                                                                                                            |
| ------------------------ | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Compromised agent        | Remaining streamed allowance on whitelisted targets; escalations climb                              | Policy + router + treasury spend path                                                                                                 |
| Compromised orchestrator | Scoped expiring session keys, plus manager-tier approvals for every manager seat whose key it holds | `SessionRegistry` + ephemeral EOAs; `propose` gated by `isKeyValid` + `maxValue` + optional `allowedTarget`; AA still TODO            |
| Compromised quorum       | High-tier timelock + human veto                                                                     | Timelock + `veto` on `GovernanceModule`                                                                                               |
| Compromised root         | Bounded by the other human seats; a solo root is not bounded                                        | Human seat admin and High-tier `rotateRoot` on `GovernanceModule`; the wallet is still single-holder, and rotation has further limits |

The orchestrator signs `resolve` for AI-manager seats, so its keyring — not the worker sandbox — is the boundary that matters: owning the orchestrator host lets an attacker approve escalations up to each held manager's policy stack, never past it, and never as a passkey-Safe root. Size manager caps for one detection window, and keep high-value manager seats out of the keyring. Full breakdown in the repo's `SECURITY.md`.

## Non-custodial cloud

The hosted product provisions agents and proposes intents. It must be architecturally incapable of taking user funds. Revocation runs from the user's key, not ours.

## Defense in depth (planned)

- Transaction simulation before signing (router call is simulated in the SDK; agent action simulation TODO)
- Velocity anomaly detection (`guardian` in the private cloud — monitoring, not enforcement)
- Event-sourced audit trail as a free byproduct of intents
