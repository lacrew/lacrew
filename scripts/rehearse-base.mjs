#!/usr/bin/env node
/**
 * Stage 0 of docs/deployment-plan.md for the mainnet target: rehearse the release
 * deploy on a local Anvil fork of Base, against canonical USDC.
 *
 *   pnpm rehearse:base
 *
 * On the fork it proves that no script can deploy a mock there, runs DeployOrg and
 * DeployProtocol with --broadcast from a freshly generated key, moves the root and
 * the payroll operator off that key, funds the treasury with USDC, and then reads
 * the chain back with `cast` for the §5 step 5 assertions, including that every
 * deployed contract runs the bytecode just built. The record is written the way the
 * release writes it, and checkDeployment runs once before the old root's policy stack
 * is cleared (where only that clearing may fail) and once after the hand-over (where
 * every check must pass).
 *
 * Nothing is sent to a real chain: every transaction goes to an Anvil this script
 * started on 127.0.0.1, and the fork URL is only ever read from. No real key is
 * used. The addresses standing in for the mainnet Safes are throwaway EOAs.
 *
 * Env: BASE_FORK_URL (a public RPC by default), REHEARSAL_PORT (default 8655).
 * Needs Foundry (forge, cast, anvil) and `contracts/lib` (script/install-libs.sh).
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDeployment } from "./check-deployment.mjs";

const contracts = join(dirname(fileURLToPath(import.meta.url)), "..", "contracts");

const BASE = 8453;
/** Circle's native USDC on Base, as pinned in contracts/script/DeployConfig.sol. */
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
/** The OP-stack WETH predeploy: a real token on Base that is not the canonical asset. */
const WETH = "0x4200000000000000000000000000000000000006";
const ZERO = "0x0000000000000000000000000000000000000000";

const FORK_URL = process.env.BASE_FORK_URL || "https://mainnet.base.org";
const PORT = Number(process.env.REHEARSAL_PORT || 8655);
/** The only endpoint this script sends to. It is not configurable. */
const RPC = `http://127.0.0.1:${PORT}`;

const SPEND_CAP = "50000000";
const FUNDING = 100_000_000_000n; // 100,000 USDC
const HIGH_TIER = "1";

/** Forge writes receipts and artifacts here, leaving real `broadcast/` records alone. */
const work = mkdtempSync(join(tmpdir(), "lacrew-rehearse-base-"));
const foundryEnv = {
  FOUNDRY_BROADCAST: join(work, "broadcast"),
  FOUNDRY_CACHE_PATH: join(work, "cache"),
  FOUNDRY_OUT: join(work, "out"),
};

const lc = (s) => String(s).toLowerCase();
const sh = (cmd, args, env = {}) =>
  spawnSync(cmd, args, {
    cwd: contracts,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...foundryEnv, ...env },
  });

function cast(args) {
  const r = sh("cast", args);
  if (r.status !== 0) throw new Error(`cast ${args.join(" ")}: ${(r.stderr || "").trim()}`);
  return r.stdout.trim();
}
const read = (...args) => cast([...args, "--rpc-url", RPC]);
const call = (to, sig, ...args) => lc(read("call", to, sig, ...args));
/** `cast` annotates large integers ("100000000000 [1e11]"). */
const uint = (to, sig, ...args) => BigInt(call(to, sig, ...args).split(" ")[0]);

function send(wallet, to, sig, ...args) {
  const out = read("send", to, sig, ...args, "--private-key", wallet.private_key, "--json");
  if (JSON.parse(out).status !== "0x1") throw new Error(`${sig} on ${to} reverted`);
}

/** True when the call reverts for `from`. Any other failure is not an answer. */
function refuses(from, to, sig, ...args) {
  const r = sh("cast", ["call", to, sig, ...args, "--from", from, "--rpc-url", RPC]);
  if (r.status === 0) return false;
  if (/revert/i.test(r.stderr)) return true;
  throw new Error(`cast call ${sig} on ${to}: ${r.stderr.trim()}`);
}

async function request(method) {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }),
    signal: AbortSignal.timeout(5000),
  });
  return (await res.json()).result;
}

/**
 * Start the fork and prove that what answers on 127.0.0.1 is the Anvil started
 * here. A port already in use could be anything, including a proxy to a real chain.
 */
async function startFork() {
  const taken = await request("web3_clientVersion").then(
    () => true,
    (e) => e.cause?.code !== "ECONNREFUSED",
  );
  if (taken) throw new Error(`port ${PORT} is already in use; set REHEARSAL_PORT`);

  const anvil = spawn("anvil", ["--fork-url", FORK_URL, "--port", String(PORT), "--silent"], {
    stdio: "ignore",
  });
  process.once("exit", () => anvil.kill());
  for (let i = 0; i < 120; i++) {
    if (anvil.exitCode !== null) break;
    const version = await request("web3_clientVersion").catch(() => null);
    if (version) {
      if (!/^anvil\//i.test(version)) throw new Error(`${RPC} is not an Anvil (${version})`);
      return anvil;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  anvil.kill();
  throw new Error("anvil did not come up (is BASE_FORK_URL reachable?)");
}

/**
 * Every variable the deploy scripts read is set here, so neither the caller's shell
 * nor a `contracts/.env` can change what is rehearsed. 0 selects a script default.
 */
function scriptEnv(overrides) {
  return {
    HUMAN_ROOT: ZERO,
    ASSET: USDC,
    DEPLOY_MOCK_ASSET: "false",
    DEFAULT_SPEND_CAP: SPEND_CAP,
    EPOCH_DURATION: "86400",
    ROOT_VOTE_POWER: "2",
    CUMULATIVE_MAX_VALUE: "0",
    CUMULATIVE_MAX_PER_TARGET: "0",
    CUMULATIVE_WINDOW: "0",
    MARKETPLACE_GOVERNOR: ZERO,
    PLATFORM_FEE_RECIPIENT: ZERO,
    PLATFORM_FEE_BPS: "2000",
    ...overrides,
  };
}

const forgeScript = (script, env, key) =>
  sh(
    "forge",
    [
      "script",
      `script/${script}.s.sol:${script}`,
      "--rpc-url",
      RPC,
      "--private-key",
      key,
      "--broadcast",
      "--slow",
    ],
    scriptEnv(env),
  );

/** Run a release script and return the contracts its receipt says it created. */
function deploy(script, env, key) {
  const r = forgeScript(script, env, key);
  if (r.status !== 0) throw new Error(`${script} failed:\n${r.stdout}\n${r.stderr}`);
  const file = join(
    foundryEnv.FOUNDRY_BROADCAST,
    `${script}.s.sol`,
    String(BASE),
    "run-latest.json",
  );
  return JSON.parse(readFileSync(file, "utf8"))
    .transactions.filter((tx) => tx.transactionType === "CREATE")
    .map((tx) => ({ name: tx.contractName, address: lc(tx.contractAddress) }));
}

/**
 * Runtime bytecode with the parts that differ between identical sources zeroed or
 * cut: immutables and the trailing CBOR metadata, whose length is its last two bytes.
 */
function comparable(hex, immutables) {
  const code = Buffer.from(hex.replace(/^0x/, ""), "hex");
  for (const { start, length } of immutables) code.subarray(start, start + length).fill(0);
  if (code.length < 2) return code;
  const metadata = code.readUInt16BE(code.length - 2) + 2;
  return metadata > code.length ? code : code.subarray(0, code.length - metadata);
}

function runsBuiltBytecode({ name, address }) {
  const file = join(foundryEnv.FOUNDRY_OUT, `${name}.sol`, `${name}.json`);
  const { deployedBytecode } = JSON.parse(readFileSync(file, "utf8"));
  const immutables = Object.values(deployedBytecode.immutableReferences ?? {}).flat();
  const onchain = read("code", address);
  return (
    onchain.length > 2 &&
    comparable(onchain, immutables).equals(comparable(deployedBytecode.object, immutables))
  );
}

const failures = [];
function check(ok, what) {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
}

async function rehearse() {
  check(Number(read("chain-id")) === BASE, `the fork reports chain id ${BASE}`);
  check(
    read("code", USDC).length > 2 && call(USDC, "symbol()(string)") === '"usdc"',
    "canonical USDC is on the fork",
  );

  const wallet = () => JSON.parse(cast(["wallet", "new", "--json"])).data[0];
  const fundGas = (address) => read("rpc", "anvil_setBalance", address, "0x56BC75E2D63100000");
  /** `rootSafe`, `marketplaceSafe` and `feeSafe` stand in for the mainnet Safes. */
  const [deployer, rootSafe, marketplaceSafe, feeSafe, minter] = Array.from({ length: 5 }, wallet);
  for (const w of [deployer, rootSafe, marketplaceSafe, minter]) fundGas(w.address);
  const d = lc(deployer.address);
  const root = lc(rootSafe.address);

  console.log("\nMocks are refused on Base");
  for (const [script, env] of [
    ["DeployOrg", { HUMAN_ROOT: d, DEPLOY_MOCK_ASSET: "true" }],
    [
      "DeployProtocol",
      {
        MARKETPLACE_GOVERNOR: marketplaceSafe.address,
        PLATFORM_FEE_RECIPIENT: feeSafe.address,
        DEPLOY_MOCK_ASSET: "true",
      },
    ],
    ["DeployMockOrg", { HUMAN_ROOT: d }],
  ]) {
    const r = forgeScript(script, env, deployer.private_key);
    const refused = r.status !== 0 && `${r.stdout}${r.stderr}`.includes("MockAssetOnRealChain");
    check(refused, `${script} refuses to deploy a mock`);
    if (!refused) console.log(`${r.stdout}\n${r.stderr}`);
  }
  const wrongAsset = forgeScript("DeployOrg", { HUMAN_ROOT: d, ASSET: WETH }, deployer.private_key);
  check(
    wrongAsset.status !== 0 &&
      `${wrongAsset.stdout}${wrongAsset.stderr}`.includes("WrongCanonicalAsset"),
    "DeployOrg refuses an asset other than canonical USDC",
  );
  check(read("nonce", d) === "0", "the refused runs sent nothing");

  console.log("\nDeployOrg");
  const orgContracts = deploy("DeployOrg", { HUMAN_ROOT: d }, deployer.private_key);
  console.log("DeployProtocol");
  const protocolContracts = deploy(
    "DeployProtocol",
    { MARKETPLACE_GOVERNOR: marketplaceSafe.address, PLATFORM_FEE_RECIPIENT: feeSafe.address },
    deployer.private_key,
  );
  const deployed = [...orgContracts, ...protocolContracts];
  const at = Object.fromEntries(deployed.map((c) => [c.name, c.address]));
  // The record the release publishes, built from the receipts in this run's temp dir.
  const recorded = spawnSync(
    process.execPath,
    [
      join(dirname(fileURLToPath(import.meta.url)), "write-deployment-record.mjs"),
      String(BASE),
      "--broadcast",
      foundryEnv.FOUNDRY_BROADCAST,
      "--out",
      join(work, "record.json"),
    ],
    { encoding: "utf8" },
  );
  if (recorded.status !== 0) throw new Error(`write-deployment-record: ${recorded.stderr}`);
  const gov = at.GovernanceModule;
  const router = at.EscalationRouter;
  const rootStack = call(router, "policyOf(address)(address)", d);

  console.log("\nHand-over from the deployer to the root Safe stand-in");
  /** A High-tier proposal by the only human seat: unanimous, so it executes at once. */
  const govern = (by, target, calldata) => {
    const id = String(uint(gov, "nextProposalId()(uint256)"));
    send(by, gov, "propose(uint8,address,bytes)", HIGH_TIER, target, calldata);
    send(by, gov, "vote(uint256,bool)", id, "true");
    send(by, gov, "execute(uint256)", id);
  };
  govern(
    deployer,
    gov,
    cast([
      "calldata",
      "rotateRoot(address,address[])",
      root,
      `[${at.OrgRegistry},${at.SessionRegistry}]`,
    ]),
  );
  // `rotateRoot` reaches neither the payroll operator nor the router's per-node policies.
  send(deployer, at.EpochStreamer, "setOperator(address)", root);
  const setNodePolicy = (node, policy) =>
    govern(rootSafe, router, cast(["calldata", "setNodePolicy(address,address)", node, policy]));
  setNodePolicy(root, rootStack);

  // The release check (runbook §8) runs on the chain at each step. Before the old root's
  // stack is cleared, the only failure is that clearing.
  const deployCheck = (label) => {
    console.log(`\n${label}`);
    return checkDeployment({
      record: JSON.parse(readFileSync(join(work, "record.json"), "utf8")),
      chainId: BASE,
      rpcUrl: RPC,
      expected: { governor: marketplaceSafe.address, feeRecipient: feeSafe.address },
      out: foundryEnv.FOUNDRY_OUT,
    });
  };
  const beforeClearing = deployCheck("Deployment check before the old root's stack is cleared");
  check(
    beforeClearing.length === 1 && beforeClearing[0] === "the old root's policy stack is cleared",
    "the deployment check fails only on the old root's uncleared stack",
  );

  setNodePolicy(d, ZERO);
  const afterHandover = deployCheck("Deployment check after the hand-over");
  check(afterHandover.length === 0, "the deployment check passes after the hand-over");

  console.log("\nFund the treasury with USDC");
  // Only the fork lets us act as Circle's master minter; the deposit itself is the real path.
  const masterMinter = call(USDC, "masterMinter()(address)");
  fundGas(masterMinter);
  read("rpc", "anvil_impersonateAccount", masterMinter);
  read(
    "send",
    USDC,
    "configureMinter(address,uint256)",
    minter.address,
    String(FUNDING),
    "--from",
    masterMinter,
    "--unlocked",
  );
  read("rpc", "anvil_stopImpersonatingAccount", masterMinter);
  send(minter, USDC, "mint(address,uint256)", root, String(FUNDING));
  send(rootSafe, USDC, "approve(address,uint256)", at.Treasury, String(FUNDING));
  send(rootSafe, at.Treasury, "deposit(uint256)", String(FUNDING));

  console.log("\nPost-conditions");
  for (const c of deployed) {
    check(runsBuiltBytecode(c), `${c.name} ${c.address} runs the built bytecode`);
  }
  check(!deployed.some((c) => c.name.startsWith("Mock")), "the deploy created no mock");

  const is = (name, sig, want, label) => check(call(at[name], sig) === lc(want), label);

  // Asset and funding.
  is("Treasury", "token()(address)", USDC, "Treasury.token is canonical USDC");
  is(
    "MarketplacePayments",
    "token()(address)",
    USDC,
    "MarketplacePayments.token is canonical USDC",
  );
  check(
    uint(USDC, "balanceOf(address)(uint256)", at.Treasury) === FUNDING &&
      uint(at.Treasury, "liquidBalance()(uint256)") === FUNDING,
    "the treasury holds the deposited USDC",
  );

  // Governor and policy admin.
  for (const name of [
    "OrgRegistry",
    "SessionRegistry",
    "Treasury",
    "EscalationRouter",
    "EpochStreamer",
    "WhitelistPolicy",
    "SpendCapPolicy",
  ]) {
    is(name, "governor()(address)", gov, `${name}.governor is the GovernanceModule`);
    is(name, "pendingGovernor()(address)", ZERO, `${name} has no pending governor`);
  }
  for (const name of ["WhitelistPolicy", "SpendCapPolicy"]) {
    check(
      [ZERO, gov].includes(call(at[name], "admin()(address)")),
      `${name}.admin is zero or the governor`,
    );
  }
  for (const [sig, want, label] of [
    ["governor()(address)", marketplaceSafe.address, "governor is the explicit governor"],
    ["pendingGovernor()(address)", ZERO, "has no pending governor"],
    ["feeRecipient()(address)", feeSafe.address, "feeRecipient is the explicit recipient"],
  ]) {
    is("MarketplacePayments", sig, want, `MarketplacePayments ${label}`);
  }

  // Wiring.
  for (const [name, getter, target] of [
    ["EscalationRouter", "treasury", "Treasury"],
    ["EscalationRouter", "rateRecorder", "RateLimitPolicy"],
    ["EscalationRouter", "valueRecorder", "CumulativeValuePolicy"],
    ["EscalationRouter", "sessionRegistry", "SessionRegistry"],
    ["RateLimitPolicy", "recorder", "EscalationRouter"],
    ["CumulativeValuePolicy", "recorder", "EscalationRouter"],
    ["SessionRegistry", "escalationRouter", "EscalationRouter"],
    ["Treasury", "spender", "EscalationRouter"],
    ["Treasury", "streamer", "EpochStreamer"],
  ]) {
    is(name, `${getter}()(address)`, at[target], `${name}.${getter} is the ${target}`);
  }
  for (const name of ["RateLimitPolicy", "CumulativeValuePolicy"]) {
    check(call(at[name], "recorderLocked()(bool)") === "true", `${name} recorder is locked`);
  }

  // The root is the Safe stand-in, and the deployer appears in no role.
  is("OrgRegistry", "root()(address)", root, "OrgRegistry.root is the root Safe");
  is(
    "GovernanceModule",
    "humanRoot()(address)",
    root,
    "GovernanceModule.humanRoot is the root Safe",
  );
  is("SessionRegistry", "humanRoot()(address)", root, "SessionRegistry.humanRoot is the root Safe");
  is("SessionRegistry", "issuer()(address)", root, "SessionRegistry.issuer is the root Safe");
  is("EpochStreamer", "operator()(address)", root, "EpochStreamer.operator is the root Safe");
  check(
    call(router, "policyOf(address)(address)", root) === rootStack && rootStack !== ZERO,
    "the root Safe has the root policy stack",
  );
  check(
    call(router, "policyOf(address)(address)", d) === ZERO,
    "the deployer has no node policy left",
  );
  check(uint(gov, "votingPower(address)(uint256)", d) === 0n, "the deployer holds no voting power");

  const other = feeSafe.address;
  for (const [name, sig, ...args] of [
    ["OrgRegistry", "setGovernor(address)", other],
    ["OrgRegistry", "setPendingGovernor(address)", other],
    ["OrgRegistry", "addNode(address,uint8,address)", other, "2", root],
    ["SessionRegistry", "setGovernor(address)", other],
    ["SessionRegistry", "setPendingGovernor(address)", other],
    ["SessionRegistry", "setIssuer(address)", other],
    ["Treasury", "setGovernor(address)", other],
    ["Treasury", "setPendingGovernor(address)", other],
    ["Treasury", "setStreamer(address)", other],
    ["Treasury", "withdraw(address,uint256)", d, "1"],
    ["Treasury", "pause()"],
    ["EscalationRouter", "setGovernor(address)", other],
    ["EscalationRouter", "setPendingGovernor(address)", other],
    ["EscalationRouter", "setTreasury(address)", other],
    ["EscalationRouter", "setNodePolicy(address,address)", other, ZERO],
    ["EpochStreamer", "setOperator(address)", other],
    ["EpochStreamer", "setGrant(address,uint256)", other, "1"],
    ["EpochStreamer", "setPendingGovernor(address)", other],
    ["WhitelistPolicy", "setPendingGovernor(address)", other],
    ["WhitelistPolicy", "setAllowed(address,bool)", other, "true"],
    ["SpendCapPolicy", "setPendingGovernor(address)", other],
    ["SpendCapPolicy", "setAgentCap(address,uint256)", other, "1"],
    ["RateLimitPolicy", "setRecorder(address)", other],
    ["CumulativeValuePolicy", "setRecorder(address)", other],
    ["GovernanceModule", "propose(uint8,address,bytes)", HIGH_TIER, other, "0x"],
    ["MarketplacePayments", "setPendingGovernor(address)", other],
    ["MarketplacePayments", "acceptGovernor()"],
  ]) {
    check(refuses(d, at[name], sig, ...args), `deployer is refused by ${sig} on ${name}`);
  }
}

async function main() {
  for (const tool of ["forge", "cast", "anvil"]) {
    if (sh(tool, ["--version"]).status !== 0) {
      throw new Error(`${tool} not found; install Foundry (https://getfoundry.sh)`);
    }
  }
  if (!existsSync(join(contracts, "lib", "forge-std"))) {
    throw new Error("contracts/lib is missing; run `bash script/install-libs.sh` in contracts/");
  }
  const anvil = await startFork();
  try {
    await rehearse();
  } finally {
    anvil.kill();
  }
}

process.once("SIGINT", () => process.exit(130));
process.once("SIGTERM", () => process.exit(143));
process.once("exit", () => rmSync(work, { recursive: true, force: true }));

await main().catch((e) => failures.push(e.message));
if (failures.length) {
  console.error(`\nRehearsal failed:\n${failures.map((f) => `  - ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nRehearsal passed on a Base mainnet fork.");
