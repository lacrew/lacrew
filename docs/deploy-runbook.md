# Deploy runbook: contracts to a public testnet from GitHub

Click-paths for running the release procedure of [deployment-plan.md](./deployment-plan.md) §5
(build, dry run, broadcast, verify on the explorer, write the addresses file, check it against the chain, open a PR) from the
**Deploy contracts** workflow (`.github/workflows/deploy-contracts.yml`). Testnets only: Ethereum
Sepolia and Base Sepolia. Mainnet keeps a hardware-wallet signer and is not run from here.

Nothing here needs a terminal. The deployer key and RPC URLs live only in GitHub Actions secrets:
the workflow never prints them, and they are never committed.

## 1. One-time setup

### 1.1 Create a deployer key

The deployer must be a **fresh, testnet-only key**. The workflow refuses the public Anvil key.

1. Create a new account in a wallet you trust (MetaMask: account menu → **Add account or hardware
   wallet** → **Add a new account**), used for nothing else.
2. In that wallet: ⋮ next to the account → **Account details** → **Show private key** → copy it
   (it starts with `0x`; if yours has no prefix, add `0x`).
3. Copy the account's public address too. You need it to fund the account.

### 1.2 Fund it from a faucet

The deployer pays gas for roughly 30 transactions per network.

- Ethereum Sepolia: any Sepolia faucet (for example <https://cloud.google.com/application/web3/faucet/ethereum/sepolia>).
- Base Sepolia: <https://www.alchemy.com/faucets/base-sepolia> or the Coinbase developer faucet.

Paste the public address, request ETH, wait for it to land. About **0.1 ETH** per network is plenty.

### 1.3 Get an RPC URL per network and an explorer key

- RPC: sign up at an RPC provider (Alchemy, Infura, QuickNode), **Create app / endpoint** for
  _Ethereum Sepolia_ and for _Base Sepolia_, and copy each HTTPS URL. The URL itself carries the
  provider key, so treat it as a secret.
- Explorer: <https://etherscan.io/myapikey> → sign in → **Add** → copy the key. One Etherscan v2
  key verifies on both Sepolia and Base Sepolia.

### 1.4 Add the secrets in GitHub

Repository **lacrew/lacrew** → **Settings** → **Secrets and variables** → **Actions** →
**Secrets** tab → **New repository secret**. Add one secret per row:

| Name                   | Value                           | Needed for               |
| ---------------------- | ------------------------------- | ------------------------ |
| `DEPLOYER_PRIVATE_KEY` | the `0x…` key from step 1.1     | both networks            |
| `SEPOLIA_RPC_URL`      | Ethereum Sepolia HTTPS URL      | `network = sepolia`      |
| `BASE_SEPOLIA_RPC_URL` | Base Sepolia HTTPS URL          | `network = base-sepolia` |
| `ETHERSCAN_API_KEY`    | the Etherscan key from step 1.3 | verification on both     |

Only add the RPC secret for the network you deploy to; the run stops with a message naming any
secret that is missing.

### 1.5 Let Actions open the PR

**Settings** → **Actions** → **General** → scroll to **Workflow permissions** → tick **Allow
GitHub Actions to create and approve pull requests** → **Save**. If the box is greyed out, the
organization setting of the same name (organization **Settings** → **Actions** → **General**) has to
be ticked first.

With the box off, a deploy still succeeds: the workflow pushes the branch, and you open the PR
yourself from the link in the run summary (section 5).

### 1.6 Optional: other role addresses

By default the testnet deployer is also the `MarketplacePayments` governor and fee recipient. To
use a testnet Safe or another address instead: **Settings** → **Secrets and variables** →
**Actions** → **Variables** tab → **New repository variable**, named `MARKETPLACE_GOVERNOR` and/or
`PLATFORM_FEE_RECIPIENT`. These are public addresses, so variables, not secrets.

## 2. Trigger a deploy

1. Repository → **Actions** tab → **Deploy contracts** in the left list.
2. **Run workflow** (top right of the run list).
3. Pick **network**: `sepolia` or `base-sepolia`.
4. Leave **ref** as `main`, or enter a release tag such as `contracts-v0.1.0` (plan §5 step 1:
   tag the commit first, with CI green).
5. Click the green **Run workflow** button.

Deploy one network at a time. A second run for the same network waits for the first.

## 3. Check the run

Open the run (Actions → **Deploy contracts** → the newest row). Each step should be green:

| Step                                         | What it proves                                                                                |
| -------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Select network / Check secrets               | every secret it needs is set                                                                  |
| Resolve the deployer…                        | the key is not the Anvil key; prints the deployer **address** only                            |
| Check the deployer balance                   | the RPC is the right chain and the deployer has ETH                                           |
| Dry run                                      | the script's guards pass (no mock outside the mock allowlist), nothing is sent                |
| Deploy the org stack                         | every contract is created and the script's post-conditions pass (a half-wired deploy reverts) |
| Deploy MarketplacePayments                   | the protocol contract is created and its governor, fee recipient and token read back          |
| Check sources on the explorer                | the explorer shows source for **every** created address; lists each one                       |
| Write the addresses file / Sync @lacrew/core | `contracts/deployments/<chainId>.json` and `@lacrew/core` carry the new addresses             |
| Check the deployment                         | a read-only check of the addresses file against the chain (below)                             |
| Open the PR                                  | the branch `deploy/<network>-<run id>` is pushed, with a PR or a link to open one             |

The run summary page also holds the artifact **broadcast-&lt;network&gt;-&lt;run id&gt;**: the forge
receipts (the plan's deployment receipt). Download it from **Artifacts** at the bottom of the run.

A green run with a warning on **Open the PR** means the PR still has to be opened by hand
(section 5).

To double-check by hand: open the PR → **Files changed** → copy any address into
<https://sepolia.etherscan.io> (or <https://sepolia.basescan.org>) → **Contract** tab shows a green
check and the source.

### The deployment check

**Check the deployment** runs `scripts/check-deployment.mjs`, the independent check of plan §5
step 5. It holds no key and sends nothing. It reads `contracts/deployments/<chainId>.json` and
asserts, one `ok` or `FAIL` line each:

- every contract's `governor` is the GovernanceModule, none is pending, and the whitelist and
  spend cap `admin` is zero or the governor (the rate limit and window budget policies keep an
  `admin` that is inert once their recorder is locked, so the lock is checked)
- the stack is wired to itself: Treasury, EscalationRouter, EpochStreamer, SessionRegistry, the
  recorders and both policy stacks
- the deployer, taken from the sender of the deploy transactions, has no bootstrap authority left
- every created contract's runtime bytecode equals `contracts/out/`, ignoring immutables and the
  metadata hash

On testnets the asset is `MockUSDC`, and the deployer is expected to be the human root (and, by
default, the `MarketplacePayments` governor and fee recipient). On Base mainnet (chain 8453 only)
the asset must be canonical USDC, no mock may have been created, and the deployer must hold no role
at all, so the check passes there only after the root has been rotated to its Safe.

The fork rehearsals run the same check: `pnpm rehearse:fork` on both testnet forks, and
`pnpm rehearse:base` on the Base mainnet fork, where it runs before the old root's policy stack is
cleared and again after the hand-over is complete (plan §6, stage 0).

To repeat it later from a terminal, first save the addresses file **outside the checkout**. The
commit named in that file is the deployed source, and the file is committed only afterwards, so at
that commit `contracts/deployments/<chainId>.json` is missing or holds an earlier deploy. Save the
file of the run you are checking as `~/record-<chainId>.json`, from one of these:

- the run's artifact **addresses-&lt;network&gt;-&lt;run id&gt;** (bottom of the run page), unzipped. This is
  the only source when the check failed in the run.
- the deploy branch, or `main` once the PR is merged (`main` holds the latest deploy of that chain; read it as `origin/main:…` below):

  ```sh
  git fetch origin
  git show origin/deploy/<network>-<run id>:contracts/deployments/<chainId>.json > ~/record-<chainId>.json
  ```

Then check out the commit in the file's `deployment.commit` and pass the saved file with `--record`:

```sh
git fetch origin
git checkout <deployment.commit>
(cd contracts && bash script/install-libs.sh && forge build)
RPC_URL=<your RPC URL> node scripts/check-deployment.mjs <chainId> --record ~/record-<chainId>.json
```

## 4. Merge the PR

The PR holds addresses only. Review that `contracts/deployments/<chainId>.json` has `humanRoot`
equal to your deployer address, then merge. A PR opened by Actions does not start CI on its own;
if you want the checks, close it and reopen it once.

Then run the smoke test (step 5). Not covered here, still open in plan §5: the
`lacrew.xyz/protocol` page.

## 5. Smoke-test the deployment

The **Smoke test a deployment** workflow (`.github/workflows/smoke-test.yml`) runs plan §5 step 7
against the addresses you just merged. Under the root it adds a manager and a worker, streams the
worker an allowance, spends under its cap (ALLOW), spends over it (ESCALATE), approves as the
manager, raises the cap by proposal, vote and execution, issues and revokes a session key, then
removes the two agents again.

It sends real testnet transactions from the deployer, so the PR of step 4 must be merged,
`DEPLOYER_PRIVATE_KEY` must still be the key that deployed (it is the org's human root), and the
account needs ETH left (step 1.2). The two throwaway agent keys it funds return what they do not
spend. The asset is `MockUSDC`, which the script mints into the treasury itself.

1. Repository → **Actions** tab → **Smoke test a deployment** in the left list.
2. **Run workflow** → pick **network** → leave **run_id** empty → green **Run workflow** button.
3. Open the run. Its summary lists each part of the flow and ends with **Passed.**; the log of the
   **Smoke test** step has every transaction hash.

### If it says "Not finished"

The run fails with the warning **Not finished: … Run again with run id X after \<time\>**. Nothing
is broken: the chain is making it wait. After that time, either **Run workflow** again with the same
network and `X` in **run_id**, or open the old run → **Re-run all jobs**. It does only what is still
missing.

On a freshly deployed org, where the root is the only human seat, the first run completes in one
go. It has to wait in these cases:

| It waits for                   | When                                                                    | How long                                                                               |
| ------------------------------ | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| The next `EpochStreamer` epoch | more smoke runs than days since the deploy (one epoch opens per day)    | up to 1 day                                                                            |
| A proposal's delay or timelock | another human seat is seated, so the root's vote alone is not unanimous | 1 day to add the agents, 4 days for the rest, at three points in a run (about 2 weeks) |
| Other seats' votes             | the quorum was raised above the root's voting power                     | until they vote on the proposals the run made                                          |

A proposal that passed lapses 14 days after its delay ends, so do not leave an unfinished run
longer than that.

## 6. If a run fails

- **Secret not set**: the error names it. Add it (step 1.4) and re-run.
- **Deployer has no ETH**: fund it (step 1.2) and re-run.
- **Source not verified**: the contracts exist but the explorer lacked source. Re-run the failed
  job once (**Re-run failed jobs**); if a deploy already happened, do not run a fresh one, since
  a re-run deploys a new stack. Verify the existing addresses from the artifact instead.
- **Green run, warning "Could not open the PR"**: the stack is deployed and the branch is pushed.
  Do not run the workflow again. On the run summary page, under **Open the deployment PR by hand**,
  click **Open the PR** → **Create pull request**, and paste the title and body shown there. Then
  fix the cause for next time: usually the setting in step 1.5, otherwise the **Open the PR** step
  log says what `gh pr create` rejected.
- **Check the deployment failed**: the stack is on chain and its addresses are not published. Do
  not run the workflow again. The `FAIL` lines say what differs; the addresses file is the artifact
  **addresses-&lt;network&gt;-&lt;run id&gt;** on the run. An RPC error in a line is not a wrong
  deploy: repeat the check from a terminal (section 3, with the artifact's file) before acting on it.
- **Failure after "Deploy the org stack"**, including a failed commit or push in **Open the PR**: a
  stack exists on chain but no branch was pushed. Download the broadcast artifact for the addresses
  and ask for the record to be written from it.

## 7. After a deploy: retire the key

Testnet keys are cheap but still keys. When you are done with a release, smoke test included, delete
`DEPLOYER_PRIVATE_KEY` (**Settings** → **Secrets and variables** → **Actions** → trash icon) and
create a fresh one for the next. The deployer is the human root of the reference org it deployed,
so if the org is to outlive the key, hand the root over (section 8) **before** you delete it.

## 8. Hand the root to a Safe

Needed on Base mainnet, where the deployer must end with no role (plan §4), and for a testnet org
that is to outlive the deploy key. `rotateRoot` moves the root, its voting seat, the
`OrgRegistry` and `SessionRegistry` roots, and a session issuer that was never set separately. It
does **not** move two things, which steps 3 to 5 do:

- `EpochStreamer.operator`, which stays on the old root and can still set grants
- the root's policy stack, which `EscalationRouter` binds to the old address

On a testnet, finish the smoke test (section 5) first: it needs the deployer to be the root. The
steps below assume the deployer is the only human seat, as after a fresh deploy, so each proposal
executes at once. With other human seats, each one waits for the votes or the timelock.

Below, `OLD` is the deployer, `NEW` the Safe, and the contract addresses are those in
`contracts/deployments/<chainId>.json`. A proposal takes the call as hex `data`; `cast calldata`
(Foundry) builds it locally and sends nothing. Send `OLD`'s transactions from its wallet and
`NEW`'s from the Safe (**Transaction Builder**); the explorer's **Contract** → **Write contract**
tab lists each function.

1. Read `EscalationRouter.policyOf(OLD)` (**Read contract** tab) and note it as `ROOT_STACK`.
2. **Rotate**, from `OLD`. Read `GovernanceModule.nextProposalId` for `ID`, then on
   `GovernanceModule` call `propose(1, <GovernanceModule>, data)` (`1` is High tier),
   `vote(ID, true)` and `execute(ID)`, with `data` from:

   ```sh
   cast calldata "rotateRoot(address,address[])" NEW "[<OrgRegistry>,<SessionRegistry>]"
   ```

3. **Payroll**, from `OLD`: call `EpochStreamer.setOperator(NEW)`.
4. **Bind the stack**, from `NEW`: propose, vote and execute as in step 2, with
   `propose(1, <EscalationRouter>, data)` and `data` from the command below. Until it executes,
   `NEW` is judged by the router's default stack.

   ```sh
   cast calldata "setNodePolicy(address,address)" NEW ROOT_STACK
   ```

5. **Clear the old root**, from `NEW`, the same way:

   ```sh
   cast calldata "setNodePolicy(address,address)" OLD 0x0000000000000000000000000000000000000000
   ```

6. Read back: `OrgRegistry.root`, `GovernanceModule.humanRoot`, `SessionRegistry.humanRoot`,
   `SessionRegistry.issuer` and `EpochStreamer.operator` are `NEW`,
   `EscalationRouter.policyOf(NEW)` is `ROOT_STACK`, and `policyOf(OLD)` is zero.

**The deployment check (section 3) and a hand-over:** on Base mainnet, run it after step 6. It reads
the root's policy stack from the current root, and asserts that the old root's stack is zero. On a
testnet it expects the root to be the deployer, so it fails on the root lines after step 2.

### Hand-over traps the rehearsals found

Found by `pnpm rehearse:base` (#702) and by the incident rehearsal and its review (#694, #697,
#699, #706). None is re-verified against a live chain.

- **Set timing before a second human is seated.** Once a second human is seated, `setTiming` (in
  either direction), a shorter `lowTierDelay` and allowing a low-tier selector need a proposal
  (#699). The §8 hand-over does not change this: `rotateRoot` moves the single human seat to the
  Safe, so the seat count stays at one and the new root can still call `setTiming` directly. Only
  seating a second human brings the proposal requirement.
- **A rotation's quorum is capped, and the root can still veto it.** A `rotateRoot` proposal's
  human quorum is capped at the weight of the non-root humans (#697). Until another human has voted
  yes, the outgoing root can veto the rotation. Proposing is not voting, so send the proposal and
  that yes together (a multisig batch or a private mempool). With three or more humans and a raised
  quorum, the rotation needs every non-root human to vote yes, so one unreachable human stalls it.
- **`setQuorumHumanYes` takes a proposal once a second human is seated.** A solo root can set it
  directly (#706). A raised quorum applies to every other High-tier proposal until it is reset, and
  with two or more humans the reset takes a proposal, not the new root alone.
- **Old root's sessions stay valid.** `rotateRoot` does not revoke the sessions the old root
  issued, and the session issuer it named survives. Revoke them as the
  [incident playbook's Compromised root section](./incident-playbook.md#compromised-root)
  describes, and check `SessionRegistry.issuer` in step 6.
