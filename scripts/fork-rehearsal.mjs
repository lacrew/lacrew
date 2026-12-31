#!/usr/bin/env node
/**
 * Stage 0 of docs/deployment-plan.md: rehearse the release deploy against local
 * Anvil forks of the public testnets, then prove the post-deploy state.
 *
 *   pnpm rehearse:fork                   Ethereum Sepolia and Base Sepolia
 *   pnpm rehearse:fork -- sepolia        one chain (sepolia | base-sepolia)
 *
 * Per chain it forks the testnet into a throwaway Anvil, funds a freshly
 * generated key on the fork (no real key, nothing is broadcast to the public
 * chain), runs the real DeployOrg and DeployProtocol scripts with --broadcast,
 * writes the deployment record to a temporary file and checks it against the fork with
 * scripts/check-deployment.mjs, independently of the scripts' own post-conditions.
 * If that check passes, it runs the smoke test of docs/deployment-plan.md §5 step 7
 * (scripts/smoke-test.mjs) against the fork, on the same record file.
 *
 * Env: SEPOLIA_FORK_URL, BASE_SEPOLIA_FORK_URL (public RPCs by default),
 *      REHEARSAL_PORT (first Anvil port, default 8645).
 * Needs Foundry (forge, cast, anvil) and `contracts/lib` (script/install-libs.sh).
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDeployment } from "./check-deployment.mjs";

const scripts = dirname(fileURLToPath(import.meta.url));
const contracts = join(scripts, "..", "contracts");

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

const SPEND_CAP = "50000000";
const sh = (cmd, args, opts = {}) =>
  spawnSync(cmd, args, { cwd: contracts, encoding: "utf8", ...opts });

function cast(args) {
  const r = sh("cast", args);
  if (r.status !== 0) throw new Error(`cast ${args.join(" ")}: ${(r.stderr || "").trim()}`);
  return r.stdout.trim();
}
let rpc = "";

async function waitForRpc(url) {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}',
      });
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`anvil did not come up at ${url} (is the fork RPC reachable?)`);
}

function deploy(script, env, key) {
  const r = sh(
    "forge",
    [
      "script",
      `script/${script}.s.sol:${script}`,
      "--rpc-url",
      rpc,
      "--private-key",
      key,
      "--broadcast",
      "--slow",
    ],
    { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] },
  );
  if (r.status !== 0) throw new Error(`${script} failed:\n${r.stdout}\n${r.stderr}`);
  const run = JSON.parse(
    readFileSync(
      join(contracts, "broadcast", `${script}.s.sol`, String(env.CHAIN), "run-latest.json"),
      "utf8",
    ),
  );
  return run.transactions.find((tx) => tx.contractName === "MockUSDC")?.contractAddress;
}

/** Plan §5 step 7 against the stack just deployed, through the publish step's record file. */
function smoke(chain, key) {
  const dir = mkdtempSync(join(tmpdir(), "lacrew-rehearsal-"));
  const record = join(dir, `${chain.id}.json`);
  const node = (script, args, env) => {
    const r = spawnSync(process.execPath, [join(scripts, script), ...args], {
      env: { ...process.env, ...env },
      stdio: "inherit",
    });
    if (r.status !== 0) throw new Error(`${script} failed (exit ${r.status})`);
  };
  try {
    node("write-deployment-record.mjs", [String(chain.id), "--out", record]);
    node("smoke-test.mjs", [String(chain.id), "--record", record, "--run", "rehearsal"], {
      DEPLOYER_PRIVATE_KEY: key,
      SMOKE_RPC_URL: rpc,
      // The rehearsal's own log is the record; the smoke test adds nothing to a summary.
      GITHUB_STEP_SUMMARY: "",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The read-only check of §5 step 5, on the publish step's record file. */
function verify(chain, expected) {
  const dir = mkdtempSync(join(tmpdir(), "lacrew-rehearsal-"));
  const file = join(dir, `${chain.id}.json`);
  try {
    const r = spawnSync(
      process.execPath,
      [join(scripts, "write-deployment-record.mjs"), String(chain.id), "--out", file],
      { stdio: "inherit" },
    );
    if (r.status !== 0) throw new Error(`write-deployment-record.mjs failed (exit ${r.status})`);
    const record = JSON.parse(readFileSync(file, "utf8"));
    return checkDeployment({ record, chainId: chain.id, rpcUrl: rpc, expected });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function rehearse(chain) {
  const port = Number(process.env.REHEARSAL_PORT || 8645) + (chain.id === 84532 ? 1 : 0);
  rpc = `http://127.0.0.1:${port}`;
  const anvil = spawn("anvil", ["--fork-url", chain.url, "--port", String(port), "--silent"], {
    stdio: "ignore",
  });
  const failures = [];
  const check = (ok, what) => {
    console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
    if (!ok) failures.push(`${chain.name}: ${what}`);
  };
  try {
    await waitForRpc(rpc);
    check(
      Number(cast(["chain-id", "--rpc-url", rpc])) === chain.id,
      `fork reports chain id ${chain.id}`,
    );

    const wallet = () => JSON.parse(cast(["wallet", "new", "--json"])).data[0];
    const deployer = wallet();
    const governor = wallet();
    const feeRecipient = wallet();
    for (const w of [deployer, governor, feeRecipient]) {
      cast(["rpc", "anvil_setBalance", w.address, "0x56BC75E2D63100000", "--rpc-url", rpc]);
    }

    console.log(`\n${chain.name} fork: DeployOrg`);
    const asset = deploy(
      "DeployOrg",
      {
        CHAIN: String(chain.id),
        HUMAN_ROOT: deployer.address,
        DEPLOY_MOCK_ASSET: "true",
        DEFAULT_SPEND_CAP: SPEND_CAP,
      },
      deployer.private_key,
    );
    console.log(`\n${chain.name} fork: DeployProtocol`);
    deploy(
      "DeployProtocol",
      {
        CHAIN: String(chain.id),
        MARKETPLACE_GOVERNOR: governor.address,
        PLATFORM_FEE_RECIPIENT: feeRecipient.address,
        ASSET: asset,
      },
      deployer.private_key,
    );

    console.log(`\n${chain.name} fork: post-deploy state`);
    failures.push(
      ...verify(chain, {
        governor: governor.address,
        feeRecipient: feeRecipient.address,
      }).map((f) => `${chain.name}: ${f}`),
    );

    // The smoke test drives a live org, so it runs only on a stack that passed the check.
    if (failures.length === 0) {
      console.log(`\n${chain.name} fork: smoke test`);
      smoke(chain, deployer.private_key);
    } else {
      console.log(`\n${chain.name} fork: smoke test skipped, the post-deploy check failed`);
    }
  } finally {
    anvil.kill();
  }
  return failures;
}

function main() {
  for (const tool of ["forge", "cast", "anvil"]) {
    if (sh(tool, ["--version"]).status !== 0) {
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
  const picked = wanted.length ? wanted : Object.keys(CHAINS);
  for (const k of picked) {
    if (!CHAINS[k]) {
      console.error(`error: unknown chain "${k}" (use ${Object.keys(CHAINS).join(" | ")})`);
      process.exit(1);
    }
  }
  return picked;
}

const picked = main();
const all = [];
for (const k of picked) {
  try {
    all.push(...(await rehearse(CHAINS[k])));
  } catch (e) {
    all.push(`${CHAINS[k].name}: ${e.message}`);
  }
}
if (all.length) {
  console.error(`\nRehearsal failed:\n${all.map((f) => `  - ${f}`).join("\n")}`);
  process.exit(1);
}
console.log(`\nRehearsal passed on ${picked.map((k) => CHAINS[k].name).join(" and ")}.`);
