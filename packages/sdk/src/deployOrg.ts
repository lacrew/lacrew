/**
 * Deploy a whole, empty org to a chain from the bytecode carried in
 * @lacrew/core: no Foundry, no script, one function.
 *
 * The contract set and the wiring follow `contracts/script/DeployMockOrg.s.sol`
 * with its fixtures left out — no manager, no worker, no minted treasury, no
 * whitelisted target. The result is one root node and a treasury holding
 * nothing, with every contract's authority handed to the GovernanceModule.
 *
 * One key signs every step, so the deployer is the org's human root and the
 * EpochStreamer's operator: the registry, the session registry and the
 * streamer each take a bootstrap call only from that seat.
 */

import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  type Abi,
  type Account,
  type Chain,
  type Hex,
  type Transport,
} from "viem";
import {
  cumulativeValuePolicyAbi,
  cumulativeValuePolicyBytecode,
  epochStreamerAbi,
  epochStreamerBytecode,
  escalationRouterAbi,
  escalationRouterBytecode,
  governanceModuleAbi,
  governanceModuleBytecode,
  marketplacePaymentsAbi,
  marketplacePaymentsBytecode,
  mockUsdcAbi,
  mockUsdcBytecode,
  orgRegistryAbi,
  orgRegistryBytecode,
  policyStackAbi,
  policyStackBytecode,
  rateLimitPolicyAbi,
  rateLimitPolicyBytecode,
  sessionRegistryAbi,
  sessionRegistryBytecode,
  spendCapPolicyAbi,
  spendCapPolicyBytecode,
  timeWindowPolicyAbi,
  timeWindowPolicyBytecode,
  treasuryAbi,
  treasuryBytecode,
  whitelistPolicyAbi,
  whitelistPolicyBytecode,
  type ChainAddresses,
} from "@lacrew/core";

type Address = `0x${string}`;

const MAX_UINT256 = 2n ** 256n - 1n;

/** Default cumulative budget, in per-call caps, and its window. */
const CUMULATIVE_CAP_MULTIPLE = 20n;
const CUMULATIVE_WINDOW_SECONDS = 30n * 86_400n;

/** `GovernanceModule.Tier.High`, by ABI value. */
const HIGH_TIER = 1;

export type DeployOrgOptions = {
  transport: Transport;
  chain?: Chain;
  /**
   * Signs and pays for every deployment transaction, and becomes the org's
   * human root. A local account, or the address of an account the node signs
   * for.
   */
  account: Account | Address;
  /** Voting weight seeded for the root. Defaults to 2. */
  rootPower?: bigint;
  /** `SpendCapPolicy.defaultCap`, in the spend token's base units. Defaults to 50e6. */
  defaultCap?: bigint;
  /** Default `RateLimitPolicy` parameters. Defaults to 10 actions per hour. */
  rateLimit?: { maxActions: bigint; windowSeconds: bigint };
  /**
   * Default `CumulativeValuePolicy`: settled value per agent per window, and per
   * (agent, payee) when `maxValuePerTarget` is non-zero. Defaults to a 30-day
   * window, `maxValue` 20 x `defaultCap` and per-payee off. Set
   * `maxValuePerTarget` to the approved recurring amount to escalate a payee
   * that bills more than that.
   */
  cumulativeValue?: { maxValue?: bigint; maxValuePerTarget?: bigint; windowSeconds?: bigint };
  /** Default `TimeWindowPolicy` window. Defaults to the full UTC day. */
  timeWindow?: { startSecondOfDay: bigint; endSecondOfDay: bigint };
  /**
   * Hand every contract's authority to the GovernanceModule as the last step.
   * Defaults to true; false leaves the deployer in charge.
   */
  bindGovernor?: boolean;
  /**
   * `EpochStreamer` schedule. `startOffset` is epoch 1's unlock time relative to
   * the deployment block (default -60, so a few epochs are already unlocked) and
   * `duration` the seconds between unlocks (default 1, a dev cadence). Real
   * deploys pass a real period.
   */
  epoch?: { startOffset?: bigint; duration?: bigint };
  /**
   * Also deploy MarketplacePayments over the spend token, with the router as
   * its settlement router. `feeBps` defaults to 2000 and `feeRecipient` to the
   * root. Off by default: an org does not need a marketplace to run.
   */
  marketplace?: { feeBps?: number; feeRecipient?: Address };
  /** Gas limit for each transaction; omit to let the node estimate. */
  gas?: bigint;
  /** How often to poll for each receipt, in ms. Lower it on a local node that mines at once. */
  pollingInterval?: number;
};

export type DeployedOrg = {
  addresses: ChainAddresses;
  /** The default rate-limit module, which `ChainAddresses` has no slot for. */
  rateLimitPolicy: Address;
  /** The root's own stack: the default one without the cumulative budget. */
  rootPolicyStack: Address;
  /** Every transaction sent, in order. */
  txHashes: Hex[];
};

export async function deployOrg(options: DeployOrgOptions): Promise<DeployedOrg> {
  const polling =
    options.pollingInterval === undefined ? {} : { pollingInterval: options.pollingInterval };
  const publicClient = createPublicClient({
    transport: options.transport,
    chain: options.chain,
    ...polling,
  });
  const wallet = createWalletClient({
    account: options.account,
    transport: options.transport,
    chain: options.chain,
    ...polling,
  });
  const account = wallet.account;
  const root = account.address;
  const chain = options.chain ?? null;
  const txHashes: Hex[] = [];

  const confirm = async (hash: Hex, what: string) => {
    txHashes.push(hash);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${what} reverted onchain: ${hash}`);
    return receipt;
  };

  const deploy = async (
    what: string,
    abi: Abi | readonly unknown[],
    bytecode: Hex,
    args: readonly unknown[] = [],
  ): Promise<Address> => {
    const hash = await wallet.deployContract({
      abi: abi as Abi,
      bytecode,
      args: args as never,
      account,
      chain,
      ...(options.gas ? { gas: options.gas } : {}),
    });
    const receipt = await confirm(hash, `deploy ${what}`);
    if (!receipt.contractAddress) throw new Error(`deploy ${what} returned no contract address`);
    return receipt.contractAddress;
  };

  const send = async (
    address: Address,
    abi: Abi | readonly unknown[],
    functionName: string,
    args: readonly unknown[],
  ): Promise<void> => {
    const hash = await wallet.writeContract({
      address,
      abi: abi as Abi,
      functionName,
      args: args as never,
      account,
      chain,
      ...(options.gas ? { gas: options.gas } : {}),
    });
    await confirm(hash, functionName);
  };

  const rate = options.rateLimit ?? { maxActions: 10n, windowSeconds: 3_600n };
  const defaultCap = options.defaultCap ?? 50_000_000n;
  const cumulative = {
    maxValue: options.cumulativeValue?.maxValue ?? defaultCap * CUMULATIVE_CAP_MULTIPLE,
    maxValuePerTarget: options.cumulativeValue?.maxValuePerTarget ?? 0n,
    windowSeconds: options.cumulativeValue?.windowSeconds ?? CUMULATIVE_WINDOW_SECONDS,
  };
  const window = options.timeWindow ?? { startSecondOfDay: 0n, endSecondOfDay: 86_400n };

  const mockUSDC = await deploy("MockUSDC", mockUsdcAbi, mockUsdcBytecode);
  const orgRegistry = await deploy("OrgRegistry", orgRegistryAbi, orgRegistryBytecode, [root]);
  const governanceModule = await deploy(
    "GovernanceModule",
    governanceModuleAbi,
    governanceModuleBytecode,
    [root, options.rootPower ?? 2n],
  );

  const whitelistPolicy = await deploy(
    "WhitelistPolicy",
    whitelistPolicyAbi,
    whitelistPolicyBytecode,
  );
  const spendCapPolicy = await deploy("SpendCapPolicy", spendCapPolicyAbi, spendCapPolicyBytecode, [
    defaultCap,
  ]);
  // The root is never the one a spend cap is meant to stop.
  await send(spendCapPolicy, spendCapPolicyAbi, "setAgentCap", [root, MAX_UINT256]);
  const rateLimitPolicy = await deploy(
    "RateLimitPolicy",
    rateLimitPolicyAbi,
    rateLimitPolicyBytecode,
    [rate.maxActions, rate.windowSeconds],
  );
  const timeWindowPolicy = await deploy(
    "TimeWindowPolicy",
    timeWindowPolicyAbi,
    timeWindowPolicyBytecode,
    [window.startSecondOfDay, window.endSecondOfDay],
  );
  // A per-call cap admits any number of calls just under it; the window budget
  // on settled value is what stops a large spend split into small ones.
  const cumulativeValuePolicy = await deploy(
    "CumulativeValuePolicy",
    cumulativeValuePolicyAbi,
    cumulativeValuePolicyBytecode,
    [cumulative.maxValue, cumulative.maxValuePerTarget, cumulative.windowSeconds],
  );
  const policyStack = await deploy("PolicyStack", policyStackAbi, policyStackBytecode, [
    [timeWindowPolicy, whitelistPolicy, spendCapPolicy, rateLimitPolicy, cumulativeValuePolicy],
  ]);
  // The root has no parent, so a budget it crossed could only revert (NoApprover).
  const rootPolicyStack = await deploy("PolicyStack", policyStackAbi, policyStackBytecode, [
    [timeWindowPolicy, whitelistPolicy, spendCapPolicy, rateLimitPolicy],
  ]);
  const managerPolicyStack = await deploy("PolicyStack", policyStackAbi, policyStackBytecode, [
    [whitelistPolicy, spendCapPolicy],
  ]);

  const escalationRouter = await deploy(
    "EscalationRouter",
    escalationRouterAbi,
    escalationRouterBytecode,
    [orgRegistry, policyStack],
  );
  const treasury = await deploy("Treasury", treasuryAbi, treasuryBytecode, [
    orgRegistry,
    mockUSDC,
    escalationRouter,
  ]);
  await send(escalationRouter, escalationRouterAbi, "setTreasury", [treasury]);
  await send(escalationRouter, escalationRouterAbi, "setRateRecorder", [rateLimitPolicy]);
  await send(rateLimitPolicy, rateLimitPolicyAbi, "setRecorder", [escalationRouter]);
  await send(escalationRouter, escalationRouterAbi, "setValueRecorder", [cumulativeValuePolicy]);
  await send(cumulativeValuePolicy, cumulativeValuePolicyAbi, "setRecorder", [escalationRouter]);
  await send(escalationRouter, escalationRouterAbi, "setNodePolicy", [root, rootPolicyStack]);

  const epochStreamer = await deploy("EpochStreamer", epochStreamerAbi, epochStreamerBytecode, [
    treasury,
    root,
    // Unlock times are anchored to the chain's clock, not the host's.
    (await publicClient.getBlock()).timestamp + (options.epoch?.startOffset ?? -60n),
    options.epoch?.duration ?? 1n,
  ]);
  await send(treasury, treasuryAbi, "setStreamer", [epochStreamer]);

  const sessionRegistry = await deploy(
    "SessionRegistry",
    sessionRegistryAbi,
    sessionRegistryBytecode,
    [root, orgRegistry],
  );
  await send(escalationRouter, escalationRouterAbi, "setSessionRegistry", [sessionRegistry]);
  await send(sessionRegistry, sessionRegistryAbi, "setEscalationRouter", [escalationRouter]);

  let marketplacePayments: Address | undefined;
  if (options.marketplace) {
    // Not wired into Treasury or the router's authority: a purchase is a
    // policy-checked spend to this contract, which the root still whitelists.
    marketplacePayments = await deploy(
      "MarketplacePayments",
      marketplacePaymentsAbi,
      marketplacePaymentsBytecode,
      [
        mockUSDC,
        options.marketplace.feeRecipient ?? root,
        root,
        options.marketplace.feeBps ?? 2000,
      ],
    );
    await send(marketplacePayments, marketplacePaymentsAbi, "setSettlementRouter", [
      escalationRouter,
    ]);
  }

  if (options.bindGovernor ?? true) {
    await send(orgRegistry, orgRegistryAbi, "setGovernor", [governanceModule]);
    await send(sessionRegistry, sessionRegistryAbi, "setGovernor", [governanceModule]);
    await send(treasury, treasuryAbi, "setGovernor", [governanceModule]);
    await send(escalationRouter, escalationRouterAbi, "setGovernor", [governanceModule]);
    await send(epochStreamer, epochStreamerAbi, "setGovernor", [governanceModule]);
    await send(whitelistPolicy, whitelistPolicyAbi, "setGovernor", [governanceModule]);
    await send(spendCapPolicy, spendCapPolicyAbi, "setGovernor", [governanceModule]);
    // The governor-only fee, recipient, router and sweep setters belong to the org's
    // governance too; the root keeps nothing once the handover is done. The marketplace
    // was built with the root as governor, so the hand-over has two steps: the root names
    // the module, then the module accepts through a High-tier proposal. The root is still
    // the whole human electorate here, so its own yes vote executes it at once.
    if (marketplacePayments) {
      await send(marketplacePayments, marketplacePaymentsAbi, "setPendingGovernor", [
        governanceModule,
      ]);
      const proposalId = await publicClient.readContract({
        address: governanceModule,
        abi: governanceModuleAbi as Abi,
        functionName: "nextProposalId",
      });
      await send(governanceModule, governanceModuleAbi, "propose", [
        HIGH_TIER,
        marketplacePayments,
        encodeFunctionData({ abi: marketplacePaymentsAbi as Abi, functionName: "acceptGovernor" }),
      ]);
      await send(governanceModule, governanceModuleAbi, "vote", [proposalId, true]);
      await send(governanceModule, governanceModuleAbi, "execute", [proposalId]);
    }
  }

  const chainId = options.chain?.id ?? (await publicClient.getChainId());
  return {
    addresses: {
      chainId,
      orgRegistry,
      treasury,
      escalationRouter,
      governanceModule,
      spendCapPolicy,
      mockUSDC,
      policyStack,
      managerPolicyStack,
      whitelistPolicy,
      timeWindowPolicy,
      cumulativeValuePolicy,
      epochStreamer,
      sessionRegistry,
      ...(marketplacePayments ? { marketplacePayments } : {}),
      humanRoot: root,
    },
    rateLimitPolicy,
    rootPolicyStack,
    txHashes,
  };
}
