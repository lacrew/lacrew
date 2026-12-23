---
title: "IPolicyModule"
description: "The IPolicyModule interface: how a policy returns ALLOW, DENY or ESCALATE, how modules stack, and how to write your own."
---

The heart of the protocol. Modules stack on a node; first `DENY` wins; any `ESCALATE` routes upward.

```solidity
interface IPolicyModule {
    function check(
        address agent,
        address target,
        uint256 value,
        bytes calldata data
    ) external view returns (Verdict);
    // Verdict: ALLOW | ESCALATE | DENY
}
```

Standard modules (reference contracts):

| Module                   | Verdict behavior                                                                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SpendCapPolicy`         | ESCALATE over per-agent / default cap, or over the per-epoch budget when one is set                                                                |
| `WhitelistPolicy`        | DENY non-whitelisted targets                                                                                                                       |
| `RateLimitPolicy`        | ESCALATE when window count ≥ max (router calls `record`)                                                                                           |
| `CumulativeValuePolicy`  | ESCALATE when settled value in the window would cross the budget (router calls `recordValue`)                                                      |
| `StandingApprovalPolicy` | ESCALATE a new payee, a higher amount than the last approved one, or a new cadence; matching recurring payments ALLOW (router calls `recordValue`) |
| `TimeWindowPolicy`       | DENY outside daily UTC window                                                                                                                      |
| Custom                   | Third-party `IPolicyModule` implementations                                                                                                        |

`PolicyStack` composes modules: **first DENY wins**; any ESCALATE is sticky; else ALLOW.

## Standing approvals for recurring payments

`StandingApprovalPolicy(minIntervalSeconds, toleranceBps)` turns a parent-approved payment into a standing approval for that (agent, payee). A later payment that matches runs without a parent: not above the last approved amount and not earlier than the approved cadence. A new payee, a higher amount or a new cadence escalates whatever its size, and because the reference is the last approved amount rather than a global cap, small raises cannot creep: every step above the reference is approved, then becomes the new reference. The cadence is learned from the second settlement; a late payment keeps it, an approved early one re-baselines it. It is fed by `recordValue` like `CumulativeValuePolicy` (one value recorder per node, bound once with `setRecorder`), and replaces `SpendCapPolicy` on a node whose recurring payees should run autonomously, since in a `PolicyStack` any ESCALATE is sticky.

## Cumulative value budgets

`SpendCapPolicy` bounds one call, so ten calls just under the cap all pass. `CumulativeValuePolicy(maxValue, maxValuePerTarget, windowSeconds)` sums what actually settled instead: it escalates when the next spend would take the agent's value inside the window over `maxValue`, and, when `maxValuePerTarget` is non-zero, over that budget to a single payee. A spend that escalates and is then approved still counts, so an approved overage fills the window it landed in.

The router charges the module through `IValueRecorder.recordValue(agent, target, value)` on every settled spend with value — `setValueRecorder` for the org default, `setNodeValueRecorder` for a node with its own module. As with `RateLimitPolicy`, the recorder is bound once by the deployer (`setRecorder`), and both the global and the node's recorder are protected targets an agent cannot call through the router. The SDK's `deployCumulativeValuePolicy` deploys one with its recorder locked to the org's router; binding it takes `setNodePolicy` plus `proposeSetNodeValueRecorder`.

Windows are anchored at the first settled spend after the previous one lapsed. Value settled without escalation is at most `maxValue` within one window, and at most `2 × maxValue` across any span of `windowSeconds` that straddles two windows.

### In every org by default

`DeployOrg`, `DeployMockOrg` (and so `pnpm local`), the SDK's `deployOrg` and a sandbox org all put a `CumulativeValuePolicy` last in the default stack and bind it as the router's `valueRecorder`. The defaults:

| Parameter           | Default                       | Override (`DeployOrg` / `DeployMockOrg` env) | Override (`deployOrg` / sandbox `genesis`) |
| ------------------- | ----------------------------- | -------------------------------------------- | ------------------------------------------ |
| `maxValue`          | 20 × the default per-call cap | `CUMULATIVE_MAX_VALUE`                       | `cumulativeValue.maxValue`                 |
| `maxValuePerTarget` | 0 (off)                       | `CUMULATIVE_MAX_PER_TARGET`                  | `cumulativeValue.maxValuePerTarget`        |
| `windowSeconds`     | 30 days                       | `CUMULATIVE_WINDOW`                          | `cumulativeValue.windowSeconds`            |

`DeployOrg` refuses a `maxValue` below the default cap, which would escalate the first capped call. The module is one per org, so its per-payee budget applies to every agent and every payee alike, which is why it is off by default. The root is the exception in every deploy: `DeployOrg`, `DeployMockOrg` and `deployOrg` bind it a stack without the budget (the default modules minus `CumulativeValuePolicy`; `DeployOrg` binds it before handing authority to the `GovernanceModule`), because a root has no parent to escalate to and a budget it crossed could only revert (`NoApprover`).

### Setting a per-payee budget

A per-payee budget is the answer to a recurring charge that creeps up in steps each below the cap. Set `maxValuePerTarget` to the amount that was approved for the recurring charge over the window (a 40 USDC monthly seat: 40 USDC per 30 days), and a payee that bills more than that escalates to the parent instead of settling. Since the module's parameters are immutable, a seat gets its own budget as its own stack: `POST /governance/propose-node-stack` with a `cumulative_value` module (`maxValue`, `maxValuePerTarget`, `windowSeconds`) deploys it, proposes `setNodePolicy`, and proposes `setNodeValueRecorder` so the router charges it. A crew blueprint does the same with a seat's `windowBudget`. Raising the approved amount later is a new module and a new proposal, which is the point: the change is approved, not drifted into.

### Per-epoch budget on `SpendCapPolicy`

`SpendCapPolicy` can also budget per epoch, on the payroll cadence of `EpochStreamer`. `setEpochSchedule(epochStart, epochSeconds, defaultBudget)` turns it on (`epochSeconds = 0` turns it off), and `setAgentEpochBudget(agent, budget)` overrides one agent. Both are admin- or governor-gated, like `setAgentCap`. A spend escalates when it is over the per-call cap or when it would take the agent's settled value in the current epoch over its budget.

Epochs are aligned to `epochStart`, not anchored at a spend, so up to twice the budget can settle across one epoch boundary. A new schedule starts a fresh epoch for every agent. The module is fed exactly like `CumulativeValuePolicy`: bind it as the router's value recorder (`setValueRecorder` or `setNodeValueRecorder`) and lock its recorder to the router (`setRecorder`, once). The router has one value recorder per node, so a node budgets either through `SpendCapPolicy`'s epochs (per-agent budgets, governor-adjustable) or through `CumulativeValuePolicy`'s anchored windows (immutable, with a per-payee budget), not both.

### Lifetime value ceiling on a session key

Policies budget the agent. A session key can be bounded on its own: `SessionRegistry.issueScopedTimedBudget(..., maxTotalValue)` caps the value the key may propose over its whole life. The router charges every propose that proceeds, escalated or not, and reverts the one that would cross the ceiling with `SessionTotalValueExceeded`. A leaked key therefore cannot split a large spend into many calls under `maxValue`. `remainingValue(agent, key)` reads what is left. The orchestrator carries only that remainder onto a rotated key.

## Per-node stacks

`EscalationRouter` keeps a default `policy` plus optional `policyOf[node]` overrides (`setNodePolicy`). Propose checks the agent's stack; resolve checks the approver's stack. DeployMockOrg wires a worker stack (time window + whitelist + spend cap + rate limit + cumulative value budget), a manager stack (whitelist + spend cap, no rate limit) and a root stack (the worker stack without the budget).

## TODO

- TODO: Spec module registry + upgrade path via GovernanceModule
- TODO: Publish ABI + abitype package for off-chain preflight
