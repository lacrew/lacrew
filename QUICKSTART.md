# Quickstart: a capped spend and an escalation, on your machine

About ten minutes, on a local Anvil chain, with no accounts and no funds. You finish with two spends by one agent: one **under** its cap that goes through alone, and one **above** its cap that stops and waits for its manager. In this local demo you approve it yourself, with the manager's key.

Every step shows the command, what the output should look like, and what to do when it does not. Output is real: it was captured from a fresh clone and a fresh Anvil (see [How this was verified](#how-this-was-verified)). Long fields are cut with `…`; transaction hashes, session key addresses, ports and process ids will differ on your machine, the addresses below will not (Anvil is deterministic).

> **Do not use funds.** The keys in `.env` are Anvil's public test keys. Never use them on a funded network. The contracts have had an internal audit, not an external one, and are not deployed to a public network. See [docs/security/audit-2026-11.md](https://github.com/lacrew/lacrew/blob/main/docs/security/audit-2026-11.md).

Not on a local chain? The Sepolia path is [coming soon](#sepolia-coming-soon).

## 0. Prerequisites

| Tool    | Version                              | Check             |
| ------- | ------------------------------------ | ----------------- |
| Node.js | 22.12 or newer                       | `node -v`         |
| pnpm    | 12.23.0, as pinned in `package.json` | `pnpm -v`         |
| git     | any                                  | `git --version`   |
| Foundry | any recent release                   | `anvil --version` |

Install the pinned pnpm with `npm install -g pnpm@12.23.0`. (The `corepack` bundled with Node 22.12 fails with `Cannot find matching keyid`, so `corepack enable` is not enough there.) Install Foundry with [foundryup](https://book.getfoundry.sh/getting-started/installation). Docker is not needed.

`pnpm local` in the next step checks all of this first and prints the install command for anything missing, so you can also just run it and read the message.

## 1. Clone

```bash
git clone https://github.com/lacrew/lacrew.git
cd lacrew
```

Expected: a `lacrew/` directory. Nothing else to do.

## 2. Set up everything with one command

```bash
pnpm local
```

This installs dependencies, creates `.env` from `.env.example` (never overwriting one), installs the Solidity libraries, builds, starts Anvil in the background, and deploys a mock org. It takes about 30 seconds on a warm package cache and a few minutes cold. Seven numbered steps scroll past; the end of the output should look like this:

```text
[6/7] Starting a local chain (Anvil)
  Anvil is up on http://127.0.0.1:8545 (pid 10295, log .local/anvil.log).
[7/7] Deploying a mock org
Deploying MockOrg via forge script → http://127.0.0.1:8545
Compiling 63 files with Solc 0.8.28
Compiler run successful!
Script ran successfully.
…
Wrote .lacrew/deployments-31337.json
{
  "chainId": 31337,
  "humanRoot": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  "manager": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  "mockUSDC": "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  "worker": "0xCcBcac53a38c585bA0caf2270dd2d906f14dac88",
  "x402Target": "0xC7240d92d1bd7114fB3eeaDC9934d11AaCebe27a",
  …
}

Deploy complete. Run: pnpm --filter @lacrew/cli exec tsx src/index.ts org --rpc http://127.0.0.1:8545
…
LaCrew is set up locally: Anvil on http://127.0.0.1:8545, a mock org deployed.
```

You now have an org of three: a human root, a **manager** agent, and a **worker** agent whose per-spend cap is 50 USDC. "USDC" is a mock token deployed on your Anvil.

**If it does not look like that:** see [Troubleshooting](#troubleshooting). The first message names the fix, and re-running `pnpm local` is safe: it picks up where it stopped and reuses a running Anvil.

The `Deploy complete` line is a command you can paste as it is, from the `lacrew/` directory. It prints the three seats of the org. Every CLI call in this guide uses that same long `pnpm --filter @lacrew/cli exec tsx src/index.ts …` form.

## 3. Start the orchestrator

Open a **second terminal** in the same `lacrew/` directory and leave it running:

```bash
pnpm dev
```

Expected, after a few seconds:

```text
@lacrew/orchestrator:dev: [@lacrew/orchestrator] LACREW_ORCH_TOKEN is unset: every route is open to anything that can reach this port on every interface. Set it (and LACREW_ORCH_HOST=127.0.0.1 for a local demo) before ex…
@lacrew/orchestrator:dev: [@lacrew/orchestrator] onchain server listening on :8788 (chain 31337) queue=memory epoch=0 * * * * model=memory auth=off db=off migrations=skipped
```

The `LACREW_ORCH_TOKEN is unset` line is expected on a local demo. The line that matters is `onchain server listening on :8788 (chain 31337)`.

Back in your **first terminal**, confirm it:

```bash
curl http://127.0.0.1:8788/health
```

Expected (cut): `{"ok":true,"service":"lacrew-orchestrator","mocked":false,"mode":"onchain","ledger":"chain","chainId":31337,"chain":{"reachable":true,"chainId":31337}, …}`

- **`"mode":"unavailable"`:** the orchestrator cannot see the chain. Anvil is not running or `.env` is missing; re-run `pnpm local`, then restart `pnpm dev`.
- **`EADDRINUSE` in the `pnpm dev` terminal:** another orchestrator already holds `:8788`, and it is the one answering. See [Troubleshooting](#troubleshooting).

## 4. Read the cap

```bash
curl http://127.0.0.1:8788/org
```

Expected (cut to the worker, the last node):

```json
{
  "account": "0xCcBcac53a38c585bA0caf2270dd2d906f14dac88",
  "kind": "worker_agent",
  "parent": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  "active": true,
  "allowance": {
    "token": "0x5FbDB2315678afecb367f032d93F642f64180aa3",
    "remaining": "200000000",
    "grant": "200000000",
    "cap": "50000000",
    "epoch": 0
  }
}
```

Amounts are in the token's smallest unit and USDC has 6 decimals, so `50000000` is **50 USDC**. The worker has **200 USDC** to spend in total (`grant`) but no single spend may exceed **50 USDC** (`cap`). Above the cap, the spend climbs to its manager.

## 5. A spend under the cap

The worker pays 30 USDC to the x402 target, using the addresses from step 2:

```bash
pnpm --filter @lacrew/cli exec tsx src/index.ts propose \
  0xCcBcac53a38c585bA0caf2270dd2d906f14dac88 \
  0xC7240d92d1bd7114fB3eeaDC9934d11AaCebe27a \
  30000000 \
  --rpc http://127.0.0.1:8545
```

Expected:

```json
{
  "sessionId": "1",
  "keyAddress": "0x455d8E774D3Ec30AfeFC4Cb9EBA54bd4945707C5",
  "maxValue": "200000000",
  "allowedTarget": "0xC7240d92d1bd7114fB3eeaDC9934d11AaCebe27a",
  "intentId": null,
  "verdict": "ALLOW",
  "txHash": "0x6730c41c121c004efba3a46f9f71cd29442a4331e30c8ec2e0623878addd4e66"
}
```

**`"verdict": "ALLOW"` is the point:** 30 USDC is under the 50 USDC cap, so it paid out at once with no human involved. `"intentId": null` is right: an intent is only opened when a spend escalates, and this one did not. `keyAddress` is a short-lived session key the worker used; it never held the root key.

If your addresses differ from the ones above (the deploy was not on a fresh Anvil), use the `worker` and `x402Target` printed in step 2, or read them from `apps/cli/.lacrew/deployments-31337.json`.

## 6. A spend above the cap

The orchestrator's `/tick` makes the worker try to spend **75 USDC**, which is over the 50 USDC cap:

```bash
curl -X POST -H 'content-type: application/json' -d '{}' http://127.0.0.1:8788/tick
```

Expected (cut):

```json
{
  "session": { "agent": "0xCcBcac53a38c585bA0caf2270dd2d906f14dac88", "keyId": "2", "revoked": false, … },
  "intentId": "1",
  "verdict": "ESCALATE",
  "txHash": "0x734aca17a1fa0836b2f7cd4d74cfd53b74fb9af82af649e3606bf3e21cb45646"
}
```

**`"verdict": "ESCALATE"` is the point:** the contracts did not pay. Note the `intentId` (here `"1"`). See what is waiting:

```bash
curl http://127.0.0.1:8788/intents
```

Expected (cut): one intent, still unresolved, waiting on the manager:

```json
{
  "intents": [
    {
      "id": "1",
      "agent": "0xCcBcac53a38c585bA0caf2270dd2d906f14dac88",
      "target": "0xC7240d92d1bd7114fB3eeaDC9934d11AaCebe27a",
      "value": "75000000",
      "awaitingApprover": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      "resolved": false,
      "approved": null,
      "verdict": "ESCALATE",
      "simulation": { "status": "warning", "warnings": ["Spend requires manager/root approval (cap or whitelist escalation).", "Approval dry-run succeeded (eth_call)."], … }
    }
  ]
}
```

**If it does not look like that:**

- **`415 Unsupported Media Type` / `{"error":"content_type_must_be_json"}`:** you left out `-H 'content-type: application/json'`. `/tick` requires it.
- **`503` or `"error":"chain_unavailable"`:** the orchestrator is not in onchain mode; see step 3.
- **`{"intents":[]}` straight after a tick:** you are talking to a different orchestrator than the one that ticked, or the intent was already approved. Settled intents are not listed.

## 7. Approve it as the manager

`awaitingApprover` is the manager, so the manager's key signs the approval. The CLI reads that key from `.env`:

```bash
pnpm --filter @lacrew/cli exec tsx src/index.ts approve 1 --rpc http://127.0.0.1:8545
```

Replace `1` with the `intentId` from step 6. Expected:

```json
{
  "intent": {
    "id": "1",
    "agent": "0xCcBcac53a38c585bA0caf2270dd2d906f14dac88",
    "target": "0xC7240d92d1bd7114fB3eeaDC9934d11AaCebe27a",
    "value": "75000000",
    "data": "0x",
    "awaitingApprover": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    "resolved": true,
    "approved": true,
    "verdict": "ALLOW"
  },
  "escalated": false,
  "txHash": "0x1110bde3f9a99903ce1908a2dd50fd6568cd6d8709f64f9d361a953ee8d1d159"
}
```

`"resolved": true, "approved": true, "verdict": "ALLOW"` means the escalation is closed and the 75 USDC moved.

**If it does not look like that:**

- **`IntentAlreadyResolved(uint256 intentId)`:** that intent was already approved. Run `curl http://127.0.0.1:8788/intents` for the ones still waiting.

## 8. Check the result

```bash
curl http://127.0.0.1:8788/intents
curl http://127.0.0.1:8788/org
```

Expected: `{"intents":[]}` (nothing is waiting), and the worker's allowance now reads `"remaining":"95000000"`: 200 − 30 − 75 = 95 USDC left. The target holds 105 USDC in total, which you can confirm with `cast`:

```bash
cast call 0x5FbDB2315678afecb367f032d93F642f64180aa3 "balanceOf(address)(uint256)" 0xC7240d92d1bd7114fB3eeaDC9934d11AaCebe27a --rpc-url http://127.0.0.1:8545
```

```text
105000000 [1.05e8]
```

That is the whole loop: **30 USDC under the cap passed alone; 75 USDC over it waited for the manager's approval, then passed.**

Stop the orchestrator with Ctrl-C in its terminal, and the chain with:

```bash
pnpm local:stop
```

Expected: `Stopped Anvil (pid …).`

## Troubleshooting

These are the snags a first run actually hit, from the internal quickstart audit and a re-walk of this page.

| You see                                                                                                                                | Cause                                                                                         | Fix                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Node 20.19.0 is too old — LaCrew needs Node >= 22.12.`                                                                                | Older Node. Also shows up as engine warnings during `pnpm install`.                           | `nvm install 22 && nvm use 22`, then re-run `pnpm local`.                                                                                                                                                                                                                                                                            |
| `The modules directory … has to be recreated` and a modified `pnpm-lock.yaml`                                                          | A pnpm other than the pinned 12.23.0 ran first.                                               | `npm install -g pnpm@12.23.0`, then `pnpm -v` should print `12.23.0`. `git checkout pnpm-lock.yaml` if it was rewritten.                                                                                                                                                                                                             |
| `Source "lib/openzeppelin-contracts/…" not found` when deploying                                                                       | `contracts/lib/` is git-ignored and empty. Only happens if you skipped `pnpm local`.          | Run `pnpm local`, which installs the libraries. By hand: in `contracts/`, `forge install foundry-rs/forge-std --no-git` and `forge install OpenZeppelin/openzeppelin-contracts@v5.3.0 --no-git`.                                                                                                                                     |
| `"mode":"unavailable"` on `/health`, or `chain_unavailable` / `no_rpc` / 503 on any route                                              | The orchestrator cannot reach a chain. `pnpm dev` is chain mode only, with no "mock" mode.    | Make sure `pnpm local` finished and Anvil is up (`curl -s -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' http://127.0.0.1:8545`), then restart `pnpm dev`. To try the API with no chain at all, use `pnpm dev:sandbox`: simulated, no onchain enforcement, so not this quickstart. |
| `Error: listen EADDRINUSE: address already in use :::8788`                                                                             | An earlier orchestrator still holds the port and keeps answering, possibly in the wrong mode. | `lsof -i :8788`, stop that process, start `pnpm dev` again, and check `/health` says `"mode":"onchain"`.                                                                                                                                                                                                                             |
| `415 Unsupported Media Type`, `content_type_must_be_json`                                                                              | `/tick` was called without a JSON content type.                                               | Add `-H 'content-type: application/json' -d '{}'`.                                                                                                                                                                                                                                                                                   |
| Approval step says "Approvals UI (lacrew.xyz)"                                                                                         | Old instructions. That UI is the private hosted product, not part of this repo.               | Approve with the CLI, step 7. It signs the same `EscalationRouter.resolve` transaction.                                                                                                                                                                                                                                              |
| `lacrew: command not found`                                                                                                            | `lacrew` is not installed on your PATH.                                                       | Use the long form: `pnpm --filter @lacrew/cli exec tsx src/index.ts <command>`.                                                                                                                                                                                                                                                      |
| `WARN Failed to create bin … lacrew-mcp`, unmet-peer, deprecation and `Unsupported engine` (Node 22.12) warnings during `pnpm install` | Packages are not built until `pnpm local` runs the build.                                     | Ignore them if `pnpm local` finishes. `../../.env not found` lines mean `.env` was not created yet; `pnpm local` creates it.                                                                                                                                                                                                         |
| Anything else from the CLI                                                                                                             | n/a                                                                                           | The CLI ends a failure with a `Stuck? Tell us` link that opens a prefilled issue (secrets and RPC URL paths are redacted). `LACREW_NO_STUCK_LINK=1` hides it.                                                                                                                                                                        |

## Sepolia (coming soon)

> **Coming soon: addresses not published yet.** There is no Sepolia quickstart today. Use the local path above.

## How this was verified

Every command in steps 1–8 was run in order against a fresh clone of `lacrew/lacrew` `main` and a fresh Anvil (`pnpm local` started it), on Node 22.23.2 and pnpm 12.23.0, and the output pasted above is what came back. The troubleshooting messages for Node, `415`, `EADDRINUSE` and `IntentAlreadyResolved` were each produced and copied the same way.

CI walks steps 2–8 on every pull request, on Node 22.12 and the pinned pnpm (`scripts/quickstart-check.mjs`). It runs the commands as written here and fails, naming the step, when one is missing from this page or stops giving the result above. Run it yourself with `pnpm quickstart:check` (`:8545` and `:8788` must be free).
