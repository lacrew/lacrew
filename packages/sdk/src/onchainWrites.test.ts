/**
 * Onchain client behavior that needs no chain: write confirmation, session
 * issuance shape selection, session read-back mapping, and the marketplace
 * price guard. The transport is a stub — nothing is broadcast anywhere.
 *
 * The write-confirmation tests exist for one reason: a mined transaction is
 * not a successful one. Before confirmWrite, a reverted revoke came back as
 * `{ txHash }` like any success, which for a leaked session key means "your
 * revoke did nothing" reads as "you are safe".
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  custom,
  decodeFunctionData,
  encodeErrorResult,
  encodeFunctionResult,
  parseTransaction,
  type Abi,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ANVIL_CHAIN_ID,
  getAddresses,
  marketplacePaymentsAbi,
  mockUsdcAbi,
  sessionRegistryAbi,
  sessionScopesFromMask,
} from "@lacrew/core";
import {
  createOnchainClient,
  OnchainLacrewClient,
  FaucetCooldownError,
  readTokenMetadata,
  type WriteReceipt,
} from "./onchain.js";

/** Anvil account 0 — signing only; the stub transport swallows everything. */
const MAIN = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);

const SELLER = "0x00000000000000000000000000000000000000a1" as const;
const WORKER = "0x3333333333333333333333333333333333333333" as const;
const KEY = "0x4444444444444444444444444444444444444444" as const;
const TARGET_A = "0x5555555555555555555555555555555555555555" as const;
const TARGET_B = "0x6666666666666666666666666666666666666666" as const;

type CallHandlers = Record<string, (args: readonly unknown[]) => unknown>;

/**
 * Answer eth_call by decoding the function selector against known ABIs and
 * encoding the handler's return, so a test states results per function
 * instead of per raw calldata.
 */
function answerCalls(abis: Abi[], handlers: CallHandlers) {
  return (data: Hex): Hex => {
    for (const abi of abis) {
      let decoded: { functionName: string; args?: readonly unknown[] };
      try {
        decoded = decodeFunctionData({ abi, data });
      } catch {
        continue;
      }
      const handler = handlers[decoded.functionName];
      if (!handler) break;
      return encodeFunctionResult({
        abi,
        functionName: decoded.functionName,
        result: handler(decoded.args ?? []),
      } as never);
    }
    throw new Error(`unstubbed eth_call: ${data.slice(0, 10)}`);
  };
}

/** Just enough JSON-RPC to sign, "land" and confirm transactions. */
function stubTransport(opts: {
  receiptStatus?: "0x1" | "0x0";
  onCall?: (data: Hex) => Hex;
  sent?: Hex[];
  calls?: Hex[];
  /** Latest block's timestamp, in seconds (default 1). */
  blockTimestamp?: number;
  /** Collects one entry per block read. */
  blockReads?: unknown[];
  /** Revert data gas estimation fails with, as a node reports a reverting call. */
  estimateGasRevert?: Hex;
  /** Receipt fields to replace or (with `undefined`) drop, as a node may report them. */
  receipt?: Record<string, unknown>;
}) {
  return custom({
    async request({ method, params }: { method: string; params?: unknown }) {
      switch (method) {
        case "eth_chainId":
          return `0x${ANVIL_CHAIN_ID.toString(16)}`;
        case "eth_getTransactionCount":
          return "0x0";
        case "eth_estimateGas":
          if (opts.estimateGasRevert) {
            throw Object.assign(new Error("execution reverted"), {
              code: 3,
              data: opts.estimateGasRevert,
            });
          }
          return "0x186a0";
        case "eth_gasPrice":
        case "eth_maxPriorityFeePerGas":
          return "0x3b9aca00";
        case "eth_getBlockByNumber":
          opts.blockReads?.push(params);
          return {
            baseFeePerGas: "0x3b9aca00",
            number: "0x1",
            timestamp: `0x${(opts.blockTimestamp ?? 1).toString(16)}`,
          };
        case "eth_blockNumber":
          return "0x1";
        case "eth_sendRawTransaction":
          opts.sent?.push((params as Hex[])[0]!);
          return "0x" + "11".repeat(32);
        case "eth_getTransactionReceipt":
          return {
            transactionHash: "0x" + "11".repeat(32),
            blockNumber: "0x1",
            blockHash: "0x" + "22".repeat(32),
            transactionIndex: "0x0",
            status: opts.receiptStatus ?? "0x1",
            gasUsed: "0x186a0",
            cumulativeGasUsed: "0x186a0",
            effectiveGasPrice: "0x3b9aca00",
            logs: [],
            type: "0x2",
            from: MAIN.address,
            to: getAddresses(ANVIL_CHAIN_ID).escalationRouter,
            contractAddress: null,
            logsBloom: "0x" + "00".repeat(256),
            ...opts.receipt,
          };
        case "eth_call": {
          const data = (params as Array<{ data: Hex }>)[0]!.data;
          opts.calls?.push(data);
          if (!opts.onCall) throw new Error(`unstubbed eth_call: ${data.slice(0, 10)}`);
          return opts.onCall(data);
        }
        default:
          throw new Error(`unstubbed rpc: ${method}`);
      }
    },
  });
}

function clientWith(opts: Parameters<typeof stubTransport>[0]) {
  return createOnchainClient({
    transport: stubTransport(opts),
    account: MAIN,
    chainId: ANVIL_CHAIN_ID,
    addresses: getAddresses(ANVIL_CHAIN_ID),
  });
}

describe("confirmWrite refuses reverted receipts", () => {
  it("a reverted session revoke throws instead of reporting a hash", async () => {
    const client = clientWith({ receiptStatus: "0x0" });
    await assert.rejects(() => client.revokeSession("5"), /session revoke reverted onchain: 0x/);
  });

  it("a reverted governance vote throws with the operation named", async () => {
    const client = clientWith({ receiptStatus: "0x0" });
    await assert.rejects(
      () => client.voteGovernance("3", true),
      /governance vote reverted onchain/,
    );
  });

  it("a successful write still reports its hash", async () => {
    const client = clientWith({ receiptStatus: "0x1" });
    const { txHash } = await client.voteGovernance("3", true);
    assert.match(txHash, /^0x11/);
  });
});

describe("observeWrites reports what each write cost", () => {
  it("reports gas used and the effective gas price off the receipt", async () => {
    const client = clientWith({});
    const seen: WriteReceipt[] = [];
    client.observeWrites((receipt) => seen.push(receipt));
    const { txHash } = await client.voteGovernance("3", true);
    assert.deepEqual(seen, [
      {
        txHash,
        action: "governance vote",
        from: MAIN.address,
        status: "success",
        gasUsed: 100_000n,
        effectiveGasPrice: 1_000_000_000n,
      },
    ]);
  });

  it("leaves the price absent when the receipt carries none", async () => {
    const client = clientWith({ receipt: { effectiveGasPrice: undefined } });
    const seen: WriteReceipt[] = [];
    client.observeWrites((receipt) => seen.push(receipt));
    await client.voteGovernance("3", true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.gasUsed, 100_000n);
    assert.equal("effectiveGasPrice" in seen[0]!, false);
  });

  it("carries an OP-stack receipt's L1 fee", async () => {
    const client = clientWith({ receipt: { l1Fee: "0x2540be400" } });
    const seen: WriteReceipt[] = [];
    client.observeWrites((receipt) => seen.push(receipt));
    await client.voteGovernance("3", true);
    assert.equal(seen[0]!.l1Fee, 10_000_000_000n);
  });

  it("reports a reverted write too: it was still paid for", async () => {
    const client = clientWith({ receiptStatus: "0x0" });
    const seen: WriteReceipt[] = [];
    client.observeWrites((receipt) => seen.push(receipt));
    await assert.rejects(() => client.revokeSession("5"), /reverted onchain/);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.status, "reverted");
    assert.equal(seen[0]!.action, "session revoke");
  });

  it("a throwing observer does not fail the write, and unsubscribing stops reports", async () => {
    const client = clientWith({});
    let calls = 0;
    const stop = client.observeWrites(() => {
      calls += 1;
      throw new Error("observer broke");
    });
    await client.voteGovernance("3", true);
    stop();
    await client.voteGovernance("3", true);
    assert.equal(calls, 1);
  });
});

describe("issueSession picks the narrowest issuance the inputs allow", () => {
  async function issuedFunction(
    input: Parameters<ReturnType<typeof clientWith>["issueSession"]>[0],
  ) {
    const calls: Hex[] = [];
    const client = clientWith({
      calls,
      onCall: answerCalls([sessionRegistryAbi as Abi], {
        issue: () => 42n,
        issueScoped: () => 42n,
        issueScopedTimed: () => 42n,
        issueScopedTimedBudget: () => 42n,
      }),
    });
    const { sessionId } = await client.issueSession(input);
    assert.equal(sessionId, "42");
    const simulate = calls[calls.length - 1]!;
    return decodeFunctionData({ abi: sessionRegistryAbi as Abi, data: simulate });
  }

  const base = { agent: WORKER, key: KEY, expiresAtSec: 4102444800, scopeMask: 3n };

  it("a plain key rides the simple issue path", async () => {
    const { functionName } = await issuedFunction({ ...base, allowedTarget: TARGET_A });
    assert.equal(functionName, "issue");
  });

  it("two pinned targets require issueScoped — dropping to one would silently narrow the key", async () => {
    const { functionName, args } = await issuedFunction({
      ...base,
      allowedTargets: [TARGET_A, TARGET_B],
    });
    assert.equal(functionName, "issueScoped");
    assert.deepEqual(args![5], [TARGET_A, TARGET_B]);
  });

  it("a window or rate limit requires issueScopedTimed so the chain enforces them", async () => {
    const { functionName, args } = await issuedFunction({
      ...base,
      window: { start: 3600, end: 7200 },
      rate: { maxProposals: 2, ratePeriod: 60 },
    });
    assert.equal(functionName, "issueScopedTimed");
    assert.equal(args![6], 3600);
    assert.equal(args![8], 2);
  });

  it("a lifetime value ceiling requires issueScopedTimedBudget", async () => {
    const { functionName, args } = await issuedFunction({
      ...base,
      rate: { maxProposals: 2, ratePeriod: 60 },
      maxTotalValue: 500n,
    });
    assert.equal(functionName, "issueScopedTimedBudget");
    assert.equal(args![8], 2);
    assert.equal(args![10], 500n);
  });
});

describe("getSessions maps every bound the registry holds", () => {
  it("reads targets, window and rate from their own storage, not the struct alone", async () => {
    const expiresAtSec = 4102444800; // far future: the key is live
    const client = clientWith({
      onCall: answerCalls([sessionRegistryAbi as Abi], {
        sessionsOf: () => [1n],
        sessions: () => [
          WORKER,
          KEY,
          BigInt(expiresAtSec),
          3n,
          1000n,
          TARGET_A,
          false,
          true,
          3600,
          7200,
        ],
        rateLimits: () => [2, 60, 0n, 0],
        valueBudgets: () => [500n, 120n],
        allowedTargetsOf: () => [TARGET_A, TARGET_B],
      }),
    });
    const sessions = await client.getSessions(WORKER);
    assert.equal(sessions.length, 1);
    const [session] = sessions;
    assert.equal(session!.keyId, "1");
    assert.equal(session!.keyAddress, KEY);
    assert.equal(session!.expiresAt, expiresAtSec * 1000);
    assert.deepEqual(session!.scopes, sessionScopesFromMask(3n));
    assert.equal(session!.maxValue, "1000");
    // The struct's allowedTarget is only the first pin; the full set must come
    // from allowedTargetsOf or a rotation would shrink the key.
    assert.deepEqual(session!.allowedTargets, [TARGET_A, TARGET_B]);
    assert.deepEqual(session!.window, { start: 3600, end: 7200 });
    assert.deepEqual(session!.rate, { maxProposals: 2, ratePeriod: 60 });
    // The lifetime ceiling lives in its own mapping too; dropping it would let a
    // rotation hand the agent an unbounded key.
    assert.equal(session!.maxTotalValue, "500");
    assert.equal(session!.spentValue, "120");
    assert.equal(session!.revoked, false);
  });

  it("reports an expired key as revoked even when the registry has not marked it", async () => {
    const client = clientWith({
      blockTimestamp: 2000,
      onCall: answerCalls([sessionRegistryAbi as Abi], {
        sessionsOf: () => [1n],
        sessions: () => [WORKER, KEY, 1000n, 3n, 1000n, TARGET_A, false, true, 0, 0],
        rateLimits: () => [0, 0, 0n, 0],
        valueBudgets: () => [0n, 0n],
        allowedTargetsOf: () => [],
      }),
    });
    const [session] = await client.getSessions(WORKER);
    assert.equal(session!.revoked, true);
    assert.equal(session!.window, undefined);
    assert.equal(session!.rate, undefined);
    assert.equal(session!.maxTotalValue, undefined);
  });

  it("judges expiry against the latest block's time, not the local clock, reading it once", async () => {
    // Expiries the local clock gets wrong both ways: 1_500 is decades past by
    // wall time and still ahead of this chain; the registry's own rule is
    // `block.timestamp < expiresAt`, so the boundary second is already expired.
    const blockTimestamp = 1_000;
    const expiries: Record<string, bigint> = { "1": 1_500n, "2": 1_000n, "3": 999n, "4": 1_001n };
    const blockReads: unknown[] = [];
    const client = clientWith({
      blockTimestamp,
      blockReads,
      onCall: answerCalls([sessionRegistryAbi as Abi], {
        sessionsOf: () => [1n, 2n, 3n, 4n],
        sessions: ([id]) => [
          WORKER,
          KEY,
          expiries[String(id)]!,
          3n,
          1000n,
          TARGET_A,
          false,
          true,
          0,
          0,
        ],
        rateLimits: () => [0, 0, 0n, 0],
        valueBudgets: () => [0n, 0n],
        allowedTargetsOf: () => [],
      }),
    });
    const sessions = await client.getSessions(WORKER);
    const revoked = Object.fromEntries(sessions.map((s) => [s.keyId, s.revoked]));
    assert.deepEqual(revoked, { "1": false, "2": true, "3": true, "4": false });
    assert.equal(blockReads.length, 1);
  });

  it("a chain ahead of the local clock expires a key the local clock would call live", async () => {
    const client = clientWith({
      blockTimestamp: 5_000_000_000,
      onCall: answerCalls([sessionRegistryAbi as Abi], {
        sessionsOf: () => [1n],
        sessions: () => [WORKER, KEY, 4102444800n, 3n, 1000n, TARGET_A, false, true, 0, 0],
        rateLimits: () => [0, 0, 0n, 0],
        valueBudgets: () => [0n, 0n],
        allowedTargetsOf: () => [],
      }),
    });
    const [session] = await client.getSessions(WORKER);
    assert.equal(session!.revoked, true);
  });
});

describe("listingId derivation", () => {
  it("matches MarketplacePayments.listingIdFor(seller, keccak256(catalogId))", () => {
    // cast keccak $(cast abi-encode "f(address,bytes32)" 0x…a1 $(cast keccak "flow-1"))
    assert.equal(
      OnchainLacrewClient.listingId(SELLER, "flow-1"),
      "0xd9fba80e62de207d803fdda3bec10b0dd0d696334959ee12effbdb0736df2e51",
    );
  });

  it("gives two sellers of one catalog id different listings", () => {
    assert.notEqual(
      OnchainLacrewClient.listingId(SELLER, "flow-1"),
      OnchainLacrewClient.listingId(WORKER, "flow-1"),
    );
  });
});

describe("purchaseListing price guard", () => {
  it("refuses a quote above maxPrice before approving or broadcasting anything", async () => {
    const sent: Hex[] = [];
    const client = clientWith({
      sent,
      onCall: answerCalls([marketplacePaymentsAbi as Abi], {
        quote: () => [100n, 3n, 97n],
        feeBps: () => 300,
      }),
    });
    await assert.rejects(
      () => client.purchaseListing({ seller: SELLER, catalogId: "flow-1", maxPrice: 50n }),
      /exceeds maxPrice 50/,
    );
    // No approve went out: a guaranteed-revert purchase must not leave a live
    // ERC-20 allowance to the market behind it.
    assert.deepEqual(sent, []);
  });
});

describe("readTokenMetadata", () => {
  const fakePublicClient = (impl: {
    getCode?: () => Promise<Hex | undefined>;
    reads?: Record<string, unknown>;
  }) =>
    ({
      getCode: impl.getCode ?? (async () => "0x6001" as Hex),
      readContract: async ({ functionName }: { functionName: string }) => {
        if (impl.reads && functionName in impl.reads) return impl.reads[functionName];
        throw Object.assign(new Error("no metadata"), { name: "ContractFunctionExecutionError" });
      },
    }) as unknown as PublicClient;

  it("answers with trimmed symbol and decimals from the contract itself", async () => {
    const result = await readTokenMetadata(
      fakePublicClient({ reads: { symbol: " USDC ", decimals: 6 } }),
      TARGET_A,
    );
    assert.deepEqual(result, { ok: true, symbol: "USDC", decimals: 6 });
  });

  it("an address with no code is definitively not_erc20", async () => {
    const result = await readTokenMetadata(
      fakePublicClient({ getCode: async () => "0x" }),
      TARGET_A,
    );
    assert.equal(result.ok, false);
    assert.equal((result as { reason: string }).reason, "not_erc20");
  });

  it("an unreachable RPC is never conflated with a bad address", async () => {
    const result = await readTokenMetadata(
      fakePublicClient({
        getCode: async () => {
          throw new Error("fetch failed");
        },
      }),
      TARGET_A,
    );
    assert.equal(result.ok, false);
    assert.equal((result as { reason: string }).reason, "unreachable");
  });

  it("nonsense decimals mean the contract is not an ERC-20", async () => {
    const result = await readTokenMetadata(
      fakePublicClient({ reads: { symbol: "X", decimals: 255 } }),
      TARGET_A,
    );
    assert.equal(result.ok, false);
    assert.equal((result as { reason: string }).reason, "not_erc20");
  });

  it("a contract without the metadata functions is not_erc20, not a retry", async () => {
    const result = await readTokenMetadata(fakePublicClient({}), TARGET_A);
    assert.equal(result.ok, false);
    assert.equal((result as { reason: string }).reason, "not_erc20");
  });
});

describe("MockUSDC play money", () => {
  const TOKEN = getAddresses(ANVIL_CHAIN_ID).mockUSDC!;
  const DRIP = 100_000_000n;
  const DAY = 86_400n;

  /** The MockUSDC reads, with the parts a test varies. */
  function tokenReads(over: CallHandlers = {}) {
    return answerCalls([mockUsdcAbi as Abi], {
      symbol: () => "mUSDC",
      decimals: () => 6,
      FAUCET_AMOUNT: () => DRIP,
      FAUCET_COOLDOWN: () => DAY,
      owner: () => TARGET_A,
      minters: () => false,
      lastFaucetAt: () => 0n,
      ...over,
    });
  }

  /** The token calls a list of signed raw transactions makes, in order. */
  function sentCalls(sent: Hex[]) {
    return sent.map((raw) => {
      const tx = parseTransaction(raw);
      assert.equal(tx.to?.toLowerCase(), TOKEN.toLowerCase());
      const { functionName, args } = decodeFunctionData({ abi: mockUsdcAbi, data: tx.data! });
      return { functionName, args: args ?? [] };
    });
  }

  it("reads the faucet parameters and that the token's owner may mint", async () => {
    const client = clientWith({ onCall: tokenReads({ owner: () => MAIN.address }) });
    assert.deepEqual(await client.readMockTokenFaucet(TOKEN), {
      token: TOKEN,
      symbol: "mUSDC",
      decimals: 6,
      faucetAmount: DRIP,
      cooldownSeconds: 86_400,
      signer: MAIN.address,
      canMint: true,
    });
  });

  it("an approved minter may mint; any other signer may not", async () => {
    const minter = clientWith({ onCall: tokenReads({ minters: () => true }) });
    assert.equal((await minter.readMockTokenFaucet(TOKEN)).canMint, true);
    const stranger = clientWith({ onCall: tokenReads() });
    assert.equal((await stranger.readMockTokenFaucet(TOKEN)).canMint, false);
  });

  it("a client with no account reads the parameters and cannot mint", async () => {
    const client = createOnchainClient({
      transport: stubTransport({ onCall: tokenReads({ owner: () => MAIN.address }) }),
      chainId: ANVIL_CHAIN_ID,
      addresses: getAddresses(ANVIL_CHAIN_ID),
    });
    const faucet = await client.readMockTokenFaucet(TOKEN);
    assert.equal(faucet.signer, null);
    assert.equal(faucet.canMint, false);
  });

  it("an address that does not answer as a MockUSDC fails the read", async () => {
    const client = clientWith({});
    await assert.rejects(() => client.readMockTokenFaucet(TOKEN));
  });

  it("mint sends exactly mint(to, amount) to the token", async () => {
    const sent: Hex[] = [];
    const client = clientWith({ sent });
    const { txHash } = await client.mintMockToken(TOKEN, WORKER, DRIP);
    assert.match(txHash, /^0x11/);
    assert.deepEqual(sentCalls(sent), [{ functionName: "mint", args: [WORKER, DRIP] }]);
  });

  it("a reverted mint throws instead of reporting a hash", async () => {
    const client = clientWith({ receiptStatus: "0x0" });
    await assert.rejects(
      () => client.mintMockToken(TOKEN, WORKER, DRIP),
      /mock token mint reverted onchain/,
    );
  });

  it("the faucet wait is zero before any drip and once the cooldown has passed", async () => {
    const never = clientWith({ onCall: tokenReads() });
    assert.deepEqual(await never.readFaucetWait(TOKEN, MAIN.address), {
      availableAt: 0,
      retryAfterSeconds: 0,
    });
    const elapsed = clientWith({
      blockTimestamp: 1_000 + 86_400,
      onCall: tokenReads({ lastFaucetAt: () => 1_000n }),
    });
    assert.equal((await elapsed.readFaucetWait(TOKEN, MAIN.address)).retryAfterSeconds, 0);
  });

  it("the faucet wait is measured against the chain's clock", async () => {
    const client = clientWith({
      blockTimestamp: 1_600,
      onCall: tokenReads({ lastFaucetAt: () => 1_000n }),
    });
    assert.deepEqual(await client.readFaucetWait(TOKEN, MAIN.address), {
      availableAt: 1_000 + 86_400,
      retryAfterSeconds: 86_400 - 600,
    });
  });

  it("a drip is faucet() then a transfer of the faucet amount to the account", async () => {
    const sent: Hex[] = [];
    const client = clientWith({ sent, onCall: tokenReads() });
    const result = await client.dripMockToken(TOKEN, WORKER);
    assert.equal(result.amount, DRIP);
    assert.deepEqual(sentCalls(sent), [
      { functionName: "faucet", args: [] },
      { functionName: "transfer", args: [WORKER, DRIP] },
    ]);
  });

  it("a drip to the signer itself sends no transfer", async () => {
    const sent: Hex[] = [];
    const client = clientWith({ sent, onCall: tokenReads() });
    await client.dripMockToken(TOKEN, MAIN.address);
    assert.deepEqual(sentCalls(sent), [{ functionName: "faucet", args: [] }]);
  });

  it("a drip inside the cooldown is refused before anything is sent", async () => {
    const sent: Hex[] = [];
    const client = clientWith({
      sent,
      blockTimestamp: 1_600,
      onCall: tokenReads({ lastFaucetAt: () => 1_000n }),
    });
    await assert.rejects(
      () => client.dripMockToken(TOKEN, WORKER),
      (err: unknown) =>
        err instanceof FaucetCooldownError &&
        err.message === "faucet_cooldown" &&
        err.availableAt === 87_400 &&
        err.retryAfterSeconds === 85_800,
    );
    assert.deepEqual(sent, []);
  });

  it("the contract's own FaucetCooldown revert is relayed as the same refusal", async () => {
    // The read said the faucet was open and a concurrent drip closed it: the
    // node rejects the call with the contract's custom error.
    const sent: Hex[] = [];
    const client = clientWith({
      sent,
      blockTimestamp: 2_000,
      onCall: tokenReads(),
      estimateGasRevert: encodeErrorResult({
        abi: mockUsdcAbi,
        errorName: "FaucetCooldown",
        args: [MAIN.address, 88_400n],
      }),
    });
    await assert.rejects(
      () => client.dripMockToken(TOKEN, WORKER),
      (err: unknown) =>
        err instanceof FaucetCooldownError &&
        err.availableAt === 88_400 &&
        err.retryAfterSeconds === 86_400,
    );
    assert.deepEqual(sent, []);
  });
});
