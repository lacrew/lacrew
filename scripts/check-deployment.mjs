#!/usr/bin/env node
/**
 * The independent read-only check of docs/deployment-plan.md §5 step 5: read
 * contracts/deployments/<chainId>.json and prove the assertions against the chain.
 * It holds no key and sends nothing; every chain access is `eth_call`, `eth_getCode`
 * or a transaction lookup.
 *
 *   RPC_URL=<url> node scripts/check-deployment.mjs <chainId> [--record <file>]
 *   node scripts/check-deployment.mjs <chainId> --rpc-url <url> [--record <file>]
 *
 * Env: RPC_URL (keeps a provider key out of the process list), and optionally
 *      MARKETPLACE_GOVERNOR / PLATFORM_FEE_RECIPIENT, to require those exact
 *      MarketplacePayments roles.
 * Needs Foundry's `cast`, and `contracts/out` built from the recorded commit
 * (`forge build` in contracts/).
 *
 * Exit 0 when every assertion holds, 1 when one fails, 2 on a usage error.
 *
 * Chain 8453 (mainnet) requires canonical USDC and a deployer that holds no role at
 * all. On testnets the mock asset is expected, and the deployer may be the human
 * root and the MarketplacePayments governor and fee recipient.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const contracts = join(dirname(fileURLToPath(import.meta.url)), "..", "contracts");

const ZERO = "0x0000000000000000000000000000000000000000";
const MAINNET = 8453;
/** Circle's native USDC on Base, as pinned in contracts/script/DeployConfig.sol. */
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

/** Record key → contract name, for every address the record publishes. */
const CONTRACTS = {
  orgRegistry: "OrgRegistry",
  treasury: "Treasury",
  escalationRouter: "EscalationRouter",
  governanceModule: "GovernanceModule",
  epochStreamer: "EpochStreamer",
  sessionRegistry: "SessionRegistry",
  policyStack: "PolicyStack",
  whitelistPolicy: "WhitelistPolicy",
  spendCapPolicy: "SpendCapPolicy",
  timeWindowPolicy: "TimeWindowPolicy",
  rateLimitPolicy: "RateLimitPolicy",
  cumulativeValuePolicy: "CumulativeValuePolicy",
  marketplacePayments: "MarketplacePayments",
  mockUSDC: "MockUSDC",
};

const lc = (s) => String(s).toLowerCase();
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** `cast` against `rpcUrl`, passed by env so it never shows in arguments or errors. */
function client(rpcUrl) {
  const run = (args) =>
    spawnSync("cast", args, {
      cwd: contracts,
      encoding: "utf8",
      env: { ...process.env, ETH_RPC_URL: rpcUrl },
    });
  const fail = (args, r) =>
    new Error(
      `cast ${args.join(" ")}: ${String(r.stderr || r.error?.message || "")
        .replaceAll(rpcUrl, "<rpc>")
        .trim()}`,
    );
  // Public RPCs rate-limit and lag behind a fresh deploy, so a read is retried.
  const read = (args) => {
    for (let attempt = 1; ; attempt++) {
      const r = run(args);
      if (r.status === 0) return r.stdout.trim();
      if (attempt === 4) throw fail(args, r);
      sleep(attempt * 2000);
    }
  };
  /** True when the call reverts for `from`; any other failure is not an answer. */
  const refuses = (from, target, sig, args) => {
    const call = ["call", target, sig, ...args, "--from", from];
    for (let attempt = 1; ; attempt++) {
      const r = run(call);
      if (r.status === 0) return false;
      if (/revert/i.test(r.stderr)) return true;
      if (attempt === 4) throw fail(call, r);
      sleep(attempt * 2000);
    }
  };
  return { read, refuses };
}

/**
 * Runtime bytecode with the parts that differ between identical sources zeroed or
 * cut: immutables (`immutableReferences`) and the trailing CBOR metadata, whose
 * length is its last two bytes.
 */
function comparable(hex, immutables) {
  const code = Buffer.from(hex.replace(/^0x/, ""), "hex");
  // `subarray` clamps, so code shorter than the artifact compares unequal.
  for (const { start, length } of immutables) code.subarray(start, start + length).fill(0);
  if (code.length < 2) return code;
  const metadata = code.readUInt16BE(code.length - 2) + 2;
  return metadata > code.length ? code : code.subarray(0, code.length - metadata);
}

function artifact(name, out) {
  const file = join(out, `${name}.sol`, `${name}.json`);
  if (!existsSync(file)) throw new Error(`missing ${file}; run \`forge build\` in contracts/`);
  const { deployedBytecode } = JSON.parse(readFileSync(file, "utf8"));
  const immutables = Object.values(deployedBytecode.immutableReferences ?? {}).flat();
  return { object: deployedBytecode.object, immutables };
}

/**
 * Run every assertion against `record` on the chain behind `rpcUrl`, printing one
 * line each. Bytecode is compared with the artifacts in `out` (default contracts/out).
 * Returns the descriptions of the ones that failed.
 */
export function checkDeployment({
  record,
  chainId,
  rpcUrl,
  expected = {},
  out = join(contracts, "out"),
}) {
  const { read, refuses } = client(rpcUrl);
  const mainnet = chainId === MAINNET;
  const failures = [];
  const report = (ok, what, detail) => {
    console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${!ok && detail ? ` (${detail})` : ""}`);
    if (!ok) failures.push(what);
  };
  /** An assertion whose reads may throw: an unanswered question is a failure. */
  const check = (what, assertion) => {
    try {
      report(assertion(), what);
    } catch (e) {
      report(false, what, e.message);
    }
  };
  const call = (to, sig, ...args) => lc(read(["call", to, sig, ...args]));

  check(
    `the RPC and the record are chain ${chainId}`,
    () => Number(read(["chain-id"])) === chainId && record.chainId === chainId,
  );
  if (failures.length) return failures;

  const at = {};
  for (const [key, name] of Object.entries(CONTRACTS)) {
    if (record[key]) at[name] = lc(record[key]);
    else if (key !== "mockUSDC") report(false, `the record names ${key}`);
  }
  const transactions = record.deployment?.transactions ?? [];
  report(transactions.length > 0, "the record lists the deploy transactions");
  if (!record.humanRoot) report(false, "the record names humanRoot");
  if (failures.length) return failures;
  const deployRoot = lc(record.humanRoot);

  // The deployer is whoever the chain says sent the deploy transactions.
  let deployer;
  check("one sender sent every deploy transaction", () => {
    const senders = new Set(transactions.map((t) => lc(read(["tx", t.txHash, "from"]))));
    if (senders.size !== 1) return false;
    [deployer] = senders;
    return true;
  });
  if (!deployer) return failures;

  const {
    OrgRegistry: registry,
    Treasury: treasury,
    EscalationRouter: router,
    GovernanceModule: gov,
    EpochStreamer: streamer,
    SessionRegistry: sessions,
    PolicyStack: stack,
    WhitelistPolicy: whitelist,
    SpendCapPolicy: spendCap,
    TimeWindowPolicy: timeWindow,
    RateLimitPolicy: rateLimit,
    CumulativeValuePolicy: cumulative,
    MarketplacePayments: marketplace,
  } = at;

  // Roots. On mainnet the root is rotated off the deployer, so the chain names it.
  let root = deployRoot;
  if (mainnet)
    check("OrgRegistry names a root", () => (root = call(registry, "root()(address)")) !== ZERO);

  // The root's policy stack is read from the current root. On mainnet the hand-over clears the
  // old root's stack (runbook §8, step 5), and the check asserts that it is zero.
  let rootStack;
  check("the root has its own policy stack", () => {
    rootStack = call(router, "policyOf(address)(address)", root);
    return rootStack !== ZERO && rootStack !== stack;
  });
  if (mainnet)
    check("the old root's policy stack is cleared", () => {
      if (root === deployRoot) return false;
      return call(router, "policyOf(address)(address)", deployRoot) === ZERO;
    });

  // Bytecode: every published address and every contract the deploy created.
  const deployed = new Map(Object.entries(at).map(([name, address]) => [address, name]));
  for (const t of transactions) deployed.set(lc(t.address), t.contract);
  if (rootStack && rootStack !== ZERO) deployed.set(rootStack, "PolicyStack");
  for (const [address, name] of deployed) {
    check(`${name} ${address} runs the bytecode in out/`, () => {
      const { object, immutables } = artifact(name, out);
      const onchain = read(["code", address]);
      return (
        onchain.length > 2 && comparable(onchain, immutables).equals(comparable(object, immutables))
      );
    });
  }

  for (const [what, to, sig] of [
    ["OrgRegistry.root", registry, "root()(address)"],
    ["GovernanceModule.humanRoot", gov, "humanRoot()(address)"],
    ["SessionRegistry.humanRoot", sessions, "humanRoot()(address)"],
    ["EpochStreamer.operator", streamer, "operator()(address)"],
    // The issuer defaults to the root and follows it through `rotateRoot`.
    ["SessionRegistry.issuer", sessions, "issuer()(address)"],
  ]) {
    check(`${what} is the human root`, () => call(to, sig) === root);
  }

  // Governor and policy admin.
  const governed = {
    OrgRegistry: registry,
    SessionRegistry: sessions,
    Treasury: treasury,
    EscalationRouter: router,
    EpochStreamer: streamer,
    WhitelistPolicy: whitelist,
    SpendCapPolicy: spendCap,
  };
  for (const [name, a] of Object.entries(governed)) {
    check(`${name}.governor is the GovernanceModule`, () => call(a, "governor()(address)") === gov);
    check(`${name} has no pending governor`, () => call(a, "pendingGovernor()(address)") === ZERO);
  }
  for (const [name, a] of [
    ["WhitelistPolicy", whitelist],
    ["SpendCapPolicy", spendCap],
  ]) {
    check(`${name}.admin is zero or the governor`, () =>
      [ZERO, gov].includes(call(a, "admin()(address)")),
    );
  }
  // These two keep an immutable `admin`, which can do nothing once the recorder is bound.
  for (const [name, a] of [
    ["RateLimitPolicy", rateLimit],
    ["CumulativeValuePolicy", cumulative],
  ]) {
    check(`${name} recorder is locked`, () => call(a, "recorderLocked()(bool)") === "true");
  }

  // Asset.
  let asset;
  check("Treasury.token is a contract", () => {
    asset = call(treasury, "token()(address)");
    return read(["code", asset]).length > 2;
  });
  if (mainnet) {
    check("Treasury.token is canonical USDC", () => asset === BASE_USDC);
    report(
      !record.mockUSDC && !transactions.some((t) => t.contract.startsWith("Mock")),
      "the deploy created no mock",
    );
  } else if (record.mockUSDC) {
    check("Treasury.token is the recorded MockUSDC", () => asset === lc(record.mockUSDC));
  }

  // Wiring.
  for (const [what, to, sig, want] of [
    ["Treasury.orgRegistry is the OrgRegistry", treasury, "orgRegistry()(address)", registry],
    ["Treasury.spender is the EscalationRouter", treasury, "spender()(address)", router],
    ["Treasury.streamer is the EpochStreamer", treasury, "streamer()(address)", streamer],
    ["EpochStreamer.treasury is the Treasury", streamer, "treasury()(address)", treasury],
    ["EscalationRouter.orgRegistry is the OrgRegistry", router, "orgRegistry()(address)", registry],
    ["EscalationRouter.policy is the PolicyStack", router, "policy()(address)", stack],
    ["EscalationRouter.treasury is the Treasury", router, "treasury()(address)", treasury],
    [
      "EscalationRouter.rateRecorder is the RateLimitPolicy",
      router,
      "rateRecorder()(address)",
      rateLimit,
    ],
    [
      "EscalationRouter.valueRecorder is the CumulativeValuePolicy",
      router,
      "valueRecorder()(address)",
      cumulative,
    ],
    [
      "EscalationRouter.sessionRegistry is the SessionRegistry",
      router,
      "sessionRegistry()(address)",
      sessions,
    ],
    ["RateLimitPolicy.recorder is the EscalationRouter", rateLimit, "recorder()(address)", router],
    [
      "CumulativeValuePolicy.recorder is the EscalationRouter",
      cumulative,
      "recorder()(address)",
      router,
    ],
    [
      "SessionRegistry.orgRegistry is the OrgRegistry",
      sessions,
      "orgRegistry()(address)",
      registry,
    ],
    [
      "SessionRegistry.escalationRouter is the EscalationRouter",
      sessions,
      "escalationRouter()(address)",
      router,
    ],
  ]) {
    check(what, () => call(to, sig) === want);
  }
  // The stacks enforce the recorded policies, so the checks above are about the live ones.
  const modules = (a) =>
    Array.from({ length: Number(read(["call", a, "moduleCount()(uint256)"])) }, (_, i) =>
      call(a, "modules(uint256)(address)", String(i)),
    ).join();
  const rootModules = [timeWindow, whitelist, spendCap, rateLimit];
  check(
    "the default PolicyStack holds the recorded policies",
    () => modules(stack) === [...rootModules, cumulative].join(),
  );
  check(
    "the root's PolicyStack is the default minus the window budget",
    () => modules(rootStack) === rootModules.join(),
  );

  // MarketplacePayments has its own governor (plan §4), not the GovernanceModule.
  let marketplaceGovernor;
  check("MarketplacePayments has a governor", () => {
    marketplaceGovernor = call(marketplace, "governor()(address)");
    return marketplaceGovernor !== ZERO;
  });
  check(
    "MarketplacePayments has no pending governor",
    () => call(marketplace, "pendingGovernor()(address)") === ZERO,
  );
  check("MarketplacePayments.token is the asset", () => {
    const token = call(marketplace, "token()(address)");
    // A testnet DeployProtocol run without ASSET creates its own MockUSDC.
    return (
      token === asset ||
      (!mainnet && transactions.some((t) => t.contract === "MockUSDC" && lc(t.address) === token))
    );
  });
  if (expected.governor) {
    check(
      "MarketplacePayments.governor is the explicit governor",
      () => marketplaceGovernor === lc(expected.governor),
    );
  }
  if (expected.feeRecipient) {
    check(
      "MarketplacePayments.feeRecipient is the explicit recipient",
      () => call(marketplace, "feeRecipient()(address)") === lc(expected.feeRecipient),
    );
  }

  // The deployer appears in no role.
  check(
    "SpendCapPolicy.recorder is not the deployer",
    () => call(spendCap, "recorder()(address)") !== deployer,
  );
  if (mainnet) {
    report(root !== deployer, "the deployer is not the human root");
    check("the deployer holds no voting power", () =>
      /^0\b/.test(call(gov, "votingPower(address)(uint256)", deployer)),
    );
    check(
      "the deployer is not the MarketplacePayments governor",
      () => marketplaceGovernor !== deployer,
    );
    check(
      "the deployer is not the fee recipient",
      () => call(marketplace, "feeRecipient()(address)") !== deployer,
    );
  }

  // No leftover bootstrap authority: simulated from the deployer, each setter reverts.
  const other = "0x000000000000000000000000000000000000bEEF";
  const setters = [
    ["OrgRegistry", "setGovernor(address)", other],
    ["OrgRegistry", "setPendingGovernor(address)", other],
    ["SessionRegistry", "setGovernor(address)", other],
    ["SessionRegistry", "setPendingGovernor(address)", other],
    ["Treasury", "setGovernor(address)", other],
    ["Treasury", "setPendingGovernor(address)", other],
    ["Treasury", "setStreamer(address)", other],
    ["EscalationRouter", "setGovernor(address)", other],
    ["EscalationRouter", "setPendingGovernor(address)", other],
    ["EscalationRouter", "setTreasury(address)", other],
    ["WhitelistPolicy", "setPendingGovernor(address)", other],
    ["WhitelistPolicy", "setAllowed(address,bool)", other, "true"],
    ["SpendCapPolicy", "setPendingGovernor(address)", other],
    ["SpendCapPolicy", "setAgentCap(address,uint256)", other, "1"],
    ["RateLimitPolicy", "setRecorder(address)", other],
    ["CumulativeValuePolicy", "setRecorder(address)", other],
  ];
  // A testnet deployer may be the marketplace governor; a stranger's accept still fails.
  if (mainnet || marketplaceGovernor !== deployer) {
    setters.push(["MarketplacePayments", "setPendingGovernor(address)", other]);
  }
  setters.push(["MarketplacePayments", "acceptGovernor()"]);
  for (const [name, sig, ...args] of setters) {
    check(`deployer is refused by ${sig} on ${name}`, () => refuses(deployer, at[name], sig, args));
  }
  return failures;
}

function main(argv) {
  const usage = () => {
    console.error(
      "usage: check-deployment.mjs <chainId> [--rpc-url <url>] [--record <file>] (or set RPC_URL)",
    );
    process.exit(2);
  };
  const [chainArg, ...rest] = argv.filter((a) => a !== "--");
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!["--rpc-url", "--record"].includes(rest[i]) || !rest[i + 1]) usage();
    flags[rest[i]] = rest[i + 1];
  }
  const chainId = Number(chainArg);
  const rpcUrl = flags["--rpc-url"] || process.env.RPC_URL;
  if (!Number.isInteger(chainId) || chainId <= 0 || !rpcUrl) usage();

  const file = flags["--record"]
    ? resolve(flags["--record"])
    : join(contracts, "deployments", `${chainId}.json`);
  if (!existsSync(file)) {
    console.error(`error: no deployment record at ${file}`);
    process.exit(2);
  }
  if (spawnSync("cast", ["--version"]).status !== 0) {
    console.error("error: cast not found; install Foundry (https://getfoundry.sh).");
    process.exit(2);
  }
  const record = JSON.parse(readFileSync(file, "utf8"));
  console.log(
    `Checking chain ${chainId} against ${file} (commit ${record.deployment?.commit ?? "unrecorded"})`,
  );
  const failures = checkDeployment({
    record,
    chainId,
    rpcUrl,
    expected: {
      governor: process.env.MARKETPLACE_GOVERNOR,
      feeRecipient: process.env.PLATFORM_FEE_RECIPIENT,
    },
  });
  if (failures.length) {
    console.error(`\nDeployment check failed:\n${failures.map((f) => `  - ${f}`).join("\n")}`);
    process.exit(1);
  }
  console.log("\nDeployment check passed.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(process.argv.slice(2));
