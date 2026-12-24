# Incident playbook: containing and recovering an org

The emergency story for a LaCrew org (deployment plan §3.6). The contracts are not upgradeable
and have no protocol-wide admin, so every step below is taken by the **org's own** humans.
LaCrew cannot pause or drain anyone's org.

## Decision

Containment and recovery use the exits the contracts already have. No new root-only withdrawal
is added: it would be a second path to the treasury that bypasses the governance quorum,
timelock and veto, which is the property the audit is meant to confirm.

- **Stop (no vote needed):** any seated human (an active `HumanRoot` node in `OrgRegistry`; a
  governance voting seat alone is not enough), or the governance authority, calls `pause()` on
  `Treasury` and `EscalationRouter`. Settlement, streaming and new proposals halt. Reject and
  cancel paths stay open. Only governance can `unpause()`.
- **Cut off identities:** the root key revokes a session key directly with
  `SessionRegistry.revoke(sessionId)` (the issuer can revoke the sessions it issued).
  Deactivating an agent, `OrgRegistry.setActive(node, false)`, is governor-only, so it takes a
  High-tier proposal. A removed or re-added node starts a new generation, so its old intents and
  allowances do not revive.
- **Stop payroll:** the `EpochStreamer` operator (the root after `DeployOrg`) zeroes grants
  directly with `setGrants(nodes, amounts)`. Otherwise the next `runNextEpoch()` after an unpause
  streams allowance again.
- **Reclaim budget:** `Treasury.revokeAllowance(node, amount)` returns an allowance to the
  liquid balance. It is governor-only, so it goes through a proposal.
- **Recover funds:** `Treasury.withdraw(to, amount)` is governor-only and always High tier:
  human quorum, timelock, and a veto window. It moves only the unreserved balance, so revoke
  allowances first.
- **Compromised root:** a High-tier `rotateRoot` proposal replaces the root key, its seat, and
  the root of `OrgRegistry` and `SessionRegistry` in one transaction. It does not move
  everything the old key holds; see [Compromised root](#compromised-root).

## How a proposal runs

Every "propose" below is `GovernanceModule.propose(High, target, data)`, followed by
`vote(id, true)` from the humans who agree (proposing is not voting), then `execute(id)`.

- If **every** human seat has voted yes, it executes at once (`unanimityFastPath`, on by
  default). This includes an org whose only human is the root.
- Otherwise it executes after the voting period and the timelock (3 days and 1 day by default).
  Any seated human can veto a mistaken proposal until it executes.
- A proposal not executed within `EXECUTION_WINDOW` (14 days) after that expires and has to be
  proposed again. `execute` does not revert on an expired or defeated proposal, so read the
  proposal's state (or the event) to confirm it ran.

## Steps

If the root is the compromised party, follow [Compromised root](#compromised-root) instead.

1. **Pause** both contracts from any human seat: `Treasury.pause()`, `EscalationRouter.pause()`.
2. **Revoke** the affected agents' sessions (`SessionRegistry.sessionsOf(agent)`, then
   `revoke(sessionId)`) and **zero** their grants (`EpochStreamer.setGrants`). Neither needs a
   vote. Then **propose** `OrgRegistry.setActive(node, false)` for each affected agent.
3. **Propose** `Treasury.revokeAllowance(node, amount)` for each node whose allowance you want
   back (`allowanceBalance(node)`), then `Treasury.withdraw(to, amount)` to the recovery address.
   The withdrawal amount is fixed when proposed and must not exceed `liquidBalance()` when it
   executes, so execute the revokes first. Recovering the whole balance means revoking every
   allowance.
4. **Wait out** the timelock, or collect every human's yes. Veto anything wrong.
5. **Execute** (revokes, then the withdrawal), confirm balances, then decide whether to propose
   `unpause()` on both contracts or migrate to a fresh stack. Revoked sessions, deactivated
   nodes and zeroed grants stay that way after an unpause.

## Compromised root

This needs a second human who is seated **before** the incident. With the root as the only
human, whoever holds its key is the whole electorate and nothing onchain recovers the org. Make
the root a multisig (Safe) so that one leaked key is not enough.

1. A second human **pauses** both contracts. The compromised key cannot unpause them alone:
   that takes a proposal, so veto any it opens.
2. They **propose** `GovernanceModule.rotateRoot(newRoot, [OrgRegistry, SessionRegistry])`, vote
   yes and execute after the timelock. Once another human has voted yes, the outgoing root
   cannot veto it.
3. **Clean up** what rotation does not move:
   - **Sessions** the old key issued stay valid. Revoke every session on every agent
     (`SessionIssued` events), including ones opened during the incident.
   - **Payroll:** the old key is still the `EpochStreamer` operator. Propose
     `setOperator(newRoot)`, then check the grants.
   - **Root policy stack:** it is bound to the old address. Propose
     `EscalationRouter.setNodePolicy(newRoot, policyOf(oldRoot))`.
   - **Anything the old key changed while it could:** agent voting seats, governance quorums,
     timing and low-tier selectors, `SessionRegistry.maxIssuerTtl` and
     `SessionRegistry.escalationRouter`.
4. Recover the funds with steps 2 to 5 above.

**Known limit:** until the rotation is _proposed_, the root keeps its direct admin over
governance parameters. If it raises `quorumHumanYes` to all human voting weight first, a
rotation proposed afterwards needs the compromised key's own yes and cannot pass. An open
proposal keeps the quorum it was created with, so propose the rotation early. A multisig root is
the defence.

## Rehearsal

`pnpm rehearse:incident` runs both paths above against a local fork of Ethereum Sepolia
(`-- base-sepolia` for the other testnet; `SEPOLIA_FORK_URL` / `BASE_SEPOLIA_FORK_URL` to
choose the RPC): it deploys a funded org, takes each step, and checks it from chain state,
including that blocked spends revert and recovered funds match. It needs Foundry and
`contracts/lib`. Nothing is sent to a public chain.

The unit coverage is `EmergencyPause.t.sol`, `RootRotation.t.sol` and the Treasury withdraw
tests. Rehearsing on a fork (stage 0) and on Base Sepolia (stage 2) is part of those stages'
exit criteria in the [deployment plan](./deployment-plan.md).
