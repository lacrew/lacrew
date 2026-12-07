/**
 * SessionRegistry: scoped, expiring agent session keys.
 * Mirrors `contracts/src/SessionRegistry.sol`.
 */

import { emit } from "./frame.js";
import * as orgRegistry from "./orgRegistry.js";
import {
  MAX_UINT256,
  ONE_DAY,
  SimRevert,
  ZERO_ADDRESS,
  addr,
  checkedAdd,
  type Address,
} from "./types.js";
import type { Ctx } from "./world.js";

const CONTRACT = "SessionRegistry";

/** `SessionScopes`. */
export const SCOPE_PROPOSE_INTENT = 1n << 0n;
export const SCOPE_SPEND_WHITELIST = 1n << 1n;
export const SCOPE_ALL = SCOPE_PROPOSE_INTENT | SCOPE_SPEND_WHITELIST;

const DEFAULT_MAX_ISSUER_TTL = 30n * ONE_DAY;

export interface SessionState {
  agent: Address;
  key: Address;
  expiresAt: bigint;
  scopeMask: bigint;
  maxValue: bigint;
  /** The first pinned target; zero when the session is unpinned. */
  allowedTarget: Address;
  revoked: boolean;
  exists: boolean;
  /** Daily window `[windowStart, windowEnd)` in seconds since midnight UTC; both zero = any time. */
  windowStart: bigint;
  windowEnd: bigint;
}

export interface RateLimitState {
  maxProposals: bigint;
  ratePeriod: bigint;
  windowStart: bigint;
  count: bigint;
}

/** A session's cumulative value ceiling (`0` = none) and what its key has proposed so far. */
export interface ValueBudgetState {
  maxTotalValue: bigint;
  totalValue: bigint;
}

export interface SessionRegistryState {
  humanRoot: Address;
  /**
   * When non-zero, may set the issuer, revoke sessions and rotate the root.
   * Optional because a world saved before it existed has none.
   */
  governor?: Address;
  /** Named by the governor to take over; holds no power until it accepts. */
  pendingGovernor?: Address;
  issuer: Address;
  maxIssuerTtl: bigint;
  nextSessionId: bigint;
  /** Keyed by session id as a decimal string. */
  sessions: Record<string, SessionState>;
  /** session id (decimal string) => who issued it. */
  issuedBy: Record<string, Address>;
  /**
   * session id (decimal string) => the agent's registry generation when issued. Optional
   * because a world saved before it existed has none.
   */
  agentGenerationOf?: Record<string, bigint>;
  byAgent: Record<Address, bigint[]>;
  /** agent => key => session id (0 = none / cleared). */
  activeKeySession: Record<Address, Record<Address, bigint>>;
  /** session id => pinned targets (empty = any policy-allowed target). */
  sessionTargets: Record<string, Address[]>;
  rateLimits: Record<string, RateLimitState>;
  /**
   * session id => cumulative value ceiling. Optional because a world saved before it
   * existed has none.
   */
  valueBudgets?: Record<string, ValueBudgetState>;
  escalationRouter: Address;
}

export function blankSessionRegistry(): SessionRegistryState {
  return {
    humanRoot: ZERO_ADDRESS,
    governor: ZERO_ADDRESS,
    issuer: ZERO_ADDRESS,
    maxIssuerTtl: DEFAULT_MAX_ISSUER_TTL,
    nextSessionId: 1n,
    sessions: {},
    issuedBy: {},
    agentGenerationOf: {},
    byAgent: {},
    activeKeySession: {},
    sessionTargets: {},
    rateLimits: {},
    valueBudgets: {},
    escalationRouter: ZERO_ADDRESS,
  };
}

function sessionAt(state: SessionRegistryState, id: bigint): SessionState {
  return (
    state.sessions[id.toString()] ?? {
      agent: ZERO_ADDRESS,
      key: ZERO_ADDRESS,
      expiresAt: 0n,
      scopeMask: 0n,
      maxValue: 0n,
      allowedTarget: ZERO_ADDRESS,
      revoked: false,
      exists: false,
      windowStart: 0n,
      windowEnd: 0n,
    }
  );
}

function activeId(state: SessionRegistryState, agent: Address, key: Address): bigint {
  return state.activeKeySession[addr(agent)]?.[addr(key)] ?? 0n;
}

export function deploy(
  ctx: Ctx,
  address: Address,
  humanRoot_: Address,
  orgRegistry_: Address,
): void {
  const humanRoot = addr(humanRoot_);
  if (humanRoot === ZERO_ADDRESS || addr(orgRegistry_) === ZERO_ADDRESS) {
    throw new SimRevert("ZeroAddress");
  }
  ctx.world.addresses.sessionRegistry = address;
  ctx.world.sessionRegistry = { ...blankSessionRegistry(), humanRoot, issuer: humanRoot };
}

/** Bind governance, once, by the root. */
export function setGovernor(ctx: Ctx, governor_: Address): void {
  const state = ctx.world.sessionRegistry;
  const governor = addr(governor_);
  if (governor === ZERO_ADDRESS) throw new SimRevert("ZeroAddress");
  if ((state.governor ?? ZERO_ADDRESS) !== ZERO_ADDRESS) throw new SimRevert("GovernorAlreadySet");
  if (ctx.sender !== state.humanRoot) throw new SimRevert("NotAuthorized", { caller: ctx.sender });
  state.governor = governor;
  emit(ctx, ctx.world.addresses.sessionRegistry, CONTRACT, "GovernorUpdated", { governor });
}

/** Name the address that may take over governance: the current governor only; zero cancels. */
export function setPendingGovernor(ctx: Ctx, pending_: Address): void {
  const state = ctx.world.sessionRegistry;
  const pending = addr(pending_);
  if (state.governor === ZERO_ADDRESS || ctx.sender !== state.governor) {
    throw new SimRevert("NotAuthorized", { caller: ctx.sender });
  }
  state.pendingGovernor = pending;
  emit(ctx, ctx.world.addresses.sessionRegistry, CONTRACT, "PendingGovernorUpdated", {
    pendingGovernor: pending,
  });
}

/** Complete the hand-over: only the pending governor may call it. */
export function acceptGovernor(ctx: Ctx): void {
  const state = ctx.world.sessionRegistry;
  const pending = state.pendingGovernor ?? ZERO_ADDRESS;
  if (pending === ZERO_ADDRESS || ctx.sender !== pending) {
    throw new SimRevert("NotPendingGovernor", { caller: ctx.sender });
  }
  state.governor = pending;
  state.pendingGovernor = ZERO_ADDRESS;
  emit(ctx, ctx.world.addresses.sessionRegistry, CONTRACT, "GovernorUpdated", {
    governor: pending,
  });
}

/** Hand the root key to `newRoot`; an issuer still set to the old root follows it. */
export function rotateRoot(ctx: Ctx, newRoot_: Address): void {
  const state = ctx.world.sessionRegistry;
  const newRoot = addr(newRoot_);
  onlyGovernorOrUnboundRoot(ctx);
  if (newRoot === ZERO_ADDRESS) throw new SimRevert("ZeroAddress");
  const oldRoot = state.humanRoot;
  state.humanRoot = newRoot;
  emit(ctx, ctx.world.addresses.sessionRegistry, CONTRACT, "RootRotated", { oldRoot, newRoot });
  if (state.issuer === oldRoot) {
    state.issuer = newRoot;
    emit(ctx, ctx.world.addresses.sessionRegistry, CONTRACT, "IssuerUpdated", { issuer: newRoot });
  }
}

export function setIssuer(ctx: Ctx, issuer_: Address): void {
  const state = ctx.world.sessionRegistry;
  const issuer = addr(issuer_);
  if (ctx.sender !== state.humanRoot && !isGovernor(ctx)) {
    throw new SimRevert("NotAuthorized", { caller: ctx.sender });
  }
  if (issuer === ZERO_ADDRESS) throw new SimRevert("ZeroAddress");
  state.issuer = issuer;
  emit(ctx, ctx.world.addresses.sessionRegistry, CONTRACT, "IssuerUpdated", { issuer });
}

export function setMaxIssuerTtl(ctx: Ctx, maxIssuerTtl_: bigint): void {
  const state = ctx.world.sessionRegistry;
  if (ctx.sender !== state.humanRoot) throw new SimRevert("NotAuthorized", { caller: ctx.sender });
  if (maxIssuerTtl_ === 0n) throw new SimRevert("ZeroTtl");
  state.maxIssuerTtl = maxIssuerTtl_;
  emit(ctx, ctx.world.addresses.sessionRegistry, CONTRACT, "MaxIssuerTtlUpdated", {
    maxIssuerTtl: maxIssuerTtl_,
  });
}

export function setEscalationRouter(ctx: Ctx, escalationRouter_: Address): void {
  const state = ctx.world.sessionRegistry;
  const escalationRouter = addr(escalationRouter_);
  if (ctx.sender !== state.humanRoot) throw new SimRevert("NotAuthorized", { caller: ctx.sender });
  if (escalationRouter === ZERO_ADDRESS) throw new SimRevert("ZeroAddress");
  state.escalationRouter = escalationRouter;
  emit(ctx, ctx.world.addresses.sessionRegistry, CONTRACT, "EscalationRouterUpdated", {
    escalationRouter,
  });
}

export function issue(
  ctx: Ctx,
  agent: Address,
  key: Address,
  expiresAt: bigint,
  scopeMask: bigint,
  maxValue: bigint,
  allowedTarget: Address,
): bigint {
  onlyRootOrIssuer(ctx);
  const targets = addr(allowedTarget) !== ZERO_ADDRESS ? [allowedTarget] : [];
  return issueInternal(
    ctx,
    agent,
    key,
    expiresAt,
    scopeMask,
    maxValue,
    targets,
    0n,
    0n,
    0n,
    0n,
    0n,
  );
}

export function issueScoped(
  ctx: Ctx,
  agent: Address,
  key: Address,
  expiresAt: bigint,
  scopeMask: bigint,
  maxValue: bigint,
  allowedTargets: Address[],
): bigint {
  onlyRootOrIssuer(ctx);
  return issueInternal(
    ctx,
    agent,
    key,
    expiresAt,
    scopeMask,
    maxValue,
    allowedTargets,
    0n,
    0n,
    0n,
    0n,
    0n,
  );
}

export function issueScopedTimed(
  ctx: Ctx,
  agent: Address,
  key: Address,
  expiresAt: bigint,
  scopeMask: bigint,
  maxValue: bigint,
  allowedTargets: Address[],
  windowStart: bigint,
  windowEnd: bigint,
  maxProposals: bigint,
  ratePeriod: bigint,
): bigint {
  onlyRootOrIssuer(ctx);
  return issueInternal(
    ctx,
    agent,
    key,
    expiresAt,
    scopeMask,
    maxValue,
    allowedTargets,
    windowStart,
    windowEnd,
    maxProposals,
    ratePeriod,
    0n,
  );
}

/** `issueScopedTimed` plus a cumulative value ceiling over the session's life (`0` = none). */
export function issueScopedTimedBudget(
  ctx: Ctx,
  agent: Address,
  key: Address,
  expiresAt: bigint,
  scopeMask: bigint,
  maxValue: bigint,
  allowedTargets: Address[],
  windowStart: bigint,
  windowEnd: bigint,
  maxProposals: bigint,
  ratePeriod: bigint,
  maxTotalValue: bigint,
): bigint {
  onlyRootOrIssuer(ctx);
  return issueInternal(
    ctx,
    agent,
    key,
    expiresAt,
    scopeMask,
    maxValue,
    allowedTargets,
    windowStart,
    windowEnd,
    maxProposals,
    ratePeriod,
    maxTotalValue,
  );
}

function issueInternal(
  ctx: Ctx,
  agent_: Address,
  key_: Address,
  expiresAt: bigint,
  scopeMask: bigint,
  maxValue: bigint,
  allowedTargets: Address[],
  windowStart: bigint,
  windowEnd: bigint,
  maxProposals: bigint,
  ratePeriod: bigint,
  maxTotalValue: bigint,
): bigint {
  const state = ctx.world.sessionRegistry;
  const self = ctx.world.addresses.sessionRegistry;
  const agent = addr(agent_);
  const key = addr(key_);
  if (agent === ZERO_ADDRESS || key === ZERO_ADDRESS) throw new SimRevert("ZeroAddress");
  if (expiresAt <= ctx.now) throw new SimRevert("InvalidExpiry", { expiresAt });
  if (ctx.sender !== state.humanRoot) {
    const maxExpiresAt = checkedAdd(ctx.now, state.maxIssuerTtl, 64);
    if (expiresAt > maxExpiresAt) {
      throw new SimRevert("ExpiryExceedsIssuerTtl", { expiresAt, maxExpiresAt });
    }
    // The delegated issuer may only act for active manager/worker agents, never a human.
    requireAgentNode(ctx, agent);
  }
  if (scopeMask === 0n || (scopeMask & ~SCOPE_ALL) !== 0n) {
    throw new SimRevert("InvalidScopeMask", { scopeMask });
  }
  if (windowStart !== 0n || windowEnd !== 0n) {
    if (windowEnd <= windowStart || windowEnd > ONE_DAY) {
      throw new SimRevert("InvalidWindow", { windowStart, windowEnd });
    }
  }
  if (maxProposals !== 0n || ratePeriod !== 0n) {
    if (maxProposals === 0n || ratePeriod === 0n) {
      throw new SimRevert("InvalidRateLimit", { maxProposals, ratePeriod });
    }
  }

  // Revoke any prior active session for this key binding.
  const prior = activeId(state, agent, key);
  if (prior !== 0n && !sessionAt(state, prior).revoked) {
    if (ctx.sender !== state.humanRoot && state.issuedBy[prior.toString()] !== ctx.sender) {
      throw new SimRevert("NotAuthorized", { caller: ctx.sender });
    }
    state.sessions[prior.toString()]!.revoked = true;
    emit(ctx, self, CONTRACT, "SessionRevoked", { sessionId: prior, by: ctx.sender });
  }

  const sessionId = state.nextSessionId++;
  const pinned: Address[] = [];
  let first: Address = ZERO_ADDRESS;
  for (const raw of allowedTargets) {
    const t = addr(raw);
    if (t === ZERO_ADDRESS) throw new SimRevert("ZeroAddress");
    if (pinned.includes(t)) continue;
    pinned.push(t);
    if (first === ZERO_ADDRESS) first = t;
  }
  state.sessionTargets[sessionId.toString()] = pinned;

  state.sessions[sessionId.toString()] = {
    agent,
    key,
    expiresAt,
    scopeMask,
    maxValue,
    allowedTarget: first,
    revoked: false,
    exists: true,
    windowStart,
    windowEnd,
  };
  state.issuedBy[sessionId.toString()] = ctx.sender;
  (state.agentGenerationOf ??= {})[sessionId.toString()] = orgRegistry.generationOf(ctx, agent);
  (state.byAgent[agent] ??= []).push(sessionId);
  (state.activeKeySession[agent] ??= {})[key] = sessionId;

  if (maxTotalValue !== 0n) {
    (state.valueBudgets ??= {})[sessionId.toString()] = { maxTotalValue, totalValue: 0n };
  }

  if (maxProposals !== 0n) {
    // windowStart 0 / count 0: the first recorded proposal opens the window.
    state.rateLimits[sessionId.toString()] = {
      maxProposals,
      ratePeriod,
      windowStart: 0n,
      count: 0n,
    };
  }

  emit(ctx, self, CONTRACT, "SessionIssued", {
    sessionId,
    agent,
    key,
    expiresAt,
    scopeMask,
    maxValue,
    allowedTarget: first,
  });
  if (pinned.length > 1) {
    emit(ctx, self, CONTRACT, "SessionTargetsPinned", { sessionId, targets: [...pinned] });
  }
  if (maxTotalValue !== 0n) {
    emit(ctx, self, CONTRACT, "SessionValueBudgetSet", { sessionId, maxTotalValue });
  }
  return sessionId;
}

export function revoke(ctx: Ctx, sessionId: bigint): void {
  const state = ctx.world.sessionRegistry;
  const rootOrGovernor = ctx.sender === state.humanRoot || isGovernor(ctx);
  if (!rootOrGovernor && ctx.sender !== state.issuer) {
    throw new SimRevert("NotAuthorized", { caller: ctx.sender });
  }
  const s = sessionAt(state, sessionId);
  if (!s.exists) throw new SimRevert("SessionNotFound", { sessionId });
  if (!rootOrGovernor && state.issuedBy[sessionId.toString()] !== ctx.sender) {
    throw new SimRevert("NotAuthorized", { caller: ctx.sender });
  }
  if (s.revoked) throw new SimRevert("AlreadyRevoked", { sessionId });
  state.sessions[sessionId.toString()]!.revoked = true;
  if (activeId(state, s.agent, s.key) === sessionId) {
    state.activeKeySession[s.agent]![s.key] = 0n;
  }
  emit(ctx, ctx.world.addresses.sessionRegistry, CONTRACT, "SessionRevoked", {
    sessionId,
    by: ctx.sender,
  });
}

export function isValid(ctx: Ctx, sessionId: bigint): boolean {
  const s = sessionAt(ctx.world.sessionRegistry, sessionId);
  if (!s.exists || s.revoked) return false;
  if (agentGenerationOf(ctx, sessionId) !== orgRegistry.generationOf(ctx, s.agent)) return false;
  return ctx.now < s.expiresAt;
}

/** `agentGenerationOf(sessionId)`: 0 for an unknown session. */
export function agentGenerationOf(ctx: Ctx, sessionId: bigint): bigint {
  return ctx.world.sessionRegistry.agentGenerationOf?.[sessionId.toString()] ?? 0n;
}

export function isKeyValid(ctx: Ctx, agent: Address, key: Address): boolean {
  const id = activeId(ctx.world.sessionRegistry, agent, key);
  if (id === 0n) return false;
  return isValid(ctx, id);
}

export function keyLimits(
  ctx: Ctx,
  agent: Address,
  key: Address,
): { valid: boolean; maxValue: bigint; allowedTarget: Address; scopeMask: bigint } {
  const none = { valid: false, maxValue: 0n, allowedTarget: ZERO_ADDRESS, scopeMask: 0n };
  const state = ctx.world.sessionRegistry;
  const id = activeId(state, agent, key);
  if (id === 0n) return none;
  const s = sessionAt(state, id);
  if (!isValid(ctx, id)) return none;
  return {
    valid: true,
    maxValue: s.maxValue,
    allowedTarget: s.allowedTarget,
    scopeMask: s.scopeMask,
  };
}

export function withinTimeWindow(ctx: Ctx, agent: Address, key: Address): boolean {
  const state = ctx.world.sessionRegistry;
  const id = activeId(state, agent, key);
  if (id === 0n) return true;
  const s = sessionAt(state, id);
  if (s.windowEnd === 0n) return true;
  const tod = ctx.now % ONE_DAY;
  return tod >= s.windowStart && tod < s.windowEnd;
}

export function recordProposal(ctx: Ctx, agent: Address, key: Address, value: bigint): void {
  const state = ctx.world.sessionRegistry;
  if (state.escalationRouter === ZERO_ADDRESS) return;
  if (ctx.sender !== state.escalationRouter) {
    throw new SimRevert("NotAuthorized", { caller: ctx.sender });
  }
  const id = activeId(state, agent, key);
  if (id === 0n) return;
  const b = state.valueBudgets?.[id.toString()];
  if (b && b.maxTotalValue !== 0n && value !== 0n) {
    if (b.totalValue + value > b.maxTotalValue) {
      throw new SimRevert("SessionTotalValueExceeded", {
        agent: addr(agent),
        key: addr(key),
        totalValue: b.totalValue,
        maxTotalValue: b.maxTotalValue,
      });
    }
    b.totalValue += value;
  }
  const r = state.rateLimits[id.toString()];
  if (!r || r.maxProposals === 0n) return;
  if (r.windowStart === 0n || ctx.now >= r.windowStart + r.ratePeriod) {
    // First proposal, or the prior window has elapsed: start a new one.
    r.windowStart = ctx.now;
    r.count = 1n;
  } else {
    r.count = checkedAdd(r.count, 1n, 32);
    if (r.count > r.maxProposals) {
      throw new SimRevert("RateLimitExceeded", {
        agent: addr(agent),
        key: addr(key),
        maxProposals: r.maxProposals,
      });
    }
  }
}

export function allowedTargetsOf(ctx: Ctx, sessionId: bigint): Address[] {
  return [...(ctx.world.sessionRegistry.sessionTargets[sessionId.toString()] ?? [])];
}

export function isTargetAllowed(ctx: Ctx, agent: Address, key: Address, target: Address): boolean {
  const state = ctx.world.sessionRegistry;
  const id = activeId(state, agent, key);
  if (id === 0n || !isValid(ctx, id)) return false;
  const pinned = state.sessionTargets[id.toString()] ?? [];
  if (pinned.length === 0) return true;
  return pinned.includes(addr(target));
}

export function sessionsOf(ctx: Ctx, agent: Address): bigint[] {
  return [...(ctx.world.sessionRegistry.byAgent[addr(agent)] ?? [])];
}

/** `sessions(id)`: the stored struct, or the zero struct for an unknown id. */
export function sessions(ctx: Ctx, sessionId: bigint): SessionState {
  return { ...sessionAt(ctx.world.sessionRegistry, sessionId) };
}

/** `valueBudgets(id)`: the stored ceiling and running total, or zeros when the session has none. */
export function valueBudgets(ctx: Ctx, sessionId: bigint): ValueBudgetState {
  return {
    ...(ctx.world.sessionRegistry.valueBudgets?.[sessionId.toString()] ?? {
      maxTotalValue: 0n,
      totalValue: 0n,
    }),
  };
}

/** `remainingValue(agent, key)`: max uint256 without a ceiling, 0 for a missing or invalid key. */
export function remainingValue(ctx: Ctx, agent: Address, key: Address): bigint {
  const state = ctx.world.sessionRegistry;
  const id = activeId(state, agent, key);
  if (id === 0n || !isValid(ctx, id)) return 0n;
  const b = state.valueBudgets?.[id.toString()];
  if (!b || b.maxTotalValue === 0n) return MAX_UINT256;
  return b.maxTotalValue - b.totalValue;
}

/** `rateLimits(id)`: the stored limit, or zeros when the session has none. */
export function rateLimits(ctx: Ctx, sessionId: bigint): RateLimitState {
  return {
    ...(ctx.world.sessionRegistry.rateLimits[sessionId.toString()] ?? {
      maxProposals: 0n,
      ratePeriod: 0n,
      windowStart: 0n,
      count: 0n,
    }),
  };
}

function requireAgentNode(ctx: Ctx, agent: Address): void {
  let node: orgRegistry.OrgNodeState;
  try {
    node = orgRegistry.getNode(ctx, agent);
  } catch {
    throw new SimRevert("IssuerAgentNotEligible", { agent });
  }
  if (!node.active || node.kind === orgRegistry.NodeKind.HumanRoot) {
    throw new SimRevert("IssuerAgentNotEligible", { agent });
  }
}

function isGovernor(ctx: Ctx): boolean {
  const governor = ctx.world.sessionRegistry.governor ?? ZERO_ADDRESS;
  return governor !== ZERO_ADDRESS && ctx.sender === governor;
}

function onlyGovernorOrUnboundRoot(ctx: Ctx): void {
  const state = ctx.world.sessionRegistry;
  const governor = state.governor ?? ZERO_ADDRESS;
  if (governor !== ZERO_ADDRESS) {
    if (ctx.sender !== governor) throw new SimRevert("NotAuthorized", { caller: ctx.sender });
  } else if (ctx.sender !== state.humanRoot) {
    throw new SimRevert("NotAuthorized", { caller: ctx.sender });
  }
}

function onlyRootOrIssuer(ctx: Ctx): void {
  const state = ctx.world.sessionRegistry;
  if (ctx.sender !== state.humanRoot && ctx.sender !== state.issuer) {
    throw new SimRevert("NotAuthorized", { caller: ctx.sender });
  }
}
