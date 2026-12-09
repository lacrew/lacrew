/**
 * Viem-backed onchain LaCrew client.
 * Mock remains the SDK default; use createOnchainClient for Anvil / testnets.
 */

import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  keccak256,
  toBytes,
  zeroAddress,
  type Account,
  type Chain,
  type Hex,
  type Transport,
  type WalletClient,
  type PublicClient,
} from "viem";
import {
  ANVIL_CHAIN_ID,
  chainMetadata,
  getAddresses,
  orgRegistryAbi,
  treasuryAbi,
  escalationRouterAbi,
  governanceModuleAbi,
  epochStreamerAbi,
  sessionRegistryAbi,
  spendCapPolicyAbi,
  whitelistPolicyAbi,
  policyModuleAbi,
  policyStackAbi,
  policyStackBytecode,
  rateLimitPolicyAbi,
  rateLimitPolicyBytecode,
  cumulativeValuePolicyAbi,
  cumulativeValuePolicyBytecode,
  timeWindowPolicyAbi,
  timeWindowPolicyBytecode,
  marketplacePaymentsAbi,
  mockUsdcAbi,
  listAssetStacks,
  resolveAssetStack,
  sessionScopesFromMask,
  type AgentWallet,
  type Allowance,
  type WatchedToken,
  type EpochGrant,
  type ChainAddresses,
  type TreasuryBalance,
  type GovernanceConfig,
  type GovernanceProposal,
  type GovernanceProposalState,
  type GovernanceSeat,
  type GovernanceSeatRole,
  type GovernanceTier,
  type Intent,
  type NodeKind,
  type NodePolicyStack,
  type OrgNode,
  type PolicyDenial,
  type PolicyModuleInfo,
  type ProtocolEvent,
  type SessionKey,
  type Verdict,
  defaultHireTier,
} from "@lacrew/core";
import { resolveWorkspacePath } from "@lacrew/core/node";
import type { ProtocolClient, SessionKeyLimits } from "./protocolClient.js";
import {
  POLICY_DENIED_ERROR,
  PolicyDeniedError,
  describePolicyDenial,
  type DenyingModule,
} from "./policyDenial.js";

const TIER_MAP: Record<GovernanceTier, number> = {
  low: 0,
  high: 1,
};

const TIER_FROM: Record<number, GovernanceTier> = {
  0: "low",
  1: "high",
};

const STATE_FROM: Record<number, GovernanceProposalState> = {
  0: "active",
  1: "executed",
  2: "vetoed",
  3: "defeated",
  4: "expired",
};

/** SeatRole enum order in GovernanceModule: None, Human, Agent. */
const SEAT_ROLE_FROM: Record<number, GovernanceSeatRole> = {
  0: "none",
  1: "human",
  2: "agent",
};

const NODE_KIND_MAP: Record<OrgNode["kind"], number> = {
  human_root: 0,
  manager_agent: 1,
  worker_agent: 2,
};

export type OnchainResolveResult = {
  intent: Intent;
  escalated: boolean;
  txHash: `0x${string}`;
};

const KIND_MAP: Record<number, OrgNode["kind"]> = {
  0: "human_root",
  1: "manager_agent",
  2: "worker_agent",
};

const VERDICT_MAP: Record<number, Verdict> = {
  0: "ALLOW",
  1: "ESCALATE",
  2: "DENY",
};

/** An address book slot that actually names a contract (set and non-zero). */
function isPresent(address: `0x${string}` | undefined): address is `0x${string}` {
  return Boolean(address) && address !== zeroAddress;
}

/**
 * MockUSDC's faucet parameters and what this client's write account may do
 * with the token. Read from the contract, so an address that is not a MockUSDC
 * fails the read instead of being described as one.
 */
export type MockTokenFaucet = {
  token: `0x${string}`;
  symbol: string;
  decimals: number;
  /** `FAUCET_AMOUNT`, in the token's base units. */
  faucetAmount: bigint;
  /** `FAUCET_COOLDOWN`, in seconds, per `faucet()` caller. */
  cooldownSeconds: number;
  /** The write account, or null when this client cannot sign. */
  signer: `0x${string}` | null;
  /** Whether `signer` is the token's owner or an approved minter. */
  canMint: boolean;
};

/**
 * MockUSDC's `faucet()` is still cooling down for the calling account.
 * `availableAt` is the chain timestamp (seconds) the next drip opens at;
 * `retryAfterSeconds` is that measured against the latest block.
 */
export class FaucetCooldownError extends Error {
  constructor(
    readonly availableAt: number,
    readonly retryAfterSeconds: number,
  ) {
    super("faucet_cooldown");
    this.name = "FaucetCooldownError";
  }
}

/**
 * Cached static facts about one policy module address — everything about it
 * that does not depend on which node is being asked about.
 */
type ModuleShape =
  | { kind: "stack"; members: `0x${string}`[] }
  | { kind: "spend_cap"; defaultCap: string }
  | { kind: "whitelist"; allowedTargets: `0x${string}`[] }
  | { kind: "rate_limit"; maxActions: number; windowSeconds: number }
  | { kind: "cumulative_value"; maxValue: string; maxValuePerTarget: string; windowSeconds: number }
  | { kind: "time_window"; startSecondOfDay: number; endSecondOfDay: number }
  | { kind: "unknown" };

/**
 * What one write this client sent cost, read off its receipt. Reported for
 * every mined write, reverted ones included: a reverted transaction is still
 * paid for.
 */
export type WriteReceipt = {
  txHash: `0x${string}`;
  /** The write's label, the one its revert error names ("propose", "resolve", …). */
  action: string;
  /** The account that signed and paid. */
  from: `0x${string}`;
  status: "success" | "reverted";
  gasUsed: bigint;
  /** Absent when the node's receipt carries none (some pre-London endpoints). */
  effectiveGasPrice?: bigint;
  /** The L1 data fee an OP-stack chain bills on top of L2 gas, when the receipt carries one. */
  l1Fee?: bigint;
};

/** A fee field as a receipt may carry it: already a bigint, or a raw hex quantity. */
function receiptQuantity(value: unknown): bigint | undefined {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^0x[0-9a-fA-F]+$/.test(value)) return BigInt(value);
  return undefined;
}

export type OnchainClientOptions = {
  transport: Transport;
  /** Wallet account for writes (propose); reads work without it. */
  account?: Account;
  /**
   * Optional second account for resolve (e.g. Anvil manager).
   * Falls back to `account` when omitted.
   */
  resolverAccount?: Account;
  /**
   * Optional account for session-key issuance/revocation (`SessionRegistry`).
   * Falls back to `account` when omitted. Splitting it lets the issuer be a key
   * the process running proposals does not hold — the registry gates `issue` on
   * root-or-issuer, so root can authorise this account via `setIssuer` and keep
   * the root key itself out of the orchestrator.
   */
  issuerAccount?: Account;
  chain?: Chain;
  chainId?: number;
  addresses?: ChainAddresses;
  /** Optional path or URL for lightweight indexer JSON (see @lacrew/indexer). */
  indexerPath?: string;
};

export class OnchainLacrewClient implements ProtocolClient {
  readonly ledger = "chain" as const;
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient | null;
  readonly resolverWalletClient: WalletClient | null;
  readonly issuerWalletClient: WalletClient | null;
  readonly addresses: ChainAddresses;
  readonly chainId: number;
  private readonly transport: Transport;
  private readonly chain: Chain | undefined;
  private readonly indexerPath?: string;
  private readonly writeObservers = new Set<(receipt: WriteReceipt) => void>();

  constructor(options: OnchainClientOptions) {
    this.chainId = options.chainId ?? options.addresses?.chainId ?? ANVIL_CHAIN_ID;
    this.addresses = options.addresses ?? getAddresses(this.chainId);
    // Anchored to the workspace root so this resolves to the same file the
    // indexer writes, which runs from a different cwd. A URL passes through.
    const rawIndexer = options.indexerPath ?? process.env.INDEXER_PATH ?? process.env.INDEXER_URL;
    this.indexerPath = rawIndexer ? resolveWorkspacePath(rawIndexer) : undefined;
    this.transport = options.transport;
    this.chain = options.chain;
    this.publicClient = createPublicClient({
      transport: options.transport,
      chain: options.chain,
    });
    const makeWallet = (account: Account) =>
      createWalletClient({ account, transport: options.transport, chain: options.chain });
    this.walletClient = options.account ? makeWallet(options.account) : null;
    this.resolverWalletClient = options.resolverAccount
      ? makeWallet(options.resolverAccount)
      : this.walletClient;
    this.issuerWalletClient = options.issuerAccount
      ? makeWallet(options.issuerAccount)
      : this.walletClient;
  }

  async getOrgTree(): Promise<OrgNode[]> {
    const root = (await this.publicClient.readContract({
      address: this.addresses.orgRegistry,
      abi: orgRegistryAbi,
      functionName: "root",
    })) as `0x${string}`;

    const nodes: OrgNode[] = [];
    const queue: `0x${string}`[] = [root];
    const seen = new Set<string>();

    while (queue.length) {
      const account = queue.shift()!;
      if (seen.has(account.toLowerCase())) continue;
      seen.add(account.toLowerCase());

      const node = (await this.publicClient.readContract({
        address: this.addresses.orgRegistry,
        abi: orgRegistryAbi,
        functionName: "getNode",
        args: [account],
      })) as {
        account: `0x${string}`;
        kind: number;
        parent: `0x${string}`;
        active: boolean;
      };

      nodes.push({
        account: node.account,
        kind: KIND_MAP[Number(node.kind)] ?? "worker_agent",
        parent: node.parent === zeroAddress ? null : node.parent,
        active: node.active,
      });

      const children = (await this.publicClient.readContract({
        address: this.addresses.orgRegistry,
        abi: orgRegistryAbi,
        functionName: "getChildren",
        args: [account],
      })) as `0x${string}`[];
      queue.push(...children);
    }

    return nodes;
  }

  /**
   * Allowances for the org, denominated in one asset.
   *
   * `asset` selects the enforcement stack (symbol or token address); omit it for
   * the primary (USDC) stack. Balances, cap and epoch are all read from that
   * asset's own Treasury / SpendCapPolicy / EpochStreamer, so a WETH read never
   * borrows USDC's bookkeeping.
   */
  async getAllowances(node?: `0x${string}`, asset?: string): Promise<Allowance[]> {
    const stack = resolveAssetStack(this.addresses, asset);
    const tree = await this.getOrgTree();
    const targets = node
      ? tree.filter((n) => n.account.toLowerCase() === node.toLowerCase())
      : tree;
    const token = stack.token;

    // The epoch is a property of the streamer, not of any one agent, so it is
    // read once rather than per node. `epoch: 1` used to be hardcoded, which
    // made every allowance claim to be from the first epoch forever.
    const streamer = stack.epochStreamer;
    const epoch = isPresent(streamer)
      ? Number(
          (await this.publicClient.readContract({
            address: streamer,
            abi: epochStreamerAbi,
            functionName: "currentEpoch",
          })) as bigint,
        )
      : 0;

    const out: Allowance[] = [];
    for (const n of targets) {
      const [balance, cap] = await Promise.all([
        this.publicClient.readContract({
          address: stack.treasury,
          abi: treasuryAbi,
          functionName: "allowanceBalance",
          args: [n.account],
        }) as Promise<bigint>,
        this.readAgentCap(n.account, stack.spendCapPolicy),
      ]);
      if (balance === 0n && n.kind === "human_root") continue;
      out.push({ node: n.account, token, balance, epoch, cap });
    }
    return out;
  }

  /**
   * What each org node's own account holds on this chain.
   *
   * Two balances an operator keeps confusing and the protocol keeps apart:
   * an *allowance* is Treasury money reserved for a node and released through
   * the policy path, while this is what sits in the account itself. The native
   * float matters on its own — an agent with a full allowance and no gas cannot
   * transact, and nothing in the allowance view says so.
   *
   * One ERC-20 row per asset stack in the address book, zero balances included:
   * "holds no USDC" is an answer, and omitting the row would make it read the
   * same as "not checked". Inactive nodes are kept — a fired agent's account can
   * still hold funds, and that is precisely when someone needs to see it.
   */
  async getAgentBalances(watched: WatchedToken[] = []): Promise<AgentWallet[]> {
    const tree = await this.getOrgTree();
    const nativeSymbol = chainMetadata(this.chainId).nativeSymbol;

    // Stacks can share a token (different routers, same asset), and a watched
    // token can name one the address book already carries; a wallet row must
    // not list the same balance twice. The address book wins on a collision —
    // it is the deployment's own statement about what the asset is.
    const tokens = new Map<string, WatchedToken>();
    for (const stack of listAssetStacks(this.addresses)) {
      if (!isPresent(stack.token)) continue;
      const key = stack.token.toLowerCase();
      if (!tokens.has(key)) {
        tokens.set(key, { symbol: stack.symbol, address: stack.token, decimals: stack.decimals });
      }
    }
    for (const token of watched) {
      const key = token.address.toLowerCase();
      if (!tokens.has(key)) tokens.set(key, token);
    }

    return readAccountBalances(
      this.publicClient,
      tree.map((n) => ({ account: n.account, kind: n.kind, active: n.active })),
      [...tokens.values()],
      nativeSymbol,
    );
  }

  /**
   * Real per-asset treasury holdings, read from each asset stack's own
   * `Treasury`: `total` = `token.balanceOf(treasury)`, `reserved` =
   * `totalReserved()`, `liquid` = `liquidBalance()`. One row per stack (the
   * primary/USDC stack first, then any extras), so the cloud can replace its
   * demo holdings book with figures the chain actually holds.
   */
  async getTreasuryBalances(): Promise<TreasuryBalance[]> {
    const out: TreasuryBalance[] = [];
    for (const stack of listAssetStacks(this.addresses)) {
      if (!stack.treasury || stack.treasury === zeroAddress) {
        continue;
      }
      const [total, liquid, reserved] = await Promise.all([
        this.publicClient.readContract({
          address: stack.token,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [stack.treasury],
        }) as Promise<bigint>,
        this.publicClient.readContract({
          address: stack.treasury,
          abi: treasuryAbi,
          functionName: "liquidBalance",
        }) as Promise<bigint>,
        this.publicClient.readContract({
          address: stack.treasury,
          abi: treasuryAbi,
          functionName: "totalReserved",
        }) as Promise<bigint>,
      ]);
      out.push({
        symbol: stack.symbol,
        token: stack.token,
        decimals: stack.decimals,
        total,
        liquid,
        reserved,
      });
    }
    return out;
  }

  /**
   * The spend ceiling SpendCapPolicy will actually enforce for this agent.
   *
   * `capOf` is the right read, not `agentCap`: an agent with no specific cap
   * inherits `defaultCap`, and `check()` compares against `capOf`, so the
   * inherited value is every bit as binding as an explicit one. There is no
   * uncapped agent while the module is in the stack.
   *
   * Null therefore means "this dimension is not enforced here" — no
   * SpendCapPolicy deployed — rather than "no limit set for this agent".
   */
  private async readAgentCap(
    agent: `0x${string}`,
    spendCapPolicy: `0x${string}` | undefined = this.addresses.spendCapPolicy,
  ): Promise<bigint | null> {
    if (!spendCapPolicy) return null;
    return (await this.publicClient.readContract({
      address: spendCapPolicy,
      abi: spendCapPolicyAbi,
      functionName: "capOf",
      args: [agent],
    })) as bigint;
  }

  /**
   * Resolve one of an asset stack's module addresses, or undefined when the
   * stack carries none (a bare address book holds the zero address there).
   *
   * Per-stack resolution is the safety property, not a convenience: caps and
   * grants are asset-denominated (a WETH cap written to the USDC stack would
   * compare 18-decimal values against a 6-decimal ceiling), and each asset's
   * router consults its own whitelist, so a target allowed for USDC says
   * nothing about WETH.
   */
  private assetModule(
    asset: string | undefined,
    key: "epochStreamer" | "spendCapPolicy" | "whitelistPolicy",
  ): `0x${string}` | undefined {
    const addr = resolveAssetStack(this.addresses, asset)[key];
    return isPresent(addr) ? addr : undefined;
  }

  /** Scan EscalationRouter intents(1..next-1) for unresolved rows (no indexer required). */
  async getPendingIntents(): Promise<Intent[]> {
    const next = (await this.publicClient.readContract({
      address: this.addresses.escalationRouter,
      abi: escalationRouterAbi,
      functionName: "nextIntentId",
    })) as bigint;

    const intents = await this.readIdRange(next, (id) => this.readIntent(id));
    return intents.filter((intent) => !intent.resolved);
  }

  /**
   * Read rows 1..next-1 in bounded batches: concurrent within a batch so a
   * long book does not pay one RPC round-trip per row, batched so a large id
   * range cannot open thousands of simultaneous requests.
   */
  private async readIdRange<T>(next: bigint, read: (id: bigint) => Promise<T>): Promise<T[]> {
    const batch = 25n;
    const out: T[] = [];
    for (let start = 1n; start < next; start += batch) {
      const end = start + batch < next ? start + batch : next;
      const ids: bigint[] = [];
      for (let id = start; id < end; id++) ids.push(id);
      out.push(...(await Promise.all(ids.map(read))));
    }
    return out;
  }

  async getAuditTrail(): Promise<ProtocolEvent[]> {
    const store = await this.readIndexer();
    return store?.audit ?? [];
  }

  /**
   * Read a verdict from an IPolicyModule without proposing anything.
   * Defaults to the org's PolicyStack (falls back to SpendCapPolicy when no
   * stack is deployed); pass `policyModule` to target a specific module.
   */
  async checkPolicy(input: {
    agent: `0x${string}`;
    target: `0x${string}`;
    value: bigint;
    data?: Hex;
    policyModule?: `0x${string}`;
  }): Promise<Verdict> {
    const module =
      input.policyModule ?? this.addresses.policyStack ?? this.addresses.spendCapPolicy;
    if (!isPresent(module)) {
      throw new Error(
        `No policy module configured for chain ${this.chainId}: set addresses.policyStack or pass policyModule`,
      );
    }

    const verdict = (await this.publicClient.readContract({
      address: module,
      abi: policyModuleAbi,
      functionName: "check",
      args: [input.agent, input.target, input.value, input.data ?? "0x"],
    })) as number;

    return VERDICT_MAP[verdict] ?? "DENY";
  }

  /**
   * Which module of the agent's stack denies this action, by view calls alone.
   *
   * The router's `UnexpectedVerdict` names no module, so the stack it consulted
   * (`policyOf(agent)`, else the default `policy()`) is walked in `check()`
   * order and each member asked on its own; the first DENY is the answer. Read
   * at the latest block: a rule that changed since the denied propose is
   * reported as it stands now, and null when nothing denies any more.
   */
  async explainDenial(input: {
    agent: `0x${string}`;
    target: `0x${string}`;
    value: bigint;
    data?: Hex;
  }): Promise<PolicyDenial | null> {
    const router = this.addresses.escalationRouter;
    const bound = (await this.publicClient.readContract({
      address: router,
      abi: escalationRouterAbi,
      functionName: "policyOf",
      args: [input.agent],
    })) as `0x${string}`;
    const policy =
      bound !== zeroAddress
        ? bound
        : ((await this.publicClient.readContract({
            address: router,
            abi: escalationRouterAbi,
            functionName: "policy",
          })) as `0x${string}`);
    if (policy === zeroAddress) return null;
    const denying = await this.findDenyingModule(policy, input, 0);
    if (!denying) return null;
    return describePolicyDenial(await this.readDenyingModule(denying, input.target));
  }

  /** The first module at or under `module` that answers DENY on its own; null when `module` does not. */
  private async findDenyingModule(
    module: `0x${string}`,
    input: { agent: `0x${string}`; target: `0x${string}`; value: bigint; data?: Hex },
    depth: number,
  ): Promise<`0x${string}` | null> {
    if ((await this.checkPolicy({ ...input, policyModule: module })) !== "DENY") return null;
    // The depth guard is the one `describePolicyModule` applies to nested stacks.
    const count =
      depth < 3 ? await this.tryRead<bigint>(module, policyStackAbi, "moduleCount") : undefined;
    for (let i = 0; i < Number(count ?? 0n); i++) {
      const member = (await this.publicClient.readContract({
        address: module,
        abi: policyStackAbi,
        functionName: "modules",
        args: [BigInt(i)],
      })) as `0x${string}`;
      const denying = await this.findDenyingModule(member, input, depth + 1);
      if (denying) return denying;
    }
    return module;
  }

  /**
   * A denying module's kind, by the getters `readModuleShape` probes, with
   * only what its denial is described by: no log scan, no per-node state.
   */
  private async readDenyingModule(
    address: `0x${string}`,
    target: `0x${string}`,
  ): Promise<DenyingModule> {
    const base = { address, target };
    if ((await this.tryRead<bigint>(address, policyStackAbi, "moduleCount")) !== undefined) {
      return { ...base, kind: "stack" };
    }
    if ((await this.tryRead<bigint>(address, spendCapPolicyAbi, "defaultCap")) !== undefined) {
      return { ...base, kind: "spend_cap" };
    }
    const start = await this.tryRead<number | bigint>(
      address,
      timeWindowPolicyAbi,
      "startSecondOfDay",
    );
    if (start !== undefined) {
      const [end, block] = await Promise.all([
        this.tryRead<number | bigint>(address, timeWindowPolicyAbi, "endSecondOfDay"),
        this.publicClient.getBlock(),
      ]);
      return {
        ...base,
        kind: "time_window",
        startSecondOfDay: Number(start),
        ...(end !== undefined ? { endSecondOfDay: Number(end) } : {}),
        nowSec: Number(block.timestamp),
      };
    }
    if (
      (await this.tryRead<number | bigint>(address, rateLimitPolicyAbi, "maxActions")) !== undefined
    ) {
      return { ...base, kind: "rate_limit" };
    }
    if (
      (await this.tryRead<boolean>(address, whitelistPolicyAbi, "allowed", [target])) !== undefined
    ) {
      return { ...base, kind: "whitelist" };
    }
    return { ...base, kind: "unknown" };
  }

  /**
   * Per-node policy-stack composition, read from the chain.
   *
   * For each node: resolve the module EscalationRouter will consult —
   * `policyOf(node)`, falling back to the router default `policy()` exactly as
   * the contract's `_policyFor` does, since it exposes no effective-policy
   * view — then expand it. A PolicyStack's members are enumerated via
   * `moduleCount()` / `modules(i)`; each module is classified by probing its
   * distinctive getters (IPolicyModule carries no kind discriminator) and
   * reported `unknown` rather than guessed when none answers. Spend-cap
   * entries carry the queried node's own `capOf` — the ceiling `check()` will
   * actually compare a call against.
   *
   * `asset` selects the stack whose router is read (omit for the primary
   * asset); `nodes` limits the read (omit to cover the whole org tree).
   */
  async getNodePolicies(
    opts: { nodes?: `0x${string}`[]; asset?: string } = {},
  ): Promise<NodePolicyStack[]> {
    const router = resolveAssetStack(this.addresses, opts.asset).escalationRouter;
    if (!isPresent(router)) return [];
    const nodes = opts.nodes ?? (await this.getOrgTree()).map((n) => n.account);
    if (nodes.length === 0) return [];

    const defaultPolicy = (await this.publicClient.readContract({
      address: router,
      abi: escalationRouterAbi,
      functionName: "policy",
    })) as `0x${string}`;

    // Static module facts (kind, params, stack membership) are per-address and
    // nodes share stacks, so classification is cached across the walk; only
    // the per-node capOf/hasAgentCap reads repeat.
    const shapes = new Map<string, ModuleShape>();

    const out: NodePolicyStack[] = [];
    for (const node of nodes) {
      const bound = (await this.publicClient.readContract({
        address: router,
        abi: escalationRouterAbi,
        functionName: "policyOf",
        args: [node],
      })) as `0x${string}`;
      const policyModule = bound !== zeroAddress ? bound : defaultPolicy;
      const source = bound !== zeroAddress ? ("node" as const) : ("default" as const);
      if (policyModule === zeroAddress) {
        out.push({ node, policyModule, source, modules: [] });
        continue;
      }
      const info = await this.describePolicyModule(policyModule, node, shapes, 0);
      out.push({
        node,
        policyModule,
        source,
        modules: info.kind === "stack" ? (info.modules ?? []) : [info],
      });
    }
    return out;
  }

  /**
   * The rate recorder EscalationRouter binds for this node — zero address
   * means the global fallback records for it.
   */
  async readNodeRateRecorder(node: `0x${string}`, asset?: string): Promise<`0x${string}`> {
    const router = resolveAssetStack(this.addresses, asset).escalationRouter;
    return (await this.publicClient.readContract({
      address: router,
      abi: escalationRouterAbi,
      functionName: "rateRecorderOf",
      args: [node],
    })) as `0x${string}`;
  }

  /** `valueRecorderOf(node)`: zero when the node falls back to the router's own recorder. */
  async readNodeValueRecorder(node: `0x${string}`, asset?: string): Promise<`0x${string}`> {
    const router = resolveAssetStack(this.addresses, asset).escalationRouter;
    return (await this.publicClient.readContract({
      address: router,
      abi: escalationRouterAbi,
      functionName: "valueRecorderOf",
      args: [node],
    })) as `0x${string}`;
  }

  /** A read that returns undefined when the contract has no such function. */
  private async tryRead<T>(
    address: `0x${string}`,
    abi: readonly unknown[],
    functionName: string,
    args?: readonly unknown[],
  ): Promise<T | undefined> {
    try {
      return (await this.publicClient.readContract({
        address,
        abi: abi as never,
        functionName: functionName as never,
        args: args as never,
      })) as T;
    } catch {
      return undefined;
    }
  }

  /**
   * Classify one module address by probing distinctive getters, most specific
   * first (`moduleCount` → nested stack, `defaultCap` → spend cap,
   * `startSecondOfDay` → time window, `maxActions` → rate limit, `allowed` →
   * whitelist). Static parameters ride along so a shared stack is read once.
   */
  private async readModuleShape(address: `0x${string}`): Promise<ModuleShape> {
    const count = await this.tryRead<bigint>(address, policyStackAbi, "moduleCount");
    if (count !== undefined) {
      const members = (await Promise.all(
        Array.from({ length: Number(count) }, (_, i) =>
          this.publicClient.readContract({
            address,
            abi: policyStackAbi,
            functionName: "modules",
            args: [BigInt(i)],
          }),
        ),
      )) as `0x${string}`[];
      return { kind: "stack", members };
    }
    const defaultCap = await this.tryRead<bigint>(address, spendCapPolicyAbi, "defaultCap");
    if (defaultCap !== undefined) {
      return { kind: "spend_cap", defaultCap: defaultCap.toString() };
    }
    const start = await this.tryRead<number | bigint>(
      address,
      timeWindowPolicyAbi,
      "startSecondOfDay",
    );
    if (start !== undefined) {
      const end = (await this.publicClient.readContract({
        address,
        abi: timeWindowPolicyAbi,
        functionName: "endSecondOfDay",
      })) as number | bigint;
      return {
        kind: "time_window",
        startSecondOfDay: Number(start),
        endSecondOfDay: Number(end),
      };
    }
    const maxActions = await this.tryRead<number | bigint>(
      address,
      rateLimitPolicyAbi,
      "maxActions",
    );
    if (maxActions !== undefined) {
      const windowSeconds = (await this.publicClient.readContract({
        address,
        abi: rateLimitPolicyAbi,
        functionName: "windowSeconds",
      })) as number | bigint;
      return {
        kind: "rate_limit",
        maxActions: Number(maxActions),
        windowSeconds: Number(windowSeconds),
      };
    }
    const maxValue = await this.tryRead<bigint>(address, cumulativeValuePolicyAbi, "maxValue");
    if (maxValue !== undefined) {
      const [maxValuePerTarget, windowSeconds] = (await Promise.all([
        this.publicClient.readContract({
          address,
          abi: cumulativeValuePolicyAbi,
          functionName: "maxValuePerTarget",
        }),
        this.publicClient.readContract({
          address,
          abi: cumulativeValuePolicyAbi,
          functionName: "windowSeconds",
        }),
      ])) as [bigint, bigint];
      return {
        kind: "cumulative_value",
        maxValue: maxValue.toString(),
        maxValuePerTarget: maxValuePerTarget.toString(),
        windowSeconds: Number(windowSeconds),
      };
    }
    const allowedZero = await this.tryRead<boolean>(address, whitelistPolicyAbi, "allowed", [
      zeroAddress,
    ]);
    if (allowedZero !== undefined) {
      return { kind: "whitelist", allowedTargets: await this.readWhitelistTargets(address) };
    }
    return { kind: "unknown" };
  }

  /**
   * Targets a WhitelistPolicy currently allows. The mapping is not enumerable,
   * so candidates come from `TargetAllowed` logs and each is re-read from
   * state (same rule as `readGovernanceSeats`) — a target revoked after its
   * last log entry is never reported as live.
   */
  private async readWhitelistTargets(address: `0x${string}`): Promise<`0x${string}`[]> {
    const logs = await this.publicClient.getLogs({
      address,
      event: {
        type: "event",
        name: "TargetAllowed",
        inputs: [
          { name: "target", type: "address", indexed: true },
          { name: "allowed", type: "bool", indexed: false },
        ],
      },
      fromBlock: 0n,
      toBlock: "latest",
    });
    const candidates: `0x${string}`[] = [];
    const seen = new Set<string>();
    for (const log of logs) {
      const target = (log as { args?: { target?: `0x${string}` } }).args?.target;
      if (target && !seen.has(target.toLowerCase())) {
        seen.add(target.toLowerCase());
        candidates.push(target);
      }
    }
    if (candidates.length === 0) return [];
    const live = (await Promise.all(
      candidates.map((target) =>
        this.publicClient.readContract({
          address,
          abi: whitelistPolicyAbi,
          functionName: "allowed",
          args: [target],
        }),
      ),
    )) as boolean[];
    return candidates.filter((_, i) => live[i]);
  }

  /**
   * Expand one module into its reported form for `node`. Nested stacks recurse
   * (a PolicyStack is itself an IPolicyModule) with a depth guard so a
   * pathological self-referencing deployment cannot loop; past the guard a
   * stack is reported unexpanded.
   */
  private async describePolicyModule(
    address: `0x${string}`,
    node: `0x${string}`,
    cache: Map<string, ModuleShape>,
    depth: number,
  ): Promise<PolicyModuleInfo> {
    const key = address.toLowerCase();
    let shape = cache.get(key);
    if (!shape) {
      shape = await this.readModuleShape(address);
      cache.set(key, shape);
    }
    switch (shape.kind) {
      case "stack": {
        const modules =
          depth < 3
            ? await Promise.all(
                shape.members.map((m) => this.describePolicyModule(m, node, cache, depth + 1)),
              )
            : [];
        return { address, kind: "stack", modules };
      }
      case "spend_cap": {
        const [cap, capIsExplicit] = await Promise.all([
          this.publicClient.readContract({
            address,
            abi: spendCapPolicyAbi,
            functionName: "capOf",
            args: [node],
          }) as Promise<bigint>,
          this.publicClient.readContract({
            address,
            abi: spendCapPolicyAbi,
            functionName: "hasAgentCap",
            args: [node],
          }) as Promise<boolean>,
        ]);
        return {
          address,
          kind: "spend_cap",
          defaultCap: shape.defaultCap,
          cap: cap.toString(),
          capIsExplicit,
        };
      }
      case "whitelist":
        return { address, kind: "whitelist", allowedTargets: shape.allowedTargets };
      case "rate_limit": {
        // The limits are the module's; the usage against them is the node's, so
        // this read repeats per node the way `capOf` does.
        const [windowStart, count] = (await this.publicClient.readContract({
          address,
          abi: rateLimitPolicyAbi,
          functionName: "windows",
          args: [node],
        })) as readonly [bigint, number];
        return {
          address,
          kind: "rate_limit",
          maxActions: shape.maxActions,
          windowSeconds: shape.windowSeconds,
          windowStartSec: Number(windowStart),
          actionsUsed: Number(count),
        };
      }
      case "cumulative_value": {
        // The budget is the module's; what the node settled against it is its own.
        const [[windowStart], spent] = (await Promise.all([
          this.publicClient.readContract({
            address,
            abi: cumulativeValuePolicyAbi,
            functionName: "agentWindows",
            args: [node],
          }),
          this.publicClient.readContract({
            address,
            abi: cumulativeValuePolicyAbi,
            functionName: "spentOf",
            args: [node],
          }),
        ])) as [readonly [bigint, bigint], bigint];
        return {
          address,
          kind: "cumulative_value",
          maxValue: shape.maxValue,
          maxValuePerTarget: shape.maxValuePerTarget,
          windowSeconds: shape.windowSeconds,
          windowStartSec: Number(windowStart),
          valueSpent: spent.toString(),
        };
      }
      case "time_window":
        return {
          address,
          kind: "time_window",
          startSecondOfDay: shape.startSecondOfDay,
          endSecondOfDay: shape.endSecondOfDay,
        };
      default:
        return { address, kind: "unknown" };
    }
  }

  /**
   * Propose via EscalationRouter.
   * When SessionRegistry is wired, `account` must be a valid session key for `agent`
   * (or the agent address itself). Root wallet alone is not enough.
   */
  async proposeIntent(input: {
    agent: `0x${string}`;
    target: `0x${string}`;
    value: bigint;
    data?: Hex;
    /** Session-key (or agent) account that signs `propose`. Defaults to root wallet. */
    account?: Account;
  }): Promise<{ intentId: string; verdict: Verdict; txHash: `0x${string}` }> {
    const wallet = input.account
      ? createWalletClient({
          account: input.account,
          transport: this.transport,
          chain: this.chain,
        })
      : this.requireWallet();
    const signer = wallet.account;
    if (!signer) {
      throw new Error("proposeIntent requires a signer account");
    }
    const { request, result } = await this.publicClient
      .simulateContract({
        address: this.addresses.escalationRouter,
        abi: escalationRouterAbi,
        functionName: "propose",
        args: [input.agent, input.target, input.value, input.data ?? "0x"],
        account: signer,
      })
      .catch(async (err: unknown) => {
        const revert =
          err instanceof BaseError
            ? err.walk((e) => e instanceof ContractFunctionRevertedError)
            : null;
        if (
          revert instanceof ContractFunctionRevertedError &&
          revert.data?.errorName === POLICY_DENIED_ERROR
        ) {
          // The dry run is where a DENY shows, so nothing was sent. The reads
          // that name the module are best effort: the denial stands either way.
          const denial = await this.explainDenial(input).catch(() => null);
          throw new PolicyDeniedError(denial, { cause: err });
        }
        throw err;
      });
    const hash = await wallet.writeContract(request);
    await this.confirmWrite(hash, "propose");
    const [intentIdRaw, verdictRaw] = result as [bigint, number];
    return {
      intentId: intentIdRaw.toString(),
      verdict: VERDICT_MAP[Number(verdictRaw)] ?? "ESCALATE",
      txHash: hash,
    };
  }

  /**
   * Who a dry-run of this approval must come from.
   *
   * `resolve` reverts for any sender that is not the seat the router accepts
   * (`resolverSeat`), so simulating as the resolver key reports "reverted"
   * for every intent that has climbed past that seat — a warning about the
   * caller's own authority, dressed as a warning about the spend, shown at
   * exactly the moment somebody is deciding whether to allow it. Falls back to
   * the resolver key when the intent cannot be read.
   */
  private async simulationSender(intentId: string): Promise<`0x${string}` | null> {
    const fallback = this.resolverWalletClient?.account?.address ?? null;
    try {
      const intent = await this.readIntent(BigInt(intentId));
      return (await this.resolverSeat(intent.awaitingApprover)) ?? fallback;
    } catch {
      return fallback;
    }
  }

  /**
   * The seat whose `resolve` the router accepts for an intent awaiting
   * `awaiting`: that approver while it is an active node, and the org root in
   * its place once it has been deactivated or removed.
   */
  private async resolverSeat(awaiting: `0x${string}` | null): Promise<`0x${string}` | null> {
    if (!awaiting) return null;
    if (await this.isActiveNode(awaiting)) return awaiting;
    return (await this.publicClient.readContract({
      address: this.addresses.orgRegistry,
      abi: orgRegistryAbi,
      functionName: "root",
    })) as `0x${string}`;
  }

  /** In the tree and active. `getNode` reverts for a removed node; that is an answer. */
  private async isActiveNode(account: `0x${string}`): Promise<boolean> {
    try {
      const node = (await this.publicClient.readContract({
        address: this.addresses.orgRegistry,
        abi: orgRegistryAbi,
        functionName: "getNode",
        args: [account],
      })) as { active: boolean };
      return node.active;
    } catch (err) {
      const revert =
        err instanceof BaseError
          ? err.walk((e) => e instanceof ContractFunctionRevertedError)
          : null;
      if (revert instanceof ContractFunctionRevertedError) return false;
      throw err;
    }
  }

  /**
   * Dry-run an approval (viem eth_call through router.resolve → finalize →
   * the agent's actual target call) without signing. PRD F1.16.
   */
  async simulateResolveApproval(intentId: string): Promise<{ ok: boolean; reason?: string }> {
    const sender = await this.simulationSender(intentId);
    if (!sender) {
      throw new Error(
        "Onchain resolve requires an account (createOnchainClient({ account }) or resolverAccount)",
      );
    }
    try {
      await this.publicClient.simulateContract({
        address: this.addresses.escalationRouter,
        abi: escalationRouterAbi,
        functionName: "resolve",
        args: [BigInt(intentId), true],
        account: sender,
      });
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // First line of the viem error carries the decoded revert reason.
      return { ok: false, reason: message.split("\n")[0] };
    }
  }

  /**
   * Measure what approving this intent would actually move (PRD F1.16).
   *
   * One simulated block (eth_simulateV1): the resolve call first, then
   * balanceOf reads against the block's post-state — so the reads see exactly
   * the world the approval would leave behind, including anything the
   * target's own code moves on the side. Probed parties are the ones the
   * intent names (treasury, agent, target, router) across every org asset
   * token; pre-state balances come from plain eth_call.
   *
   * Null when the node does not support eth_simulateV1 or the resolve itself
   * reverts — "not measured" must stay distinct from "no movement".
   */
  async simulateApprovalStateDiffs(intentId: string): Promise<Array<{
    account: `0x${string}`;
    label: "treasury" | "agent" | "target" | "router";
    asset: string;
    delta: string;
    decimals: number;
  }> | null> {
    let intent: Intent;
    try {
      intent = await this.readIntent(BigInt(intentId));
    } catch {
      return null;
    }
    // The seat the chain accepts, not whichever key this client holds:
    // simulated from anyone else the resolve reverts and nothing is measured.
    let seat: `0x${string}` | null;
    try {
      seat = await this.resolverSeat(intent.awaitingApprover);
    } catch {
      return null;
    }
    const sender = seat ?? this.resolverWalletClient?.account?.address ?? null;
    if (!sender) return null;

    const stacks = listAssetStacks(this.addresses).filter((s) => isPresent(s.token));
    if (stacks.length === 0) return null;

    const parties: Array<{
      account: `0x${string}`;
      label: "treasury" | "agent" | "target" | "router";
    }> = [];
    const seen = new Set<string>();
    const addParty = (
      account: `0x${string}` | undefined,
      label: "treasury" | "agent" | "target" | "router",
    ) => {
      if (!isPresent(account)) return;
      if (seen.has(account.toLowerCase())) return;
      seen.add(account.toLowerCase());
      parties.push({ account, label });
    };
    for (const s of stacks) addParty(s.treasury, "treasury");
    addParty(intent.agent, "agent");
    addParty(intent.target, "target");
    // The router should never end up holding funds; probing it is how we
    // notice if it ever does.
    addParty(this.addresses.escalationRouter, "router");

    const probes: Array<{ token: (typeof stacks)[number]; party: (typeof parties)[number] }> = [];
    for (const token of stacks) for (const party of parties) probes.push({ token, party });

    const balanceCall = (token: `0x${string}`, holder: `0x${string}`) => ({
      to: token,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [holder] }),
    });

    try {
      const pre = (await Promise.all(
        probes.map((p) =>
          this.publicClient.readContract({
            address: p.token.token,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [p.party.account],
          }),
        ),
      )) as bigint[];

      const simCalls: Array<{ from?: `0x${string}`; to: `0x${string}`; data: `0x${string}` }> = [
        {
          from: sender,
          to: this.addresses.escalationRouter,
          data: encodeFunctionData({
            abi: escalationRouterAbi,
            functionName: "resolve",
            args: [BigInt(intentId), true],
          }),
        },
        ...probes.map((p) => balanceCall(p.token.token, p.party.account)),
      ];
      const [block] = await this.publicClient.simulateBlocks({
        blocks: [{ calls: simCalls }],
      });

      const calls = block?.calls ?? [];
      if (calls[0]?.status !== "success") return null;

      const out: Array<{
        account: `0x${string}`;
        label: "treasury" | "agent" | "target" | "router";
        asset: string;
        delta: string;
        decimals: number;
      }> = [];
      probes.forEach((p, i) => {
        const post = calls[i + 1];
        if (post?.status !== "success" || !post.data || post.data === "0x") return;
        const after = BigInt(post.data);
        const delta = after - pre[i]!;
        if (delta === 0n) return;
        out.push({
          account: p.party.account,
          label: p.party.label,
          asset: p.token.symbol,
          delta: delta.toString(),
          decimals: p.token.decimals,
        });
      });
      return out;
    } catch {
      // No eth_simulateV1 on this node (or the block build failed): the
      // heuristic simulation stands alone, honestly unmeasured.
      return null;
    }
  }

  /**
   * The approval's internal call tree (PRD F1.16): debug_traceCall with the
   * callTracer over resolve(id, true), flattened depth-first. Bounded (depth
   * 6, 64 frames) because an approver reads this, not a debugger. Null when
   * the node has no tracer or the trace fails — "not traced" stays distinct
   * from "no calls".
   */
  async traceApprovalCalls(intentId: string): Promise<Array<{
    depth: number;
    type: string;
    from: `0x${string}`;
    to: `0x${string}`;
    value: string;
    gasUsed?: string;
    error?: string;
  }> | null> {
    const sender = await this.simulationSender(intentId);
    if (!sender) return null;
    type Frame = {
      type?: string;
      from?: `0x${string}`;
      to?: `0x${string}`;
      value?: string;
      gasUsed?: string;
      error?: string;
      calls?: Frame[];
    };
    try {
      const root = (await this.publicClient.request({
        // debug_traceCall is a node extension, not standard eth_ namespace.
        method: "debug_traceCall" as never,
        params: [
          {
            from: sender,
            to: this.addresses.escalationRouter,
            data: encodeFunctionData({
              abi: escalationRouterAbi,
              functionName: "resolve",
              args: [BigInt(intentId), true],
            }),
          },
          "latest",
          { tracer: "callTracer" },
        ] as never,
      })) as Frame;
      const out: Array<{
        depth: number;
        type: string;
        from: `0x${string}`;
        to: `0x${string}`;
        value: string;
        gasUsed?: string;
        error?: string;
      }> = [];
      const walk = (frame: Frame, depth: number) => {
        if (out.length >= 64 || depth > 6) return;
        if (!frame.to || !frame.from) return;
        out.push({
          depth,
          type: frame.type ?? "CALL",
          from: frame.from,
          to: frame.to,
          value: frame.value ? BigInt(frame.value).toString() : "0",
          ...(frame.gasUsed ? { gasUsed: BigInt(frame.gasUsed).toString() } : {}),
          ...(frame.error ? { error: frame.error } : {}),
        });
        for (const child of frame.calls ?? []) walk(child, depth + 1);
      };
      walk(root, 0);
      return out.length > 0 ? out : null;
    } catch {
      return null;
    }
  }

  /**
   * Settle a pending intent as the seat the chain accepts.
   *
   * `EscalationRouter.resolve` reverts for any sender but the intent's
   * `awaitingApprover` while that node is active, and for any sender but the
   * org root once it is not, so the signer is chosen rather than assumed: this
   * client may hold a manager key, a root key, or both, and always signing with
   * the resolver key made every approval a manager's — reverting where the
   * waiter was the root, and silently passing as the root wherever the two
   * happened to be the same key.
   *
   * When no held key is that seat, this refuses by name instead of broadcasting
   * a transaction the chain will reject: an approver whose root is a passkey or
   * a Safe signs elsewhere, and "we hold no key for this approver" is the
   * answer they need, not a revert trace.
   */
  async resolveIntent(
    intentId: string,
    approved: boolean,
    approver?: `0x${string}`,
  ): Promise<OnchainResolveResult> {
    const id = BigInt(intentId);
    const waiting =
      approver ?? (await this.resolverSeat((await this.readIntent(id)).awaitingApprover));
    const wallet = waiting ? this.walletFor(waiting) : this.requireResolverWallet();
    const hash = await wallet.writeContract({
      address: this.addresses.escalationRouter,
      abi: escalationRouterAbi,
      functionName: "resolve",
      args: [id, approved],
      account: wallet.account!,
      chain: wallet.chain,
    });
    await this.confirmWrite(hash, "resolve");
    const intent = await this.readIntent(id);
    return {
      intent,
      escalated: !intent.resolved && intent.awaitingApprover !== null,
      txHash: hash,
    };
  }

  async getSessions(agent?: `0x${string}`): Promise<SessionKey[]> {
    const addr = this.addresses.sessionRegistry;
    if (!addr) return [];

    const agents: `0x${string}`[] = agent
      ? [agent]
      : ((await this.getOrgTree()).map((n) => n.account) as `0x${string}`[]);

    const out: SessionKey[] = [];
    // The registry judges expiry against block time, so this does too: the
    // local clock can disagree with the chain's (a test chain that has been
    // warped, a machine that has drifted). Read once, on the first session.
    let nowSec: number | undefined;

    for (const a of agents) {
      const ids = (await this.publicClient.readContract({
        address: addr,
        abi: sessionRegistryAbi,
        functionName: "sessionsOf",
        args: [a],
      })) as readonly bigint[];

      for (const id of ids) {
        const row = (await this.publicClient.readContract({
          address: addr,
          abi: sessionRegistryAbi,
          functionName: "sessions",
          args: [id],
        })) as readonly [
          `0x${string}`,
          `0x${string}`,
          number | bigint,
          bigint,
          bigint,
          `0x${string}`,
          boolean,
          boolean,
          number,
          number,
        ];
        const [
          ,
          key,
          expiresAtRaw,
          scopeMask,
          maxValue,
          allowedTarget,
          revoked,
          exists,
          windowStart,
          windowEnd,
        ] = row;
        if (!exists) continue;
        const expiresAtSec = Number(expiresAtRaw);
        nowSec ??= Number((await this.publicClient.getBlock()).timestamp);
        // Rate lives in its own mapping, not the Session struct — one more read.
        const rl = (await this.publicClient.readContract({
          address: addr,
          abi: sessionRegistryAbi,
          functionName: "rateLimits",
          args: [id],
        })) as readonly [number, number, bigint, number];
        const maxProposals = rl[0];
        const budget = (await this.publicClient.readContract({
          address: addr,
          abi: sessionRegistryAbi,
          functionName: "valueBudgets",
          args: [id],
        })) as readonly [bigint, bigint];
        // `allowedTarget` in the struct is only the first pinned target, so a
        // multi-target key read through it alone looks narrower than it is —
        // and a rotation built from that reading would make it so.
        const pinned = (await this.publicClient.readContract({
          address: addr,
          abi: sessionRegistryAbi,
          functionName: "allowedTargetsOf",
          args: [id],
        })) as readonly `0x${string}`[];
        out.push({
          agent: a,
          keyId: id.toString(),
          keyAddress: key,
          expiresAt: expiresAtSec * 1000,
          scopes: sessionScopesFromMask(scopeMask),
          maxValue: maxValue.toString(),
          allowedTarget,
          ...(pinned.length > 0 ? { allowedTargets: [...pinned] } : {}),
          // A zero end means no window; otherwise report the daily [start, end).
          window: windowEnd === 0 ? undefined : { start: windowStart, end: windowEnd },
          // A zero cap means no rate limit; otherwise report maxProposals / ratePeriod.
          rate: maxProposals === 0 ? undefined : { maxProposals, ratePeriod: rl[1] },
          // A zero ceiling means none; otherwise report it and what the key used.
          ...(budget[0] === 0n
            ? {}
            : { maxTotalValue: budget[0].toString(), spentValue: budget[1].toString() }),
          revoked: revoked || expiresAtSec <= nowSec,
        });
      }
    }
    return out.sort((x, y) => y.expiresAt - x.expiresAt);
  }

  /**
   * `SessionRegistry.keyLimits` for one key, with the window and rate of the
   * session behind it. Those two live outside `keyLimits`, and a caller keying
   * a cache on a key's bounds needs all of them: a windowed or rate-limited key
   * read without them looks looser than the chain will treat it.
   */
  async readKeyLimits(agent: `0x${string}`, key: `0x${string}`): Promise<SessionKeyLimits> {
    const registry = this.requireSessionRegistry();
    const [valid, maxValue, allowedTarget] = (await this.publicClient.readContract({
      address: registry,
      abi: sessionRegistryAbi,
      functionName: "keyLimits",
      args: [agent, key],
    })) as readonly [boolean, bigint, `0x${string}`, bigint];
    if (!valid) return { valid, maxValue, allowedTarget };
    const id = (await this.publicClient.readContract({
      address: registry,
      abi: sessionRegistryAbi,
      functionName: "activeKeySession",
      args: [agent, key],
    })) as bigint;
    const session = (await this.publicClient.readContract({
      address: registry,
      abi: sessionRegistryAbi,
      functionName: "sessions",
      args: [id],
    })) as readonly unknown[];
    const rl = (await this.publicClient.readContract({
      address: registry,
      abi: sessionRegistryAbi,
      functionName: "rateLimits",
      args: [id],
    })) as readonly unknown[];
    const budget = (await this.publicClient.readContract({
      address: registry,
      abi: sessionRegistryAbi,
      functionName: "valueBudgets",
      args: [id],
    })) as readonly [bigint, bigint];
    const windowStart = Number(session[8]);
    const windowEnd = Number(session[9]);
    const maxProposals = Number(rl[0]);
    const ratePeriod = Number(rl[1]);
    return {
      valid,
      maxValue,
      allowedTarget,
      window: windowEnd === 0 ? undefined : { start: windowStart, end: windowEnd },
      rate: maxProposals === 0 ? undefined : { maxProposals, ratePeriod },
      ...(budget[0] === 0n
        ? {}
        : { valueBudget: { maxTotalValue: budget[0], spentValue: budget[1] } }),
    };
  }

  // ——— Marketplace settlement ———
  //
  // Deliberately separate from the intent/allowance path: a purchase is a buyer
  // paying a seller, not an org spending its own budget, so it never touches
  // Treasury allowances or the escalation router.

  private requireMarketplace(): `0x${string}` {
    const addr = this.addresses.marketplacePayments;
    if (!isPresent(addr)) {
      throw new Error("marketplacePayments address missing — redeploy with DeployMockOrg");
    }
    return addr;
  }

  /** Catalog ids are strings off-chain; onchain they are their keccak hash. */
  static catalogHash(catalogId: string): `0x${string}` {
    return keccak256(toBytes(catalogId));
  }

  /**
   * The onchain id of `seller`'s listing of `catalogId`:
   * `keccak256(abi.encode(seller, catalogHash))`, as `MarketplacePayments.listingIdFor`.
   * The seller is part of the id, so two sellers of one catalog id never collide.
   */
  static listingId(seller: `0x${string}`, catalogId: string): `0x${string}` {
    return keccak256(
      encodeAbiParameters(
        [{ type: "address" }, { type: "bytes32" }],
        [seller, OnchainLacrewClient.catalogHash(catalogId)],
      ),
    );
  }

  /** Price and split for a listing, at the fee currently in force. */
  async quoteListing(
    seller: `0x${string}`,
    catalogId: string,
  ): Promise<{ gross: bigint; fee: bigint; net: bigint; feeBps: number }> {
    const address = this.requireMarketplace();
    const [quote, feeBps] = await Promise.all([
      this.publicClient.readContract({
        address,
        abi: marketplacePaymentsAbi,
        functionName: "quote",
        args: [OnchainLacrewClient.listingId(seller, catalogId)],
      }) as Promise<readonly [bigint, bigint, bigint]>,
      this.publicClient.readContract({
        address,
        abi: marketplacePaymentsAbi,
        functionName: "feeBps",
      }) as Promise<number>,
    ]);
    return { gross: quote[0], fee: quote[1], net: quote[2], feeBps: Number(feeBps) };
  }

  async getListing(
    seller: `0x${string}`,
    catalogId: string,
  ): Promise<{ seller: `0x${string}`; price: bigint; active: boolean } | undefined> {
    const result = (await this.publicClient.readContract({
      address: this.requireMarketplace(),
      abi: marketplacePaymentsAbi,
      functionName: "listings",
      args: [OnchainLacrewClient.listingId(seller, catalogId)],
    })) as readonly [`0x${string}`, bigint, boolean];
    const [owner, price, active] = result;
    if (owner === zeroAddress) return undefined;
    return { seller: owner, price, active };
  }

  /** True once `buyer` holds a receipt for `catalogId`. */
  async hasPurchased(
    seller: `0x${string}`,
    catalogId: string,
    buyer: `0x${string}`,
  ): Promise<boolean> {
    return (await this.publicClient.readContract({
      address: this.requireMarketplace(),
      abi: marketplacePaymentsAbi,
      functionName: "hasPurchased",
      args: [OnchainLacrewClient.listingId(seller, catalogId), buyer],
    })) as boolean;
  }

  /** List (or reprice) the calling wallet's listing of `catalogId`. The id is derived from the wallet address, so no other wallet can take it. */
  async registerListing(input: {
    catalogId: string;
    price: bigint;
  }): Promise<{ txHash: `0x${string}`; listingId: `0x${string}` }> {
    const wallet = this.requireWallet();
    const listingId = OnchainLacrewClient.listingId(wallet.account!.address, input.catalogId);
    const hash = await wallet.writeContract({
      address: this.requireMarketplace(),
      abi: marketplacePaymentsAbi,
      functionName: "registerListing",
      args: [OnchainLacrewClient.catalogHash(input.catalogId), input.price],
      account: wallet.account!,
      chain: wallet.chain,
    });
    await this.confirmWrite(hash, "registerListing");
    return { txHash: hash, listingId };
  }

  /**
   * Buy a listing, approving the exact gross first when the current ERC20
   * allowance is short.
   *
   * `maxPrice` defaults to the quoted gross, so a seller repricing between the
   * quote and the send makes the purchase revert rather than overcharge.
   */
  async purchaseListing(input: {
    seller: `0x${string}`;
    catalogId: string;
    maxPrice?: bigint;
  }): Promise<{ txHash: `0x${string}`; gross: bigint; fee: bigint; net: bigint }> {
    const wallet = this.requireWallet();
    const market = this.requireMarketplace();
    const buyer = wallet.account!.address;
    const { gross, fee, net } = await this.quoteListing(input.seller, input.catalogId);
    const maxPrice = input.maxPrice ?? gross;
    // Refuse before touching the token: at the current price the purchase is
    // certain to revert, and the approve that precedes it would still land —
    // leaving a live ERC-20 allowance to the market with nothing bought.
    if (gross > maxPrice) {
      throw new Error(
        `listing "${input.catalogId}" quotes ${gross} which exceeds maxPrice ${maxPrice} — re-quote before buying`,
      );
    }

    const token = (await this.publicClient.readContract({
      address: market,
      abi: marketplacePaymentsAbi,
      functionName: "token",
    })) as `0x${string}`;

    if (gross > 0n) {
      const allowance = (await this.publicClient.readContract({
        address: token,
        abi: mockUsdcAbi,
        functionName: "allowance",
        args: [buyer, market],
      })) as bigint;
      if (allowance < gross) {
        const approveHash = await wallet.writeContract({
          address: token,
          abi: mockUsdcAbi,
          functionName: "approve",
          args: [market, gross],
          account: wallet.account!,
          chain: wallet.chain,
        });
        await this.confirmWrite(approveHash, "approve");
      }
    }

    const hash = await wallet.writeContract({
      address: market,
      abi: marketplacePaymentsAbi,
      functionName: "purchase",
      args: [OnchainLacrewClient.listingId(input.seller, input.catalogId), maxPrice],
      account: wallet.account!,
      chain: wallet.chain,
    });
    await this.confirmWrite(hash, "purchase");
    return { txHash: hash, gross, fee, net };
  }

  /**
   * Buy a listing with org funds instead of a personal wallet.
   *
   * The purchase is an ordinary policy-checked spend: it goes through
   * EscalationRouter, so the agent's spend cap, whitelist, rate limit, and time
   * window all apply, an over-cap purchase ESCALATEs to a human, and the whole
   * thing lands in the audit trail like any other intent. The marketplace
   * contract must be whitelisted and set as the settlement router (DeployMockOrg
   * does both).
   *
   * The intent pays the quoted gross, and settlement requires that payment to
   * equal the listing price when the purchase executes. A seller repricing
   * before an escalated purchase is approved makes it fail rather than settle.
   *
   * Returns the router's verdict — `escalate` means a human still has to approve
   * before the seller is paid, so callers must not report a purchase as complete
   * on anything but `allow`.
   */
  async proposeMarketplacePurchase(input: {
    agent: `0x${string}`;
    /** The listing's seller: a catalog id alone names no listing. */
    seller: `0x${string}`;
    catalogId: string;
    /** Who receives the entitlement. Defaults to the paying agent. */
    buyer?: `0x${string}`;
    maxPrice?: bigint;
    account?: Account;
  }): Promise<{
    intentId: string;
    verdict: Verdict;
    txHash: `0x${string}`;
    gross: bigint;
    fee: bigint;
    net: bigint;
  }> {
    const market = this.requireMarketplace();
    const { gross, fee, net } = await this.quoteListing(input.seller, input.catalogId);
    const buyer = input.buyer ?? input.agent;
    const data = encodeFunctionData({
      abi: marketplacePaymentsAbi,
      functionName: "purchaseFor",
      args: [
        OnchainLacrewClient.listingId(input.seller, input.catalogId),
        buyer,
        input.maxPrice ?? gross,
      ],
    });
    const result = await this.proposeIntent({
      agent: input.agent,
      target: market,
      value: gross,
      data,
      account: input.account,
    });
    return { ...result, gross, fee, net };
  }

  /** Balance accrued to `payee` and awaiting withdrawal. */
  async marketplaceEarnings(payee: `0x${string}`): Promise<bigint> {
    return (await this.publicClient.readContract({
      address: this.requireMarketplace(),
      abi: marketplacePaymentsAbi,
      functionName: "owed",
      args: [payee],
    })) as bigint;
  }

  /** Withdraw everything accrued to the calling wallet. */
  async withdrawMarketplaceEarnings(): Promise<{ txHash: `0x${string}` }> {
    const wallet = this.requireWallet();
    const hash = await wallet.writeContract({
      address: this.requireMarketplace(),
      abi: marketplacePaymentsAbi,
      functionName: "withdraw",
      account: wallet.account!,
      chain: wallet.chain,
    });
    await this.confirmWrite(hash, "withdraw");
    return { txHash: hash };
  }

  /** The token the primary Treasury actually holds and spends (`Treasury.token()`). */
  async readSpendToken(): Promise<`0x${string}`> {
    return (await this.publicClient.readContract({
      address: this.addresses.treasury,
      abi: treasuryAbi,
      functionName: "token",
    })) as `0x${string}`;
  }

  /**
   * Read a MockUSDC's faucet parameters and whether this client's write
   * account may `mint`. Throws when `token` does not answer as a MockUSDC.
   */
  async readMockTokenFaucet(token: `0x${string}`): Promise<MockTokenFaucet> {
    const read = <T>(functionName: string, args: readonly unknown[] = []) =>
      this.publicClient.readContract({
        address: token,
        abi: mockUsdcAbi,
        functionName,
        args,
      } as never) as Promise<T>;
    const signer = this.walletClient?.account?.address ?? null;
    const [symbol, decimals, faucetAmount, cooldown, owner, minter] = await Promise.all([
      read<string>("symbol"),
      read<number>("decimals"),
      read<bigint>("FAUCET_AMOUNT"),
      read<bigint>("FAUCET_COOLDOWN"),
      read<`0x${string}`>("owner"),
      signer ? read<boolean>("minters", [signer]) : Promise.resolve(false),
    ]);
    return {
      token,
      symbol,
      decimals: Number(decimals),
      faucetAmount,
      cooldownSeconds: Number(cooldown),
      signer,
      canMint: signer !== null && (minter || owner.toLowerCase() === signer.toLowerCase()),
    };
  }

  /** `MockUSDC.mint(to, amount)` — reverts unless the write account is owner or a minter. */
  async mintMockToken(
    token: `0x${string}`,
    to: `0x${string}`,
    amount: bigint,
  ): Promise<{ txHash: `0x${string}` }> {
    const wallet = this.requireWallet();
    const hash = await wallet.writeContract({
      address: token,
      abi: mockUsdcAbi,
      functionName: "mint",
      args: [to, amount],
      account: wallet.account!,
      chain: wallet.chain,
    });
    await this.confirmWrite(hash, "mock token mint");
    return { txHash: hash };
  }

  /**
   * Seconds until MockUSDC's `faucet()` reopens for `caller`, with the chain
   * timestamp it reopens at; both 0 when a drip is available now. Measured
   * against the latest block, the clock the contract itself compares with.
   */
  async readFaucetWait(
    token: `0x${string}`,
    caller: `0x${string}`,
  ): Promise<{ availableAt: number; retryAfterSeconds: number }> {
    const [last, cooldown, block] = await Promise.all([
      this.publicClient.readContract({
        address: token,
        abi: mockUsdcAbi,
        functionName: "lastFaucetAt",
        args: [caller],
      }) as Promise<bigint>,
      this.publicClient.readContract({
        address: token,
        abi: mockUsdcAbi,
        functionName: "FAUCET_COOLDOWN",
      }) as Promise<bigint>,
      this.publicClient.getBlock(),
    ]);
    if (last === 0n) return { availableAt: 0, retryAfterSeconds: 0 };
    const availableAt = last + cooldown;
    if (block.timestamp >= availableAt) return { availableAt: 0, retryAfterSeconds: 0 };
    return {
      availableAt: Number(availableAt),
      retryAfterSeconds: Number(availableAt - block.timestamp),
    };
  }

  /**
   * Drip MockUSDC through the self-serve `faucet()` and forward it to `to`.
   *
   * `faucet()` credits only its caller, so this is two transactions: the write
   * account drips `FAUCET_AMOUNT` to itself, then transfers that amount on
   * (skipped when `to` is the write account). The cooldown is the write
   * account's own, and is raised as `FaucetCooldownError` — from a read before
   * anything is sent, and from the contract's `FaucetCooldown` revert when a
   * concurrent drip wins the race.
   */
  async dripMockToken(
    token: `0x${string}`,
    to: `0x${string}`,
  ): Promise<{ txHash: `0x${string}`; faucetTxHash: `0x${string}`; amount: bigint }> {
    const wallet = this.requireWallet();
    const signer = wallet.account!.address;
    const wait = await this.readFaucetWait(token, signer);
    if (wait.retryAfterSeconds > 0) {
      throw new FaucetCooldownError(wait.availableAt, wait.retryAfterSeconds);
    }
    const amount = (await this.publicClient.readContract({
      address: token,
      abi: mockUsdcAbi,
      functionName: "FAUCET_AMOUNT",
    })) as bigint;

    let faucetTxHash: `0x${string}`;
    try {
      faucetTxHash = await wallet.writeContract({
        address: token,
        abi: mockUsdcAbi,
        functionName: "faucet",
        account: wallet.account!,
        chain: wallet.chain,
      });
    } catch (err) {
      const revert =
        err instanceof BaseError
          ? err.walk((e) => e instanceof ContractFunctionRevertedError)
          : null;
      if (
        revert instanceof ContractFunctionRevertedError &&
        revert.data?.errorName === "FaucetCooldown"
      ) {
        const availableAt = Number((revert.data.args as readonly [string, bigint])[1]);
        const now = Number((await this.publicClient.getBlock()).timestamp);
        throw new FaucetCooldownError(availableAt, Math.max(availableAt - now, 0));
      }
      throw err;
    }
    await this.confirmWrite(faucetTxHash, "mock token faucet");
    if (to.toLowerCase() === signer.toLowerCase()) {
      return { txHash: faucetTxHash, faucetTxHash, amount };
    }

    const hash = await wallet.writeContract({
      address: token,
      abi: mockUsdcAbi,
      functionName: "transfer",
      args: [to, amount],
      account: wallet.account!,
      chain: wallet.chain,
    });
    await this.confirmWrite(hash, "mock token transfer");
    return { txHash: hash, faucetTxHash, amount };
  }

  /** Send ETH from the root wallet (Phase 0 gas sponsorship for session keys). */
  async fundEth(to: `0x${string}`, value: bigint): Promise<{ txHash: `0x${string}` }> {
    const wallet = this.requireWallet();
    const hash = await wallet.sendTransaction({
      to,
      value,
      account: wallet.account!,
      chain: wallet.chain,
    });
    await this.confirmWrite(hash, "fundEth");
    return { txHash: hash };
  }

  /** Broadcast a prebuilt transaction from the root wallet (Phase 0 sponsorship). */
  async sendBuiltTx(tx: {
    to: `0x${string}`;
    data: `0x${string}`;
    value: bigint;
  }): Promise<{ txHash: `0x${string}` }> {
    const wallet = this.requireWallet();
    const hash = await wallet.sendTransaction({
      to: tx.to,
      data: tx.data,
      value: tx.value,
      account: wallet.account!,
      chain: wallet.chain,
    });
    await this.confirmWrite(hash, "sendBuiltTx");
    return { txHash: hash };
  }

  /** Register an ephemeral key on SessionRegistry (caller = root or issuer). */
  async issueSession(input: {
    agent: `0x${string}`;
    key: `0x${string}`;
    expiresAtSec: number;
    /** Scope bitmask; see `sessionScopeMask` in @lacrew/core. */
    scopeMask: bigint;
    /** Max propose value; defaults to max uint256 (unlimited). */
    maxValue?: bigint;
    /** Sole allowed target; defaults to zero (any policy-allowed target). */
    allowedTarget?: `0x${string}`;
    /**
     * Full pinned target set. Takes precedence over `allowedTarget`; the point
     * is rotation, where re-issuing a multi-target key from its first target
     * alone would quietly shrink what the replacement can reach.
     */
    allowedTargets?: `0x${string}`[];
    /**
     * Daily allowed window in seconds since midnight UTC, `[start, end)`. Carries
     * a flow's time-window scope onto the key so the chain refuses a propose
     * outside it. Omit for a key valid at any time.
     */
    window?: { start: number; end: number };
    /**
     * Propose rate limit: at most `maxProposals` per `ratePeriod` seconds,
     * enforced by EscalationRouter. Omit for an unlimited key.
     */
    rate?: { maxProposals: number; ratePeriod: number };
    /**
     * Most value the key may propose over its whole life, escalated or not,
     * enforced by EscalationRouter. Omit or 0 for no ceiling.
     */
    maxTotalValue?: bigint;
  }): Promise<{ sessionId: string; txHash: `0x${string}` }> {
    const addr = this.requireSessionRegistry();
    const wallet = this.requireIssuerWallet();
    const maxValue = input.maxValue ?? 2n ** 256n - 1n;
    const allowedTarget = input.allowedTarget ?? zeroAddress;
    const targets =
      input.allowedTargets && input.allowedTargets.length > 0
        ? input.allowedTargets
        : allowedTarget === zeroAddress
          ? []
          : [allowedTarget];
    // A key with a value ceiling needs issueScopedTimedBudget, and one with a
    // window or rate limit issueScopedTimed. More than one pinned target has no
    // `issue` form — `issueScoped` is the only way to pin them all, and dropping
    // to the first would be a silent narrowing. A plain key keeps the simpler
    // `issue` path.
    const base = [
      input.agent,
      input.key,
      BigInt(input.expiresAtSec),
      input.scopeMask,
      maxValue,
    ] as const;
    const timed = [
      targets,
      input.window?.start ?? 0,
      input.window?.end ?? 0,
      input.rate?.maxProposals ?? 0,
      input.rate?.ratePeriod ?? 0,
    ] as const;
    const simulated = input.maxTotalValue
      ? await this.publicClient.simulateContract({
          address: addr,
          abi: sessionRegistryAbi,
          functionName: "issueScopedTimedBudget",
          args: [...base, ...timed, input.maxTotalValue],
          account: wallet.account!,
        })
      : input.window || input.rate
        ? await this.publicClient.simulateContract({
            address: addr,
            abi: sessionRegistryAbi,
            functionName: "issueScopedTimed",
            args: [...base, ...timed],
            account: wallet.account!,
          })
        : targets.length > 1
          ? await this.publicClient.simulateContract({
              address: addr,
              abi: sessionRegistryAbi,
              functionName: "issueScoped",
              args: [...base, targets],
              account: wallet.account!,
            })
          : await this.publicClient.simulateContract({
              address: addr,
              abi: sessionRegistryAbi,
              functionName: "issue",
              args: [...base, targets[0] ?? allowedTarget],
              account: wallet.account!,
            });
    const hash = await wallet.writeContract(simulated.request as never);
    await this.confirmWrite(hash, "session issue");
    return { sessionId: (simulated.result as bigint).toString(), txHash: hash };
  }

  async revokeSession(sessionId: string): Promise<{ txHash: `0x${string}` }> {
    const addr = this.requireSessionRegistry();
    const wallet = this.requireIssuerWallet();
    const hash = await wallet.writeContract({
      address: addr,
      abi: sessionRegistryAbi,
      functionName: "revoke",
      args: [BigInt(sessionId)],
      account: wallet.account!,
      chain: wallet.chain,
    });
    await this.confirmWrite(hash, "session revoke");
    return { txHash: hash };
  }

  /**
   * Point `SessionRegistry` at a dedicated issuer (root-only). Lets the human
   * root authorise an orchestrator's issuer key without handing it the root key:
   * after this, `issue`/`revoke` accept that key, and only root can change it.
   */
  async setIssuer(issuer: `0x${string}`): Promise<{ txHash: `0x${string}` }> {
    const addr = this.requireSessionRegistry();
    const wallet = this.requireWallet();
    const hash = await wallet.writeContract({
      address: addr,
      abi: sessionRegistryAbi,
      functionName: "setIssuer",
      args: [issuer],
      account: wallet.account!,
      chain: wallet.chain,
    });
    await this.confirmWrite(hash, "setIssuer");
    return { txHash: hash };
  }

  /** Current `SessionRegistry` issuer (root-or-this may issue/revoke). */
  async getIssuer(): Promise<`0x${string}`> {
    const addr = this.requireSessionRegistry();
    return (await this.publicClient.readContract({
      address: addr,
      abi: sessionRegistryAbi,
      functionName: "issuer",
    })) as `0x${string}`;
  }

  /** Current `SessionRegistry.humanRoot` (governance can rotate it). */
  async getSessionRoot(): Promise<`0x${string}`> {
    const addr = this.requireSessionRegistry();
    return (await this.publicClient.readContract({
      address: addr,
      abi: sessionRegistryAbi,
      functionName: "humanRoot",
    })) as `0x${string}`;
  }

  /** Current payroll epoch from an asset's EpochStreamer (0 if not deployed). */
  async getCurrentEpoch(asset?: string): Promise<number> {
    const addr = this.assetModule(asset, "epochStreamer");
    if (!addr) return 0;
    const epoch = (await this.publicClient.readContract({
      address: addr,
      abi: epochStreamerAbi,
      functionName: "currentEpoch",
    })) as bigint;
    return Number(epoch);
  }

  /**
   * Every configured per-epoch grant on an asset's EpochStreamer — its
   * `recipients()` and each one's `grantAmount`. Amounts are base-unit strings
   * so a cadence-change rescale stays exact. Empty when the streamer is unset or
   * has no recipients. `asset` selects the stack; omit it for the primary asset.
   */
  async getGrants(asset?: string): Promise<EpochGrant[]> {
    const addr = this.assetModule(asset, "epochStreamer");
    if (!addr) return [];
    const recipients = (await this.publicClient.readContract({
      address: addr,
      abi: epochStreamerAbi,
      functionName: "recipients",
    })) as `0x${string}`[];
    if (recipients.length === 0) return [];
    const amounts = (await Promise.all(
      recipients.map((node) =>
        this.publicClient.readContract({
          address: addr,
          abi: epochStreamerAbi,
          functionName: "grantAmount",
          args: [node],
        }),
      ),
    )) as bigint[];
    return recipients.map((account, i) => ({ account, amount: amounts[i]!.toString() }));
  }

  /**
   * Run the next payroll epoch via an asset's EpochStreamer (operator = wallet
   * account). Streams that asset's configured grants into node allowances.
   * `asset` selects the stack (symbol or token); omit it for the primary asset.
   */
  async runEpoch(asset?: string): Promise<{ epoch: number; txHash: `0x${string}` }> {
    const addr = this.assetModule(asset, "epochStreamer");
    if (!addr) {
      throw new Error("epochStreamer address missing — redeploy with DeployMockOrg");
    }
    const wallet = this.requireWallet();
    const { request, result } = await this.publicClient.simulateContract({
      address: addr,
      abi: epochStreamerAbi,
      functionName: "runNextEpoch",
      account: wallet.account!,
    });
    const hash = await wallet.writeContract(request);
    await this.confirmWrite(hash, "runEpoch");
    return { epoch: Number(result as bigint), txHash: hash };
  }

  /** Read all proposals (1 .. nextProposalId-1). */
  async getProposals(): Promise<GovernanceProposal[]> {
    const next = (await this.publicClient.readContract({
      address: this.addresses.governanceModule,
      abi: governanceModuleAbi,
      functionName: "nextProposalId",
    })) as bigint;
    return this.readIdRange(next, (id) => this.readProposal(id));
  }

  async getProposal(proposalId: string): Promise<GovernanceProposal> {
    return this.readProposal(BigInt(proposalId));
  }

  /**
   * Propose hiring a node via OrgRegistry.addNode. Low tier by default for an agent
   * seat; a `human_root` node is always high tier, as the module requires.
   * Generates a deterministic demo address from `label` when `account` omitted.
   */
  async proposeHire(input: {
    label: string;
    kind?: OrgNode["kind"];
    parent?: `0x${string}`;
    account?: `0x${string}`;
    tier?: GovernanceTier;
  }): Promise<{ proposalId: string; account: `0x${string}`; txHash: `0x${string}` }> {
    const kind = input.kind ?? "worker_agent";
    const parent =
      input.parent ??
      this.addresses.manager ??
      this.addresses.humanRoot ??
      (zeroAddress as `0x${string}`);
    const account =
      input.account ??
      (`0x${keccak256(toBytes(`lacrew.hire:${input.label}`)).slice(26)}` as `0x${string}`);
    const data = encodeFunctionData({
      abi: orgRegistryAbi,
      functionName: "addNode",
      args: [account, NODE_KIND_MAP[kind], parent],
    });
    const result = await this.proposeGovernance({
      tier: input.tier ?? defaultHireTier(kind),
      target: this.addresses.orgRegistry,
      data,
    });
    return { ...result, account };
  }

  /**
   * Propose firing a node via OrgRegistry.removeNode (children rewire to parent).
   * High tier: the module carries no org change but an agent hire on the low tier.
   */
  async proposeFire(input: {
    account: `0x${string}`;
    tier?: GovernanceTier;
  }): Promise<{ proposalId: string; account: `0x${string}`; txHash: `0x${string}` }> {
    const data = encodeFunctionData({
      abi: orgRegistryAbi,
      functionName: "removeNode",
      args: [input.account],
    });
    const result = await this.proposeGovernance({
      tier: input.tier ?? "high",
      target: this.addresses.orgRegistry,
      data,
    });
    return { ...result, account: input.account };
  }

  /**
   * Propose suspending or restoring a node via OrgRegistry.setActive.
   * Unlike proposeFire (removeNode, which rewires children to the parent and
   * cannot be undone), this is reversible: an inactive node keeps its place in
   * the chart and can be switched back on.
   */
  /**
   * Read an agent's spend cap from SpendCapPolicy. Used to derive session-key
   * ceilings, where the cap must be known as a number rather than a verdict.
   * Returns undefined when no SpendCapPolicy is deployed.
   */
  async capOf(agent: `0x${string}`): Promise<bigint | undefined> {
    const addr = this.addresses.spendCapPolicy;
    if (!isPresent(addr)) return undefined;
    return (await this.publicClient.readContract({
      address: addr,
      abi: spendCapPolicyAbi,
      functionName: "capOf",
      args: [agent],
    })) as bigint;
  }

  async proposeSetActive(input: {
    account: `0x${string}`;
    active: boolean;
    tier?: GovernanceTier;
  }): Promise<{ proposalId: string; account: `0x${string}`; txHash: `0x${string}` }> {
    const data = encodeFunctionData({
      abi: orgRegistryAbi,
      functionName: "setActive",
      args: [input.account, input.active],
    });
    const result = await this.proposeGovernance({
      tier: input.tier ?? "high",
      target: this.addresses.orgRegistry,
      data,
    });
    return { ...result, account: input.account };
  }

  /** Propose moving a node under a new parent via OrgRegistry.reparent. */
  async proposeReparent(input: {
    account: `0x${string}`;
    newParent: `0x${string}`;
    tier?: GovernanceTier;
  }): Promise<{ proposalId: string; account: `0x${string}`; txHash: `0x${string}` }> {
    const data = encodeFunctionData({
      abi: orgRegistryAbi,
      functionName: "reparent",
      args: [input.account, input.newParent],
    });
    const result = await this.proposeGovernance({
      tier: input.tier ?? "high",
      target: this.addresses.orgRegistry,
      data,
    });
    return { ...result, account: input.account };
  }

  /**
   * Propose changing a node's per-epoch grant (EpochStreamer.setGrant).
   * Defaults to high tier — budget-touching / human final say.
   *
   * `asset` selects which asset's EpochStreamer the grant targets (symbol or
   * token address); omit it for the primary asset. `amount` is denominated in
   * that asset's own decimals, since caps and grants are asset-denominated.
   */
  async proposeSetGrant(input: {
    account: `0x${string}`;
    amount: bigint;
    tier?: GovernanceTier;
    asset?: string;
  }): Promise<{ proposalId: string; account: `0x${string}`; txHash: `0x${string}` }> {
    const addr = this.assetModule(input.asset, "epochStreamer");
    if (!addr) {
      throw new Error("epochStreamer address missing — redeploy with DeployMockOrg");
    }
    const data = encodeFunctionData({
      abi: epochStreamerAbi,
      functionName: "setGrant",
      args: [input.account, input.amount],
    });
    const result = await this.proposeGovernance({
      tier: input.tier ?? "high",
      target: addr,
      data,
    });
    return { ...result, account: input.account };
  }

  /**
   * Set many per-epoch grants in one governance proposal (EpochStreamer.setGrants).
   * A cadence-change rescale that touches N nodes becomes one proposal to approve
   * instead of N. `amount` is base units of the asset's own decimals.
   */
  async proposeSetGrants(input: {
    entries: Array<{ account: `0x${string}`; amount: bigint }>;
    tier?: GovernanceTier;
    asset?: string;
  }): Promise<{ proposalId: string; count: number; txHash: `0x${string}` }> {
    const addr = this.assetModule(input.asset, "epochStreamer");
    if (!addr) {
      throw new Error("epochStreamer address missing — redeploy with DeployMockOrg");
    }
    if (input.entries.length === 0) throw new Error("no grants to set");
    const data = encodeFunctionData({
      abi: epochStreamerAbi,
      functionName: "setGrants",
      args: [input.entries.map((e) => e.account), input.entries.map((e) => e.amount)],
    });
    const result = await this.proposeGovernance({
      tier: input.tier ?? "high",
      target: addr,
      data,
    });
    return { ...result, count: input.entries.length };
  }

  /** Propose EscalationRouter.setNodePolicy (high tier — policy upgrade). */
  async proposeSetNodePolicy(input: {
    node: `0x${string}`;
    policyModule: `0x${string}`;
    tier?: GovernanceTier;
    /** Selects which stack's EscalationRouter binds the policy; omit = primary. */
    asset?: string;
  }): Promise<{ proposalId: string; node: `0x${string}`; txHash: `0x${string}` }> {
    const data = encodeFunctionData({
      abi: escalationRouterAbi,
      functionName: "setNodePolicy",
      args: [input.node, input.policyModule],
    });
    const result = await this.proposeGovernance({
      tier: input.tier ?? "high",
      target: resolveAssetStack(this.addresses, input.asset).escalationRouter,
      data,
    });
    return { ...result, node: input.node };
  }

  /**
   * Propose EscalationRouter.setNodeRateRecorder (high tier — policy upgrade).
   * Required alongside setNodePolicy whenever a node's stack carries its own
   * RateLimitPolicy: without the recorder binding the module's windows never
   * fill and its limit never trips.
   */
  async proposeSetNodeRateRecorder(input: {
    node: `0x${string}`;
    rateRecorder: `0x${string}`;
    tier?: GovernanceTier;
    /** Selects which stack's EscalationRouter binds the recorder; omit = primary. */
    asset?: string;
  }): Promise<{ proposalId: string; node: `0x${string}`; txHash: `0x${string}` }> {
    const data = encodeFunctionData({
      abi: escalationRouterAbi,
      functionName: "setNodeRateRecorder",
      args: [input.node, input.rateRecorder],
    });
    const result = await this.proposeGovernance({
      tier: input.tier ?? "high",
      target: resolveAssetStack(this.addresses, input.asset).escalationRouter,
      data,
    });
    return { ...result, node: input.node };
  }

  /**
   * Propose EscalationRouter.setNodeValueRecorder (high tier — policy upgrade).
   * Required alongside setNodePolicy whenever a node's stack carries its own
   * CumulativeValuePolicy: without the recorder binding settled spends are never
   * summed into the module's window and its budget never trips.
   */
  async proposeSetNodeValueRecorder(input: {
    node: `0x${string}`;
    valueRecorder: `0x${string}`;
    tier?: GovernanceTier;
    /** Selects which stack's EscalationRouter binds the recorder; omit = primary. */
    asset?: string;
  }): Promise<{ proposalId: string; node: `0x${string}`; txHash: `0x${string}` }> {
    const data = encodeFunctionData({
      abi: escalationRouterAbi,
      functionName: "setNodeValueRecorder",
      args: [input.node, input.valueRecorder],
    });
    const result = await this.proposeGovernance({
      tier: input.tier ?? "high",
      target: resolveAssetStack(this.addresses, input.asset).escalationRouter,
      data,
    });
    return { ...result, node: input.node };
  }

  /** Deploy a contract from bytecode carried in @lacrew/core and return its address. */
  private async deployFromBytecode(
    abi: readonly unknown[],
    bytecode: `0x${string}`,
    args: readonly unknown[],
  ): Promise<{ address: `0x${string}`; txHash: `0x${string}` }> {
    const wallet = this.requireWallet();
    const hash = await wallet.deployContract({
      abi: abi as never,
      bytecode,
      args: args as never,
      account: wallet.account!,
      chain: this.chain ?? null,
    });
    const receipt = await this.confirmWrite(hash, "deploy");
    if (!receipt.contractAddress) {
      throw new Error("deployment returned no contract address");
    }
    return { address: receipt.contractAddress, txHash: hash };
  }

  /**
   * Deploy a RateLimitPolicy with custom params and lock its recorder to this
   * org's EscalationRouter, so only the router can count actions into it.
   *
   * Deployment is permissionless and inert: the module constrains nothing
   * until governance binds it into a node's stack (setNodePolicy) and points
   * the node's recording at it (setNodeRateRecorder) — both governor-gated.
   */
  async deployRateLimitPolicy(input: {
    maxActions: number;
    windowSeconds: number;
    asset?: string;
  }): Promise<{ address: `0x${string}`; txHash: `0x${string}` }> {
    const router = resolveAssetStack(this.addresses, input.asset).escalationRouter;
    if (!isPresent(router)) {
      throw new Error("escalationRouter address missing — cannot bind the recorder");
    }
    const deployed = await this.deployFromBytecode(rateLimitPolicyAbi, rateLimitPolicyBytecode, [
      BigInt(input.maxActions),
      BigInt(input.windowSeconds),
    ]);
    const wallet = this.requireWallet();
    const { request } = await this.publicClient.simulateContract({
      address: deployed.address,
      abi: rateLimitPolicyAbi,
      functionName: "setRecorder",
      args: [router],
      account: wallet.account!,
    });
    const setHash = await wallet.writeContract(request);
    await this.confirmWrite(setHash, "setRecorder");
    return deployed;
  }

  /**
   * Deploy a CumulativeValuePolicy — a window budget on settled value per agent,
   * and per (agent, target) when `maxValuePerTarget` is non-zero (0 = off) — and
   * lock its recorder to this org's EscalationRouter.
   *
   * Inert until governance binds it into a node's stack (setNodePolicy) and
   * points the node's value recording at it (setNodeValueRecorder).
   */
  async deployCumulativeValuePolicy(input: {
    maxValue: bigint;
    maxValuePerTarget?: bigint;
    windowSeconds: number;
    asset?: string;
  }): Promise<{ address: `0x${string}`; txHash: `0x${string}` }> {
    const router = resolveAssetStack(this.addresses, input.asset).escalationRouter;
    if (!isPresent(router)) {
      throw new Error("escalationRouter address missing — cannot bind the recorder");
    }
    const deployed = await this.deployFromBytecode(
      cumulativeValuePolicyAbi,
      cumulativeValuePolicyBytecode,
      [input.maxValue, input.maxValuePerTarget ?? 0n, BigInt(input.windowSeconds)],
    );
    const wallet = this.requireWallet();
    const { request } = await this.publicClient.simulateContract({
      address: deployed.address,
      abi: cumulativeValuePolicyAbi,
      functionName: "setRecorder",
      args: [router],
      account: wallet.account!,
    });
    const setHash = await wallet.writeContract(request);
    await this.confirmWrite(setHash, "setRecorder");
    return deployed;
  }

  /** Deploy a TimeWindowPolicy with a custom daily UTC window (immutable params). */
  async deployTimeWindowPolicy(input: {
    startSecondOfDay: number;
    endSecondOfDay: number;
  }): Promise<{ address: `0x${string}`; txHash: `0x${string}` }> {
    return this.deployFromBytecode(timeWindowPolicyAbi, timeWindowPolicyBytecode, [
      BigInt(input.startSecondOfDay),
      BigInt(input.endSecondOfDay),
    ]);
  }

  /** Deploy a PolicyStack over existing modules (order = check() order). */
  async deployPolicyStack(
    modules: `0x${string}`[],
  ): Promise<{ address: `0x${string}`; txHash: `0x${string}` }> {
    if (modules.length === 0) throw new Error("a PolicyStack needs at least one module");
    return this.deployFromBytecode(policyStackAbi, policyStackBytecode, [modules]);
  }

  /** Propose WhitelistPolicy.setAllowed (high tier). */
  async proposeSetWhitelist(input: {
    target: `0x${string}`;
    allowed: boolean;
    tier?: GovernanceTier;
    /** Selects which stack's WhitelistPolicy the change binds; omit = primary. */
    asset?: string;
  }): Promise<{ proposalId: string; target: `0x${string}`; txHash: `0x${string}` }> {
    const addr = this.assetModule(input.asset, "whitelistPolicy");
    if (!addr) throw new Error("whitelistPolicy address missing for the selected asset");
    const data = encodeFunctionData({
      abi: whitelistPolicyAbi,
      functionName: "setAllowed",
      args: [input.target, input.allowed],
    });
    const result = await this.proposeGovernance({
      tier: input.tier ?? "high",
      target: addr,
      data,
    });
    return { ...result, target: input.target };
  }

  /**
   * Propose SpendCapPolicy.setAgentCap (high tier).
   *
   * `asset` selects which asset's SpendCapPolicy the cap targets (symbol or
   * token address); omit it for the primary asset. `cap` is denominated in
   * that asset's own decimals.
   */
  async proposeSetAgentCap(input: {
    agent: `0x${string}`;
    cap: bigint;
    tier?: GovernanceTier;
    asset?: string;
  }): Promise<{ proposalId: string; agent: `0x${string}`; txHash: `0x${string}` }> {
    const addr = this.assetModule(input.asset, "spendCapPolicy");
    if (!addr) throw new Error("spendCapPolicy address missing");
    const data = encodeFunctionData({
      abi: spendCapPolicyAbi,
      functionName: "setAgentCap",
      args: [input.agent, input.cap],
    });
    const result = await this.proposeGovernance({
      tier: input.tier ?? "high",
      target: addr,
      data,
    });
    return { ...result, agent: input.agent };
  }

  /**
   * Propose seating a human — `GovernanceModule.admitHuman`.
   *
   * Always high tier, and not by convention: the module refuses seat admin from
   * any address but itself, and `propose` refuses a low-tier proposal that
   * targets the module. So this is the only route by which an org gains a second
   * human, and the humans already seated get to vote on it and can veto it.
   *
   * `power` is the weight the seat votes with. It also raises the unanimity bar,
   * since the timelock fast path needs every human's yes — one more partner
   * means one more person whose silence keeps the delay in place.
   */
  async proposeAdmitHuman(input: {
    account: `0x${string}`;
    power: bigint;
  }): Promise<{ proposalId: string; account: `0x${string}`; txHash: `0x${string}` }> {
    const data = encodeFunctionData({
      abi: governanceModuleAbi,
      functionName: "admitHuman",
      args: [input.account, input.power],
    });
    const result = await this.proposeGovernance({
      tier: "high",
      target: this.addresses.governanceModule,
      data,
    });
    return { ...result, account: input.account };
  }

  /**
   * Propose revoking a human's seat — their vote and their veto with it.
   *
   * The contract refuses the last one, so this proposal executes only while
   * another human remains seated. A caller that wants to warn first can compare
   * `humanSeatCount` from `readGovernanceConfig()`.
   */
  async proposeRemoveHuman(input: {
    account: `0x${string}`;
  }): Promise<{ proposalId: string; account: `0x${string}`; txHash: `0x${string}` }> {
    const data = encodeFunctionData({
      abi: governanceModuleAbi,
      functionName: "removeHuman",
      args: [input.account],
    });
    const result = await this.proposeGovernance({
      tier: "high",
      target: this.addresses.governanceModule,
      data,
    });
    return { ...result, account: input.account };
  }

  /** Propose a constitutional action (target + calldata). */
  async proposeGovernance(input: {
    tier: GovernanceTier;
    target: `0x${string}`;
    data: Hex;
  }): Promise<{ proposalId: string; txHash: `0x${string}` }> {
    const wallet = this.requireWallet();
    const { request, result } = await this.publicClient.simulateContract({
      address: this.addresses.governanceModule,
      abi: governanceModuleAbi,
      functionName: "propose",
      args: [TIER_MAP[input.tier], input.target, input.data],
      account: wallet.account!,
    });
    const hash = await wallet.writeContract(request);
    await this.confirmWrite(hash, "governance propose");
    return { proposalId: (result as bigint).toString(), txHash: hash };
  }

  /**
   * Cast a yes/no vote.
   * When `useResolver` is true, signs with resolverAccount (demo second voter for quorum).
   */
  async voteGovernance(
    proposalId: string,
    support: boolean,
    opts?: { useResolver?: boolean },
  ): Promise<{ txHash: `0x${string}` }> {
    const wallet = opts?.useResolver ? this.requireResolverWallet() : this.requireWallet();
    const hash = await wallet.writeContract({
      address: this.addresses.governanceModule,
      abi: governanceModuleAbi,
      functionName: "vote",
      args: [BigInt(proposalId), support],
      account: wallet.account!,
      chain: wallet.chain,
    });
    await this.confirmWrite(hash, "governance vote");
    return { txHash: hash };
  }

  async vetoGovernance(proposalId: string): Promise<{ txHash: `0x${string}` }> {
    const wallet = this.requireWallet();
    const hash = await wallet.writeContract({
      address: this.addresses.governanceModule,
      abi: governanceModuleAbi,
      functionName: "veto",
      args: [BigInt(proposalId)],
      account: wallet.account!,
      chain: wallet.chain,
    });
    await this.confirmWrite(hash, "governance veto");
    return { txHash: hash };
  }

  async executeGovernance(proposalId: string): Promise<{ txHash: `0x${string}` }> {
    const wallet = this.requireWallet();
    const hash = await wallet.writeContract({
      address: this.addresses.governanceModule,
      abi: governanceModuleAbi,
      functionName: "execute",
      args: [BigInt(proposalId)],
      account: wallet.account!,
      chain: wallet.chain,
    });
    await this.confirmWrite(hash, "governance execute");
    return { txHash: hash };
  }

  /**
   * Quorum thresholds and the root that may change them, read from the chain.
   *
   * These are the numbers `execute()` actually gates on, so a UI that shows a
   * hardcoded quorum is showing a guess. Both are *weights*, not voter counts:
   * one seat with power 5 clears a `quorumYes` of 2 alone.
   */
  async readGovernanceConfig(): Promise<GovernanceConfig> {
    const read = <T>(
      functionName:
        | "quorumYes"
        | "quorumHumanYes"
        | "humanRoot"
        | "totalVotingPower"
        | "totalHumanVotingPower"
        | "humanSeatCount"
        | "effectiveQuorumYes"
        | "effectiveQuorumHumanYes"
        | "votingPeriod"
        | "highTierTimelock"
        | "lowTierDelay"
        | "unanimityFastPath",
    ) =>
      this.publicClient.readContract({
        address: this.addresses.governanceModule,
        abi: governanceModuleAbi,
        functionName,
      }) as Promise<T>;
    const [
      quorumYes,
      quorumHumanYes,
      humanRoot,
      totalVotingPower,
      totalHumanVotingPower,
      humanSeatCount,
      effectiveQuorumYes,
      effectiveQuorumHumanYes,
      votingPeriod,
      highTierTimelock,
      lowTierDelay,
      unanimityFastPath,
    ] = await Promise.all([
      read<bigint>("quorumYes"),
      read<bigint>("quorumHumanYes"),
      read<`0x${string}`>("humanRoot"),
      read<bigint>("totalVotingPower"),
      read<bigint>("totalHumanVotingPower"),
      read<bigint>("humanSeatCount"),
      read<bigint>("effectiveQuorumYes"),
      read<bigint>("effectiveQuorumHumanYes"),
      read<bigint>("votingPeriod"),
      read<bigint>("highTierTimelock"),
      read<bigint>("lowTierDelay"),
      read<boolean>("unanimityFastPath"),
    ]);
    return {
      quorumYes: quorumYes.toString(),
      quorumHumanYes: quorumHumanYes.toString(),
      humanRoot,
      totalVotingPower: totalVotingPower.toString(),
      totalHumanVotingPower: totalHumanVotingPower.toString(),
      humanSeatCount: humanSeatCount.toString(),
      effectiveQuorumYes: effectiveQuorumYes.toString(),
      effectiveQuorumHumanYes: effectiveQuorumHumanYes.toString(),
      votingPeriod: Number(votingPeriod),
      highTierTimelock: Number(highTierTimelock),
      lowTierDelay: Number(lowTierDelay),
      unanimityFastPath,
    };
  }

  /** One seat's current weight and role. Power "0" means it cannot vote. */
  async readGovernanceSeat(voter: `0x${string}`): Promise<GovernanceSeat> {
    const [power, role] = await Promise.all([
      this.publicClient.readContract({
        address: this.addresses.governanceModule,
        abi: governanceModuleAbi,
        functionName: "votingPower",
        args: [voter],
      }) as Promise<bigint>,
      this.publicClient.readContract({
        address: this.addresses.governanceModule,
        abi: governanceModuleAbi,
        functionName: "seatRole",
        args: [voter],
      }) as Promise<number>,
    ]);
    return { voter, power: power.toString(), role: SEAT_ROLE_FROM[role] ?? "none" };
  }

  /**
   * The electorate: every address ever given voting power, re-read at current
   * state.
   *
   * The contract exposes no enumeration — `votingPower` is a bare mapping — so
   * candidates come from `VotingPowerUpdated` logs and each is then read back
   * from state rather than trusted from the log. That matters because a seat
   * revoked after its last log entry would otherwise still look active.
   * Revoked seats (power 0) are dropped unless asked for.
   */
  async readGovernanceSeats(
    opts: { includeRevoked?: boolean; fromBlock?: bigint } = {},
  ): Promise<GovernanceSeat[]> {
    const logs = await this.publicClient.getLogs({
      address: this.addresses.governanceModule,
      event: {
        type: "event",
        name: "VotingPowerUpdated",
        inputs: [
          { name: "voter", type: "address", indexed: true },
          { name: "power", type: "uint256", indexed: false },
          { name: "role", type: "uint8", indexed: false },
        ],
      },
      fromBlock: opts.fromBlock ?? 0n,
      toBlock: "latest",
    });

    const candidates = new Set<string>();
    for (const log of logs) {
      const voter = (log as { args?: { voter?: `0x${string}` } }).args?.voter;
      if (voter) candidates.add(voter.toLowerCase());
    }

    const seats = await Promise.all(
      [...candidates].map((voter) => this.readGovernanceSeat(voter as `0x${string}`)),
    );
    const active = opts.includeRevoked ? seats : seats.filter((s) => s.power !== "0");
    // Heaviest first: who carries a vote is the question this list answers.
    return active.sort((a, b) => {
      const d = BigInt(b.power) - BigInt(a.power);
      return d > 0n ? 1 : d < 0n ? -1 : a.voter.localeCompare(b.voter);
    });
  }

  /** Whether an address has already voted on a proposal (double-vote guard). */
  async readHasVoted(proposalId: string, voter: `0x${string}`): Promise<boolean> {
    return (await this.publicClient.readContract({
      address: this.addresses.governanceModule,
      abi: governanceModuleAbi,
      functionName: "hasVoted",
      args: [BigInt(proposalId), voter],
    })) as boolean;
  }

  private async readProposal(id: bigint): Promise<GovernanceProposal> {
    // The human no-tally and the creation snapshot live in their own mappings,
    // beside the proposal struct.
    const [rawRow, noHumanVotes, rawSnapshot] = await Promise.all([
      this.publicClient.readContract({
        address: this.addresses.governanceModule,
        abi: governanceModuleAbi,
        functionName: "proposals",
        args: [id],
      }),
      this.publicClient.readContract({
        address: this.addresses.governanceModule,
        abi: governanceModuleAbi,
        functionName: "noHumanVotes",
        args: [id],
      }),
      this.publicClient.readContract({
        address: this.addresses.governanceModule,
        abi: governanceModuleAbi,
        functionName: "proposalSnapshots",
        args: [id],
      }),
    ]);
    const snap = rawSnapshot as readonly [bigint, boolean, bigint, bigint, bigint];
    const row = rawRow as readonly [
      `0x${string}`,
      number,
      `0x${string}`,
      `0x${string}`,
      Hex,
      bigint,
      bigint,
      bigint,
      bigint,
      bigint,
      number,
    ];
    return {
      id: id.toString(),
      proposer: row[0],
      tier: TIER_FROM[row[1]] ?? "low",
      target: row[2],
      actionHash: row[3],
      data: row[4],
      yesVotes: Number(row[5]),
      noVotes: Number(row[6]),
      yesHumanVotes: Number(row[7]),
      noHumanVotes: Number(noHumanVotes),
      deadline: Number(row[8]),
      eta: Number(row[9]),
      state: STATE_FROM[row[10]] ?? "active",
      snapshot: {
        seatEpoch: snap[0].toString(),
        unanimityFastPath: snap[1],
        quorum: snap[2].toString(),
        totalVotingPower: snap[3].toString(),
        totalHumanVotingPower: snap[4].toString(),
      },
    };
  }

  /**
   * Wait for a write to land and refuse to report success on a reverted
   * receipt. A hash alone proves only that a transaction was mined, not that
   * it did anything — a caller told "revoked" about a session key whose revoke
   * actually reverted would stop worrying about a key that is still live.
   */
  private async confirmWrite(hash: `0x${string}`, what: string) {
    const receipt = await this.publicClient.waitForTransactionReceipt({ hash });
    this.notifyWrite(hash, what, receipt);
    if (receipt.status !== "success") {
      throw new Error(`${what} reverted onchain: ${hash}`);
    }
    return receipt;
  }

  /**
   * Be told what each write this client sends cost, as its receipt arrives —
   * the one place every write passes through, so an observer sees the approve
   * before a purchase and the deploy before a policy bind as well as the
   * transaction a caller is handed the hash of. Returns the unsubscribe.
   */
  observeWrites(observer: (receipt: WriteReceipt) => void): () => void {
    this.writeObservers.add(observer);
    return () => {
      this.writeObservers.delete(observer);
    };
  }

  private notifyWrite(
    hash: `0x${string}`,
    action: string,
    receipt: {
      from: `0x${string}`;
      status: string;
      gasUsed: bigint;
      effectiveGasPrice?: bigint | null;
    },
  ): void {
    if (this.writeObservers.size === 0) return;
    const effectiveGasPrice = receiptQuantity(receipt.effectiveGasPrice);
    const l1Fee = receiptQuantity((receipt as { l1Fee?: unknown }).l1Fee);
    const report: WriteReceipt = {
      txHash: hash,
      action,
      from: receipt.from,
      status: receipt.status === "success" ? "success" : "reverted",
      gasUsed: receipt.gasUsed,
      ...(effectiveGasPrice === undefined ? {} : { effectiveGasPrice }),
      ...(l1Fee === undefined ? {} : { l1Fee }),
    };
    for (const observer of this.writeObservers) {
      try {
        observer(report);
      } catch {
        // An observer is bookkeeping; it must not turn a landed write into a failure.
      }
    }
  }

  /** A wallet client that actually holds a signing account, or a refusal naming the missing role. */
  private requireSigner(client: WalletClient | null, message: string): WalletClient {
    if (!client?.account) throw new Error(message);
    return client;
  }

  private requireWallet(): WalletClient {
    return this.requireSigner(
      this.walletClient,
      "Onchain writes require an account (createOnchainClient({ account }))",
    );
  }

  private requireResolverWallet(): WalletClient {
    return this.requireSigner(
      this.resolverWalletClient,
      "Onchain resolve requires an account (createOnchainClient({ account }) or resolverAccount)",
    );
  }

  /**
   * The held key for one address, or a refusal naming who this client can sign
   * as. Ordered resolver-first only for readability — the addresses decide.
   */
  private walletFor(address: `0x${string}`): WalletClient {
    const wanted = address.toLowerCase();
    for (const candidate of [this.resolverWalletClient, this.walletClient]) {
      if (candidate?.account?.address.toLowerCase() === wanted) return candidate;
    }
    const held = [
      ...new Set(
        [this.resolverWalletClient, this.walletClient]
          .map((w) => w?.account?.address)
          .filter((a): a is `0x${string}` => Boolean(a)),
      ),
    ];
    throw new Error(
      `no_signer_for_approver: ${address} must sign this, and this client holds ${
        held.length ? held.join(", ") : "no key"
      }`,
    );
  }

  private requireIssuerWallet(): WalletClient {
    return this.requireSigner(
      this.issuerWalletClient,
      "Onchain session issuance requires an account (createOnchainClient({ account }) or issuerAccount)",
    );
  }

  /** SessionRegistry's address, or a refusal — issuance and revocation have no meaning without it. */
  private requireSessionRegistry(): `0x${string}` {
    const addr = this.addresses.sessionRegistry;
    if (!addr) throw new Error("sessionRegistry address missing — redeploy with DeployMockOrg");
    return addr;
  }

  private async readIntent(id: bigint): Promise<Intent> {
    if (id === 0n) {
      return {
        id: "0",
        agent: zeroAddress,
        target: zeroAddress,
        value: 0n,
        data: "0x",
        awaitingApprover: null,
        resolved: true,
        approved: true,
        verdict: "ALLOW",
      };
    }
    const row = (await this.publicClient.readContract({
      address: this.addresses.escalationRouter,
      abi: escalationRouterAbi,
      functionName: "intents",
      args: [id],
    })) as readonly [`0x${string}`, `0x${string}`, bigint, Hex, `0x${string}`, boolean, boolean];

    const [agent, target, value, data, awaitingApprover, resolved, approved] = row;

    return {
      id: id.toString(),
      agent,
      target,
      value,
      data,
      awaitingApprover: awaitingApprover === zeroAddress ? null : awaitingApprover,
      resolved,
      approved: resolved ? approved : null,
      verdict: resolved ? (approved ? "ALLOW" : "DENY") : "ESCALATE",
    };
  }

  private async readIndexer(): Promise<{
    pendingIntents: Intent[];
    audit: ProtocolEvent[];
  } | null> {
    if (!this.indexerPath) return null;
    try {
      if (this.indexerPath.startsWith("http://") || this.indexerPath.startsWith("https://")) {
        const res = await fetch(this.indexerPath);
        if (!res.ok) return null;
        return (await res.json()) as { pendingIntents: Intent[]; audit: ProtocolEvent[] };
      }
      const { readFile } = await import("node:fs/promises");
      const raw = await readFile(this.indexerPath, "utf8");
      return JSON.parse(raw, (_k, v) => {
        if (typeof v === "string" && /^\d+n$/.test(v)) return BigInt(v.slice(0, -1));
        return v;
      }) as { pendingIntents: Intent[]; audit: ProtocolEvent[] };
    } catch {
      return null;
    }
  }
}

/**
 * Read what a set of accounts holds on whatever chain a public client is
 * pointed at — the chain coin plus one row per token given.
 *
 * Deliberately free of every protocol contract. An org's accounts exist as
 * addresses on any EVM chain whether or not LaCrew is deployed there, so
 * answering "what does this agent hold on Base?" needs an RPC, the addresses,
 * and the token list, and nothing else. That is what lets a watchlist cover
 * chains the registry has never heard of.
 *
 * Balances are read per account in one batch. Zero rows are kept: a token that
 * was asked for and came back empty is an answer, and dropping it would make it
 * indistinguishable from a token nobody looked up.
 */
export async function readAccountBalances(
  publicClient: PublicClient,
  accounts: Array<{ account: `0x${string}`; kind: NodeKind; active: boolean }>,
  tokens: WatchedToken[],
  nativeSymbol: string | null,
): Promise<AgentWallet[]> {
  const out: AgentWallet[] = [];
  for (const node of accounts) {
    const [native, balances] = await Promise.all([
      publicClient.getBalance({ address: node.account }),
      Promise.all(
        tokens.map(
          (t) =>
            publicClient.readContract({
              address: t.address,
              abi: erc20Abi,
              functionName: "balanceOf",
              args: [node.account],
            }) as Promise<bigint>,
        ),
      ),
    ]);
    out.push({
      account: node.account,
      kind: node.kind,
      active: node.active,
      native: { symbol: nativeSymbol, token: "native", decimals: 18, balance: native },
      tokens: tokens.map((t, i) => ({
        symbol: t.symbol,
        token: t.address,
        decimals: t.decimals,
        balance: balances[i]!,
      })),
    });
  }
  return out;
}

/**
 * The three answers a token lookup can give.
 *
 * `not_erc20` and `unreachable` must never be collapsed. Telling an operator
 * that a correct address "is not a token here" — when the truth is that a
 * rate-limited public endpoint refused to answer — sends them to fix something
 * that is not broken, and is the same conflation of "unread" with a definite
 * negative that the balance surface exists to avoid.
 */
export type TokenLookup =
  | { ok: true; symbol: string; decimals: number }
  | { ok: false; reason: "not_erc20" | "unreachable"; detail?: string };

/** Errors that mean the call reached the chain and the contract did not answer. */
function isContractError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : "";
  return /ContractFunction|Abi|InvalidAddress/.test(name);
}

/**
 * Read an ERC-20's own `symbol()` and `decimals()`.
 *
 * The safety net for hand-entered tokens. A wrong `decimals` does not fail
 * loudly — it renders a balance with the point in the wrong place, off by
 * powers of ten — and a wrong address reads zero rather than throwing. Asking
 * the contract turns both into an answer the operator can see before saving.
 *
 * An address with no code is definitively `not_erc20`; that check comes first
 * because it is the common typo and it needs no interpretation. Anything else
 * that fails is reported `unreachable` unless the error is recognisably a
 * contract-level one — biased that way on purpose, since "try again" is a
 * cheap wrong answer and "your address is bad" is an expensive one.
 */
export async function readTokenMetadata(
  publicClient: PublicClient,
  address: `0x${string}`,
): Promise<TokenLookup> {
  try {
    const code = await publicClient.getCode({ address });
    if (!code || code === "0x") {
      return { ok: false, reason: "not_erc20", detail: "No contract at this address." };
    }
  } catch (err) {
    return {
      ok: false,
      reason: "unreachable",
      detail: err instanceof Error ? err.message.split("\n")[0] : "RPC unreachable",
    };
  }

  try {
    const [symbol, decimals] = await Promise.all([
      publicClient.readContract({
        address,
        abi: erc20Abi,
        functionName: "symbol",
      }) as Promise<string>,
      publicClient.readContract({
        address,
        abi: erc20Abi,
        functionName: "decimals",
      }) as Promise<number>,
    ]);
    const places = Number(decimals);
    if (!symbol?.trim() || !Number.isInteger(places) || places < 0 || places > 36) {
      return { ok: false, reason: "not_erc20", detail: "Contract did not return symbol/decimals." };
    }
    return { ok: true, symbol: symbol.trim(), decimals: places };
  } catch (err) {
    if (isContractError(err)) {
      return { ok: false, reason: "not_erc20", detail: "Contract has no ERC-20 metadata." };
    }
    return {
      ok: false,
      reason: "unreachable",
      detail: err instanceof Error ? err.message.split("\n")[0] : "Token read failed",
    };
  }
}

export function createOnchainClient(options: OnchainClientOptions): OnchainLacrewClient {
  return new OnchainLacrewClient(options);
}

export { VERDICT_MAP };
