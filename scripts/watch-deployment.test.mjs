/**
 * Proves scripts/watch-deployment.mjs reports every event it watches, against a real
 * Anvil. It starts Anvil on a free local port, deploys DeployMockOrg, triggers each
 * event (governor, pending governor, root, issuer, marketplace fee and recipient,
 * treasury withdrawal and allowance spend), and asserts the watcher flags each
 * triggering transaction with the right kind. Transfers below the threshold must not be
 * flagged. A later range with no activity must exit 0.
 *
 *   node --test scripts/watch-deployment.test.mjs      (or: pnpm test:watch-deployment)
 *
 * Needs Foundry (anvil, forge, cast) and contracts/lib (script/install-libs.sh). It
 * sends only to the local Anvil it starts; the funded keys are Anvil's public defaults.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const contracts = join(root, "contracts");
const watcher = join(root, "scripts", "watch-deployment.mjs");

/** Anvil's public default accounts (test only, never funded anywhere real). */
const DEPLOYER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ACCOUNT = {
  deployer: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  newGovernor: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
  feeRecipient: "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
  newRoot: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
  sessionRoot: "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720",
  moduleRoot: "0xBcd4042DE499D14e55001CcbB24a551F3b954096",
  newIssuer: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
  payee: "0x976EA74026E726554dB657fA54763abd0C3a0aa9",
  node: "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955",
  spendTo: "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f",
};
const USDC = 1_000_000n; // MockUSDC has 6 decimals
const THRESHOLD_TOKENS = 1000; // flags outflows strictly above 1000 USDC
const ETH_100 = "0x56bc75e2d63100000";

/** The record keys, and the contract names DeployMockOrg gives them in its broadcast. */
const RECORD_KEYS = {
  OrgRegistry: "orgRegistry",
  GovernanceModule: "governanceModule",
  SessionRegistry: "sessionRegistry",
  EscalationRouter: "escalationRouter",
  EpochStreamer: "epochStreamer",
  Treasury: "treasury",
  WhitelistPolicy: "whitelistPolicy",
  SpendCapPolicy: "spendCapPolicy",
  MarketplacePayments: "marketplacePayments",
  MockUSDC: "mockUSDC",
};

const scratch = mkdtempSync(join(tmpdir(), "lacrew-watch-deployment-"));
const foundryEnv = {
  FOUNDRY_BROADCAST: join(scratch, "broadcast"),
  FOUNDRY_CACHE_PATH: join(scratch, "cache"),
  FOUNDRY_OUT: join(scratch, "out"),
};

let port;
let rpc;
let anvil;
let record;
let recordFile;

/** DeployMockOrg overwrites contracts/deployments/<chainId>.json, so the test puts it back. */
const localRecord = join(contracts, "deployments", "31337.json");
let localRecordBefore;

function sh(cmd, args, { env = {}, cwd = contracts } = {}) {
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  return r;
}

function mustRun(cmd, args, opts) {
  const r = sh(cmd, args, opts);
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.slice(0, 2).join(" ")} failed:\n${r.stderr || r.stdout}`);
  }
  return r.stdout.trim();
}

const cast = (...args) => mustRun("cast", [...args, "--rpc-url", rpc]);
const call = (to, sig, ...args) => cast("call", to, sig, ...args);

/** Impersonates `from` on Anvil, then sends `sig(args)` to `to` as it. Returns the tx hash. */
function send(from, to, sig, ...args) {
  mustRun("cast", ["rpc", "anvil_impersonateAccount", from, "--rpc-url", rpc]);
  mustRun("cast", ["rpc", "anvil_setBalance", from, ETH_100, "--rpc-url", rpc]);
  const out = mustRun("cast", [
    "send",
    to,
    sig,
    ...args,
    "--from",
    from,
    "--unlocked",
    "--json",
    "--rpc-url",
    rpc,
  ]);
  const receipt = JSON.parse(out);
  assert.equal(receipt.status, "0x1", `tx to ${to} ${sig} reverted`);
  return receipt.transactionHash.toLowerCase();
}

const governorOf = (address) => call(address, "governor()(address)").toLowerCase();

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function startAnvil() {
  for (let attempt = 0; attempt < 5; attempt++) {
    port = 20000 + Math.floor(Math.random() * 20000);
    rpc = `http://127.0.0.1:${port}`;
    anvil = spawn("anvil", ["--port", String(port), "--silent"], { stdio: "ignore" });
    let exited = false;
    anvil.on("exit", () => (exited = true));
    for (let i = 0; i < 50 && !exited; i++) {
      if (sh("cast", ["chain-id", "--rpc-url", rpc]).status === 0) return;
      await sleep(200);
    }
    anvil.kill();
  }
  throw new Error("could not start anvil on a free port");
}

/** Deploys DeployMockOrg and writes the record the watcher reads, from the broadcast. */
function deployAndRecord() {
  mustRun(
    "forge",
    [
      "script",
      "script/DeployMockOrg.s.sol:DeployMockOrg",
      "--rpc-url",
      rpc,
      "--broadcast",
      "--private-key",
      DEPLOYER_KEY,
      "--non-interactive",
    ],
    { env: foundryEnv },
  );
  const broadcast = JSON.parse(
    readFileSync(
      join(foundryEnv.FOUNDRY_BROADCAST, "DeployMockOrg.s.sol", "31337", "run-latest.json"),
      "utf8",
    ),
  );
  record = { chainId: 31337 };
  for (const tx of broadcast.transactions) {
    const key = RECORD_KEYS[tx.contractName];
    if (key && tx.contractAddress) record[key] = tx.contractAddress;
  }
  recordFile = join(scratch, "31337.json");
  writeFileSync(recordFile, JSON.stringify(record, null, 2));
}

/** Runs the watcher over [fromBlock, latest] with a threshold, and returns its output. */
function watch(fromBlock, extra = []) {
  const args = [
    watcher,
    "31337",
    "--rpc-url",
    rpc,
    "--record",
    recordFile,
    "--from-block",
    String(fromBlock),
    "--threshold",
    String(THRESHOLD_TOKENS),
    ...extra,
  ];
  const r = spawnSync(process.execPath, args, { encoding: "utf8", cwd: root });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("watch-deployment against a local Anvil", () => {
  /** Hash of each triggering transaction, and the kind the watcher must report for it. */
  const expected = [];
  /** Transactions the watcher must not flag (outflows under the threshold). */
  const silent = [];
  let startBlock;

  before(async () => {
    localRecordBefore = existsSync(localRecord) ? readFileSync(localRecord) : undefined;
    await startAnvil();
    deployAndRecord();
    startBlock = Number(cast("block-number"));

    const mp = record.marketplacePayments;
    // Marketplace fee and recipient, then the governor hand-over on this contract.
    expected.push([
      send(governorOf(mp), mp, "setFeeBps(uint16)", "1500"),
      "marketplace fee changed",
    ]);
    expected.push([
      send(governorOf(mp), mp, "setFeeRecipient(address)", ACCOUNT.feeRecipient),
      "marketplace fee recipient changed",
    ]);
    expected.push([
      send(governorOf(mp), mp, "setPendingGovernor(address)", ACCOUNT.newGovernor),
      "pending governor set",
    ]);
    expected.push([send(ACCOUNT.newGovernor, mp, "acceptGovernor()"), "governor changed"]);

    // Governor hand-over on each org contract that the watch covers.
    for (const key of [
      "orgRegistry",
      "sessionRegistry",
      "treasury",
      "escalationRouter",
      "epochStreamer",
      "whitelistPolicy",
      "spendCapPolicy",
    ]) {
      const target = record[key];
      const gov = governorOf(target);
      expected.push([
        send(gov, target, "setPendingGovernor(address)", ACCOUNT.newGovernor),
        "pending governor set",
      ]);
      expected.push([send(ACCOUNT.newGovernor, target, "acceptGovernor()"), "governor changed"]);
    }

    // Root rotation on each contract that emits RootRotated, and the issuer change.
    expected.push([
      send(ACCOUNT.newGovernor, record.orgRegistry, "rotateRoot(address)", ACCOUNT.newRoot),
      "root rotated",
    ]);
    expected.push([
      send(ACCOUNT.newGovernor, record.sessionRegistry, "rotateRoot(address)", ACCOUNT.sessionRoot),
      "root rotated",
    ]);
    // GovernanceModule rotates through its own proposal path: it calls itself.
    expected.push([
      send(
        record.governanceModule,
        record.governanceModule,
        "rotateRoot(address,address[])",
        ACCOUNT.moduleRoot,
        "[]",
      ),
      "root rotated",
    ]);
    expected.push([
      send(ACCOUNT.newGovernor, record.sessionRegistry, "setIssuer(address)", ACCOUNT.newIssuer),
      "session issuer changed",
    ]);

    // Treasury outflows: one under the threshold (silent), one over (flagged).
    const treasury = record.treasury;
    silent.push(
      send(
        ACCOUNT.newGovernor,
        treasury,
        "withdraw(address,uint256)",
        ACCOUNT.payee,
        String(5n * USDC),
      ),
    );
    expected.push([
      send(
        ACCOUNT.newGovernor,
        treasury,
        "withdraw(address,uint256)",
        ACCOUNT.payee,
        String(2000n * USDC),
      ),
      "treasury withdrawal",
    ]);

    // Allowance spend, through the treasury's spender (the escalation router).
    send(
      ACCOUNT.newGovernor,
      treasury,
      "streamAllowance(address,uint256,uint64)",
      ACCOUNT.node,
      String(3005n * USDC),
      "1",
    );
    const spender = call(treasury, "spender()(address)").toLowerCase();
    silent.push(
      send(
        spender,
        treasury,
        "spendAllowance(address,uint256,address)",
        ACCOUNT.node,
        String(5n * USDC),
        ACCOUNT.spendTo,
      ),
    );
    expected.push([
      send(
        spender,
        treasury,
        "spendAllowance(address,uint256,address)",
        ACCOUNT.node,
        String(3000n * USDC),
        ACCOUNT.spendTo,
      ),
      "treasury allowance spent",
    ]);

    // Let the last block be mined, so the range ending at latest is settled.
    mustRun("cast", ["rpc", "anvil_mine", "1", "--rpc-url", rpc]);
  });

  after(() => {
    anvil?.kill();
    if (localRecordBefore === undefined) rmSync(localRecord, { force: true });
    else writeFileSync(localRecord, localRecordBefore);
  });

  it("flags every triggered event with its kind, and the outflow over the threshold", () => {
    const { code, out } = watch(startBlock);
    assert.equal(code, 1, out);
    const lines = out.split("\n").filter((l) => l.startsWith("FLAG "));
    for (const [hash, kind] of expected) {
      const hit = lines.some((l) => l.includes(`tx=${hash}`) && l.includes(`FLAG ${kind} `));
      assert.ok(hit, `no "${kind}" flag for ${hash}\n${out}`);
    }
    // Every kind the watch covers is reported at least once.
    for (const kind of [
      "governor changed",
      "pending governor set",
      "root rotated",
      "session issuer changed",
      "marketplace fee changed",
      "marketplace fee recipient changed",
      "treasury withdrawal",
      "treasury allowance spent",
    ]) {
      assert.ok(
        lines.some((l) => l.startsWith(`FLAG ${kind} `)),
        `no ${kind} flag\n${out}`,
      );
    }
  });

  it("does not flag outflows at or under the threshold", () => {
    const { out } = watch(startBlock);
    for (const hash of silent) {
      assert.ok(!out.includes(`tx=${hash}`), `under-threshold outflow ${hash} was flagged\n${out}`);
    }
  });

  it("exits 0 when the range has nothing to report", () => {
    const latest = Number(cast("block-number"));
    const { code, out } = watch(latest, ["--to-block", String(latest)]);
    assert.equal(code, 0, out);
    assert.match(out, /No findings/);
  });

  it("exits 2 for a block past the chain head, and does not report it clean", () => {
    const latest = Number(cast("block-number"));
    const { code, out } = watch(startBlock, ["--to-block", String(latest + 1000)]);
    assert.equal(code, 2, out);
    assert.doesNotMatch(out, /No findings/);
  });

  it("exits 2 for a malformed record", () => {
    const bad = join(scratch, "bad.json");
    writeFileSync(bad, "{ not json");
    const r = spawnSync(
      process.execPath,
      [watcher, "31337", "--rpc-url", rpc, "--record", bad, "--from-block", "0"],
      {
        encoding: "utf8",
      },
    );
    assert.equal(r.status, 2, r.stdout + r.stderr);
  });

  it("exits 2 on a usage error", () => {
    const r = spawnSync(
      process.execPath,
      [watcher, "31337", "--rpc-url", rpc, "--record", recordFile],
      {
        encoding: "utf8",
      },
    );
    assert.equal(r.status, 2, r.stderr);
  });
});
