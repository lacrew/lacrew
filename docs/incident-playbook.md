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
  `Treasury` and `EscalationRouter`. Settlement and streaming halt. Reject and cancel paths stay
  open. Only governance can `unpause()`. A pause does **not** stop over-cap spends being queued
  as intents, or governance proposals, a `Treasury.withdraw` included.
- **Cut off identities:** the root key revokes a session key directly with
  `SessionRegistry.revoke(sessionId)` (the issuer can revoke the sessions it issued).
  Deactivating an agent, `OrgRegistry.setActive(node, false)`, is governor-only, so it takes a
  High-tier proposal. Revoking cuts off session keys only: an agent calling from its own address
  needs no session, so only the pause and deactivation stop it. A removed or re-added node starts
  a new generation, so its old intents and allowances do not revive.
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
- Otherwise, with the human quorum met (1 by default), it executes after the voting period and
  the timelock (3 days and 1 day by default).
  Any seated human can veto a mistaken proposal until it executes.
- A proposal not executed within `EXECUTION_WINDOW` (14 days) after that expires and has to be
  proposed again. `execute` does not revert on an expired or defeated proposal, so read the
  proposal's state (or the event) to confirm it ran.

## Steps

If the root is the compromised party, follow [Compromised root](#compromised-root) instead.

1. **Pause** both contracts from any human seat: `Treasury.pause()`, `EscalationRouter.pause()`.
   **Veto** any open proposal you did not expect (`ProposalCreated` events).
2. **Revoke** the affected agents' sessions (`SessionRegistry.sessionsOf(agent)`, then
   `revoke(sessionId)`) and **zero** their grants (`EpochStreamer.setGrants`). Neither needs a
   vote. **Reject** the affected agents' pending intents (`EscalationRouter.resolve(id, false)`,
   from the approver each is waiting on): one left open can still be approved after an unpause,
   until it expires (7 days by default). Then **propose** `OrgRegistry.setActive(node, false)`
   for each affected agent.
3. **Propose** `Treasury.revokeAllowance(node, amount)` for each node whose allowance you want
   back (`allowanceBalance(node)`), then `Treasury.withdraw(to, amount)` to the recovery address.
   The withdrawal amount is fixed when proposed and must not exceed `liquidBalance()` when it
   executes, so execute the revokes first. Recovering the whole balance means revoking every
   allowance.
4. **Wait out** the timelock, or collect every human's yes. Veto anything wrong.
5. **Execute** (revokes, then the withdrawal), confirm balances, then decide whether to propose
   `unpause()` on both contracts or migrate to a fresh stack. Do not unpause before every
   affected agent is deactivated. Revoked sessions, deactivated nodes and zeroed grants stay that
   way after an unpause.

## Compromised root

This needs a second human who is seated **before** the incident. With the root as the only
human, whoever holds its key is the whole electorate and nothing onchain recovers the org. Make
the root a multisig (Safe) so that one leaked key is not enough.

The root cannot hold its seat by raising `quorumHumanYes`, and with a second human seated it
cannot change the quorum at all. A `GovernanceModule.rotateRoot` proposal never asks for more yes
weight than the humans other than the root hold. With several of them, a raised quorum can require
all of them. Nor can it hold it with an agent seat on
`newRoot`: the rotation turns that seat into the human one it moves.

With a second human seated, the root alone cannot call `setTiming`, shorten `lowTierDelay`,
allow-list a low-tier selector or set `quorumHumanYes`. Those take a governance proposal, so the
other humans keep their time to veto and their say over the quorum.

The other humans' combined yes weight must also **exceed** the root's weight. The outgoing root
can still vote no on its own rotation, and a High-tier proposal passes only with more human yes
than no weight: at equal weight (2 against 2) the rotation closes as `Defeated`, and `execute`
does not revert. Set the weights up before the incident, for example with a governance proposal
calling `admitHuman(partner, 3)` against a root of weight 2. It cannot be done afterwards: the
root can veto that proposal or vote it down, and an open rotation keeps the weights it was
created with.

1. A second human **pauses** both contracts and **vetoes every open proposal** they did not
   agree to, including ones opened before the incident was noticed. The compromised key's own yes
   can carry a proposal, and a pause does not stop a withdrawal. Keep vetoing new ones until the
   key has no seat, and check again after the rotation: it keeps its vote on proposals opened
   before it.
2. They **propose** `GovernanceModule.rotateRoot(newRoot, [OrgRegistry, SessionRegistry])`, vote
   yes and execute after the timelock. Once another human has voted yes, the outgoing root
   cannot veto it, but it can still vote no, so the yes weight must exceed the root's (see
   above). Read the proposal state to confirm it executed. Name a **seated human** as `newRoot`
   (their own address, if their node sits directly under the root) or a fresh key with no node
   in the org chart. Seat a new second human afterwards.
3. **Clean up** what rotation does not move:
   - **Session issuer:** if the old key named another one (`SessionRegistry.issuer()`), it
     survives the rotation. The new root calls `setIssuer(newRoot)` directly.
   - **Sessions** the old key or its issuer opened stay valid. Revoke every session (find them
     in the `SessionIssued` events), including ones opened during the incident. Do not stop at
     agents: the root can issue a key for any address, `newRoot` included, and that key then
     proposes as the new root.
   - **Payroll:** the old key is still the `EpochStreamer` operator. Propose
     `setOperator(newRoot)`, then check the grants.
   - **Root policy stack:** it is bound to the old address. Propose
     `EscalationRouter.setNodePolicy(newRoot, policyOf(oldRoot))`, then
     `setNodePolicy(oldRoot, address(0))`.
   - **Anything the old key changed while it could:** agent voting seats, governance quorums
     (a raised `quorumHumanYes` still applies to every other proposal, so reset it before step 4.
     With two or more humans left that takes a proposal, like the timing, the low-tier delay and
     selectors), `SessionRegistry.maxIssuerTtl` and `SessionRegistry.escalationRouter`.
4. Recover the funds with steps 2 to 5 above.

**Known limits:** until it loses its seat, the root keeps its direct admin over governance
parameters and agent seats. A multisig root is the defence against these:

- With two or more humans seated, `quorumHumanYes` moves only by proposal, so the root cannot
  lower it to let its own yes carry a High-tier proposal. If the humans raise it to all of their
  weight and one of them cannot be reached, a lowering proposal stalls. A rotation alone does not
  free the org, because the new root faces the same quorum. A rotation that leaves one human
  seated does, since a sole human sets the quorum directly, and it demotes the others.
- The root alone can propose hiring a fresh `newRoot` as an agent node on the low tier, after
  which `OrgRegistry` refuses it as a root (`InvalidRoot`). Veto that hire within
  `lowTierDelay` (1 day by default), or name a seated human.
- With three or more humans, raising `quorumHumanYes` makes the rotation need every human other
  than the root, so one who cannot be reached stalls it.
- The root can veto a rotation until another human has voted yes. Proposing is not voting, so
  send the proposal and the yes vote together (one batch from a multisig) or through a private
  mempool.

## Rehearsal

`pnpm rehearse:incident` runs both paths above against a local fork of Ethereum Sepolia
(`-- base-sepolia` for the other testnet; `SEPOLIA_FORK_URL` / `BASE_SEPOLIA_FORK_URL` to
choose the RPC): it deploys a funded org, takes each step, and checks it from chain state,
including that blocked spends revert and recovered funds match. It needs Foundry and
`contracts/lib`. Nothing is sent to a public chain.

The unit coverage is `EmergencyPause.t.sol`, `RootRotation.t.sol` and the Treasury withdraw
tests. Rehearsing on a fork (stage 0) and on Base Sepolia (stage 2) is part of those stages'
exit criteria in the [deployment plan](./deployment-plan.md).
