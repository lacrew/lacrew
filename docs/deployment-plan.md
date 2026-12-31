# Contract deployment plan: testnet → mainnet (PRD F0.8 / F1.1 / F1.2 / F1.4)

How LaCrew's contracts get from Anvil to a public testnet and then to Base mainnet without
putting anyone's money at risk. This is a plan, not a runbook: each stage lists what must be
true to enter it, what happens in it, and the evidence that lets it exit. Nothing here has been
executed on a public network yet. As of this writing the only real deployment is `31337.json`.

## 1. What "deploying the contracts" means for LaCrew

Most protocols deploy one set of shared contracts. LaCrew doesn't, and the plan follows from that:

- **Every org is its own stack.** `OrgRegistry`, `GovernanceModule`, `Treasury`,
  `EscalationRouter`, the policy modules, `EpochStreamer` and `SessionRegistry` are deployed
  per org by that org's root: `deployOrg()` in `@lacrew/sdk` (`packages/sdk/src/deployOrg.ts`)
  or `lacrew deploy`. LaCrew never holds keys to a user's org, and there is no shared pool of
  user funds to drain.
- **Nothing is upgradeable.** No proxies, no proxy admin, no `upgradeTo`. Nobody can upgrade a
  live org. The flip side is that **a bug can't be patched in place**. The fix ships as a new
  version, and each org migrates by deploying a fresh stack and moving its treasury. That's why
  the audit gate (F1.2) is a hard gate, not a formality. The plan keeps contracts
  non-upgradeable on purpose. Adding proxies would bring back the admin key the design avoids.
- **What LaCrew itself puts on chain** is small:
  1. **Canonical, verified bytecode**: the exact release the SDK/CLI ships (`@lacrew/core`
     bytecode exports), with source verified on the block explorer so anyone can match an org's
     contracts to an audited release.
  2. **`MarketplacePayments`**: the one protocol-owned contract. It has a `governor` that can
     change `feeBps` and `feeRecipient`, so it needs real key management.
  3. **A reference org per chain**: the stack published as `deployments/<chainId>.json` that docs,
     examples and the cloud sandbox point at.
  4. **Testnet only: `MockUSDC` / `MockWETH`.** These must never reach mainnet (see §3).

So "safe deployment" splits into two problems: **(a) ship bytecode that's correct and provably
the audited bytecode**, and **(b) give the few protocol-owned addresses keys that can't be
lost or stolen through one laptop.**

## 2. Networks

| Stage             | Chain                   | Chain ID      | Purpose                                                       |
| ----------------- | ----------------------- | ------------- | ------------------------------------------------------------- |
| Local             | Anvil                   | 31337         | Dev loop, CI, conformance suite (works today)                 |
| Fork rehearsal    | Anvil `--fork-url` Base | 8453 (forked) | Real USDC, real Safe factories, real gas costs; no real funds |
| Public testnet #1 | Ethereum Sepolia        | 11155111      | PRD-locked first testnet (F0.8)                               |
| Public testnet #2 | Base Sepolia            | 84532         | Same L2 stack as mainnet; second-chain dry run (F1.4)         |
| Mainnet           | Base                    | 8453          | Audited v1 only                                               |

Base Sepolia comes **before** mainnet, not as an optional extra. It's the only testnet that
runs the same OP-stack gas and precompile behaviour as the target chain, and the F1.4 claim
("additional chains are a deployment decision, not a rewrite") is only shown once the scripts
have run unchanged on a second chain.

## 3. Code prerequisites (before any public deploy)

These are gaps in the repo today that make a public deployment unsafe or unrepeatable. They're
tracked as follow-ups in PRD F0.8 / F1.1 / F1.4.

1. [x] **Split the deploy script.** `DeployMockOrg.s.sol` deploys `MockUSDC`, seeds a manager, a
       worker, an x402 target and a funded treasury. That's right for a demo and wrong for a release.
       Add a production script (e.g. `DeployOrg.s.sol` plus `DeployProtocol.s.sol` for
       `MarketplacePayments`) that:
   - takes the **asset address from per-chain config** (canonical USDC on Base
     `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`; Circle's testnet USDC or `MockUSDC` on
     testnets) and **refuses to deploy a mock on any chain listed as mainnet**. The guard is an
     allowlist of mock chain IDs, not a guess about whether the chain looks like a mainnet. This
     matches the stance `relayRootSafeDeployment` already takes.
   - takes every role address (`HUMAN_ROOT`, `PLATFORM_FEE_RECIPIENT`, `MarketplacePayments`
     governor) explicitly, with **no `msg.sender` fallback** off Anvil.
   - ends with **post-condition assertions** in the same script run, so a half-wired deploy
     reverts instead of being published (see §5).
     **Done:** `1ddd997` adds `DeployOrg.s.sol`, `DeployProtocol.s.sol` and `DeployConfig.sol`: mock-chain allowlist (31337, 11155111, 84532), Base pinned to canonical USDC, explicit roles, post-condition checks in the same run. `DeployOrg` needs the broadcaster to be `HUMAN_ROOT` (the registry only lets the root bind its governor); rotate the root to a Safe afterwards with `rotateRoot`.
2. [x] **Close the deployer's leftover authority.** `WhitelistPolicy` and `SpendCapPolicy` keep
       `admin` (the deployer) as a **permanent co-admin** next to the governor. Before an audit, admin
       should be dropped (set to zero) when `setGovernor` binds, the same way `Treasury` and
       `EscalationRouter` stop honouring `deployer` once a governor is set. Otherwise whoever ran the
       deploy keeps the power to widen the whitelist and raise caps forever.
       **Done:** `a1a7261` (`setGovernor` zeroes `admin` on `WhitelistPolicy` and `SpendCapPolicy`; `RateLimitPolicy` admin is inert once `setRecorder` locks).
3. [x] **Resolve the open F1.1 enforcement items** the audit would otherwise rediscover: passed
       proposals with no execution expiry; a re-added agent address reviving its old pending intents;
       governance tier chosen by the proposer for most payloads.
       **Done:** governance tier gate `132b94f` (#628); intent expiry and node generations `d618058` (#649); execution expiry for passed proposals `ba06850` (`EXECUTION_WINDOW`, 14 days).
4. [x] **Add the missing RPC/explorer entries.** `contracts/foundry.toml` only lists `base_sepolia`
       and `base`. Add `sepolia` (and an Etherscan v2 key) so `forge script --verify` works on the
       PRD's first testnet without hand-passed flags.
       **Done:** `3d2c8f2` adds `sepolia` and Etherscan v2 entries (`ETHERSCAN_API_KEY`) for Sepolia, Base Sepolia and Base.
5. [x] **Make builds reproducible.** `solc_version = 0.8.28`, `via_ir = true` and
       `optimizer_runs = 200` are pinned in `foundry.toml`. Also pin forge-std and OpenZeppelin by tag
       (CI already does `forge-std@v1.16.2`, `openzeppelin-contracts@v5.3.0`) and record the Foundry
       version in each deployment record. `via_ir` output can change across compiler patch versions,
       and verification fails silently if the settings drift.
       **Done:** `3d2c8f2` pins Foundry (CI `v1.9.0`), `evm_version`, and the lib tags in `script/install-libs.sh`; `script/build-record.sh` prints the toolchain record for each deployment.
6. [x] **Decide the emergency story before the audit.** There's no root withdrawal.
       Containing an incident means pausing, revoking session keys (`SessionRegistry`), zeroing
       grants, and deactivating nodes (`OrgRegistry.setActive`). `setActive` is governor-only, so
       the root can't call it directly: it takes a High-tier proposal. Either write down how funds
       are recovered and rehearse it, or add an explicit root-only exit and have it audited. Don't
       decide this after mainnet.
       **Done:** decision and steps in [incident-playbook.md](./incident-playbook.md) (`7c60010`); code is the pause `05e4849` and High-tier `withdraw` `bfe5750`, which gives the org a proposal-gated exit. The fork rehearsal is automated (stage 0); the live one stays in stage 2.

## 4. Keys and roles

| Role                                      | Who holds it    | Testnet                                                | Mainnet                                                                                                                                                                                                                  |
| ----------------------------------------- | --------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Deployer** (pays gas, sends create txs) | Ops             | Fresh key from `pnpm wallet:new`, funded from a faucet | Fresh key **per release**, funded with just enough ETH, kept on a hardware wallet (`forge script --ledger` / `--trezor`), emptied and retired afterwards. **Never** the Anvil key: the CLI already refuses it off Anvil. |
| **Org human root** (reference org)        | LaCrew team     | Testnet Safe or EOA                                    | **Safe**, 2-of-3 hardware signers, not the deployer                                                                                                                                                                      |
| **`MarketplacePayments` governor**        | LaCrew          | Testnet Safe                                           | **Safe**, 2-of-3 (or 3-of-5) hardware signers on separate devices and people. Later: behind a timelock so a fee change is visible before it applies.                                                                     |
| **`PLATFORM_FEE_RECIPIENT`**              | LaCrew treasury | Any                                                    | A Safe, never an EOA                                                                                                                                                                                                     |
| **User org roots**                        | The user        | n/a                                                    | Their own root (passkey Safe by default, F1.3). Never touched by LaCrew.                                                                                                                                                 |

Rules:

- **The deployer ends with no authority.** Every bootstrap power the deployer has (Treasury and
  Router setters before `setGovernor`, `RateLimitPolicy.setRecorder`, the policy `admin`) is
  either handed to the GovernanceModule inside the same script or revoked. Stage exit includes a
  read-back proving it (§5).
- **Mainnet signing happens in a UI on a hardware device.** Safe transactions go through the Safe
  web app with each signer checking the calldata on their own device. Deploys go through
  `forge script --ledger` from a clean checkout of the release tag. No private key goes in a
  `.env` for mainnet.
- **Secrets stay out of the public repo.** RPC URLs and explorer keys live in the operator's
  environment or GitHub Actions secrets. The deployment JSON (public) holds addresses only.

## 5. Every deploy, every network: the release procedure

1. **Tag the commit.** `contracts-vX.Y.Z` on `main`, with CI green (tests, invariants, gas
   snapshot, Slither `--fail-high`, conformance). Mainnet tags must equal the audited commit, or
   the audited commit plus fixes the auditor reviewed.
2. **Build from a clean checkout of the tag.** Record `forge --version`, the solc version, and the
   runtime bytecode hash of each contract.
3. **Dry run against a fork** of the target chain: `forge script … --fork-url $RPC` with **no**
   `--broadcast`. Check the planned transactions, total gas, and that every address in the plan
   is the one intended (asset, roots, fee recipient).
4. **Broadcast** with `--slow` (one tx at a time; see the comment in `apps/cli/src/index.ts`) and
   `--verify`. Keep the `broadcast/` run file as the deployment receipt.
5. **Post-deploy assertions** (in the script, and repeated by an independent read-only check):
   - every contract's `governor` is the GovernanceModule, and policy `admin` is zero or the
     governor
   - `Treasury.token()` is the chain's canonical USDC (mainnet), never a mock
   - `EscalationRouter.treasury`, `rateRecorder` and `sessionRegistry` point at the stack just
     deployed, and `RateLimitPolicy.recorder` is the router
   - the deployer appears in no role
   - on-chain runtime bytecode equals the tagged build's artifacts (`cast code` vs `out/`,
     ignoring immutables and the metadata hash)

   **The independent check:** `scripts/check-deployment.mjs <chainId>` (`pnpm check:deployment`),
   run by the deploy workflow and the fork rehearsal ([runbook](./deploy-runbook.md) §3).

6. **Publish.** Commit `deployments/<chainId>.json` with the commit hash, tag, block number and
   tx hashes. Run `sync-abis` so `@lacrew/core` resolves the real addresses instead of the
   placeholders in `11155111.json` / `84532.json`. Update `lacrew.xyz/protocol` (F2.14) with the
   addresses, explorer links and audit status.
7. **Smoke-test the full flow** on the new chain: org creation → allowance streaming → ALLOW spend
   → ESCALATE → approval → proposal → vote → execution, plus session-key issue and revoke. This is
   the F0.8 exit criterion. Automate it as a CI job that runs against a chain ID on demand, so the
   same job proves testnet and mainnet.
   **Automated for testnets:** `scripts/smoke-test.mjs <chainId>` (`pnpm smoke`), run by the
   **Smoke test a deployment** workflow and, on forks, by the fork rehearsal. With the root as the
   only human seat it finishes in one run; otherwise it resumes across the governance delays
   ([runbook](./deploy-runbook.md) §5). It refuses mainnet chain ids.

Steps 3–7 should end up as a **manually-dispatched GitHub Actions workflow**
(`workflow_dispatch` with `chain` + `tag` inputs) for testnets. Then nobody has to remember the
flags, and the run log is the audit trail. Mainnet keeps a human holding a hardware key in the
loop, but runs the same script with the same assertions.

### Handing the root over

`DeployOrg` leaves the deployer as the root. A High-tier `rotateRoot` proposal moves the root, its
voting seat and the `OrgRegistry` and `SessionRegistry` roots to the Safe, and two things stay
behind. The hand-over is complete only when both are moved too:

- **Payroll:** the deployer is still `EpochStreamer.operator`. It calls `setOperator(newRoot)`.
- **Root policy stack:** it is still bound to the deployer. The new root proposes
  `EscalationRouter.setNodePolicy(newRoot, rootStack)`, then `setNodePolicy(oldRoot, address(0))`
  to clear the old one.

Click-paths, and when to run the §5 step 5 check: [runbook](./deploy-runbook.md) §8.

## 6. Stages, entry and exit

### Stage 0: Fork rehearsal (no public chain)

- **Do:** run the production script (§3.1) against an Anvil fork of Base mainnet using real USDC
  and the real Safe factories. Rehearse the whole release procedure (§5), including the
  incident playbook (§3.6) and a v1→v1.1 migration (deploy a new stack, move the treasury).
- **Exit:** every §5 assertion passes. The migration moves 100% of a funded treasury.
- **Automated today:** `pnpm rehearse:fork` (`scripts/fork-rehearsal.mjs`) forks Ethereum Sepolia
  and Base Sepolia into local Anvils, runs `DeployOrg` and `DeployProtocol` with `--broadcast`
  from a freshly generated, fork-funded key, then runs the §5 step 5 check
  (`scripts/check-deployment.mjs`) on each fork, and, if that passes, the §5 step 7 smoke test
  (`scripts/smoke-test.mjs`). The
  `Fork rehearsal` workflow runs it on changes to `contracts/src`, `contracts/script` and
  `contracts/foundry.toml`. The same workflow then runs `pnpm rehearse:incident`
  (`scripts/rehearse-incident.mjs`), the incident playbook on an Ethereum Sepolia fork.
  `pnpm rehearse:migration` (`scripts/rehearse-migration.mjs`) covers the v1→v1.1 migration on a
  Base Sepolia fork, run by hand. `pnpm rehearse:base` (`scripts/rehearse-base.mjs`) runs the
  release deploy on a Base mainnet fork with canonical USDC, run by hand. Neither the migration
  nor the Base rehearsal is in CI. What each one asserts and found is logged below.

#### Stage 0 rehearsal log

No rehearsal was run for this log. Each entry comes from the merged PRs' descriptions and from the
scripts and their headers, read at this commit. Nothing here is a fresh run.

- **Release deploy, testnet forks** (`pnpm rehearse:fork [-- sepolia | base-sepolia]`; no PR is
  named for it in the sources read; in CI through the `Fork rehearsal` workflow).
  - _Asserts:_ the fork reports the expected chain id; `DeployOrg` and `DeployProtocol` run with
    `--broadcast` from a fresh key on the fork; `check-deployment.mjs` passes on the record; the
    smoke test passes on the same record. The smoke test runs only if the check passed.
  - _Found:_ nothing recorded in the PRs read. Env: `SEPOLIA_FORK_URL`, `BASE_SEPOLIA_FORK_URL`.
  - _Open:_ the default Sepolia RPC (`publicnode`) failed its TLS handshake from one developer's
    machine (#694); `SEPOLIA_FORK_URL=https://sepolia.drpc.org` was used there.
- **Incident playbook** (`pnpm rehearse:incident [-- base-sepolia]`, Ethereum Sepolia fork by
  default; in CI as its own step of `Fork rehearsal` since #701). Scenario source:
  `scripts/rehearse-incident.mjs` (on `main`).
  - _Asserts:_ contain and recover (pause, revoke the session key, zero payroll grants, deactivate
    a node, revoke allowances, withdraw, unpause, veto and timelock and expiry paths); a second
    human rotates a compromised root and removes what the old key still holds. Each blocked action
    is checked for its custom error (`eth_call`) and as a mined transaction that fails.
  - _Found (#694, its review, and the fixes merged from it):_
    - `OrgRegistry.setActive` is governor-only after `DeployOrg`, so deactivating a node is a
      High-tier proposal; revoking the session is the immediate cut-off.
    - Payroll grants survive an unpause unless zeroed.
    - Proposals need an explicit `vote`; a unanimous human yes skips the timelock. An expired
      `execute` does not revert.
    - `rotateRoot` leaves the old key's sessions valid and keeps it as `EpochStreamer` operator.
      Rotation needs a second human seated first.
    - A pause does not stop over-cap intents being queued or a `Treasury.withdraw` proposal
      executing.
    - A root acting alone could shorten the timing to a one-hour veto window or give an unseated
      `newRoot` an agent seat so the rotation reverts. Fixed by #699: once a second human is seated,
      `setTiming`, a shorter `lowTierDelay` and allowing a low-tier selector are governance-only,
      and rotation turns an agent seat on `newRoot` into the human seat it moves.
    - A root could raise the human quorum so that a rotation could not pass. Fixed by #697: a
      `rotateRoot` proposal's human quorum is capped at the other humans' weight. Fixed by #706:
      once a second human is seated, `setQuorumHumanYes` takes a proposal, and a solo root can
      still set it directly (`contracts/src/GovernanceModule.sol:480`; the rehearsal asserts the
      root is blocked, `scripts/rehearse-incident.mjs:568-575`).
  - _Known, still present:_
    - A session issuer the old key named survives rotation; the rehearsal asserts it
      (`scripts/rehearse-incident.mjs:745-748`). The playbook's clean-up step calls
      `setIssuer(newRoot)` ([incident playbook](./incident-playbook.md#compromised-root)).
    - Until another human has voted yes, the outgoing root can veto its own `rotateRoot` proposal.
      `GovernanceModule.veto` blocks it only after that (`contracts/src/GovernanceModule.sol:697`).
      Send the proposal and the other human's yes together.
  - _Playbook:_ [`incident-playbook.md`](./incident-playbook.md) on `main` already covers the
    findings above, including revoking the old root's sessions
    ([Compromised root](./incident-playbook.md#compromised-root)). PR #694 is still open and
    conflicting; I did not diff its playbook changes against `main`, so anything it adds beyond the
    rehearsal is not listed here.
- **v1 to v1.1 migration** (`pnpm rehearse:migration`, Base Sepolia fork, env
  `MIGRATION_FORK_URL`, `MIGRATION_PORT`; #692, merged). Not in CI.
  - _Asserts:_ the v1 treasury is empty after the move; v1.1 holds exactly the same amount. With v1
    paused, v1 refuses a worker's payment, the pending intent, a direct spend and the next payroll
    run (`EmptySchedule`). With the pause lifted, the first three revert with
    `InsufficientAllowance`, and a new `streamAllowance` from v1 governance reverts with
    `InsufficientTreasury`. The rehearsal fails when a copy withdraws one unit short.
  - _Found:_ the contracts can move the whole balance with no contract change. Allowances must be
    revoked first, since `withdraw` moves only the unreserved balance. `withdraw` takes a fixed
    amount and deposits stay open, so a deposit between propose and execute stays behind and needs
    another proposal; depositors must be told the new address. With one human, proposals execute
    at once; with more seats, expect the voting period and timelock.
  - _Open:_ not in CI. Both stacks are built from the checked-out contracts; there is no v1.1
    bytecode yet.
- **Base mainnet fork, real USDC** (`pnpm rehearse:base`, env `BASE_FORK_URL`,
  `REHEARSAL_PORT`; #702, merged, replacing #693). Not in CI.
  - _Asserts:_ `DeployOrg`, `DeployProtocol` and `DeployMockOrg` refuse to deploy a mock on 8453,
    and `DeployOrg` refuses a non-canonical asset; `DeployOrg` and `DeployProtocol` run with
    `--broadcast` from a fresh key; the root and the payroll operator move to a throwaway address;
    the treasury is funded with 100,000 canonical USDC; the §5 step 5 post-conditions and each
    contract's runtime bytecode against the build of that run. `checkDeployment` runs twice: once
    after `rotateRoot`, `setOperator` and the new root's stack are bound, but before the old root's
    policy stack is cleared (only that clearing may fail there), and once after the hand-over is
    complete (every check must pass).
  - _Found:_ `DeployMockOrg` had no chain guard and deployed `MockUSDC` on the Base fork; it now
    calls `DeployConfig.requireMockAllowed` (one test added). `rotateRoot` alone leaves the deployer
    as `EpochStreamer.operator` and leaves the root's policy stack bound to the old address; the
    script calls `setOperator` and `setNodePolicy` (see [runbook](./deploy-runbook.md) §8). The
    check read the old root's stack on mainnet, which broke after the hand-over; #703 (merged) reads
    it from `OrgRegistry.root` and asserts the old stack is zero.
  - _Open:_ the stand-ins for the Safes are EOAs, so real Safe contracts are unverified here; no
    explorer bytecode verification; not in CI; `check-deployment` has not been run against a live
    Base chain (by design, #703).

### Stage 1: Ethereum Sepolia (F0.8)

- **Enter:** §3.1, §3.2 and §3.4 merged.
- **Do:** deploy the reference org and `MarketplacePayments`, verify sources, publish addresses,
  point the docs and the cloud sandbox at them. Run the smoke flow and leave the orchestrator and
  examples running on it.
- **Exit:** smoke flow green. About **2 weeks of soak** with real usage (design partners, example
  crews) and no contract-level finding. Indexer and Guardian alerts tested against real events.

### Stage 2: Base Sepolia (F1.4 second-chain dry run)

- **Do:** the same tag, the same script, no code change, only config. Rehearse the incident
  playbook live: revoke a session, deactivate a node with a High-tier proposal, and recover funds
  with a High-tier `Treasury.withdraw` proposal.
- **Exit:** smoke flow green on the second chain with zero diffs to contract or script code.

### Stage 3: Freeze and audit (F1.2)

- **Enter:** contracts feature-complete for v1 (the F0.2–F0.7 gaps closed), §3.3 and §3.6
  decided, stage 1 soak clean.
- **Do:** freeze a commit and send it, along with SPEC.md, SECURITY.md, the invariant suites and
  this plan, to the audit firm. Every fix lands as its own PR and gets reviewed by the auditor as
  a diff. Testnets redeploy from the post-fix tag and repeat the stage 1 smoke test.
- **Exit:** final report with every High and Medium fixed or explicitly accepted, published in the
  repo and on `lacrew.xyz/protocol`. Open a bug bounty (e.g. Immunefi) scoped to the audited tag
  **before** mainnet, not after.

### Stage 4: Base mainnet, guarded launch (F1.4)

- **Enter:** the go/no-go checklist (§7) is all yes.
- **Do:** run the §5 procedure with the hardware-wallet deployer from the audited tag. Then
  hand the reference org's root to its Safe (§5, "Handing the root over"), hand `MarketplacePayments` governance to the Safe and confirm the handoff with a Safe
  transaction.
- **Guardrails for the first weeks:** the cloud only offers mainnet to design partners. The
  SDK/CLI show a per-org treasury guidance cap (e.g. "beta: keep under $X"). Default spend caps
  in templates stay low. Guardian alerts route to the team. This is a product limit, not a
  contract limit, because the contracts must not grow an admin switch for it.
- **Exit:** about 4 weeks without incident. Then lift the guidance cap and open mainnet to all
  tenants.

### Stage 5: Steady state and new chains

- Each new EVM chain repeats stages 1→2→4 for that chain (its testnet, then mainnet) with the
  **same audited tag**. A contract change means a new tag, an audit of the diff, and a new
  version. Orgs on older versions keep working (nothing is upgradeable) and migrate when they
  choose.
- Monitoring: Guardian/indexer alert on governor changes, fee changes on `MarketplacePayments`,
  and unexpected large treasury outflows on the reference orgs.

## 7. Mainnet go/no-go checklist

- [ ] Audit report published; every High/Medium resolved or accepted in writing
- [ ] Deployed tag equals the audited commit (+ auditor-reviewed fixes only)
- [ ] Bug bounty live
- [x] Production script refuses mocks on chain 8453; asset is canonical USDC (`pnpm rehearse:base`, #702)
- [x] Policy `admin` drops to zero on governor bind; the deployer holds no role after deploy
- [ ] Ethereum Sepolia and Base Sepolia both deployed from the same tag, smoke flow green, soak clean
- [ ] Fork rehearsal of a version migration moved the full treasury (fork only, `pnpm rehearse:migration`, #692; not in CI)
- [ ] Incident playbook written and rehearsed on testnet (fork only so far, `pnpm rehearse:incident`; the live rehearsal is stage 2)
- [ ] Deployer is a hardware wallet. Protocol roles are Safes with ≥2 hardware signers.
- [ ] Post-deploy assertion script and bytecode-match check ready to run
- [ ] `lacrew.xyz/protocol` ready to show addresses, verification links and the audit
