#!/usr/bin/env node
/**
 * Rehearse docs/incident-playbook.md against a local Anvil fork of a public testnet.
 *
 *   pnpm rehearse:incident                   Ethereum Sepolia
 *   pnpm rehearse:incident -- base-sepolia   sepolia | base-sepolia
 *
 * Each scenario deploys its own org with the release script (DeployOrg), funds it
 * with MockUSDC, then walks the playbook and asserts every step from chain state:
 *
 *   1. Contain and recover: pause, revoke the session key, zero the payroll grants,
 *      deactivate the node, revoke allowances, withdraw the treasury, unpause.
 *   2. Compromised root: a second human rotates the root, then removes what the old
 *      key still holds.
 *
 * Nothing is broadcast to a public chain, and forge's receipts and cache go to a
 * temporary directory, so `contracts/broadcast` is left alone. Every account is freshly
 * generated, funded on the fork only, and impersonated there; a blocked action is
 * checked twice, for its revert reason (`eth_call`) and as a mined transaction that fails.
 *
 * Env: SEPOLIA_FORK_URL, BASE_SEPOLIA_FORK_URL (public RPCs by default),
 *      REHEARSAL_PORT (Anvil port, default 8660).
 * Needs Foundry (forge, cast, anvil) and `contracts/lib` (script/install-libs.sh).
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const contracts = join(dirname(fileURLToPath(import.meta.url)), "..", "contracts");

const CHAINS = {
  sepolia: {
    name: "Ethereum Sepolia",
    id: 11155111,
    url: process.env.SEPOLIA_FORK_URL || "https://ethereum-sepolia-rpc.publicnode.com",
  },
  "base-sepolia": {
    name: "Base Sepolia",
    id: 84532,
    url: process.env.BASE_SEPOLIA_FORK_URL || "https://sepolia.base.org",
  },
};

// Forge keys its receipts by chain id, and a fork reports the real chain's.
const scratch = mkdtempSync(join(tmpdir(), "lacrew-incident-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

const USDC = 1_000_000n;
const FUNDING = 10_000n * USDC;
const SPEND_CAP = 50n * USDC;
const DAY = 86_400;
const MAX_UINT = (1n << 256n) - 1n;
const HIGH = 1;
const EXECUTED = "1";
const VETOED = "2";
const DEFEATED = "3";
const EXPIRED = "4";
const HUMAN_ROOT_KIND = 0;
const MANAGER_KIND = 1;
const WORKER_KIND = 2;
const AGENT_SEAT = 2;
const ALL_SCOPES = 3;

let rpcUrl = "";
let failures = [];

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { cwd: contracts, encoding: "utf8", ...opts });
}

function cast(...args) {
  const r = run("cast", args.map(String));
  if (r.status !== 0) throw new Error(`cast ${args.join(" ")}: ${(r.stderr || "").trim()}`);
  return r.stdout.trim();
}

async function rpc(method, params = []) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return res.json();
}

async function must(method, params) {
  const { result, error } = await rpc(method, params);
  if (error) throw new Error(`${method}: ${error.message}`);
  return result;
}

const check = (ok, what) => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};
const step = (title) => console.log(`\n${title}`);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** `call` is `[to, signature, ...args]`. */
const calldata = ([, sig, ...args]) => cast("calldata", sig, ...args);

/** First return value of a view, without cast's `[1e9]` annotation. */
function read(to, sig, ...args) {
  return cast("call", to, sig, ...args, "--rpc-url", rpcUrl)
    .split("\n")[0]
    .replace(/ \[[^\]]*\]$/, "");
}
const uint = (to, sig, ...args) => BigInt(read(to, sig, ...args));
const flag = (to, sig, ...args) => read(to, sig, ...args) === "true";

async function transact(from, call) {
  const hash = await must("eth_sendTransaction", [
    { from, to: call[0], data: calldata(call), gas: "0x4c4b40" },
  ]);
  for (let i = 0; i < 100; i++) {
    const { result } = await rpc("eth_getTransactionReceipt", [hash]);
    if (result) return result.status === "0x1";
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no receipt for ${call[1]}`);
}

async function send(from, ...call) {
  if (!(await transact(from, call))) throw new Error(`${call[1]} reverted`);
}

const simulate = (from, call) =>
  rpc("eth_call", [{ from, to: call[0], data: calldata(call) }, "latest"]);

/** `error` is the custom error's signature: the call must fail for exactly that reason. */
async function blocked(what, from, error, ...call) {
  const { error: got } = await simulate(from, call);
  const selector = cast("sig", error);
  const reason = String(got?.data ?? "").startsWith(selector);
  const mined = await transact(from, call);
  check(reason && !mined, `${what} (${error})`);
  if (!reason) console.log(`       got ${got ? got.data || got.message : "success"}`);
}

async function warp(seconds) {
  await must("evm_increaseTime", [seconds]);
  await must("evm_mine", []);
}

async function account() {
  const { address, private_key: key } = JSON.parse(cast("wallet", "new", "--json")).data[0];
  await must("anvil_setBalance", [address, "0x56BC75E2D63100000"]);
  return { address, key };
}

// ---------------------------------------------------------------- governance

const proposalState = (org, id) =>
  cast(
    "call",
    org.gov,
    "proposals(uint256)(address,uint8,address,bytes32,bytes,uint256,uint256,uint256,uint256,uint256,uint8)",
    id,
    "--rpc-url",
    rpcUrl,
  )
    .split("\n")
    .at(-1);

async function propose(org, proposer, call) {
  const id = uint(org.gov, "nextProposalId()(uint256)");
  await send(proposer, org.gov, "propose(uint8,address,bytes)", HIGH, call[0], calldata(call));
  await send(proposer, org.gov, "vote(uint256,bool)", id, true);
  return id;
}

async function execute(org, from, id, label) {
  await send(from, org.gov, "execute(uint256)", id);
  if (proposalState(org, id) !== EXECUTED) throw new Error(`proposal ${label} did not execute`);
}

/** A High-tier change every seated human backs, so the unanimity fast path applies. */
async function govern(org, humans, ...call) {
  const id = await propose(org, humans[0], call);
  for (const h of humans.slice(1)) await send(h, org.gov, "vote(uint256,bool)", id, true);
  await execute(org, humans[0], id, call[1]);
}

/** Past the voting window and the timelock. */
const waitOut = (org) =>
  warp(
    Number(
      uint(org.gov, "votingPeriod()(uint256)") + uint(org.gov, "highTierTimelock()(uint256)"),
    ) + 1,
  );

// ---------------------------------------------------------------- org

function deployOrg(chain, root) {
  const r = run(
    "forge",
    [
      "script",
      "script/DeployOrg.s.sol:DeployOrg",
      "--rpc-url",
      rpcUrl,
      "--private-key",
      root.key,
      "--broadcast",
      "--slow",
    ],
    {
      env: {
        ...process.env,
        FOUNDRY_BROADCAST: join(scratch, "broadcast"),
        FOUNDRY_CACHE_PATH: join(scratch, "cache"),
        HUMAN_ROOT: root.address,
        DEPLOY_MOCK_ASSET: "true",
        DEFAULT_SPEND_CAP: String(SPEND_CAP),
      },
    },
  );
  if (r.status !== 0) throw new Error(`DeployOrg failed:\n${r.stdout}\n${r.stderr}`);
  const broadcast = join(scratch, "broadcast", "DeployOrg.s.sol", String(chain.id));
  const { transactions } = JSON.parse(readFileSync(join(broadcast, "run-latest.json"), "utf8"));
  const made = {};
  for (const tx of transactions) {
    if (tx.transactionType === "CREATE" && tx.contractName)
      made[tx.contractName] ??= tx.contractAddress;
  }
  return {
    token: made.MockUSDC,
    registry: made.OrgRegistry,
    gov: made.GovernanceModule,
    treasury: made.Treasury,
    router: made.EscalationRouter,
    streamer: made.EpochStreamer,
    sessions: made.SessionRegistry,
    whitelist: made.WhitelistPolicy,
  };
}

/**
 * A working org: two humans (root and partner), a manager over a worker, both on
 * payroll with a streamed allowance, a whitelisted payee and a worker session key.
 */
async function fundedOrg(chain) {
  const who = {};
  for (const n of ["root", "partner", "manager", "worker", "key", "payee"]) {
    who[n] = await account();
  }
  const org = deployOrg(chain, who.root);
  const a = Object.fromEntries(Object.entries(who).map(([n, w]) => [n, w.address]));
  const { root, partner, manager, worker, key, payee } = a;

  await govern(
    org,
    [root],
    org.registry,
    "addNode(address,uint8,address)",
    partner,
    HUMAN_ROOT_KIND,
    root,
  );
  await govern(org, [root], org.gov, "admitHuman(address,uint256)", partner, 2);
  const humans = [root, partner];
  await govern(
    org,
    humans,
    org.registry,
    "addNode(address,uint8,address)",
    manager,
    MANAGER_KIND,
    root,
  );
  await govern(
    org,
    humans,
    org.registry,
    "addNode(address,uint8,address)",
    worker,
    WORKER_KIND,
    manager,
  );
  await govern(org, humans, org.whitelist, "setAllowed(address,bool)", payee, true);

  await send(root, org.token, "mint(address,uint256)", root, FUNDING);
  await send(root, org.token, "approve(address,uint256)", org.treasury, FUNDING);
  await send(root, org.treasury, "deposit(uint256)", FUNDING);
  await send(
    root,
    org.streamer,
    "setGrants(address[],uint256[])",
    `[${manager},${worker}]`,
    `[${500n * USDC},${200n * USDC}]`,
  );
  await send(root, org.streamer, "runNextEpoch()");

  const expiry = Number((await must("eth_getBlockByNumber", ["latest", false])).timestamp);
  await send(
    root,
    org.sessions,
    "issue(address,address,uint64,uint256,uint256,address)",
    worker,
    key,
    expiry + 365 * DAY,
    ALL_SCOPES,
    MAX_UINT,
    "0x0000000000000000000000000000000000000000",
  );
  return { org, ...a };
}

const spend = (org, agent, target, value) => [
  org.router,
  "propose(address,address,uint256,bytes)",
  agent,
  target,
  value,
  "0x",
];
const balance = (org, who) => uint(org.token, "balanceOf(address)(uint256)", who);
const allowance = (org, node) => uint(org.treasury, "allowanceBalance(address)(uint256)", node);
const sessionsOf = (org, agent) =>
  read(org.sessions, "sessionsOf(address)(uint256[])", agent)
    .replace(/[[\]]/g, "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

// ---------------------------------------------------------------- scenario 1

async function containAndRecover(chain) {
  step("Contain and recover: setup (org deployed and funded)");
  const o = await fundedOrg(chain);
  const { org, root, partner, manager, worker, key, payee } = o;
  const recovery = (await account()).address;
  const stranger = (await account()).address;

  await send(key, ...spend(org, worker, payee, 20n * USDC));
  check(balance(org, payee) === 20n * USDC, "before the incident the session key can spend");
  check(
    balance(org, org.treasury) === FUNDING - 20n * USDC,
    "the treasury paid exactly that amount",
  );
  const intent = uint(org.router, "nextIntentId()(uint256)");
  await send(key, ...spend(org, worker, payee, SPEND_CAP + USDC));
  await send(manager, org.router, "resolve(uint256,bool)", intent, true);

  step("Step 1: pause (no vote)");
  await blocked(
    "a stranger cannot pause",
    stranger,
    "NotAuthorized(address)",
    org.treasury,
    "pause()",
  );
  await send(partner, org.treasury, "pause()");
  await send(root, org.router, "pause()");
  check(flag(org.treasury, "paused()(bool)"), "Treasury is paused (by the second human)");
  check(flag(org.router, "paused()(bool)"), "EscalationRouter is paused (by the root)");
  const queued = uint(org.router, "nextIntentId()(uint256)");
  await send(key, ...spend(org, worker, payee, SPEND_CAP + USDC));
  check(
    uint(org.router, "nextIntentId()(uint256)") === queued + 1n,
    "a pause does not stop an over-cap spend being queued for approval",
  );
  await send(manager, org.router, "resolve(uint256,bool)", queued, false);
  await blocked(
    "the session key cannot spend",
    key,
    "EnforcedPause()",
    ...spend(org, worker, payee, USDC),
  );
  await warp(DAY);
  await blocked("payroll cannot run", root, "EnforcedPause()", org.streamer, "runNextEpoch()");
  await blocked(
    "the pending intent cannot be approved",
    root,
    "EnforcedPause()",
    org.router,
    "resolve(uint256,bool)",
    intent,
    true,
  );
  await send(root, org.router, "resolve(uint256,bool)", intent, false);
  check(
    cast(
      "call",
      org.router,
      "intents(uint256)(address,address,uint256,bytes,address,bool,bool)",
      intent,
      "--rpc-url",
      rpcUrl,
    )
      .split("\n")
      .slice(-2)
      .join(",") === "true,false",
    "the pending intent can still be rejected",
  );
  await blocked(
    "the root alone cannot unpause",
    root,
    "NotAuthorized(address)",
    org.treasury,
    "unpause()",
  );

  step("Step 2: cut off identities and stop payroll");
  const ids = sessionsOf(org, worker);
  check(ids.length === 1, "the worker's session is listed by sessionsOf");
  for (const id of ids) await send(root, org.sessions, "revoke(uint256)", id);
  check(
    !flag(org.sessions, "isKeyValid(address,address)(bool)", worker, key),
    "the session key is revoked by the root, without a vote",
  );
  await blocked(
    "the revoked key cannot propose",
    key,
    "InvalidSession(address,address)",
    ...spend(org, worker, payee, USDC),
  );
  await send(
    root,
    org.streamer,
    "setGrants(address[],uint256[])",
    `[${manager},${worker}]`,
    "[0,0]",
  );
  check(
    read(org.streamer, "recipients()(address[])") === "[]",
    "payroll grants are zeroed by the operator, without a vote",
  );
  await blocked(
    "payroll has nobody to pay",
    root,
    "EmptySchedule()",
    org.streamer,
    "runNextEpoch()",
  );
  await blocked(
    "the root cannot deactivate a node directly",
    root,
    "NotAuthorized(address)",
    org.registry,
    "setActive(address,bool)",
    worker,
    false,
  );
  await govern(org, [root, partner], org.registry, "setActive(address,bool)", worker, false);
  await blocked(
    "the deactivated agent cannot propose",
    worker,
    "InactiveAgent(address)",
    ...spend(org, worker, payee, USDC),
  );

  step("Step 3: propose allowance revokes and the withdrawal");
  const reserved = [manager, worker].map((node) => [node, allowance(org, node)]);
  check(
    reserved.every(([, amount]) => amount > 0n),
    "both agents still hold a reserved allowance",
  );
  const revokes = [];
  for (const [node, amount] of reserved) {
    revokes.push(
      await propose(org, root, [org.treasury, "revokeAllowance(address,uint256)", node, amount]),
    );
  }
  const treasuryBalance = balance(org, org.treasury);
  const withdraw = await propose(org, root, [
    org.treasury,
    "withdraw(address,uint256)",
    recovery,
    treasuryBalance,
  ]);
  const mistake = await propose(org, root, [
    org.treasury,
    "withdraw(address,uint256)",
    stranger,
    treasuryBalance,
  ]);
  const forgotten = await propose(org, root, [org.router, "unpause()"]);
  await blocked(
    "the root alone cannot withdraw before the timelock",
    root,
    "TimelockNotElapsed(uint256,uint256)",
    org.gov,
    "execute(uint256)",
    withdraw,
  );
  await blocked(
    "the root cannot withdraw outside governance",
    root,
    "NotAuthorized(address)",
    org.treasury,
    "withdraw(address,uint256)",
    recovery,
    USDC,
  );

  step("Step 4: veto the mistake, wait out the timelock");
  await send(partner, org.gov, "veto(uint256)", mistake);
  check(proposalState(org, mistake) === VETOED, "the second human vetoes a mistaken proposal");
  await waitOut(org);
  await blocked(
    "the vetoed proposal cannot execute",
    root,
    "ProposalNotActive(uint256)",
    org.gov,
    "execute(uint256)",
    mistake,
  );

  step("Step 5: execute, confirm balances, unpause");
  for (const id of revokes) await execute(org, root, id, "revokeAllowance");
  check(uint(org.treasury, "totalReserved()(uint256)") === 0n, "nothing is reserved any more");
  await execute(org, root, withdraw, "withdraw");
  check(
    balance(org, recovery) === FUNDING - 20n * USDC,
    "recovered funds match funding less spend",
  );
  check(balance(org, recovery) === treasuryBalance, "recovered funds match the proposed amount");
  check(balance(org, org.treasury) === 0n, "the treasury is empty");
  check(balance(org, stranger) === 0n, "the vetoed recipient received nothing");

  await warp(14 * DAY);
  await send(root, org.gov, "execute(uint256)", forgotten);
  check(
    proposalState(org, forgotten) === EXPIRED && flag(org.router, "paused()(bool)"),
    "a proposal left past EXECUTION_WINDOW expires and does nothing",
  );
  await govern(org, [root, partner], org.treasury, "unpause()");
  await govern(org, [root, partner], org.router, "unpause()");
  check(
    !flag(org.treasury, "paused()(bool)") && !flag(org.router, "paused()(bool)"),
    "both contracts are unpaused through governance",
  );
  check(
    !flag(org.sessions, "isKeyValid(address,address)(bool)", worker, key),
    "after unpause the revoked key is still invalid",
  );
  await blocked(
    "after unpause the agent is still deactivated",
    worker,
    "InactiveAgent(address)",
    ...spend(org, worker, payee, USDC),
  );
}

// ---------------------------------------------------------------- scenario 2

async function compromisedRoot(chain) {
  step("Compromised root: setup (second org)");
  const o = await fundedOrg(chain);
  const { org, root: oldRoot, partner, manager, worker, key, payee } = o;
  // The playbook names a seated human as the new root.
  const newRoot = partner;
  const fresh = (await account()).address;
  const attacker = (await account()).address;
  const rotationTo = (to) => [
    org.gov,
    "rotateRoot(address,address[])",
    to,
    `[${org.registry},${org.sessions}]`,
  ];

  step("What a root can do if it moves first");
  let snapshot = await must("evm_snapshot", []);
  await blocked(
    "with a second human seated, the root cannot raise the human quorum alone",
    oldRoot,
    "NotGovernance(address)",
    org.gov,
    "setQuorumHumanYes(uint256)",
    MAX_UINT,
  );
  await govern(org, [partner, oldRoot], org.gov, "setQuorumHumanYes(uint256)", MAX_UINT);
  await blocked(
    "and once the humans have raised it, the root cannot lower it alone either",
    oldRoot,
    "NotGovernance(address)",
    org.gov,
    "setQuorumHumanYes(uint256)",
    1,
  );
  const stuck = await propose(org, partner, rotationTo(newRoot));
  await waitOut(org);
  await execute(org, partner, stuck, "rotateRoot");
  check(
    same(read(org.gov, "humanRoot()(address)"), newRoot),
    "with the human quorum raised by the humans, the partner alone still rotates the root",
  );
  await must("evm_revert", [snapshot]);

  snapshot = await must("evm_snapshot", []);
  await send(partner, org.treasury, "pause()");
  await blocked(
    "with a second human seated, the root cannot shorten the timing alone",
    oldRoot,
    "NotGovernance(address)",
    org.gov,
    "setTiming(uint256,uint256)",
    3600,
    0,
  );
  await blocked(
    "nor drop the low-tier delay",
    oldRoot,
    "NotGovernance(address)",
    org.gov,
    "setLowTierDelay(uint256)",
    0,
  );
  await blocked(
    "nor allow-list an action for the low tier",
    oldRoot,
    "NotGovernance(address)",
    org.gov,
    "setLowTierSelector(bytes4,bool)",
    "0x00000001",
    true,
  );
  const drain = await propose(org, oldRoot, [
    org.treasury,
    "withdraw(address,uint256)",
    attacker,
    uint(org.treasury, "liquidBalance()(uint256)"),
  ]);
  await warp(3601);
  await blocked(
    "so an hour later the withdrawal is still inside the veto window",
    oldRoot,
    "TimelockNotElapsed(uint256,uint256)",
    org.gov,
    "execute(uint256)",
    drain,
  );
  await send(partner, org.gov, "veto(uint256)", drain);
  check(proposalState(org, drain) === VETOED, "and the partner vetoes it");
  await must("evm_revert", [snapshot]);

  snapshot = await must("evm_snapshot", []);
  const toFresh = await propose(org, partner, rotationTo(fresh));
  await send(oldRoot, org.gov, "setVotingPower(address,uint256,uint8)", fresh, 1, AGENT_SEAT);
  await waitOut(org);
  await execute(org, partner, toFresh, "rotateRoot");
  check(
    same(read(org.gov, "humanRoot()(address)"), fresh),
    "an agent seat the old root gave the new one does not block the rotation",
  );
  await must("evm_revert", [snapshot]);

  const weight = (who) => uint(org.gov, "votingPower(address)(uint256)", who);
  snapshot = await must("evm_snapshot", []);
  check(weight(oldRoot) === 2n && weight(partner) === 2n, "the root and partner weigh 2 each");
  const tied = await propose(org, partner, rotationTo(newRoot));
  await send(oldRoot, org.gov, "vote(uint256,bool)", tied, false);
  await waitOut(org);
  await send(partner, org.gov, "execute(uint256)", tied);
  check(
    proposalState(org, tied) === DEFEATED && same(read(org.gov, "humanRoot()(address)"), oldRoot),
    "at equal weight the old root's no vote defeats the rotation, without a revert",
  );
  await must("evm_revert", [snapshot]);

  snapshot = await must("evm_snapshot", []);
  await govern(org, [oldRoot, partner], org.gov, "admitHuman(address,uint256)", partner, 3);
  const outweighed = await propose(org, partner, rotationTo(newRoot));
  await send(oldRoot, org.gov, "vote(uint256,bool)", outweighed, false);
  await waitOut(org);
  await execute(org, partner, outweighed, "rotateRoot");
  check(
    same(read(org.gov, "humanRoot()(address)"), newRoot),
    "a partner weighted to 3 beforehand rotates the root despite its no vote",
  );
  await must("evm_revert", [snapshot]);

  step("Pause, veto what the old key opened, then rotate the root");
  // What the old key does before anyone notices.
  await send(oldRoot, org.sessions, "setIssuer(address)", attacker);
  const issueFor = (agent) =>
    send(
      oldRoot,
      org.sessions,
      "issue(address,address,uint64,uint256,uint256,address)",
      agent,
      attacker,
      MAX_UINT >> 192n,
      ALL_SCOPES,
      MAX_UINT,
      "0x0000000000000000000000000000000000000000",
    );
  await issueFor(newRoot);
  const planted = await propose(org, oldRoot, [
    org.treasury,
    "withdraw(address,uint256)",
    attacker,
    uint(org.treasury, "liquidBalance()(uint256)"),
  ]);
  await send(partner, org.treasury, "pause()");
  await send(partner, org.router, "pause()");
  await send(partner, org.gov, "veto(uint256)", planted);
  check(proposalState(org, planted) === VETOED, "the old key's pending withdrawal is vetoed");
  const id = await propose(org, partner, rotationTo(newRoot));
  await blocked(
    "the outgoing root cannot veto its replacement",
    oldRoot,
    "OutgoingRootVetoIgnored(uint256)",
    org.gov,
    "veto(uint256)",
    id,
  );
  await blocked(
    "rotation waits for the timelock",
    partner,
    "TimelockNotElapsed(uint256,uint256)",
    org.gov,
    "execute(uint256)",
    id,
  );
  await waitOut(org);
  await execute(org, partner, id, "rotateRoot");
  check(
    same(read(org.gov, "humanRoot()(address)"), newRoot) &&
      same(read(org.registry, "root()(address)"), newRoot) &&
      same(read(org.sessions, "humanRoot()(address)"), newRoot),
    "governance, org chart and session registry all name the new root",
  );
  check(uint(org.gov, "votingPower(address)(uint256)", oldRoot) === 0n, "the old key has no seat");
  await blocked(
    "the old key cannot issue sessions",
    oldRoot,
    "NotAuthorized(address)",
    org.sessions,
    "issue(address,address,uint64,uint256,uint256,address)",
    worker,
    oldRoot,
    MAX_UINT >> 192n,
    ALL_SCOPES,
    MAX_UINT,
    "0x0000000000000000000000000000000000000000",
  );

  step("What the rotation leaves behind");
  const humans = [newRoot];
  check(
    same(read(org.sessions, "issuer()(address)"), attacker),
    "an issuer the old key named survives the rotation",
  );
  await send(newRoot, org.sessions, "setIssuer(address)", newRoot);
  await blocked(
    "after setIssuer that address cannot issue sessions",
    attacker,
    "NotAuthorized(address)",
    org.sessions,
    "issue(address,address,uint64,uint256,uint256,address)",
    worker,
    attacker,
    MAX_UINT >> 192n,
    ALL_SCOPES,
    MAX_UINT,
    "0x0000000000000000000000000000000000000000",
  );
  check(
    flag(org.sessions, "isKeyValid(address,address)(bool)", worker, key),
    "a session the old root issued is still valid",
  );
  for (const s of sessionsOf(org, worker)) await send(newRoot, org.sessions, "revoke(uint256)", s);
  check(
    !flag(org.sessions, "isKeyValid(address,address)(bool)", worker, key),
    "the new root revokes it",
  );
  check(
    flag(org.sessions, "isKeyValid(address,address)(bool)", newRoot, attacker),
    "a key the old root issued for the new root itself survives the rotation",
  );
  for (const s of sessionsOf(org, newRoot)) {
    await send(newRoot, org.sessions, "revoke(uint256)", s);
  }
  check(
    !flag(org.sessions, "isKeyValid(address,address)(bool)", newRoot, attacker),
    "the new root revokes that one too",
  );
  check(
    same(read(org.streamer, "operator()(address)"), oldRoot),
    "the old key is still the payroll operator",
  );
  await govern(org, humans, org.streamer, "setOperator(address)", newRoot);
  await blocked(
    "after setOperator the old key cannot set grants",
    oldRoot,
    "NotAuthorized(address)",
    org.streamer,
    "setGrant(address,uint256)",
    worker,
    USDC,
  );
  const rootStack = read(org.router, "policyOf(address)(address)", oldRoot);
  await govern(org, humans, org.router, "setNodePolicy(address,address)", newRoot, rootStack);
  check(
    same(read(org.router, "policyOf(address)(address)", newRoot), rootStack),
    "the new root has the root policy stack",
  );
  await govern(
    org,
    humans,
    org.router,
    "setNodePolicy(address,address)",
    oldRoot,
    "0x0000000000000000000000000000000000000000",
  );
  check(
    BigInt(read(org.router, "policyOf(address)(address)", oldRoot)) === 0n,
    "the old key's policy binding is cleared",
  );

  step("Recover the treasury through the new root");
  const recovery = (await account()).address;
  await send(
    newRoot,
    org.streamer,
    "setGrants(address[],uint256[])",
    `[${manager},${worker}]`,
    "[0,0]",
  );
  for (const node of [manager, worker]) {
    await govern(
      org,
      humans,
      org.treasury,
      "revokeAllowance(address,uint256)",
      node,
      allowance(org, node),
    );
  }
  await govern(org, humans, org.treasury, "withdraw(address,uint256)", recovery, FUNDING);
  check(balance(org, recovery) === FUNDING, "recovered funds match the funding");
  check(balance(org, org.treasury) === 0n, "the treasury is empty");
  check(balance(org, payee) === 0n, "nothing was spent");
}

// ---------------------------------------------------------------- main

async function rehearse(chain) {
  const port = Number(process.env.REHEARSAL_PORT || 8660);
  rpcUrl = `http://127.0.0.1:${port}`;
  const up = () =>
    rpc("eth_chainId").then(
      () => true,
      () => false,
    );
  if (await up()) throw new Error(`port ${port} is already serving RPC; set REHEARSAL_PORT`);
  const anvil = spawn(
    "anvil",
    ["--fork-url", chain.url, "--port", String(port), "--auto-impersonate", "--silent"],
    { stdio: "ignore" },
  );
  try {
    for (let i = 0; !(await up()); i++) {
      if (i > 120) throw new Error("anvil did not come up (is the fork RPC reachable?)");
      await new Promise((r) => setTimeout(r, 500));
    }
    check(Number(await must("eth_chainId")) === chain.id, `fork reports chain id ${chain.id}`);
    for (const scenario of [containAndRecover, compromisedRoot]) await scenario(chain);
  } finally {
    anvil.kill();
  }
}

for (const tool of ["forge", "cast", "anvil"]) {
  if (run(tool, ["--version"]).status !== 0) {
    console.error(`error: ${tool} not found; install Foundry (https://getfoundry.sh).`);
    process.exit(1);
  }
}
if (!existsSync(join(contracts, "lib", "forge-std"))) {
  console.error(
    "error: contracts/lib is missing; run `bash script/install-libs.sh` in contracts/.",
  );
  process.exit(1);
}
const wanted = process.argv.slice(2).filter((a) => a !== "--");
const picked = wanted[0] ?? "sepolia";
if (wanted.length > 1 || !CHAINS[picked]) {
  console.error(`error: pick one chain (${Object.keys(CHAINS).join(" | ")})`);
  process.exit(1);
}

try {
  console.log(`Incident rehearsal on a ${CHAINS[picked].name} fork`);
  await rehearse(CHAINS[picked]);
} catch (e) {
  failures.push(e.message);
}
if (failures.length) {
  console.error(`\nRehearsal failed:\n${failures.map((f) => `  - ${f}`).join("\n")}`);
  process.exit(1);
}
console.log(`\nIncident rehearsal passed on ${CHAINS[picked].name}.`);
