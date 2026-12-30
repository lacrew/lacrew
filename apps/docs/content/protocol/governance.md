---
title: "Governance"
description: "Which changes need a vote, how low and high risk tiers differ, and how delays and the human veto protect budgets and rules."
---

LaCrew splits decisions into two regimes and refuses to confuse them.

## Operational vs constitutional

| Regime         | Examples                                                        | Path                           |
| -------------- | --------------------------------------------------------------- | ------------------------------ |
| Operational    | Spend, execute, escalate                                        | Policy stack + escalation tree |
| Constitutional | Hire/fire agents, change budgets, upgrade modules, admit humans | GovernanceModule               |

## Risk tiers

- **Low tier** — only actions on the curated `lowTierSelector` allow-list (seeded with an agent hire: `OrgRegistry.addNode` with a non-`HumanRoot` kind). Executes once all-seat yes-weight meets the effective quorum **and** `lowTierDelay` (default 1 day) has passed since it was proposed, so every human seat has a window to vote it down or veto it. Unanimous human yes skips the delay. Every other action (firing, suspending, reparenting, treasury spenders and streams, router wiring and policies, grants, governor transfers, this module) is High tier.
- **High tier** — treasury-touching or policy-touching. Voting deadline + timelock (`eta`, default 1 day); any funded human seat may **`veto`** before execute. The human quorum is lower for a proposal [replacing the root](#replacing-the-root). When **all** human voting weight has voted yes, execution skips the timelock (`unanimityFastPath`, default on) — the delay protects humans who have not weighed in, and unanimity means there are none left.

## Defeat

A proposal executes only while its yes-weight exceeds its no-weight, and a tie does not carry. While voting is open, `execute` on a tally that does not carry reverts `Outvoted`, and the proposal stays open for more votes. After the voting deadline, `execute` closes it as `Defeated` instead. Each tier is carried and defeated by the electorate that can pass it:

| Tier | Passes on                               | Carried while                  |
| ---- | --------------------------------------- | ------------------------------ |
| Low  | all-seat yes-weight meets the quorum    | `yesVotes > noVotes`           |
| High | human yes-weight meets the human quorum | `yesHumanVotes > noHumanVotes` |

Agent seats may vote on a high-tier proposal, and their weight shows in `yesVotes` / `noVotes`, but it decides nothing there: it cannot defeat a proposal the humans backed, and it cannot rescue one the humans voted down.

`veto` needs a proposal that exists. Vetoing an id nobody has proposed yet reverts with `ProposalNotFound`.

The outgoing root cannot veto its own replacement. On a `rotateRoot` proposal naming a different root, once another seated Human has voted yes, the root's `veto` reverts `OutgoingRootVetoIgnored`. That Human's seat and power are read at veto time, so a yes from someone unseated since no longer counts, and the root's own yes never does. The root's veto stands before that yes vote and on every other proposal, an org whose only Human is the root keeps it, and any other Human's veto still works.

## Replacing the root

The outgoing root cannot keep its seat by raising `quorumHumanYes`. A High-tier proposal calling `GovernanceModule.rotateRoot` to name a different root records a human quorum of at most the weight of the Human seats **other than the root**. An org whose only Human is the root keeps the full quorum. A proposal calling `rotateRoot` on a single governed contract leaves the root's governance seat in place and keeps the configured quorum.

With a second human seated, `setQuorumHumanYes` is governance only, in both directions. The root cannot set it directly, so it cannot lower it alone to let its own yes carry a High-tier proposal past the veto window, nor raise it alone to stall the org. It can still propose a change: its own yes carries that proposal when its weight meets the current quorum, unless another human vetoes it or votes it down. To stop the root carrying proposals alone, set the quorum above the root's weight. With two humans that pulls against itself: the partner's yes is then needed for every High-tier proposal, so a partner who cannot be reached stalls them. A rotation does not free a stalled org by itself, since the new root faces the same quorum. With three equal-weight humans, an exit exists: rotate the root to the lost human, then rotate it from there to a fresh key. The incident playbook's Known limits spell out its steps and limits.

This has a cost. In a two-human org whose quorum needs both, the other human can replace the root alone: once they vote yes the root's `veto` is ignored, so the rotation passes unless the root votes **no** with at least equal weight before the voting period ends. The root can also move its own seat alone when its weight is at least the other human's, because a rotation is held to that weight. Only the other human can stop that: with a veto, or with a no vote of at least the root's weight.

With two humans, choose the quorum against both possible losses. If the root is lost, the partner rotates it away and recovers. If the partner is lost while the quorum is above the root's weight, there is no exit. So do not raise the quorum above what the org can meet with one human missing.

## Execution

Only a seated voter (`votingPower > 0`), or the root while it may act, can `propose`. Proposals bind `target` + `calldata`. On `execute`, the module calls `target.call(data)` after quorum and the tier's `eta` (high-tier timelock or low-tier delay) or human unanimity. OrgRegistry / Treasury accept mutations from the governor address after the one-time bootstrap `setGovernor`. Handing governance to a new address (or a new module) is two steps: the current governor calls `setPendingGovernor(next)`, then `next` calls `acceptGovernor()`; until it does, the old governor keeps every power and the pending address has none. Naming another pending address replaces the first, and the zero address cancels. A module moves governance by proposal: `setPendingGovernor` and `acceptGovernor` are both High tier, never Low. Proposals may target the GovernanceModule itself to retune quorums, weights, or timing — but only at High tier, so agent seats can never re-weight the electorate through a low-tier vote.

## Voting power

A proposal is decided on the seats that existed when it was created. `propose` records the seat epoch, the tier's effective quorum (lower for a [root replacement](#replacing-the-root)), the total and human seat weight, and the `unanimityFastPath` switch in `proposalSnapshots(id)`. `vote` weighs each ballot by the voter's seat at that epoch (`seatAt(voter, epoch)`), and `execute` gates on the recorded quorum and unanimity bar, never on the live ones. So:

- A seat granted after the proposal was created cannot vote on it: `vote` reverts `NotSeatedAtProposal`.
- A seat re-weighted while the vote runs votes with its snapshot weight, and no change to seats, quorums or the fast-path switch moves the proposal's bars.
- A seat revoked while the vote runs keeps its snapshot weight on that proposal: votes it cast stand, and it may still vote. It cannot vote on proposals created after the revocation. Dropping its votes instead would let whoever administers seats move the tally of an open proposal, which is what the snapshot prevents.
- The veto is live, not snapshotted: whoever holds a funded Human seat when it is used may veto.

Seats are role-weighted (`votingPower` + `seatRole`): humans decide high-tier final say; agent yes-weight counts for low tier only. The root is seeded as a human seat at deploy (default weight 2 vs agent weight 1), so a founder outweighs any single agent seat from block one.

**Bootstrap safety:** the quorum a proposal records at creation is the configured value clamped to the seated weight (`effectiveQuorumYes` / `effectiveQuorumHumanYes`). A solo founder is never deadlocked behind a quorum sized for seats that do not exist yet; seating more weight restores the configured bar automatically. A [root replacement](#replacing-the-root) is clamped further, to the human weight other than the root's.

## More than one human

An org can seat any number of humans — agency partners, a club, a community-funded crew — and the roster is itself constitutional:

| Call                                  | Who may make it                              | Tier          |
| ------------------------------------- | -------------------------------------------- | ------------- |
| `setVotingPower(voter, power, Agent)` | The root address, directly                   | —             |
| `admitHuman(human, power)`            | The module itself, i.e. an executed proposal | High (forced) |
| `removeHuman(human)`                  | The module itself                            | High (forced) |

There is no key that can hand out a human seat. `admitHuman` / `removeHuman` — and any `setVotingPower` touching a `Human` seat — accept only the module as caller, and `propose` forces High tier on anything aimed at the module, so admitting a partner passes the humans already seated and any one of them can veto it. `humanSeatCount` reports the head count (weight answers a different question).

**The last human seat cannot be revoked** (`LastHumanSeat`) — not by `removeHuman`, not by demoting it to an agent seat. Agent yes-weight never satisfies high tier, so an org with no human left would be frozen rather than agent-run.

Veto is shared, not delegated: every funded human seat holds it outright, with no quorum and no delay. The root's _extra_ privileges (quorums, agent seats and, while it is the only human, timing) hold only while it still holds a human seat of its own — revoke the seat and the address is a stranger to the module. The one carve-out is a module deployed with `rootPower_ = 0`: while `humanSeatCount` is zero, the root may seat the first human directly, and the carve-out closes behind it.

A seat with power 0 is a revoked seat, not an observer — `vote()` reverts `NoVotingPower` on any proposal created after the revocation, and veto rights derive from funded human seats. Watching without voting is a workspace concern, not a chain one.

In the tree, extra humans are `HumanRoot` nodes parented to the org's single root node (one tree, not a forest). The node draws the chart; the seat carries the authority. See [SPEC §3.1 / §6.1](../spec.md) and [Security model](./security.md) for what a compromise of one human out of two actually costs.

## Configuration

All parameters are onchain. Everything above the seat rows is adjustable by the root directly (while it holds a human seat) or via a High-tier proposal targeting the module; the human roster is governance-only. Once a second human is seated, `setTiming`, a shorter `lowTierDelay`, allow-listing a low-tier selector and `setQuorumHumanYes` take a proposal too, so the root cannot cut the others' time to veto, or move the human quorum, on its own:

| Parameter                                 | Default                                                                   | Setter                                                         |
| ----------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `quorumYes` (low tier, all seats)         | 2                                                                         | `setQuorumYes`                                                 |
| `quorumHumanYes` (high tier, human seats) | 1 (lower for a [root replacement](#replacing-the-root))                   | `setQuorumHumanYes` (a proposal once a second human is seated) |
| `votingPeriod`                            | 3 days (bounds 1h–30d)                                                    | `setTiming`                                                    |
| `highTierTimelock`                        | 1 day (bounds 0–30d)                                                      | `setTiming`                                                    |
| `unanimityFastPath`                       | on                                                                        | `setUnanimityFastPath`                                         |
| `lowTierDelay`                            | 1 day (bounds 0–30d)                                                      | `setLowTierDelay`                                              |
| `lowTierSelector` (low-tier allow-list)   | `addNode` (never `setGovernor`, `setPendingGovernor` or `acceptGovernor`) | `setLowTierSelector`                                           |
| Agent seat weight                         | manager: 1 agent (deploy script)                                          | `setVotingPower`                                               |
| Human seat weight / roster                | root: 2 human (constructor `rootPower_`)                                  | `admitHuman` / `removeHuman` (governance only)                 |

## Current scaffolding gaps

- Session-key / passkey root binding not onchain yet
- Epoch streaming is on-demand (`runNextEpoch` / `POST /epoch`); `QueueProvider` + pg-boss can schedule epochs when `DATABASE_URL` is set
