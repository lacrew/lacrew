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

Settings made while solo carry over when a second human joins. Before the `admitHuman` proposal
runs, restore them: a `lowTierDelay` of 0 leaves no time to veto a low-tier hire, and a 1-hour
`votingPeriod` with a 0 `highTierTimelock` gives the new human little time to vote or veto. Set
them back to the values you want while still solo. Once the second human is seated, any change to
the voting period or the timelock needs a proposal, and so does shortening `lowTierDelay`. Only
lengthening `lowTierDelay` stays direct.

The root cannot hold its seat by raising `quorumHumanYes`: a `GovernanceModule.rotateRoot` proposal
never asks for more yes weight than the humans other than the root hold. With several of them, a
raised quorum can require all of them. Nor can it hold its seat with an agent seat on `newRoot`:
the rotation turns that seat into the human one it moves.

With a second human seated, the root cannot set `quorumHumanYes` directly. It can still propose a
change, and its own yes carries it when its weight meets the current quorum, unless another human
vetoes it or votes it down. To stop the root carrying proposals alone, set the quorum above the
root's weight. With two humans these two pieces of advice pull against each other: a quorum above
the root's weight means the partner's yes is needed for every High-tier proposal, so a partner who
cannot be reached stalls them. The exception is a rotation, which is held to the other humans'
weight, so the root can still move its own seat alone when its weight is at least theirs (see
Known limits).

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

**Known limits:** until it loses its seat, the root keeps direct admin over the low-tier quorum,
agent seats, `unanimityFastPath`, lengthening `lowTierDelay` and removing a low-tier selector, even
with a second human seated. A multisig root is the defence against these:

- With two or more humans seated, `quorumHumanYes` moves only by proposal. The root can still
  propose a change, and its own yes carries it when its weight meets the quorum, unless a human
  vetoes it or votes it down. If the humans raise the quorum above one human's weight and that
  human cannot be reached, nothing that needs its yes passes, so a lowering proposal stalls. Do not
  raise the quorum above what the org can meet with one human missing. What recovers the org
  depends on who is lost:
  - **The root is lost:** a reachable human proposes `rotateRoot` to a fresh key. The rotation is
    held to the other humans' weight, so with two humans the partner's yes carries it, and with
    three the partner and the third human need both yes. The lost root loses its seat. Then the
    humans seated lower the quorum.
  - **A non-root human is lost, with two humans:** there is no exit. The root's rotation to a fresh
    key passes, but the new root faces the same quorum and stalls too. Rotating to the lost human
    would make it the sole human, who then acts alone.
  - **One of three equal-weight humans is lost:** the root and the partner rotate the root to the
    lost human, which needs both yes (4 of 6, the others' weight). In general the yes votes, the
    current root's own included, must reach all human weight other than the root's. The partner then rotates the
    root from that human to a fresh key, held to its own weight. The two reachable humans lower the
    quorum. The lost human never acts. The first step stalls if the lost human weighs more than the
    root, since the root and the partner cannot match the others' weight.
- Watch for `ProposalCreated` events whose `target` is the governance module. Read the proposal's
  calldata from `proposals(proposalId)` (its `data` field) and decode it. A `setQuorumHumanYes` you
  did not expect is the one to veto, and any funded human seat can veto before execute.
  `QuorumHumanYesUpdated` is a signal too, but it fires only when `execute` runs, when the veto
  window has already closed. By then the quorum has changed and it is too late to veto.
- The root alone can propose hiring a fresh `newRoot` as an agent node on the low tier, after
  which `OrgRegistry` refuses it as a root (`InvalidRoot`). Veto that hire within
  `lowTierDelay` (1 day by default), or name a seated human whose node already sits directly under
  the root, as step 2 of [Compromised root](#compromised-root) does. A seated human with no node
  can still be hired as an agent node, which makes the rotation revert.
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
