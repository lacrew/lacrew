#!/usr/bin/env node
/**
 * Step 7 of docs/deployment-plan.md §5: prove the full flow on a deployed chain.
 *
 *   pnpm smoke -- <chainId> [--run <id>] [--record <file>]
 *
 * Against the stack in contracts/deployments/<chainId>.json it creates a manager and a
 * worker under the human root, streams the worker an allowance, spends under the cap
 * (ALLOW), spends over it (ESCALATE) and has the manager approve, raises the cap with a
 * proposal that is voted and executed, issues and revokes a session key, then removes what
 * it created.
 *
 * Every step reads the chain first and does only what is still missing, so a run that has
 * to wait (exit code 75) is continued by the same command with the same `--run` id. It
 * waits when another human seat makes a proposal sit out its delay or timelock, or when
 * the EpochStreamer's next epoch has not opened yet.
 *
 * Env: DEPLOYER_PRIVATE_KEY (the org's human root; on 31337 it defaults to Anvil account
 *      #0), SEPOLIA_RPC_URL / BASE_SEPOLIA_RPC_URL, or SMOKE_RPC_URL to override either.
 * Neither the key nor the RPC URL is ever printed. The manager and session keys are derived
 * from the root key and the run id, so nothing has to be stored between runs.
 *
 * Testnets and local chains only. Needs `pnpm install` and a built @lacrew/core.
 */

import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  concat,
  encodeFunctionData,
  http,
  keccak256,
  parseEventLogs,
  stringToHex,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia, foundry, sepolia } from "viem/chains";
import {
  escalationRouterAbi,
  epochStreamerAbi,
  governanceModuleAbi,
  mockUsdcAbi,
  orgRegistryAbi,
  policyModuleAbi,
  sessionRegistryAbi,
  spendCapPolicyAbi,
  treasuryAbi,
  whitelistPolicyAbi,
} from "@lacrew/core";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Public Anvil account #0: the root of a local deploy, worthless anywhere else. */
const ANVIL_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

const CHAINS = {
  11155111: { chain: sepolia, rpcEnv: "SEPOLIA_RPC_URL" },
  84532: { chain: baseSepolia, rpcEnv: "BASE_SEPOLIA_RPC_URL" },
  31337: { chain: foundry, rpcDefault: "http://127.0.0.1:8545", keyDefault: ANVIL_KEY },
};

/** Exit code for "nothing failed, run the same command again later" (sysexits EX_TEMPFAIL). */
const EXIT_PENDING = 75;

const Verdict = { ALLOW: 0, ESCALATE: 1 };
const Tier = { Low: 0, High: 1 };
const NodeKind = { Manager: 1, Worker: 2 };
const SCOPE_ALL = 3n;
const EXECUTION_WINDOW = 14n * 86400n;

/** Amounts in whole units of the treasury asset. */
const AMOUNTS = { allow: 1n, workerCap: 10n, escalate: 20n, raisedCap: 25n, grant: 30n };

/** Gas one transaction of a derived sender is budgeted, above what any of them uses. */
const AGENT_GAS = 800_000n;

class Pending extends Error {
  constructor(reason, until) {
    super(reason);
    this.until = until;
  }
}

let runId;
const secrets = [];
/** viem errors quote the RPC URL, which carries the provider key. */
function redact(text) {
  return secrets.reduce((s, secret) => s.split(secret).join("***"), String(text));
}

function summary(line) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${redact(line)}\n`);
  }
}
const say = (line) => console.log(redact(line));
const step = (title) => {
  say(`\n${title}`);
  summary(`- ${title}`);
};
const ok = (line) => say(`  ok   ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const when = (seconds) => new Date(Number(seconds) * 1000).toISOString();

function parseArgs(argv) {
  const args = argv.filter((a) => a !== "--");
  const take = (flag) => {
    const i = args.indexOf(flag);
    if (i < 0) return undefined;
    const [, value] = args.splice(i, 2);
    if (!value) throw new Error(`${flag} needs a value`);
    return value;
  };
  const run = take("--run") || Date.now().toString(36);
  const record = take("--record");
  const chainId = Number(args[0]);
  if (args.length !== 1 || !CHAINS[chainId]) {
    throw new Error(
      `usage: smoke-test.mjs <chainId> [--run <id>] [--record <file>]; chain ids: ${Object.keys(CHAINS).join(", ")}`,
    );
  }
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(run)) {
    throw new Error("--run takes up to 64 letters, digits, dots, dashes or underscores");
  }
  return { chainId, run, record };
}

async function main() {
  const { chainId, run, record: recordFlag } = parseArgs(process.argv.slice(2));
  runId = run;
  const { chain, rpcEnv, rpcDefault, keyDefault } = CHAINS[chainId];

  const rpc = process.env.SMOKE_RPC_URL || (rpcEnv ? process.env[rpcEnv] : rpcDefault);
  if (!rpc) throw new Error(`set ${rpcEnv} (or SMOKE_RPC_URL)`);
  if (rpcEnv) secrets.push(rpc);
  let key = (process.env.DEPLOYER_PRIVATE_KEY || keyDefault || "").trim();
  if (!key) throw new Error("set DEPLOYER_PRIVATE_KEY to the org's human root key");
  if (!key.startsWith("0x")) key = `0x${key}`;
  secrets.push(key, key.slice(2));

  const recordFile = recordFlag || join(root, "contracts", "deployments", `${chainId}.json`);
  let record;
  try {
    record = JSON.parse(readFileSync(recordFile, "utf8"));
  } catch (e) {
    throw new Error(`cannot read the deployment record ${recordFile}: ${e.code || e.message}`);
  }
  if (record.chainId !== chainId) {
    throw new Error(`${recordFile} is for chain ${record.chainId}, not ${chainId}`);
  }

  const transport = http(rpc);
  const pollingInterval = /\/\/(127\.0\.0\.1|localhost)[:/]/.test(rpc) ? 250 : 3000;
  const client = createPublicClient({ chain, transport, pollingInterval });
  const got = await client.getChainId();
  if (got !== chainId) throw new Error(`the RPC reports chain id ${got}, expected ${chainId}`);

  const human = privateKeyToAccount(key);
  const derived = (role) =>
    privateKeyToAccount(
      keccak256(
        concat([key, stringToHex(`lacrew-smoke/${chainId}/${record.orgRegistry}/${run}/${role}`)]),
      ),
    );
  const manager = derived("manager");
  const session = derived("session");
  // Never sign: the worker spends through its session key, the vendor only receives.
  const worker = derived("worker").address;
  const vendor = derived("vendor").address;

  const at = (name, abi) => {
    if (!record[name]) throw new Error(`${recordFile} has no ${name}`);
    return { address: record[name], abi };
  };
  const stack = {
    registry: at("orgRegistry", orgRegistryAbi),
    gov: at("governanceModule", governanceModuleAbi),
    treasury: at("treasury", treasuryAbi),
    router: at("escalationRouter", escalationRouterAbi),
    streamer: at("epochStreamer", epochStreamerAbi),
    sessions: at("sessionRegistry", sessionRegistryAbi),
    spendCap: at("spendCapPolicy", spendCapPolicyAbi),
    whitelist: at("whitelistPolicy", whitelistPolicyAbi),
  };
  // A revert can come from any contract the call reaches, so decode against all of them.
  const errors = [
    ...new Map(
      Object.values(stack)
        .concat({ abi: mockUsdcAbi })
        .flatMap((c) => c.abi)
        .filter((x) => x.type === "error")
        .map((x) => [`${x.name}(${x.inputs.map((i) => i.type)})`, x]),
    ).values(),
  ];
  const withErrors = (abi) => [...abi.filter((x) => x.type !== "error"), ...errors];

  const read = (contract, functionName, args = []) =>
    client.readContract({
      address: contract.address,
      abi: withErrors(contract.abi),
      functionName,
      args,
    });

  /** Retries, because a load-balanced RPC can answer from a node behind the last receipt. */
  async function expect(what, check) {
    let last;
    for (let i = 0; i < 10; i++) {
      try {
        if (await check()) return ok(what);
        last = undefined;
      } catch (e) {
        last = e;
      }
      await sleep(i === 0 ? 250 : 2000);
    }
    throw new Error(`check failed: ${what}${last ? ` (${describe(last)})` : ""}`);
  }

  async function send(account, contract, functionName, args = [], label = functionName) {
    const wallet = createWalletClient({ account, chain, transport });
    const call = {
      account,
      address: contract.address,
      abi: withErrors(contract.abi),
      functionName,
      args,
    };
    let request;
    for (let attempt = 1; ; attempt++) {
      try {
        ({ request } = await client.simulateContract(call));
        break;
      } catch (e) {
        if (attempt === 3) throw e;
        await sleep(3000);
      }
    }
    const hash = await wallet.writeContract(request);
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 600_000 });
    if (receipt.status !== "success") throw new Error(`${label} reverted in ${hash}`);
    say(`  tx   ${label} ${hash}`);
    return receipt;
  }

  /**
   * Tops a derived sender up right before it sends: fee estimates move during a run, so
   * gas money handed out at the start can fall short.
   */
  async function fund(account) {
    const { maxFeePerGas } = await client.estimateFeesPerGas();
    const need = AGENT_GAS * maxFeePerGas;
    const balance = await client.getBalance({ address: account.address });
    if (balance >= need) return;
    const wallet = createWalletClient({ account: human, chain, transport });
    const hash = await wallet.sendTransaction({ to: account.address, value: 2n * need - balance });
    await client.waitForTransactionReceipt({ hash, timeout: 600_000 });
    say(`  tx   gas for ${account.address} ${hash}`);
  }

  const event = (receipt, abi, eventName) => {
    const [log] = parseEventLogs({ abi, eventName, logs: receipt.logs });
    if (!log) throw new Error(`no ${eventName} event in ${receipt.transactionHash}`);
    return log.args;
  };

  const chainTime = async () => (await client.getBlock()).timestamp;

  const nodeOf = async (account) => {
    try {
      return await read(stack.registry, "getNode", [account]);
    } catch (e) {
      if (revertName(e) === "NodeNotFound") return undefined;
      throw e;
    }
  };

  const asset = { address: await read(stack.treasury, "token"), abi: mockUsdcAbi };
  const unit = 10n ** BigInt(await read(asset, "decimals"));
  const amount = Object.fromEntries(Object.entries(AMOUNTS).map(([k, v]) => [k, v * unit]));
  const spent = () => read(asset, "balanceOf", [vendor]);

  say(`LaCrew smoke test on ${chain.name} (${chainId}), run id ${run}`);
  say(`  human root ${human.address}\n  manager ${manager.address}\n  worker ${worker}`);
  summary(`### Smoke test on ${chain.name}, run id \`${run}\``);

  step("Preflight");
  for (const [name, contract] of Object.entries(stack)) {
    const code = await client.getCode({ address: contract.address });
    if (!code || code === "0x") throw new Error(`${name} has no code at ${contract.address}`);
  }
  ok("every contract of the record has code");
  for (const [what, contract, fn] of [
    ["OrgRegistry.root", stack.registry, "root"],
    ["GovernanceModule.humanRoot", stack.gov, "humanRoot"],
    ["SessionRegistry.humanRoot", stack.sessions, "humanRoot"],
    ["EpochStreamer.operator", stack.streamer, "operator"],
  ]) {
    const holder = await read(contract, fn);
    if (holder.toLowerCase() !== human.address.toLowerCase()) {
      throw new Error(`${what} is ${holder}, but DEPLOYER_PRIVATE_KEY is ${human.address}`);
    }
  }
  ok("the key is the org's human root");
  for (const contract of [stack.router, stack.treasury]) {
    if (await read(contract, "paused")) throw new Error(`the stack is paused: ${contract.address}`);
  }
  if ((await client.getBalance({ address: human.address })) === 0n) {
    throw new Error(`${human.address} has no ETH for gas`);
  }

  /**
   * Brings each action's post-condition about through GovernanceModule: propose (or pick up
   * the proposal an earlier run left), vote, execute in order. Throws `Pending` when a
   * proposal has to wait out its delay or timelock.
   */
  async function govern(actions) {
    const open = [];
    for (const a of actions) if (!(await a.done())) open.push(a);
    if (!open.length) return;

    for (const a of open) {
      a.data = encodeFunctionData({ abi: a.contract.abi, functionName: a.fn, args: a.args });
      const now = await chainTime();
      const next = await read(stack.gov, "nextProposalId");
      for (let id = next - 1n; id > 0n && id >= next - 100n; id--) {
        const [, , target, , data, , , , deadline, eta, state] = await read(
          stack.gov,
          "proposals",
          [id],
        );
        const closes = (eta > deadline ? eta : deadline) + EXECUTION_WINDOW;
        if (
          state === 0 &&
          now <= closes &&
          target.toLowerCase() === a.contract.address.toLowerCase() &&
          data === a.data
        ) {
          a.id = id;
          break;
        }
      }
      if (a.id === undefined) {
        const receipt = await send(
          human,
          stack.gov,
          "propose",
          [a.tier ?? Tier.High, a.contract.address, a.data],
          `propose ${a.label}`,
        );
        a.id = event(receipt, governanceModuleAbi, "ProposalCreated").proposalId;
      }
      // A lagging RPC node reads a new proposal as an empty slot; voting waits for it.
      let deadline = 0n;
      await expect(`proposal #${a.id} is readable`, async () => {
        [, , , , , , , , deadline] = await read(stack.gov, "proposals", [a.id]);
        return deadline !== 0n;
      });
      const voted = await read(stack.gov, "hasVoted", [a.id, human.address]);
      if (!voted && (await chainTime()) <= deadline) {
        await send(human, stack.gov, "vote", [a.id, true], `vote yes on #${a.id}`);
      }
    }

    for (const a of open) {
      try {
        await send(human, stack.gov, "execute", [a.id], `execute #${a.id} ${a.label}`);
      } catch (e) {
        const [, , , , , , , , deadline, eta] = await read(stack.gov, "proposals", [a.id]);
        const reason = revertName(e);
        if (reason === "TimelockNotElapsed") {
          throw new Pending(`proposal #${a.id} (${a.label}) is in its delay`, eta);
        }
        if (reason === "QuorumNotMet" || reason === "Outvoted") {
          if ((await chainTime()) <= deadline) {
            throw new Pending(`proposal #${a.id} (${a.label}) needs other seats to vote`, deadline);
          }
        }
        throw e;
      }
      // `execute` also closes a lost or lapsed proposal without reverting.
      await expect(`${a.label} took effect`, a.done);
    }
  }

  const removed = async (account) => (await nodeOf(account)) === undefined;
  const addNode = (label, account, kind, parent) => ({
    label,
    contract: stack.registry,
    fn: "addNode",
    args: [account, kind, parent],
    tier: Tier.Low,
    done: async () => !(await removed(account)),
  });
  const setCap = (cap) => ({
    label: `set the worker's cap to ${cap / unit}`,
    contract: stack.spendCap,
    fn: "setAgentCap",
    args: [worker, cap],
    done: async () => (await read(stack.spendCap, "capOf", [worker])) === cap,
  });
  const setVendor = (allowed) => ({
    label: `${allowed ? "whitelist" : "de-list"} the vendor`,
    contract: stack.whitelist,
    fn: "setAllowed",
    args: [vendor, allowed],
    done: async () => (await read(stack.whitelist, "allowed", [vendor])) === allowed,
  });
  const keyValid = () => read(stack.sessions, "isKeyValid", [worker, session.address]);
  const sessionIds = () => read(stack.sessions, "sessionsOf", [worker]);
  const propose = (value) => [worker, vendor, value, "0x"];
  const verdictFor = async (value) =>
    (
      await client.simulateContract({
        account: session,
        address: stack.router.address,
        abi: withErrors(stack.router.abi),
        functionName: "propose",
        args: propose(value),
      })
    ).result[1];

  const total = amount.allow + amount.escalate;
  if ((await spent()) < total) {
    step("Org creation: a manager under the root, a worker under the manager");
    await govern([
      addNode("add the manager", manager.address, NodeKind.Manager, human.address),
      addNode("add the worker", worker, NodeKind.Worker, manager.address),
      setVendor(true),
      setCap(amount.workerCap),
    ]);
    await expect("the manager reports to the root", async () => {
      return (await nodeOf(manager.address))?.parent === human.address;
    });
    await expect("the worker reports to the manager", async () => {
      return (await nodeOf(worker))?.parent === manager.address;
    });
    const managerCap = await read(stack.spendCap, "capOf", [manager.address]);
    if (managerCap < amount.escalate) {
      throw new Error(
        `the org's default spend cap is ${managerCap}; the manager must be able to approve ${amount.escalate}`,
      );
    }

    step("Allowance streaming");
    const need = total - (await spent());
    const balance = () => read(stack.treasury, "allowanceBalance", [worker]);
    if ((await balance()) < need) {
      if ((await read(stack.streamer, "grantAmount", [worker])) !== amount.grant) {
        await send(human, stack.streamer, "setGrant", [worker, amount.grant]);
      }
      const epoch = (await read(stack.streamer, "currentEpoch")) + 1n;
      const opens = await read(stack.streamer, "epochUnlockTime", [epoch]);
      if ((await chainTime()) < opens) {
        throw new Pending(`epoch ${epoch} of the EpochStreamer has not opened yet`, opens);
      }
      // The epoch tops up every scheduled node, so the treasury must cover all of them.
      let due = 0n;
      for (const node of await read(stack.streamer, "recipients")) {
        const grant = await read(stack.streamer, "grantAmount", [node]);
        const held = await read(stack.treasury, "allowanceBalance", [node]);
        if (grant > held) due += grant - held;
      }
      const liquid = await read(stack.treasury, "liquidBalance");
      if (liquid < due) {
        const short = due - liquid;
        if (asset.address.toLowerCase() !== record.mockUSDC?.toLowerCase()) {
          throw new Error(`deposit ${short} of ${asset.address} into the treasury, then re-run`);
        }
        await send(human, asset, "mint", [human.address, short]);
        await send(human, asset, "approve", [stack.treasury.address, short]);
        await send(human, stack.treasury, "deposit", [short]);
      }
      await send(human, stack.streamer, "runNextEpoch");
    }
    await expect(`the worker holds at least ${need / unit} of allowance`, async () => {
      return (await balance()) >= need;
    });

    step("Session key issue");
    if (!(await keyValid())) {
      const expiresAt = (await chainTime()) + 86400n;
      await send(human, stack.sessions, "issue", [
        worker,
        session.address,
        expiresAt,
        SCOPE_ALL,
        amount.raisedCap,
        vendor,
      ]);
    }
    await expect("the session key is valid for the worker", keyValid);

    step("ALLOW spend: under the cap, settles at once");
    if ((await spent()) < amount.allow) {
      await expect("the router answers ALLOW", async () => {
        return (await verdictFor(amount.allow)) === Verdict.ALLOW;
      });
      await fund(session);
      await send(session, stack.router, "propose", propose(amount.allow), "propose (ALLOW)");
    }
    await expect("the vendor was paid", async () => (await spent()) >= amount.allow);

    step("ESCALATE: over the cap, waits for the manager");
    let intentId;
    const next = await read(stack.router, "nextIntentId");
    for (let id = next - 1n; id > 0n && id >= next - 50n; id--) {
      const [agent, target, value, , , resolved] = await read(stack.router, "intents", [id]);
      if (resolved || agent !== worker || target !== vendor || value !== amount.escalate) continue;
      const [expiresAt] = await read(stack.router, "intentLife", [id]);
      if (expiresAt > (await chainTime())) {
        intentId = id;
        break;
      }
    }
    if (intentId === undefined) {
      await expect("the router answers ESCALATE", async () => {
        return (await verdictFor(amount.escalate)) === Verdict.ESCALATE;
      });
      await fund(session);
      const receipt = await send(
        session,
        stack.router,
        "propose",
        propose(amount.escalate),
        "propose (ESCALATE)",
      );
      intentId = event(receipt, escalationRouterAbi, "IntentCreated").intentId;
    }
    await expect(`intent #${intentId} awaits the manager and nothing moved`, async () => {
      const [, , , , awaiting, resolved] = await read(stack.router, "intents", [intentId]);
      return awaiting === manager.address && !resolved && (await spent()) === amount.allow;
    });

    step("Approval by the manager");
    await fund(manager);
    await send(manager, stack.router, "resolve", [intentId, true], `approve #${intentId}`);
    await expect("the intent is approved and the vendor was paid", async () => {
      const [, , , , , resolved, approved] = await read(stack.router, "intents", [intentId]);
      return resolved && approved && (await spent()) >= total;
    });
  } else {
    say("\nSpends and approval already done in an earlier run; continuing.");
  }

  step("Session key revoke");
  if (await keyValid()) {
    const ids = await sessionIds();
    await send(human, stack.sessions, "revoke", [ids.at(-1)]);
  }
  await expect("the session key is no longer valid", async () => !(await keyValid()));
  if (!(await removed(worker))) {
    await expect("the router refuses the revoked key", async () => {
      try {
        await verdictFor(amount.allow);
        return false;
      } catch (e) {
        return revertName(e) === "InvalidSession";
      }
    });
  }

  step("Proposal, vote, execution: raise the worker's cap");
  await govern([setCap(amount.raisedCap)]);
  // Asked of the cap module alone: the clean-up below de-lists the vendor, and a re-run of a
  // finished id must still pass here.
  await expect("the amount that escalated is now within the worker's cap", async () => {
    const verdict = await read({ address: stack.spendCap.address, abi: policyModuleAbi }, "check", [
      worker,
      vendor,
      amount.escalate,
      "0x",
    ]);
    return verdict === Verdict.ALLOW;
  });

  step("Clean up: grant, allowance, vendor and the two nodes");
  if ((await read(stack.streamer, "grantAmount", [worker])) !== 0n) {
    await send(human, stack.streamer, "setGrant", [worker, 0n]);
  }
  const left = await read(stack.treasury, "allowanceBalance", [worker]);
  const removeNode = (label, account) => ({
    label,
    contract: stack.registry,
    fn: "removeNode",
    args: [account],
    done: () => removed(account),
  });
  await govern([
    {
      label: "revoke the unspent allowance",
      contract: stack.treasury,
      fn: "revokeAllowance",
      args: [worker, left],
      done: async () => (await read(stack.treasury, "allowanceBalance", [worker])) === 0n,
    },
    setVendor(false),
    removeNode("remove the worker", worker),
    removeNode("remove the manager", manager.address),
  ]);

  // Best effort: an L2 data fee can exceed the margin left here, and dust is not worth a failure.
  for (const account of [manager, session]) {
    try {
      const { maxFeePerGas, maxPriorityFeePerGas } = await client.estimateFeesPerGas();
      const value =
        (await client.getBalance({ address: account.address })) - 2n * 21_000n * maxFeePerGas;
      if (value <= 0n) continue;
      const wallet = createWalletClient({ account, chain, transport });
      const hash = await wallet.sendTransaction({
        to: human.address,
        value,
        gas: 21_000n,
        maxFeePerGas,
        maxPriorityFeePerGas,
      });
      await client.waitForTransactionReceipt({ hash, timeout: 600_000 });
    } catch {
      say(`  note: left some gas money on ${account.address}`);
    }
  }

  say(`\nSmoke test passed on ${chain.name} (${chainId}), run id ${run}.`);
  summary(`\n**Passed.**`);
}

/** Name of the Solidity error behind a viem error, when it decoded one. */
function revertName(e) {
  return e?.walk?.((x) => x.name === "ContractFunctionRevertedError")?.data?.errorName;
}

/** viem's short message plus the decoded revert, without the request dump. */
function describe(e) {
  const name = revertName(e);
  return `${e.shortMessage || e.message}${name ? ` [${name}]` : ""}`;
}

try {
  await main();
} catch (e) {
  if (e instanceof Pending) {
    const message = `Not finished: ${e.message}. Run again with run id ${runId} after ${when(e.until)}.`;
    say(`\n${message}`);
    if (process.env.GITHUB_ACTIONS) say(`::warning::${redact(message)}`);
    summary(`\n**${message}**`);
    process.exit(EXIT_PENDING);
  }
  console.error(redact(`\nSmoke test failed: ${describe(e)}`));
  summary(`\n**Failed:** ${describe(e)}`);
  process.exit(1);
}
