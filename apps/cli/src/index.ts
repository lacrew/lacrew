#!/usr/bin/env node
/**
 * LaCrew CLI — init, deploy to Anvil, inspect mock or onchain state.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, readFileSync, copyFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createOnchainClient, type OnchainLacrewClient } from "@lacrew/sdk";
import { CrewRuntime, createEphemeralSession } from "@lacrew/orchestrator";
import { captureStderr, stuckLine } from "./stuck.js";
import { PROTOCOL_NAME, PROTOCOL_VERSION, getAddresses, ANVIL_CHAIN_ID } from "@lacrew/core";
import { http, parseEther, isAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { cmdConnectors } from "./connectors.js";
import { cmdCrews } from "./crews.js";
import { cmdFlows } from "./flows.js";
import { cmdSkills } from "./skills.js";
import { cmdHeartbeat } from "./heartbeat.js";
import { cmdSession } from "./session.js";
import { cmdIntents } from "./intents.js";
import { cmdMcp } from "./mcp.js";
import { cmdBudget } from "./budget.js";
import { cmdPnl } from "./pnl.js";
import { cmdPlanRequired } from "./planRequired.js";
import { cmdDualControl } from "./dualControl.js";
import { cmdGas, flushGasReports, watchClientGas } from "./gas.js";
import { loadEnvFile } from "./env.js";
import { listTemplateIds, scaffoldTemplate } from "./scaffold.js";
import { flagValue, hasFlag } from "./args.js";
import { withIntentIdForVerdict } from "./proposeOutput.js";
const __dirname = dirname(fileURLToPath(import.meta.url));
/** Anvil account #0 — public dev key; only ever used for `lacrew deploy --anvil`. */
const ANVIL_DEPLOYER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

const repoRoot = resolve(__dirname, "../../..");

// Before any getAddresses() call, so the CLI and the orchestrator agree.
loadEnvFile(join(repoRoot, ".env"));

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
}

function createClient(args: string[]) {
  const rpc =
    flagValue(args, "--rpc") ??
    process.env.ANVIL_RPC ??
    process.env.RPC_URL ??
    (hasFlag(args, "--rpc") ? "http://127.0.0.1:8545" : undefined);

  if (!rpc && !hasFlag(args, "--rpc")) {
    // No mock fallback: the CLI prints org trees, balances and audit trails,
    // and a fabricated one is indistinguishable from a real one on a terminal.
    throw new Error(
      "No chain configured. Set ANVIL_RPC (or RPC_URL), or pass --rpc <url>. " +
        "Start a local one with: pnpm dev:stack",
    );
  }

  const rpcUrl = rpc ?? "http://127.0.0.1:8545";
  const chainId = Number(process.env.CHAIN_ID ?? ANVIL_CHAIN_ID);
  const addresses = getAddresses(chainId);
  const pk = process.env.PRIVATE_KEY as `0x${string}` | undefined;
  const account = pk ? privateKeyToAccount(pk) : undefined;
  const managerPk = process.env.MANAGER_PRIVATE_KEY as `0x${string}` | undefined;
  const resolverAccount = managerPk ? privateKeyToAccount(managerPk) : undefined;
  const indexerPath = process.env.INDEXER_PATH;

  const client = createOnchainClient({
    transport: http(rpcUrl),
    account,
    resolverAccount,
    chainId,
    addresses,
    indexerPath,
  });
  // With --report-gas, what this command's transactions cost is reported to a
  // running orchestrator — see gas.ts.
  watchClientGas(client, args);
  return client;
}

function cmdInit(): void {
  const cwd = process.cwd();
  const envExample = `# LaCrew local config
ANVIL_RPC=http://127.0.0.1:8545
CHAIN_ID=31337
# Anvil default key (do not use on mainnet)
PRIVATE_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
HUMAN_ROOT=
INDEXER_PATH=.lacrew/indexer.json
# Optional address overrides after deploy
# LACREW_ORG_REGISTRY=
# LACREW_TREASURY=
# LACREW_ESCALATION_ROUTER=
`;
  const config = {
    chainId: 31337,
    rpcUrl: "http://127.0.0.1:8545",
    createdAt: new Date().toISOString(),
  };

  mkdirSync(join(cwd, ".lacrew"), { recursive: true });
  writeFileSync(join(cwd, ".env.example"), envExample);
  writeFileSync(join(cwd, ".lacrew/config.json"), `${JSON.stringify(config, null, 2)}\n`);
  if (!existsSync(join(cwd, ".env"))) {
    writeFileSync(join(cwd, ".env"), envExample);
  }
  console.log("Wrote .env.example, .env (if missing), and .lacrew/config.json");
  console.log("Next: start Anvil, then `lacrew deploy --anvil`");
}

function cmdScaffold(args: string[]): void {
  const [template] = args.filter((a) => !a.startsWith("-"));
  if (!template) {
    console.log("Usage: lacrew scaffold <template> [--dir <path>]");
    console.log(`Templates: ${listTemplateIds().join(", ")}`);
    return;
  }
  try {
    const result = scaffoldTemplate({
      template,
      dir: flagValue(args, "--dir"),
      repoRoot,
    });
    console.log(`Scaffolded ${result.template.name} → ${result.dir}`);
    for (const file of result.files) console.log(`  ${file}`);
    console.log("Next: cd in, `pnpm install`, then `pnpm start` (mock) or set ORCH_URL.");
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

function cmdDeploy(args: string[]): void {
  const anvil = hasFlag(args, "--anvil");
  const contractsDir = join(repoRoot, "contracts");
  if (!existsSync(join(contractsDir, "foundry.toml"))) {
    console.error("Could not find contracts/foundry.toml — run from lacrew monorepo");
    process.exitCode = 1;
    return;
  }

  const rpcUrl =
    flagValue(args, "--rpc") ??
    process.env.ANVIL_RPC ??
    process.env.RPC_URL ??
    "http://127.0.0.1:8545";
  const sepoliaRpc = process.env.SEPOLIA_RPC_URL ?? process.env.BASE_SEPOLIA_RPC_URL;
  if (!anvil && !sepoliaRpc && !hasFlag(args, "--rpc")) {
    console.error("Usage: lacrew deploy --anvil");
    console.error("       lacrew deploy --rpc <url>  (needs PRIVATE_KEY)");
    console.error("Ethereum Sepolia: set SEPOLIA_RPC_URL + PRIVATE_KEY (+ CHAIN_ID=11155111)");
    process.exitCode = 1;
    return;
  }

  // Anvil's well-known account #0 is a convenience for the local chain only.
  // Falling back to it anywhere else would deploy an org whose root is a key
  // the whole world holds, so every non-Anvil deploy must name its own key.
  const privateKey = process.env.PRIVATE_KEY ?? (anvil ? ANVIL_DEPLOYER_KEY : undefined);
  if (!privateKey) {
    console.error("PRIVATE_KEY is required for a non-Anvil deploy (it becomes HUMAN_ROOT).");
    console.error("Use --anvil to deploy to a local Anvil with its well-known dev key.");
    process.exitCode = 1;
    return;
  }

  // contracts/lib is gitignored, so a fresh clone has no Solidity dependencies
  // and forge fails with an unhelpful "Source ... not found".
  const forgeLibs: [string, string][] = [
    ["forge-std", "foundry-rs/forge-std"],
    ["openzeppelin-contracts", "OpenZeppelin/openzeppelin-contracts@v5.3.0"],
  ];
  const missingLibs = forgeLibs.filter(([dir]) => !existsSync(join(contractsDir, "lib", dir)));
  if (missingLibs.length > 0) {
    console.error(
      `Missing Solidity dependencies in ${join(contractsDir, "lib")}: ${missingLibs.map(([d]) => d).join(", ")}`,
    );
    console.error("Install them once, then re-run the deploy:");
    console.error(`  cd ${contractsDir}`);
    for (const [, spec] of missingLibs) console.error(`  forge install ${spec} --no-git`);
    process.exitCode = 1;
    return;
  }

  const broadcastRpc = !anvil && sepoliaRpc ? sepoliaRpc : rpcUrl;

  console.log(`Deploying MockOrg via forge script → ${broadcastRpc}`);
  const forge = spawnSync(
    "forge",
    [
      "script",
      "script/DeployMockOrg.s.sol:DeployMockOrg",
      "--rpc-url",
      broadcastRpc,
      "--private-key",
      privateKey,
      "--broadcast",
      // Send and confirm one transaction at a time. Without it the deploy
      // broadcasts the whole batch, mines every transaction successfully, and
      // then hangs forever polling for receipts it never matches — so the
      // contracts are live but the command never returns and nothing
      // downstream (ABI sync, address book) ever runs.
      "--slow",
    ],
    { cwd: contractsDir, encoding: "utf8", stdio: "inherit" },
  );
  if (forge.status !== 0) {
    process.exitCode = forge.status ?? 1;
    return;
  }

  // Sync ABIs + deployments into @lacrew/core
  const sync = spawnSync("node", ["packages/core/scripts/sync-abis.mjs"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: "inherit",
  });
  if (sync.status !== 0) {
    process.exitCode = sync.status ?? 1;
    return;
  }

  // Copy deployment into cwd .lacrew if present
  const chainId = anvil ? "31337" : String(process.env.CHAIN_ID ?? "31337");
  const src = join(contractsDir, "deployments", `${chainId}.json`);
  if (existsSync(src)) {
    mkdirSync(join(process.cwd(), ".lacrew"), { recursive: true });
    copyFileSync(src, join(process.cwd(), ".lacrew", `deployments-${chainId}.json`));
    console.log(`Wrote .lacrew/deployments-${chainId}.json`);
    console.log(readFileSync(src, "utf8"));
  }
  console.log(
    `Deploy complete. Run: pnpm --filter @lacrew/cli exec tsx src/index.ts org --rpc ${broadcastRpc}`,
  );
}

async function main(): Promise<void> {
  const [cmd = "help", ...rest] = process.argv.slice(2);

  if (cmd === "init") {
    cmdInit();
    return;
  }
  if (cmd === "deploy") {
    cmdDeploy(rest);
    return;
  }
  if (cmd === "flows") {
    await cmdFlows(rest);
    return;
  }
  if (cmd === "crews") {
    await cmdCrews(rest);
    return;
  }
  if (cmd === "connectors") {
    await cmdConnectors(rest);
    return;
  }
  if (cmd === "skills") {
    await cmdSkills(rest);
    return;
  }
  if (cmd === "mcp") {
    await cmdMcp(rest);
    return;
  }
  if (cmd === "heartbeat") {
    await cmdHeartbeat(rest);
    return;
  }
  if (cmd === "session") {
    await cmdSession(rest);
    return;
  }
  // `intents` (plural, subcommands) goes through a running orchestrator and its
  // root proof; the older `approve`/`deny` below write straight to chain with
  // the local key. Both are real paths — see intents.ts for which is which.
  if (cmd === "intents" && rest.length > 0 && !rest[0]!.startsWith("-")) {
    await cmdIntents(rest);
    return;
  }
  if (cmd === "budget") {
    await cmdBudget(rest);
    return;
  }
  if (cmd === "pnl") {
    await cmdPnl(rest);
    return;
  }
  if (cmd === "plan-required") {
    await cmdPlanRequired(rest);
    return;
  }
  if (cmd === "dual-control") {
    await cmdDualControl(rest);
    return;
  }
  if (cmd === "scaffold") {
    cmdScaffold(rest);
    return;
  }
  if (cmd === "gas") {
    await cmdGas(rest, join(repoRoot, "contracts"));
    return;
  }

  const client = createClient(rest);

  switch (cmd) {
    case "version":
      console.log(`${PROTOCOL_NAME} CLI ${PROTOCOL_VERSION}`);
      return;

    case "org": {
      printJson(await client.getOrgTree());
      return;
    }

    case "allowances": {
      // --asset SYMBOL|token reads that asset's own Treasury; omit for USDC.
      printJson(await client.getAllowances(undefined, flagValue(rest, "--asset")));
      return;
    }

    case "treasury": {
      // Real per-asset holdings (total / liquid / reserved) from each Treasury.
      printJson(await client.getTreasuryBalances());
      return;
    }

    case "intents": {
      printJson(await client.getPendingIntents());
      return;
    }

    case "policies": {
      // Per-node policy stacks read from the chain: which module the router
      // binds per node and what each module enforces. --node narrows to one
      // account; --asset reads a non-primary stack's own router.
      if ("getNodePolicies" in client) {
        const node = flagValue(rest, "--node") as `0x${string}` | undefined;
        printJson(
          await client.getNodePolicies({
            nodes: node ? [node] : undefined,
            asset: flagValue(rest, "--asset"),
          }),
        );
      } else {
        // The mock client has no policy contracts to read — nothing is invented.
        printJson([]);
      }
      return;
    }

    case "usage": {
      // Operation counts by audit-event type since --since (ISO; default the
      // current UTC month) — the same read the cloud folds into billing
      // meters, counted here from the local audit trail for cloud-free parity.
      const sinceRaw = flagValue(rest, "--since");
      const now = new Date();
      const since =
        sinceRaw ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
      if (Number.isNaN(Date.parse(since))) {
        console.error(`invalid --since: ${since}`);
        process.exitCode = 1;
        return;
      }
      const cutoff = Date.parse(since);
      const counts: Record<string, number> = {};
      for (const event of await client.getAuditTrail()) {
        if (Date.parse(event.at) >= cutoff) counts[event.type] = (counts[event.type] ?? 0) + 1;
      }
      printJson({ since, counts, source: "local audit trail" });
      return;
    }

    case "audit": {
      printJson(await client.getAuditTrail());
      return;
    }

    case "sessions": {
      if ("getSessions" in client) {
        printJson(await client.getSessions());
      } else {
        printJson([]);
      }
      return;
    }

    case "session-revoke": {
      const cleaned = [...rest];
      const rpcIdx = cleaned.indexOf("--rpc");
      if (rpcIdx >= 0) cleaned.splice(rpcIdx, 2);
      const sessionId = cleaned[0];
      if (!sessionId) {
        console.error("Usage: lacrew session-revoke <sessionId> [--rpc]");
        process.exitCode = 1;
        return;
      }
      if (!("revokeSession" in client)) {
        console.error("session-revoke requires onchain client (--rpc + PRIVATE_KEY)");
        process.exitCode = 1;
        return;
      }
      printJson(
        await (client as { revokeSession: (id: string) => Promise<unknown> }).revokeSession(
          sessionId,
        ),
      );
      return;
    }

    case "session-issuer": {
      // Who SessionRegistry currently accepts for issue/revoke (root or this).
      if (!("getIssuer" in client)) {
        console.error("session-issuer requires onchain client (--rpc + PRIVATE_KEY)");
        process.exitCode = 1;
        return;
      }
      printJson({ issuer: await (client as { getIssuer: () => Promise<string> }).getIssuer() });
      return;
    }

    case "session-set-issuer": {
      // Root authorises a dedicated issuer key so the orchestrator can mint
      // bounded session keys without holding root. PRIVATE_KEY here must be root.
      const cleaned = [...rest];
      const rpcIdx = cleaned.indexOf("--rpc");
      if (rpcIdx >= 0) cleaned.splice(rpcIdx, 2);
      const address = cleaned[0];
      if (!address || !isAddress(address)) {
        console.error("Usage: lacrew session-set-issuer <0xaddress> [--rpc]");
        process.exitCode = 1;
        return;
      }
      if (!("setIssuer" in client)) {
        console.error("session-set-issuer requires onchain client (--rpc + PRIVATE_KEY = root)");
        process.exitCode = 1;
        return;
      }
      printJson(
        await (client as { setIssuer: (a: `0x${string}`) => Promise<unknown> }).setIssuer(address),
      );
      return;
    }

    case "epoch": {
      if (!("runEpoch" in client)) {
        console.error("epoch requires onchain client (--rpc + PRIVATE_KEY)");
        process.exitCode = 1;
        return;
      }
      // --asset SYMBOL|token streams that asset's own EpochStreamer; omit for USDC.
      printJson(
        await (client as { runEpoch: (asset?: string) => Promise<unknown> }).runEpoch(
          flagValue(rest, "--asset"),
        ),
      );
      return;
    }

    case "tick": {
      // Mock by default; --rpc (or ANVIL_RPC + PRIVATE_KEY) runs the session-signed onchain tick.
      const client = createClient(rest);
      const onchain = "publicClient" in client;
      const chainId = Number(process.env.CHAIN_ID ?? ANVIL_CHAIN_ID);
      const addresses = getAddresses(chainId);
      const runtime = onchain
        ? new CrewRuntime({
            client,
            mode: "onchain",
            chainId,
            workerAgent: addresses.worker,
            spendTarget: addresses.x402Target,
            managerAgent: addresses.manager,
          })
        : new CrewRuntime({ client });
      const valueRaw = flagValue(rest, "--value");
      printJson(await runtime.tick(valueRaw ? BigInt(valueRaw) : undefined));
      return;
    }

    case "propose": {
      const [agent, target, valueRaw] = rest.filter((a) => !a.startsWith("-"));
      if (!agent || !target || !valueRaw) {
        console.error("Usage: lacrew propose <agent> <target> <value> [--rpc]");
        process.exitCode = 1;
        return;
      }
      const agentAddr = agent as `0x${string}`;
      const targetAddr = target as `0x${string}`;
      const value = BigInt(valueRaw);

      // Onchain + SessionRegistry: issue an ephemeral key and sign propose with it.
      if ("issueSession" in client && (client as OnchainLacrewClient).addresses?.sessionRegistry) {
        const onchain = client as OnchainLacrewClient;
        const ephemeral = createEphemeralSession({
          agent: agentAddr,
          scopes: ["spend:whitelist", "propose:intent"],
        });
        const maxValue = process.env.SESSION_MAX_VALUE
          ? BigInt(process.env.SESSION_MAX_VALUE)
          : 200n * 10n ** 6n;
        const allowedTarget = (process.env.SESSION_ALLOWED_TARGET?.trim() ||
          targetAddr) as `0x${string}`;
        const { sessionId } = await onchain.issueSession({
          agent: ephemeral.agent,
          key: ephemeral.keyAddress!,
          expiresAtSec: ephemeral.expiresAtSec,
          scopeMask: ephemeral.scopeMask,
          maxValue,
          allowedTarget,
        });
        // The ephemeral key exists only in this process: topping it up with gas
        // is free on Anvil and stranded money on any other chain, where the
        // operator should fund a key they keep (SESSION_PRIVATE_KEY) instead.
        if (Number(process.env.CHAIN_ID ?? ANVIL_CHAIN_ID) === ANVIL_CHAIN_ID) {
          await onchain.fundEth(ephemeral.keyAddress!, parseEther("0.05"));
        } else {
          console.error(
            `! Not funding ephemeral session key ${ephemeral.keyAddress} on chain ` +
              `${process.env.CHAIN_ID}: fund it yourself before the propose, or it will revert.`,
          );
        }
        const sessionAccount = privateKeyToAccount(ephemeral.privateKey);
        printJson({
          sessionId,
          keyAddress: ephemeral.keyAddress,
          maxValue: maxValue.toString(),
          allowedTarget,
          ...withIntentIdForVerdict(
            await onchain.proposeIntent({
              agent: agentAddr,
              target: targetAddr,
              value,
              account: sessionAccount,
            }),
          ),
        });
        return;
      }

      printJson(
        withIntentIdForVerdict(
          await client.proposeIntent({
            agent: agentAddr,
            target: targetAddr,
            value,
          }),
        ),
      );
      return;
    }

    case "approve": {
      const positional = rest.filter((a) => !a.startsWith("-") && a !== flagValue(rest, "--rpc"));
      // strip rpc url if present after --rpc
      const cleaned = [...rest];
      const rpcIdx = cleaned.indexOf("--rpc");
      if (rpcIdx >= 0) cleaned.splice(rpcIdx, 2);
      const intentId = cleaned[0];
      if (!intentId) {
        console.error("Usage: lacrew approve <intentId> [approver] [--rpc]");
        process.exitCode = 1;
        return;
      }
      const approver = cleaned[1] as `0x${string}` | undefined;
      printJson(await client.resolveIntent(intentId, true, approver));
      return;
    }

    case "deny": {
      const cleaned = [...rest];
      const rpcIdx = cleaned.indexOf("--rpc");
      if (rpcIdx >= 0) cleaned.splice(rpcIdx, 2);
      const intentId = cleaned[0];
      if (!intentId) {
        console.error("Usage: lacrew deny <intentId> [approver] [--rpc]");
        process.exitCode = 1;
        return;
      }
      const approver = cleaned[1] as `0x${string}` | undefined;
      printJson(await client.resolveIntent(intentId, false, approver));
      return;
    }

    case "gov": {
      const cleaned = [...rest];
      const rpcIdx = cleaned.indexOf("--rpc");
      if (rpcIdx >= 0) cleaned.splice(rpcIdx, 2);
      // Strip --asset too so it never shifts the positional <account> <amount>.
      const assetIdx = cleaned.indexOf("--asset");
      if (assetIdx >= 0) cleaned.splice(assetIdx, 2);
      const sub = cleaned[0];
      if (sub === "propose") {
        const tier = cleaned[1];
        const target = cleaned[2];
        const data = (cleaned[3] ?? "0x") as `0x${string}`;
        if ((tier !== "low" && tier !== "high") || !target) {
          console.error("Usage: lacrew gov propose <low|high> <target> [dataHex] [--rpc]");
          process.exitCode = 1;
          return;
        }
        if (!("proposeGovernance" in client)) {
          console.error("Governance propose requires a client with proposeGovernance");
          process.exitCode = 1;
          return;
        }
        printJson(
          await (client as OnchainLacrewClient).proposeGovernance({
            tier,
            target: target as `0x${string}`,
            data,
          }),
        );
        return;
      }
      if (sub === "hire") {
        const label = cleaned[1];
        if (!label) {
          console.error("Usage: lacrew gov hire <label> [--rpc]");
          process.exitCode = 1;
          return;
        }
        if (!("proposeHire" in client)) {
          console.error("gov hire requires onchain client");
          process.exitCode = 1;
          return;
        }
        printJson(await (client as OnchainLacrewClient).proposeHire({ label }));
        return;
      }
      if (sub === "fire") {
        const account = cleaned[1] as `0x${string}` | undefined;
        if (!account) {
          console.error("Usage: lacrew gov fire <account> [--rpc]");
          process.exitCode = 1;
          return;
        }
        if (!("proposeFire" in client)) {
          console.error("gov fire requires onchain client");
          process.exitCode = 1;
          return;
        }
        printJson(await (client as OnchainLacrewClient).proposeFire({ account }));
        return;
      }
      if (sub === "admit-human") {
        const account = cleaned[1] as `0x${string}` | undefined;
        const power = cleaned[2];
        if (!account) {
          console.error("Usage: lacrew gov admit-human <address> [power] [--rpc]");
          process.exitCode = 1;
          return;
        }
        if (power !== undefined && !/^\d+$/.test(power)) {
          console.error("power must be a positive integer (vote weight, not a token amount)");
          process.exitCode = 1;
          return;
        }
        if (!("proposeAdmitHuman" in client)) {
          console.error("gov admit-human requires onchain client");
          process.exitCode = 1;
          return;
        }
        printJson(
          await (client as OnchainLacrewClient).proposeAdmitHuman({
            account,
            power: power === undefined ? 2n : BigInt(power),
          }),
        );
        return;
      }
      if (sub === "remove-human") {
        const account = cleaned[1] as `0x${string}` | undefined;
        if (!account) {
          console.error("Usage: lacrew gov remove-human <address> [--rpc]");
          process.exitCode = 1;
          return;
        }
        if (!("proposeRemoveHuman" in client)) {
          console.error("gov remove-human requires onchain client");
          process.exitCode = 1;
          return;
        }
        printJson(await (client as OnchainLacrewClient).proposeRemoveHuman({ account }));
        return;
      }
      if (sub === "seats") {
        if (!("readGovernanceSeats" in client) || !("readGovernanceConfig" in client)) {
          console.error("gov seats requires onchain client");
          process.exitCode = 1;
          return;
        }
        const [seats, config] = await Promise.all([
          (client as OnchainLacrewClient).readGovernanceSeats(),
          (client as OnchainLacrewClient).readGovernanceConfig(),
        ]);
        printJson({ seats, config });
        return;
      }
      if (sub === "reparent") {
        const account = cleaned[1] as `0x${string}` | undefined;
        const newParent = cleaned[2] as `0x${string}` | undefined;
        if (!account || !newParent) {
          console.error("Usage: lacrew gov reparent <account> <newParent> [--rpc]");
          process.exitCode = 1;
          return;
        }
        if (!("proposeReparent" in client)) {
          console.error("gov reparent requires onchain client");
          process.exitCode = 1;
          return;
        }
        printJson(await (client as OnchainLacrewClient).proposeReparent({ account, newParent }));
        return;
      }
      if (sub === "grant") {
        const account = cleaned[1] as `0x${string}` | undefined;
        const amountRaw = cleaned[2];
        if (!account || amountRaw === undefined) {
          console.error("Usage: lacrew gov grant <account> <amountWei> [--asset <symbol>] [--rpc]");
          process.exitCode = 1;
          return;
        }
        if (!("proposeSetGrant" in client)) {
          console.error("gov grant requires onchain client");
          process.exitCode = 1;
          return;
        }
        // amountWei is denominated in the target asset's own decimals.
        printJson(
          await (client as OnchainLacrewClient).proposeSetGrant({
            account,
            amount: BigInt(amountRaw),
            asset: flagValue(rest, "--asset"),
          }),
        );
        return;
      }
      if (sub === "whitelist") {
        const target = cleaned[1] as `0x${string}` | undefined;
        const allowed = cleaned[2] !== "no" && cleaned[2] !== "false";
        if (!target) {
          console.error("Usage: lacrew gov whitelist <target> [yes|no] [--rpc]");
          process.exitCode = 1;
          return;
        }
        if (!("proposeSetWhitelist" in client)) {
          console.error("gov whitelist requires onchain client");
          process.exitCode = 1;
          return;
        }
        printJson(
          await (client as OnchainLacrewClient).proposeSetWhitelist({
            target,
            allowed,
          }),
        );
        return;
      }
      if (sub === "cap") {
        const agent = cleaned[1] as `0x${string}` | undefined;
        const capRaw = cleaned[2];
        if (!agent || capRaw === undefined) {
          console.error("Usage: lacrew gov cap <agent> <capWei> [--rpc]");
          process.exitCode = 1;
          return;
        }
        if (!("proposeSetAgentCap" in client)) {
          console.error("gov cap requires onchain client");
          process.exitCode = 1;
          return;
        }
        printJson(
          await (client as OnchainLacrewClient).proposeSetAgentCap({
            agent,
            cap: BigInt(capRaw),
          }),
        );
        return;
      }
      if (sub === "policy") {
        const node = cleaned[1] as `0x${string}` | undefined;
        const policyModule = cleaned[2] as `0x${string}` | undefined;
        if (!node || !policyModule) {
          console.error("Usage: lacrew gov policy <node> <policyModule> [--rpc]");
          process.exitCode = 1;
          return;
        }
        if (!("proposeSetNodePolicy" in client)) {
          console.error("gov policy requires onchain client");
          process.exitCode = 1;
          return;
        }
        printJson(
          await (client as OnchainLacrewClient).proposeSetNodePolicy({
            node,
            policyModule,
          }),
        );
        return;
      }
      if (sub === "vote" || sub === "veto" || sub === "execute") {
        const id = cleaned[1];
        if (!id) {
          console.error(`Usage: lacrew gov ${sub} <proposalId> [--rpc]`);
          process.exitCode = 1;
          return;
        }
        if (sub === "vote") {
          const support = cleaned[2] !== "no";
          await (client as OnchainLacrewClient).voteGovernance(id, support);
        } else if (sub === "veto") {
          await (client as OnchainLacrewClient).vetoGovernance(id);
        } else {
          await (client as OnchainLacrewClient).executeGovernance(id);
        }
        printJson({ ok: true, proposalId: id, action: sub });
        return;
      }
      console.error(
        "Usage: lacrew gov <propose|hire|fire|admit-human|remove-human|seats|reparent|grant|whitelist|cap|policy|vote|veto|execute> …",
      );
      process.exitCode = 1;
      return;
    }

    case "help":
    default:
      console.log(`LaCrew CLI

Commands:
  init                      Write .env.example + .lacrew/config.json
  deploy --anvil            Deploy MockOrg to Anvil and sync ABIs/addresses
  scaffold <template>       Generate a runnable crew project from a flow template
  version                   Print CLI version
  org [--rpc [url]]         Print org tree (mock or onchain)
  allowances [--asset <sym>] [--rpc]  Print allowances (per asset with --asset)
  policies [--node <addr>] [--asset <sym>] [--rpc]  Per-node policy stacks from the chain
  usage [--since <iso>] [--rpc]       Operation counts by audit-event type
  treasury [--rpc]          Print per-asset treasury holdings (total/liquid/reserved)
  intents [--rpc]           List pending escalations
  audit [--rpc]             Print audit trail (indexer when INDEXER_PATH set)
  sessions [--rpc]          List session keys (onchain SessionRegistry when --rpc)
  session-revoke <id> [--rpc]  Revoke a session with the local root/issuer key
  session status            Whether a running orchestrator demands a root proof
  session revoke <id>       Root-authorized revoke through an orchestrator
  session rotate <id>       Root-authorized rotate, under the retired key's bounds
  session-issuer [--rpc]    Show the SessionRegistry issuer
  session-set-issuer <0x..> [--rpc]  Root authorises a dedicated issuer key
  epoch [--asset <sym>] [--rpc]  Run next payroll epoch (per asset with --asset)
  tick                      Run one mocked worker tick
  propose <a> <t> <v>       Propose an intent
  approve <id> [approver]   Approve a pending intent with the local key
  deny <id> [approver]      Deny a pending intent with the local key
  intents list              Pending escalations through a running orchestrator
  intents approve <id>      Root-authorized approve (passkey, Safe, or wallet root)
  intents deny <id>         Root-authorized deny, proved the same way
  intents confirm <id>      Record a Safe approval you broadcast yourself
  gov propose <low|high> <target> [data]  Constitutional proposal
  gov hire <label>          Propose OrgRegistry.addNode (--rpc)
  gov fire <account>        Propose OrgRegistry.removeNode (--rpc)
  gov admit-human <addr> [power]  Propose GovernanceModule.admitHuman — seat a second human (high tier, --rpc)
  gov remove-human <addr>   Propose GovernanceModule.removeHuman — refused for the last human (high tier, --rpc)
  gov seats                 Print the electorate and the quorums new proposals are held to (--rpc)
  gov reparent <acct> <parent>  Propose OrgRegistry.reparent (--rpc)
  gov grant <acct> <amountWei> [--asset <sym>]  Propose EpochStreamer.setGrant (high tier, --rpc)
  gov whitelist <target> [yes|no]  Propose WhitelistPolicy.setAllowed (--rpc)
  gov cap <agent> <capWei>  Propose SpendCapPolicy.setAgentCap (--rpc)
  gov policy <node> <module>  Propose EscalationRouter.setNodePolicy (--rpc)
  gov vote <id> [yes|no]    Vote on a proposal (onchain --rpc)
  gov veto <id>             Human-root veto (high tier, --rpc)
  gov execute <id>          Execute after quorum/timelock (--rpc)
  flows <sub>               Agent logic pipelines — templates, list, save,
                            run (--local offline, --as <agent>), runs, code,
                            eval (offline regression suite)
                            (see: lacrew flows help)
  crews <sub>               Vertical crew blueprints — list, show <id>,
                            plan <id> (the calls that stand a crew up),
                            bind <id> (which account each seat landed on),
                            eval <id> (the scenarios that hold it to them)
  connectors <sub>          Connectors — list, show <id>, config <id>
                            (JSON for LACREW_CONNECTORS); write policy —
                            modes, mode <route> <auto|ask|deny>, asks, answer
  skills <sub>              Installable directive skills — list, show <id>,
                            diff <id> --agent 0x…, install <id> --agent 0x…,
                            installed, remove, export
  mcp <sub>                 Attached MCP servers — servers, attach/detach,
                            refresh, ping, allow/deny/clear <server>.<tool>
                            (every tool is blocked until allowed, and attaching
                            admits nothing; see: lacrew mcp help)
  heartbeat <sub>           A crew's standing checklist — presets, list, show,
                            set --crew <id> --schedule '<cron>' --flow a,b,
                            on/off, run, ticks (see: lacrew heartbeat help)
  budget <sub>              A crew's inference cost budget — list, show,
                            set --crew <id> --usd 200 --hard, on/off, usage
                            (not an onchain budget; see: lacrew budget help)
  gas report <txHash>…      Report transactions this CLI (or anyone) sent to a
                            running orchestrator's gas ledger; --deploy reports
                            the last deploy. Any writing command also takes
                            --report-gas (see: lacrew gas help)
  pnl --crew <id>           What a crew cost over a period — onchain spend,
                            model cost and connector usage on one report,
                            --csv for accountants (see: lacrew pnl help)
  plan-required <sub>       No plan, no side effect — list, set --workspace
                            --mode side_effects, clear (a plan approves nothing;
                            see: lacrew plan-required help)
  dual-control <sub>        A second seat agrees, or it does not happen — list,
                            reviews, set --workspace --mode risky_writes
                            --reviewer manager, clear (a concurrence approves
                            nothing; see: lacrew dual-control help)

Env:
  ANVIL_RPC / RPC_URL       JSON-RPC endpoint
  PRIVATE_KEY               Deployer / writer key
  INDEXER_PATH              Local indexer JSON for audit/pending
  SEPOLIA_RPC_URL           Ethereum Sepolia deploy (first testnet)
  DATABASE_URL              Supabase or Docker Postgres (pg-boss / @lacrew/db)
`);
  }
}

const stderrCapture = captureStderr();

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  // On any failure, end with one link to a prefilled issue (LACREW_NO_STUCK_LINK=1 hides it).
  .then(() => {
    if (process.exitCode && !process.env.LACREW_NO_STUCK_LINK) {
      console.error(
        stuckLine({
          argv: process.argv.slice(2),
          errorLines: stderrCapture.lines,
          cliVersion: PROTOCOL_VERSION,
        }),
      );
    }
  })
  // After the command, failed or not: a transaction it sent was paid for.
  .then(() => flushGasReports());
