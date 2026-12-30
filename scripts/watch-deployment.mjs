#!/usr/bin/env node
/**
 * Watch a deployed chain for the changes that need a human to look at them, as
 * docs/deployment-plan.md asks before mainnet (stage 1 exit, stage 5): governor and
 * root changes on the org stack and its policy contracts, governor and fee changes on
 * MarketplacePayments, and treasury outflows over a threshold.
 *
 *   RPC_URL=<url> node scripts/watch-deployment.mjs <chainId> --from-block <n>
 *       [--to-block <n|latest>] [--threshold <tokens>] [--record <file>]
 *   node scripts/watch-deployment.mjs <chainId> --rpc-url <url> --from-block <n> ...
 *   pnpm watch:deployment <chainId> --from-block <n> --threshold 1000
 *
 * Flags:
 *   --from-block  first block to scan (required). Scan from the block the deploy landed
 *                 in, or from the last block you already reviewed.
 *   --to-block    last block to scan, inclusive (default: latest). A block past the chain
 *                 head is a usage error: blocks that do not exist yet were not scanned.
 *   --threshold   treasury outflows strictly above this many whole tokens are flagged
 *                 (default 0: every outflow is). The token's decimals are read from
 *                 Treasury.token(), so 1000 means 1000 USDC on a 6-decimal asset.
 *   --record      the published deployment record (default contracts/deployments/<chainId>.json).
 *                 It supplies the addresses; the record's chainId must match <chainId>.
 *   --rpc-url     RPC endpoint. Prefer RPC_URL in the environment: it keeps a provider key
 *                 out of the process list.
 *
 * What it reports (each one is a line starting with FLAG):
 *   governor changed / pending governor set  GovernorUpdated, PendingGovernorUpdated on
 *                                            OrgRegistry, SessionRegistry, Treasury,
 *                                            EscalationRouter, EpochStreamer, WhitelistPolicy,
 *                                            SpendCapPolicy and MarketplacePayments
 *   root rotated / session issuer changed    RootRotated on OrgRegistry, SessionRegistry and
 *                                            GovernanceModule; IssuerUpdated on SessionRegistry
 *   marketplace fee changed / recipient      FeeUpdated, FeeRecipientUpdated on MarketplacePayments
 *   treasury withdrawal / allowance spent    Withdrawn, AllowanceSpent on Treasury, above the threshold
 *
 * Exit codes: 0 no findings in the range; 1 at least one FLAG line; 2 usage or record
 * error; 3 the RPC could not answer. A cron or alert wrapper should treat anything
 * other than 0 as "look at this".
 *
 * It is read-only. It holds no key and sends nothing: every chain access is
 * eth_chainId, eth_blockNumber, eth_call (token and decimals) or eth_getLogs.
 * Nothing is written to disk.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Record keys the watch needs. Every one must be present in the record. */
const WATCHED_KEYS = [
  "orgRegistry",
  "governanceModule",
  "sessionRegistry",
  "escalationRouter",
  "epochStreamer",
  "treasury",
  "whitelistPolicy",
  "spendCapPolicy",
  "marketplacePayments",
];
const ORG_STACK = [
  "orgRegistry",
  "sessionRegistry",
  "treasury",
  "escalationRouter",
  "epochStreamer",
  "whitelistPolicy",
  "spendCapPolicy",
];

/**
 * Topic0 of each event: `cast sig-event "<signature>"`. The test suite checks that each one
 * is emitted by the contract it is watched on.
 */
const TOPIC = {
  GovernorUpdated: "0x386c8d5fb4be6c928b7de4c7ae0a4b2ad0d2b2a7edad65d9f0af9ba255e51219",
  PendingGovernorUpdated: "0x11d2c061548826b058d502ed5827db339262b22f11fb01f64d4823b4045149cd",
  RootRotated: "0x1033878d868e836cdf2918f4d75ce7006d54996984c0b6c89faaa1f06e5c585e",
  IssuerUpdated: "0x74a88b186cc458e285362050fe7e4002b1a61f011a86294ddff3456e81da8ff2",
  FeeUpdated: "0xc8fcf8ee1425e7e60b8af83735e1eb516d5b9ef05bfd6eece552ebaeb7c75b48",
  FeeRecipientUpdated: "0x7a7b5a0a132f9e0581eb8527f66eae9ee89c2a3e79d4ac7e41a1f1f4d48a7fc2",
  Withdrawn: "0x7084f5476618d8e60b11ef0d7d3f06914655adb8793e28ff7f018d4c76d505d5",
  AllowanceSpent: "0x5778d8f17a3f4b981636a1f99f244bc520d5334b0cd78f29037f666c02df31a3",
};

/** Selectors for the two reads: `token()` and `decimals()`. */
const SELECTOR_TOKEN = "0xfc0c546a";
const SELECTOR_DECIMALS = "0x313ce567";

/**
 * Every rule: the event, the record contracts it is watched on, what to say about it, and,
 * for outflows, which word of the data is the amount (so the threshold applies).
 */
const RULES = [
  {
    topic: TOPIC.GovernorUpdated,
    on: [...ORG_STACK, "marketplacePayments"],
    kind: "governor changed",
    detail: (log) => `governor is now ${addressAt(log.topics[1])}`,
  },
  {
    topic: TOPIC.PendingGovernorUpdated,
    on: [...ORG_STACK, "marketplacePayments"],
    kind: "pending governor set",
    detail: (log) => `pending governor is ${addressAt(log.topics[1])}`,
  },
  {
    topic: TOPIC.RootRotated,
    on: ["orgRegistry", "sessionRegistry", "governanceModule"],
    kind: "root rotated",
    detail: (log) => `root ${addressAt(log.topics[1])} -> ${addressAt(log.topics[2])}`,
  },
  {
    topic: TOPIC.IssuerUpdated,
    on: ["sessionRegistry"],
    kind: "session issuer changed",
    detail: (log) => `issuer is now ${addressAt(log.topics[1])}`,
  },
  {
    topic: TOPIC.FeeUpdated,
    on: ["marketplacePayments"],
    kind: "marketplace fee changed",
    detail: (log) => `fee is now ${word(log.data, 0)} bps`,
  },
  {
    topic: TOPIC.FeeRecipientUpdated,
    on: ["marketplacePayments"],
    kind: "marketplace fee recipient changed",
    detail: (log) => `fee recipient is now ${addressAt(log.topics[1])}`,
  },
  {
    topic: TOPIC.Withdrawn,
    on: ["treasury"],
    kind: "treasury withdrawal",
    amount: (log) => word(log.data, 0),
    detail: (log, fmt) => `${fmt(word(log.data, 0))} to ${addressAt(log.topics[1])}`,
  },
  {
    topic: TOPIC.AllowanceSpent,
    on: ["treasury"],
    kind: "treasury allowance spent",
    amount: (log) => word(log.data, 0),
    detail: (log, fmt) =>
      `${fmt(word(log.data, 0))} of ${addressAt(log.topics[1])} to ${addressAt(log.topics[2])}`,
  },
];

const usage = () => {
  console.error(
    "usage: watch-deployment.mjs <chainId> --from-block <n> [--to-block <n|latest>] " +
      "[--threshold <tokens>] [--record <file>] [--rpc-url <url>]   (or set RPC_URL)",
  );
  process.exit(2);
};

const fail = (message, code = 2) => {
  console.error(`error: ${message}`);
  process.exit(code);
};

const lc = (s) => String(s).toLowerCase();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const addressAt = (topic) => `0x${topic.slice(-40)}`.toLowerCase();
/** The 32-byte word `index` of ABI-encoded data, as a BigInt. */
const word = (data, index) => BigInt(`0x${data.slice(2 + index * 64, 2 + (index + 1) * 64)}`);
const hex = (n) => `0x${BigInt(n).toString(16)}`;

/** Parses `argv` into positional arguments and `--flag value` pairs; anything else is usage. */
function parseArgs(argv) {
  const valued = new Set(["--from-block", "--to-block", "--threshold", "--record", "--rpc-url"]);
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (valued.has(arg)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) usage();
      flags[arg] = value;
    } else if (arg.startsWith("--")) {
      usage();
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) usage();
  return { chainArg: positional[0], flags };
}

/** One JSON-RPC call, retried a few times. Errors never carry the URL. */
async function rpc(rpcUrl, method, params) {
  let last = "no response";
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (body.error) throw new Error(body.error.message);
      return body.result;
    } catch (e) {
      last = String(e.message).replaceAll(rpcUrl, "<rpc>");
      if (attempt < 4) await sleep(attempt * 2000);
    }
  }
  throw new Error(`${method} failed: ${last}`);
}

/**
 * The finding for one log, or null when it is not one to report. Pure: it reads only the
 * log, the address book (`watched`: lowercased address → record key) and the threshold.
 */
export function classify(log, { watched, threshold, fmt }) {
  const key = watched.get(lc(log.address));
  if (!key) return null;
  const rule = RULES.find((r) => r.topic === lc(log.topics[0]) && r.on.includes(key));
  if (!rule) return null;
  if (rule.amount && rule.amount(log) <= threshold) return null;
  return { kind: rule.kind, contract: key, detail: rule.detail(log, fmt) };
}

function main(argv) {
  const { chainArg, flags } = parseArgs(argv);
  const chainId = Number(chainArg);
  if (!Number.isInteger(chainId) || chainId <= 0) usage();
  const rpcUrl = flags["--rpc-url"] || process.env.RPC_URL;
  if (!rpcUrl) fail("no RPC: set RPC_URL or pass --rpc-url");
  if (!/^\d+$/.test(flags["--from-block"] ?? "")) fail("--from-block <n> is required");
  const fromBlock = BigInt(flags["--from-block"]);
  const toArg = flags["--to-block"] ?? "latest";
  if (toArg !== "latest" && !/^\d+$/.test(toArg))
    fail("--to-block must be a block number or latest");
  const thresholdArg = flags["--threshold"] ?? "0";
  if (!/^\d+(\.\d+)?$/.test(thresholdArg))
    fail("--threshold must be a non-negative number of tokens");

  const file = flags["--record"]
    ? resolve(flags["--record"])
    : join(ROOT, "contracts", "deployments", `${chainId}.json`);
  if (!existsSync(file)) fail(`no deployment record at ${file}`);
  let record;
  try {
    record = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    fail(`${file} is not a readable deployment record: ${e.message}`);
  }
  if (record.chainId !== chainId) fail(`${file} is for chain ${record.chainId}, not ${chainId}`);
  for (const key of WATCHED_KEYS) {
    if (!record[key]) fail(`the record names no ${key}`);
  }
  const watched = new Map(WATCHED_KEYS.map((key) => [lc(record[key]), key]));

  run({ rpcUrl, chainId, record, watched, fromBlock, toArg, thresholdArg, file }).then(
    (code) => process.exit(code),
    (e) => fail(e.message, 3),
  );
}

async function run({ rpcUrl, chainId, record, watched, fromBlock, toArg, thresholdArg, file }) {
  const onChain = Number(BigInt(await rpc(rpcUrl, "eth_chainId", [])));
  if (onChain !== chainId) fail(`the RPC is chain ${onChain}, not ${chainId}`);

  // The outflow threshold is in whole tokens of the treasury's asset.
  const token = addressAt(
    `0x${(await rpc(rpcUrl, "eth_call", [{ to: record.treasury, data: SELECTOR_TOKEN }, "latest"])).slice(-40)}`,
  );
  const decimals = Number(
    word(await rpc(rpcUrl, "eth_call", [{ to: token, data: SELECTOR_DECIMALS }, "latest"]), 0),
  );
  const fmt = (amount) => {
    const scale = 10n ** BigInt(decimals);
    const whole = amount / scale;
    const frac = (amount % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
    return `${whole}${frac ? `.${frac}` : ""}`;
  };
  const threshold = parseUnits(thresholdArg, decimals);

  const latest = BigInt(await rpc(rpcUrl, "eth_blockNumber", []));
  const toBlock = toArg === "latest" ? latest : BigInt(toArg);
  if (toBlock > latest) fail(`--to-block ${toBlock} is past the chain head ${latest}`);
  if (fromBlock > toBlock) fail(`--from-block ${fromBlock} is after the last block ${toBlock}`);

  console.log(
    `Watching chain ${chainId} blocks ${fromBlock}..${toBlock} against ${file}` +
      ` (commit ${record.deployment?.commit ?? "unrecorded"})`,
  );
  console.log(
    `Treasury outflow threshold: over ${thresholdArg} ${decimals === 6 ? "(6 decimals)" : `(${decimals} decimals)`}.`,
  );

  const addresses = [...watched.keys()];
  const topics = [[...new Set(RULES.map((r) => r.topic))]];
  const seen = new Set();
  const findings = [];
  for (let start = fromBlock; start <= toBlock; start += CHUNK_BLOCKS) {
    const end = start + CHUNK_BLOCKS - 1n < toBlock ? start + CHUNK_BLOCKS - 1n : toBlock;
    const logs = await rpc(rpcUrl, "eth_getLogs", [
      { address: addresses, topics, fromBlock: hex(start), toBlock: hex(end) },
    ]);
    for (const log of logs) {
      const id = `${log.transactionHash}:${log.logIndex}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const finding = classify(log, { watched, threshold, fmt });
      if (!finding) continue;
      const block = BigInt(log.blockNumber);
      findings.push(finding);
      console.log(
        `FLAG ${finding.kind} on ${finding.contract} ${lc(log.address)} block=${block} ` +
          `tx=${log.transactionHash}: ${finding.detail}`,
      );
    }
  }

  if (findings.length === 0) {
    console.log(`\nNo findings in blocks ${fromBlock}..${toBlock}.`);
    return 0;
  }
  console.log(`\n${findings.length} finding(s) in blocks ${fromBlock}..${toBlock}.`);
  return 1;
}

/** Blocks per eth_getLogs call: small enough for public RPCs to answer. */
const CHUNK_BLOCKS = 2000n;

/** Decimal string of whole tokens to base units. */
function parseUnits(text, decimals) {
  const [whole, frac = ""] = text.split(".");
  if (frac.length > decimals) fail(`--threshold has more than ${decimals} decimals`);
  return BigInt(whole + frac.padEnd(decimals, "0"));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(process.argv.slice(2));
