#!/usr/bin/env node
/**
 * Stage 0 of docs/deployment-plan.md: rehearse a v1 to v1.1 migration on a local
 * Anvil fork. Nothing is upgradeable, so a fix ships as a fresh stack and the org
 * moves its treasury there.
 *
 *   pnpm rehearse:migration
 *
 * It forks Base Sepolia into a throwaway Anvil, deploys an org with DeployOrg,
 * funds it and puts it to work (seats, grants, a settled spend, an intent waiting
 * on the root), deploys a second stack over the same asset, and moves everything
 * with the powers a root has: pause, High-tier `revokeAllowance` and `withdraw`
 * proposals, and clearing the payroll. It then asserts that the old treasury is
 * empty, the new one holds exactly what the old one held, and the old stack
 * refuses to spend, both while paused and with the pause lifted.
 *
 * Both stacks are built from the checked-out contracts. All keys are generated on
 * the spot and funded on the fork only; nothing reaches a public chain.
 *
 * Env: MIGRATION_FORK_URL (a public Base Sepolia RPC by default),
 *      MIGRATION_PORT (Anvil port, default 8665).
 * Needs Foundry (forge, cast, anvil) and `contracts/lib` (script/install-libs.sh).
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const contracts = join(dirname(fileURLToPath(import.meta.url)), "..", "contracts");

const CHAIN_ID = 84532;
const FORK_URL = process.env.MIGRATION_FORK_URL || "https://sepolia.base.org";
const PORT = Number(process.env.MIGRATION_PORT || 8665);
const RPC = `http://127.0.0.1:${PORT}`;

const ZERO = "0x0000000000000000000000000000000000000000";
const usdc = (n) => BigInt(n) * 1_000_000n;
const SPEND_CAP = usdc(50);
const FUNDING = usdc(100_000);
const HIGH_TIER = "1";
const MANAGER = "1";
const WORKER = "2";

const sh = (cmd, args, opts = {}) =>
  spawnSync(cmd, args, { cwd: contracts, encoding: "utf8", ...opts });

function cast(...args) {
  const r = sh("cast", args.map(String));
  if (r.status !== 0) throw new Error(`cast ${args.join(" ")}: ${(r.stderr || "").trim()}`);
  return r.stdout.trim();
}
const rpc = (method, ...params) => cast("rpc", method, ...params, "--rpc-url", RPC);
const read = (to, sig, ...args) => cast("call", to, sig, ...args, "--rpc-url", RPC);
/** `cast` annotates large numbers ("100000000 [1e8]"), so keep the first word. */
const uint = (to, sig, ...args) => BigInt(read(to, sig, ...args).split(" ")[0]);
const addr = (to, sig) => read(to, sig).toLowerCase();
const lc = (s) => String(s).toLowerCase();

function send(from, to, sig, ...args) {
  const out = cast(
    "send",
    to,
    sig,
    ...args,
    "--private-key",
    from.private_key,
    "--rpc-url",
    RPC,
    "--json",
  );
  const receipt = JSON.parse(out);
  // Foundry wraps the receipt in a `data` envelope from 1.10.
  const status = (receipt.data ?? receipt).status;
  if (Number(status) !== 1) throw new Error(`${sig} on ${to} reverted`);
}

/** Simulate a call: `null` when it would succeed, the revert output when it would not. */
function simulate(from, to, sig, ...args) {
  const r = sh("cast", ["call", to, sig, ...args.map(String), "--from", from, "--rpc-url", RPC]);
  return r.status === 0 ? null : `${r.stdout}${r.stderr}`;
}

const failures = [];
function check(ok, what) {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
}
function checkReverts(error, what, from, to, sig, ...args) {
  const out = simulate(from, to, sig, ...args);
  const name = error.slice(0, error.indexOf("("));
  const ok = out !== null && (out.includes(cast("sig", error)) || out.includes(name));
  check(ok, `${what} reverts with ${name}`);
  if (!ok) console.log(out === null ? "       it succeeded" : `       ${out.trim()}`);
}

function wallet() {
  const out = JSON.parse(cast("wallet", "new", "--json"));
  const w = (out.data ?? out)[0];
  rpc("anvil_setBalance", w.address, "0x56BC75E2D63100000");
  return w;
}

function deployOrg(root, env) {
  const inherited = { ...process.env };
  // DeployOrg reads these; only what this rehearsal sets may reach it.
  for (const k of [
    "ASSET",
    "DEPLOY_MOCK_ASSET",
    "EPOCH_DURATION",
    "ROOT_VOTE_POWER",
    "CUMULATIVE_MAX_VALUE",
    "CUMULATIVE_MAX_PER_TARGET",
    "CUMULATIVE_WINDOW",
  ]) {
    delete inherited[k];
  }
  const r = sh(
    "forge",
    [
      "script",
      "script/DeployOrg.s.sol:DeployOrg",
      "--rpc-url",
      RPC,
      "--private-key",
      root.private_key,
      "--broadcast",
      "--slow",
    ],
    {
      env: {
        ...inherited,
        HUMAN_ROOT: root.address,
        DEFAULT_SPEND_CAP: String(SPEND_CAP),
        ...env,
      },
    },
  );
  if (r.status !== 0) throw new Error(`DeployOrg failed:\n${r.stdout}\n${r.stderr}`);
  const run = JSON.parse(
    readFileSync(
      join(contracts, "broadcast", "DeployOrg.s.sol", String(CHAIN_ID), "run-latest.json"),
      "utf8",
    ),
  );
  const out = {};
  for (const tx of run.transactions) {
    if (tx.transactionType === "CREATE" && tx.contractName)
      out[tx.contractName] ??= tx.contractAddress;
  }
  return out;
}

/** A High-tier proposal, voted and executed by the root as the org's only human. */
function govern(root, stack, target, sig, ...args) {
  const gov = stack.GovernanceModule;
  const id = uint(gov, "nextProposalId()(uint256)");
  send(
    root,
    gov,
    "propose(uint8,address,bytes)",
    HIGH_TIER,
    target,
    cast("calldata", sig, ...args),
  );
  send(root, gov, "vote(uint256,bool)", id, "true");
  send(root, gov, "execute(uint256)", id);
}

/** Every node the treasury ever reserved funds for, read from its own events. */
function reservedNodes(treasury, fromBlock) {
  const nodes = new Set();
  for (const event of [
    "AllowanceStreamed(address,uint256,uint64)",
    "AllowanceRefunded(address,uint256)",
  ]) {
    const out = JSON.parse(
      cast(
        "logs",
        event,
        "--address",
        treasury,
        "--from-block",
        fromBlock,
        "--rpc-url",
        RPC,
        "--json",
      ),
    );
    for (const log of out.data ?? out) nodes.add(`0x${log.topics[1].slice(26)}`);
  }
  return [...nodes];
}

function session(root, stack, agent, key) {
  const expires = Math.floor(Date.now() / 1000) + 30 * 86_400;
  send(
    root,
    stack.SessionRegistry,
    "issue(address,address,uint64,uint256,uint256,address)",
    agent,
    key.address,
    expires,
    3, // PROPOSE_INTENT | SPEND_WHITELIST
    usdc(100),
    ZERO,
  );
}

function rehearse() {
  check(Number(cast("chain-id", "--rpc-url", RPC)) === CHAIN_ID, `fork reports ${CHAIN_ID}`);
  const startBlock = cast("block-number", "--rpc-url", RPC);
  const root = wallet();

  console.log("\nv1: DeployOrg, fund it and put it to work");
  const v1 = deployOrg(root, { DEPLOY_MOCK_ASSET: "true" });
  const token = v1.MockUSDC;
  const balanceOf = (who) => uint(token, "balanceOf(address)(uint256)", who);

  send(root, token, "mint(address,uint256)", root.address, FUNDING);
  send(root, token, "approve(address,uint256)", v1.Treasury, FUNDING);
  send(root, v1.Treasury, "deposit(uint256)", FUNDING);

  const manager = wallet().address;
  const worker = wallet().address;
  const assistant = wallet().address;
  const payee = wallet().address;
  for (const [node, kind, parent] of [
    [manager, MANAGER, root.address],
    [worker, WORKER, manager],
    [assistant, WORKER, root.address],
  ]) {
    govern(root, v1, v1.OrgRegistry, "addNode(address,uint8,address)", node, kind, parent);
  }
  govern(root, v1, v1.WhitelistPolicy, "setAllowed(address,bool)", payee, "true");

  const grants = [
    [manager, usdc(500)],
    [worker, usdc(200)],
    [assistant, usdc(200)],
  ];
  for (const [node, amount] of grants) {
    send(root, v1.EpochStreamer, "setGrant(address,uint256)", node, amount);
  }
  send(root, v1.EpochStreamer, "runNextEpoch()");

  const workerKey = wallet();
  const assistantKey = wallet();
  session(root, v1, worker, workerKey);
  session(root, v1, assistant, assistantKey);

  const propose = "propose(address,address,uint256,bytes)";
  send(workerKey, v1.EscalationRouter, propose, worker, payee, usdc(10), "0x");
  check(balanceOf(payee) === usdc(10), "v1 settles a worker's payment before the migration");

  // Above the per-call cap, so it waits for the root: a spend still in flight at migration.
  const intent = uint(v1.EscalationRouter, "nextIntentId()(uint256)");
  send(assistantKey, v1.EscalationRouter, propose, assistant, payee, usdc(60), "0x");
  const resolve = "resolve(uint256,bool)";
  const spendProbe = [workerKey.address, v1.EscalationRouter, propose, worker, payee, usdc(1), "0x"];
  const intentProbe = [root.address, v1.EscalationRouter, resolve, intent, "true"];
  check(simulate(...spendProbe) === null, "v1 would settle another payment");
  check(simulate(...intentProbe) === null, "v1 would settle the pending intent");

  const before = balanceOf(v1.Treasury);
  const reserved = uint(v1.Treasury, "totalReserved()(uint256)");
  check(before === FUNDING - usdc(10), `v1 treasury holds ${before}`);
  check(reserved > 0n && reserved < before, `of which ${reserved} is reserved for seats`);

  console.log("\nv1.1: deploy the second stack over the same asset");
  const v11 = deployOrg(root, { ASSET: token });
  check(lc(v11.Treasury) !== lc(v1.Treasury), "v1.1 has its own treasury");
  check(addr(v11.Treasury, "token()(address)") === lc(token), "v1.1 treasury holds the same asset");
  check(
    addr(v11.Treasury, "governor()(address)") === lc(v11.GovernanceModule),
    "v1.1 treasury is governed by its own GovernanceModule",
  );
  check(addr(v11.GovernanceModule, "humanRoot()(address)") === lc(root.address), "same human root");
  check(balanceOf(v11.Treasury) === 0n, "v1.1 treasury starts empty");

  console.log("\nMigrate: pause, reclaim the allowances, withdraw, clear the payroll");
  const rootHeld = balanceOf(root.address);
  send(root, v1.EscalationRouter, "pause()");
  send(root, v1.Treasury, "pause()");

  for (const node of reservedNodes(v1.Treasury, startBlock)) {
    const left = uint(v1.Treasury, "allowanceBalance(address)(uint256)", node);
    if (left > 0n) {
      govern(root, v1, v1.Treasury, "revokeAllowance(address,uint256)", node, left);
    }
  }
  check(uint(v1.Treasury, "totalReserved()(uint256)") === 0n, "nothing is left reserved");
  check(uint(v1.Treasury, "liquidBalance()(uint256)") === before, "the whole balance is liquid");

  govern(root, v1, v1.Treasury, "withdraw(address,uint256)", v11.Treasury, before);
  for (const [node] of grants) {
    send(root, v1.EpochStreamer, "setGrant(address,uint256)", node, 0);
  }

  console.log("\nBalances");
  check(balanceOf(v1.Treasury) === 0n, "v1 treasury is empty");
  check(balanceOf(v11.Treasury) === before, `v1.1 treasury holds exactly ${before}`);
  check(
    uint(v11.Treasury, "liquidBalance()(uint256)") === before,
    "all of it is unreserved on v1.1",
  );
  for (const [name, contract] of [
    ["EscalationRouter", v1.EscalationRouter],
    ["EpochStreamer", v1.EpochStreamer],
    ["GovernanceModule", v1.GovernanceModule],
  ]) {
    check(balanceOf(contract) === 0n, `v1 ${name} holds nothing`);
  }
  check(balanceOf(root.address) === rootHeld, "nothing passed through the root's wallet");
  for (const [node] of grants) {
    check(
      uint(v1.Treasury, "allowanceBalance(address)(uint256)", node) === 0n,
      `v1 allowance of ${node} is zero`,
    );
  }

  // Run the next payroll's clock out, so only the stack's state can refuse it.
  rpc("evm_increaseTime", 86_400);
  rpc("evm_mine");
  const payroll = [root.address, v1.EpochStreamer, "runNextEpoch()"];
  const direct = [
    v1.EscalationRouter,
    v1.Treasury,
    "spendAllowance(address,uint256,address)",
    worker,
    usdc(1),
    payee,
  ];

  console.log("\nv1 cannot spend: as the migration leaves it, paused");
  checkReverts("EnforcedPause()", "a worker's payment", ...spendProbe);
  checkReverts("EnforcedPause()", "approving the pending intent", ...intentProbe);
  checkReverts("EnforcedPause()", "a spend sent straight to the treasury", ...direct);
  checkReverts("EmptySchedule()", "the next payroll", ...payroll);

  console.log("\nv1 cannot spend: with the pause lifted by governance");
  govern(root, v1, v1.Treasury, "unpause()");
  govern(root, v1, v1.EscalationRouter, "unpause()");
  const short = "InsufficientAllowance(address,uint256,uint256)";
  checkReverts(short, "a worker's payment", ...spendProbe);
  checkReverts(short, "approving the pending intent", ...intentProbe);
  checkReverts(short, "a spend sent straight to the treasury", ...direct);
  checkReverts(
    "InsufficientTreasury(uint256,uint256)",
    "a new allowance from v1 governance",
    v1.GovernanceModule,
    v1.Treasury,
    "streamAllowance(address,uint256,uint64)",
    worker,
    1,
    2,
  );
  // Leave v1 retired.
  govern(root, v1, v1.Treasury, "pause()");
  govern(root, v1, v1.EscalationRouter, "pause()");
  check(
    read(v1.Treasury, "paused()(bool)") === "true" &&
      read(v1.EscalationRouter, "paused()(bool)") === "true",
    "v1 ends paused",
  );
  check(balanceOf(v11.Treasury) === before, `v1.1 treasury still holds exactly ${before}`);
}

async function waitForRpc(anvil) {
  for (let i = 0; i < 120; i++) {
    // A taken port makes Anvil exit; without this check the rehearsal would
    // talk to whatever else is listening there.
    if (anvil.exitCode !== null) break;
    try {
      const res = await fetch(RPC, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"jsonrpc":"2.0","id":1,"method":"anvil_nodeInfo","params":[]}',
      });
      if (res.ok && anvil.exitCode === null) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`anvil did not come up at ${RPC} (port taken, or fork RPC unreachable?)`);
}

for (const tool of ["forge", "cast", "anvil"]) {
  if (sh(tool, ["--version"]).status !== 0) {
    console.error(`error: ${tool} not found; install Foundry (https://getfoundry.sh).`);
    process.exit(1);
  }
}
if (!existsSync(join(contracts, "lib", "forge-std"))) {
  console.error("error: contracts/lib is missing; run `bash script/install-libs.sh` in contracts/.");
  process.exit(1);
}

const anvil = spawn("anvil", ["--fork-url", FORK_URL, "--port", String(PORT), "--silent"], {
  stdio: "ignore",
});
try {
  await waitForRpc(anvil);
  rehearse();
} catch (e) {
  failures.push(e.message);
} finally {
  anvil.kill();
}
if (failures.length) {
  console.error(`\nMigration rehearsal failed:\n${failures.map((f) => `  - ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nMigration rehearsal passed: the whole treasury moved and v1 cannot spend.");
