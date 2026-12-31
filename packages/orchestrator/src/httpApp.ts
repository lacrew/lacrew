/**
 * Orchestrator HTTP surface as a Hono app (node:http bootstrap in server.ts).
 * Mocked by default; onchain when ANVIL_RPC + PRIVATE_KEY are set.
 * Auth: bearer token on every route except GET /health when a token is set.
 */

import { Hono, type Context } from "hono";
import { listLacrewMcpTools, runMcpTool } from "@lacrew/adapter-agents-mcp";
import type { FlowDefinition } from "@lacrew/flows";
import {
  firstPartySkillPacks,
  getSkillPack,
  missingRequirements,
  type SkillPack,
} from "@lacrew/flows";
import {
  HEARTBEAT_MAX_ITEMS,
  HEARTBEAT_MIN_INTERVAL_MINUTES,
  HEARTBEAT_PRESETS,
  type CrewHeartbeat,
} from "@lacrew/flows";
import type { HeartbeatSurface } from "./heartbeat.js";
import {
  INFERENCE_BUDGET_WARN_RATIO,
  isInferenceBudgetExceeded,
  type InferenceBudget,
} from "@lacrew/flows";
import type { InferenceBudgetsSurface } from "./inferenceBudgets.js";
import { pnlToCsv } from "@lacrew/flows";
import type { PnlSurface } from "./pnl.js";
import {
  createSkillPacksSurface,
  readSkillPack,
  SkillPackRequirementsError,
  SkillPackTooLargeError,
} from "./skillPacks.js";
import {
  isSessionScope,
  ROOT_AUTH_ACTIONS,
  SESSION_SCOPES,
  type ApprovalAuthority,
  type OrgNode,
  type RootAuthAction,
  type RootProof,
  type SessionScope,
} from "@lacrew/core";
import type { RootAuthSurface } from "./rootAuth.js";
import {
  SafeApprovalRefusal,
  SafeApprovalReverted,
  type SafeApprovalSurface,
} from "./safeApproval.js";
import { ancestorsOf } from "./flowScope.js";
import { scopeOfThread } from "./conversation.js";
import { isApproverNarrativeMode } from "./agentControls.js";
import { TargetAbiError } from "./targetAbis.js";
import { isAuthorized } from "./auth.js";
import {
  CORS_PREFLIGHT_HEADERS,
  clampLimit,
  corsHeadersFor,
  parseBigInt,
  parseCorsOrigins,
  readBodyBounded,
  rejectsNonJsonBody,
} from "./httpGuards.js";
import { autoExecuteEnabled } from "./governanceSweep.js";
import { connectorPresets, presetPolicyTargetKey } from "./connectorPresets.js";
import { maskRpcUrl, parseWatchlist } from "./walletWatchlist.js";
import {
  checkMcpEgress,
  checkMcpEgressResolves,
  loadMcpEgressPolicyFromEnv,
  type McpEgressPolicy,
} from "./mcpEgress.js";
import type { ConnectorRegistry } from "./connectors.js";
import type { ConnectorAsksSurface } from "./connectorAsks.js";
import type { EvalRunnerSurface } from "./evalRunner.js";
import type { McpSecretsSurface } from "./mcpSecrets.js";
import {
  readExternalMcpScope,
  readExternalMcpServer,
  validateExternalMcpRule,
  type ExternalMcpRegistry,
  type ExternalMcpToolRule,
} from "./externalMcp.js";
import type { HumanGatesSurface } from "./humanGates.js";
import {
  CONNECTOR_WRITE_MODES,
  isConnectorWriteMode,
  parseModeScope,
  validateModeRoute,
  type ConnectorModeResolution,
  type ConnectorModesSurface,
} from "./connectorPolicy.js";
import { isPlanRequired, type PlanRequirementsSurface } from "./planRequired.js";
import type { CrewBindingsSurface } from "./crewBindings.js";
import { isDualControlRefused, type DualControlSurface } from "./dualControl.js";
import {
  DUAL_CONTROL_MODES,
  DUAL_CONTROL_REVIEWERS,
  DUAL_CONTROL_REVIEW_SCOPES,
  PLAN_REQUIRED_MODES,
  isDualControlReviewScope,
  isFlowWaiting,
  crewBindingScope,
  parseDualControlScope,
  parsePlanRequiredScope,
  parseReviewer,
  planRequiredScopeKey,
  dualControlScopeKey,
  type DualControlMode,
  type DualControlReviewScope,
  type PlanRequiredMode,
} from "@lacrew/flows";
import { FaucetError, type CrewRuntime, type NodeStackModuleSpec } from "./runtime.js";
import { PolicyDeniedError, policyDenialOf } from "@lacrew/sdk";
import { SandboxNeedsChainError, SimRevert } from "@lacrew/sdk/sandbox";
import { NotSandboxError, SandboxControlError } from "./sandboxLedger.js";
import type { McpToolBackend } from "@lacrew/adapter-agents-mcp";
import type { createFlowsSurface } from "./flows.js";
import { webhookMaxBodyBytes, type WebhookInputMap, type WebhookSurface } from "./webhooks.js";
import { describeEventSources } from "./eventSources.js";
import type { EventSourceId } from "./eventSources.js";
import type { QueueProvider } from "./queue/index.js";
import type { ModelProvider } from "./model/index.js";
import {
  InvalidEpochCronError,
  processEpochStatus,
  type EpochCadence,
  type EpochCadenceStatus,
} from "./epochCadence.js";

export interface OrchestratorAppOptions {
  runtime: CrewRuntime;
  queue: QueueProvider;
  model: ModelProvider;
  flows: ReturnType<typeof createFlowsSurface>;
  mcpBackend?: McpToolBackend;
  /** Absent when no connector is registered — the normal state, not an error. */
  connectors?: ConnectorRegistry;
  /** Write-mode rules (F2.24); absent in embedders that wired none. */
  connectorModes?: ConnectorModesSurface;
  /**
   * Persisted blueprint seat bindings (F2.25); absent in embedders that wired
   * none, in which case `/org` serves whatever role ids the chart already
   * carries — which for a self-host is none.
   */
  crewBindings?: CrewBindingsSurface;
  /** Plan-required rules (F2.31); absent in embedders that wired none. */
  planRequired?: PlanRequirementsSurface;
  /** Dual-control rules and reviews (F2.32); absent in embedders that wired none. */
  dualControl?: DualControlSurface;
  /** Attached third-party MCP servers (F2.30); absent when none is configured. */
  externalMcp?: ExternalMcpRegistry;
  /**
   * Sealed credentials those servers may read (F2.30). Absent leaves the routes
   * 503 rather than half-working: a workspace told its token was saved when
   * nothing stored it is worse than one told the feature is off.
   */
  mcpSecrets?: McpSecretsSurface;
  /** Eval suite runner (F2.29); absent in embedders that wired none. */
  evals?: EvalRunnerSurface;
  /** Pending and resolved ask-mode confirmations (F2.24). */
  connectorAsks?: ConnectorAsksSurface;
  /** Open and resolved blocking human gates (F2.27). */
  humanGates?: HumanGatesSurface;
  /** Absent when the embedder wired no queue-backed webhook surface. */
  webhooks?: WebhookSurface;
  /** Crew heartbeats (F2.21); absent in embedders that wired none. */
  heartbeats?: HeartbeatSurface;
  /** Inference & API cost budgets (F2.28); absent in embedders that wired none. */
  budgets?: InferenceBudgetsSurface;
  /** Crew / seat P&L (F2.33); absent in embedders that wired none. */
  pnl?: PnlSurface;
  /**
   * Root authorization for session revoke/rotate (F0.7). Absent, or present
   * with no configured root, leaves those routes ungated — reported on
   * `/health` and `GET /root-auth` so nobody has to guess which it is.
   */
  rootAuth?: RootAuthSurface;
  /**
   * The root Safe's own `execTransaction` path (F2.6 / F1.3). Present only for
   * a `safe-passkey` root, and required for one: without it a Safe root could
   * prove itself and still not be the sender the router demands.
   */
  safeApproval?: SafeApprovalSurface;
  mcpUseMock: boolean;
  authToken?: string;
  /**
   * Browser origins allowed to call this orchestrator directly. Unset = none:
   * no response carries CORS headers and no preflight succeeds. Defaults to
   * `LACREW_ORCH_CORS_ORIGINS`.
   */
  corsOrigins?: ReadonlySet<string>;
  /** Live DB reachability (checked once on boot). */
  isDbReady: () => boolean;
  isDbConfigured: () => boolean;
  /**
   * Fields added to `GET /health`, read on every call. A process serving many
   * orgs uses it to say which org this is and what it is not given.
   */
  healthExtra?: () => Record<string, unknown>;
  /**
   * The perimeter a caller-supplied URL is checked against. Defaults to the
   * process environment's; a process serving many orgs passes each org's own.
   */
  mcpEgress?: McpEgressPolicy;
  /** Whether due governance proposals are executed unprompted. Defaults to `LACREW_AUTO_EXECUTE`. */
  autoExecute?: boolean;
  /**
   * This org's own epoch cadence. Present when the process serves many orgs,
   * each on its own schedule and its own clock; absent, the queue's one epoch
   * schedule is this org's.
   */
  epochCadence?: EpochCadence;
}

/** JSON response with bigint-safe serialization (matches SDK return shapes). */
function sendJson(c: Context, body: unknown, status = 200): Response {
  return c.newResponse(
    JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
    status as 200,
    { "content-type": "application/json" },
  );
}

async function bodyOf<T>(c: Context): Promise<T> {
  return (await c.req.json().catch(() => ({}))) as T;
}

function msgOf(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

/** Map a trigger-management failure onto the status its cause deserves. */
function triggerErrorStatus(err: unknown): number {
  const msg = msgOf(err, "");
  if (msg === "flow_not_found" || msg === "webhook_trigger_not_found") return 404;
  // Sealing is a deployment gap, not a bad request: the operator's payload was
  // fine and the fix is an env var, so a 4xx would point them at the wrong file.
  if (msg === "webhook_sealing_unavailable" || msg === "webhook_secret_unreadable") return 503;
  return 400;
}

/** Map a heartbeat failure onto the status its cause deserves. */
function heartbeatErrorStatus(err: unknown): number {
  const msg = msgOf(err, "");
  if (msg === "heartbeat_not_found") return 404;
  // A tick already in flight is not a bad request and not a server fault: the
  // caller's config is fine and the same call succeeds once it finishes.
  if (msg === "heartbeat_already_running") return 409;
  return 400;
}

/** One standard cron field: `*`, numbers, ranges, lists, and steps. */
const CRON_FIELD = /^(\*|\d+(-\d+)?)(\/\d+)?(,(\*|\d+(-\d+)?)(\/\d+)?)*$/;

/**
 * Seats one `/connectors/modes?as=` may resolve at once.
 *
 * A desk a surface expands is a handful of people; a query naming hundreds is
 * a scrape, not a screen, and it would build a response quadratic in routes ×
 * seats. Refusing is better than truncating: a page told it received every
 * member would show a partial answer as the whole one.
 */
const MAX_MODE_SUBJECTS = 50;

const DAY_MS = 86_400_000;
/** Window `GET /usage/daily` opens when `?from=` is absent. */
const USAGE_DAILY_DEFAULT_DAYS = 30;
/** Widest window `GET /usage/daily` serves — a quarter, at one bucket a day. */
const USAGE_DAILY_MAX_DAYS = 92;

/** Cheap 5-field cron pre-check; the durable queue is the semantic backstop. */
function isValidCron(expr: string): boolean {
  const fields = expr.split(" ").filter(Boolean);
  return fields.length === 5 && fields.every((f) => CRON_FIELD.test(f));
}

export function createOrchestratorApp(options: OrchestratorAppOptions): Hono {
  const {
    runtime,
    queue,
    model,
    flows,
    mcpBackend,
    connectors,
    connectorModes,
    crewBindings,
    planRequired,
    dualControl,
    externalMcp,
    mcpSecrets,
    evals,
    connectorAsks,
    humanGates,
    webhooks,
    heartbeats,
    budgets,
    pnl,
    mcpUseMock,
    authToken,
    epochCadence,
  } = options;
  const corsOrigins = options.corsOrigins ?? parseCorsOrigins(process.env.LACREW_ORCH_CORS_ORIGINS);
  const app = new Hono();

  /** When the next scheduled epoch runs, and on which clock that is told. */
  const epochStatus = async (): Promise<EpochCadenceStatus> =>
    epochCadence ? epochCadence.status() : processEpochStatus(queue.status().epochSchedule ?? null);

  /** True only for a runtime built on the simulator; never inferred from a missing chain. */
  const sandboxed = runtime.ledger === "sandbox";

  /**
   * Every JSON object a sandbox serves says so. One place rather than a field
   * remembered per route: a simulated answer that reached a caller unlabelled
   * is how a simulation gets mistaken for a chain. Chain answers are served as
   * they are.
   */
  const jsonBig = (c: Context, body: unknown, status = 200): Response =>
    sendJson(
      c,
      sandboxed && body !== null && typeof body === "object" && !Array.isArray(body)
        ? { ...body, ledger: "sandbox" }
        : body,
      status,
    );

  /**
   * Root proofs and the Safe path belong to a chain. A sandbox verifies no
   * signature — there is no key behind its root — so neither surface is
   * consulted there, whatever the environment configured.
   */
  const rootAuth = sandboxed ? undefined : options.rootAuth;
  const safeApproval = sandboxed ? undefined : options.safeApproval;

  /**
   * The root's consent to one action.
   *
   * On a chain this is the configured proof, verified, or `unconfigured` when
   * the deployment set none. In a sandbox it is `simulated`: whoever may call
   * this orchestrator stands in for the root, and every response that rests on
   * it says so, so a simulated approval never reads as one a root signed.
   */
  const proveRoot = async (
    input: Parameters<RootAuthSurface["verify"]>[0],
  ): Promise<
    | { ok: true; via: "passkey" | "wallet" | "safe-passkey" | "unconfigured" | "simulated" }
    | Extract<Awaited<ReturnType<RootAuthSurface["verify"]>>, { ok: false }>
  > => {
    if (sandboxed) return { ok: true, via: "simulated" };
    return rootAuth ? rootAuth.verify(input) : { ok: true, via: "unconfigured" };
  };
  /** The marker a sandbox response carries wherever a chain would have asked for a signature. */
  const simulatedMark = sandboxed ? { simulated: true as const } : {};

  /**
   * A refusal that names the ledger, as a response: something only a chain can
   * do asked of a sandbox, a sandbox control asked of a chain, a bad control
   * argument, or a revert from the simulated contracts. Null for anything else.
   */
  const ledgerRefusal = (c: Context, err: unknown): Response | null => {
    if (err instanceof SandboxNeedsChainError) {
      return jsonBig(c, { error: "needs_chain", detail: err.message }, 409);
    }
    if (err instanceof NotSandboxError) {
      return jsonBig(
        c,
        {
          error: "not_sandbox",
          detail:
            "This orchestrator runs on a chain. The simulator's controls exist only under LACREW_MODE=sandbox.",
        },
        409,
      );
    }
    if (err instanceof SandboxControlError) {
      return jsonBig(c, { error: err.code, ...err.detail }, 400);
    }
    // A propose the policy denied names the module that denied it, on either
    // ledger: `denial` is null only when that module could not be found.
    const denial = policyDenialOf(err);
    const denied = denial === undefined ? {} : { verdict: "DENY" as const, denial };
    if (err instanceof SimRevert) {
      // The simulated contracts said no, by the same name the real ones would.
      return jsonBig(c, { error: err.errorName, reverted: true, simulated: true, ...denied }, 422);
    }
    if (err instanceof PolicyDeniedError) {
      return jsonBig(c, { error: err.errorName, reverted: true, ...denied }, 422);
    }
    return null;
  };

  /**
   * The seat's reporting line, nearest first — what a crew-scoped write rule
   * resolves through. An unreadable chart yields none, which falls back to the
   * workspace rule or the route's own default rather than to a guess.
   */
  const managersOf = async (agent: string): Promise<string[]> => {
    try {
      const nodes = (await runtime.getClient().getOrgTree()) as OrgNode[];
      return [...ancestorsOf(nodes, agent)];
    } catch {
      return [];
    }
  };

  /**
   * The write mode every registered write route resolves to, for each seat.
   *
   * The chart is read **once** for the whole batch: the answer for a desk's
   * members is the same walk repeated, and re-reading the org per seat would
   * make the cost of an honest screen grow with the size of the team it is
   * being honest about. An unreadable chart yields no ancestors, so every seat
   * falls back to the workspace rule or the route's default rather than to a
   * guess about who manages whom.
   */
  const resolveModesFor = async (
    seats: readonly string[],
    modes: ConnectorModesSurface,
  ): Promise<
    Array<{
      principal: string;
      managers: string[];
      routes: Array<{ route: string } & ConnectorModeResolution>;
    }>
  > => {
    let nodes: OrgNode[] = [];
    try {
      nodes = (await runtime.getClient().getOrgTree()) as OrgNode[];
    } catch {
      nodes = [];
    }
    const writes = (connectors?.list() ?? []).flatMap((connector) =>
      connector.routes
        .filter((route) => route.effect === "write")
        .map((route) => ({ connectorId: connector.id, route })),
    );
    return seats.map((principal) => {
      const managers = [...ancestorsOf(nodes, principal)];
      const subject = { principal, managers };
      return {
        principal,
        managers,
        routes: writes.map(({ connectorId, route }) => ({
          route: `${connectorId}.${route.name}`,
          ...modes.resolve(route, connectorId, subject),
        })),
      };
    });
  };

  /**
   * Settle one intent as the root Safe (F2.6 / F1.3).
   *
   * Two honest answers, never a third. When this deployment may broadcast on
   * this chain, the Safe transaction goes out and the result is an ordinary
   * resolve. When it may not, the built transaction comes back with a 409 and
   * **nothing is recorded** — the caller's wallet is the sender, and reporting a
   * spend as settled because we handed someone a transaction is how an approver
   * comes to believe money moved that did not.
   */
  const resolveThroughSafe = async (
    c: Context,
    input: {
      safeApproval: SafeApprovalSurface;
      intentId: string;
      approved: boolean;
      awaitingApprover: `0x${string}` | null;
      proof: Extract<RootProof, { kind: "passkey" }>;
      authorizedBy: string;
    },
  ): Promise<Response> => {
    let submitted: Awaited<ReturnType<SafeApprovalSurface["submit"]>>;
    try {
      submitted = await input.safeApproval.submit({
        intentId: input.intentId,
        approved: input.approved,
        awaitingApprover: input.awaitingApprover,
        proof: input.proof,
      });
    } catch (err) {
      // A refusal is something the operator can answer — a stale assertion, a
      // Safe that is not theirs, a chain waiting on someone else. Anything else
      // is this orchestrator's problem, and says so with a different status.
      if (err instanceof SafeApprovalReverted) {
        // Mined and reverted: nothing was approved, and this orchestrator's
        // relayer still paid for it.
        await runtime.recordTransactionGas(err.txHash, {
          kind: "safe resolve relay",
          payer: "orchestrator",
        });
        return jsonBig(c, { error: err.message.split("\n")[0], txHash: err.txHash }, 502);
      }
      const status = err instanceof SafeApprovalRefusal ? 401 : 502;
      return jsonBig(c, { error: msgOf(err, "safe_exec_failed").split("\n")[0] }, status);
    }

    if (!submitted.sent) {
      return jsonBig(
        c,
        {
          error: "safe_exec_unsigned",
          detail:
            "This orchestrator relays on no chain, so the root Safe's transaction is yours to send. " +
            "Broadcast it, then POST /intents/confirm.",
          safeTxHash: submitted.safeTxHash,
          transaction: {
            to: submitted.execution.to,
            data: submitted.execution.data,
            value: submitted.execution.value.toString(),
          },
        },
        409,
      );
    }

    const sent = submitted;
    const result = await runtime.resolveThroughSafe(
      input.intentId,
      input.approved,
      input.safeApproval.safeAddress,
      input.authorizedBy,
      async () => {
        // The relayer key is this orchestrator's own, so this is its gas.
        await runtime.recordTransactionGas(sent.txHash, {
          kind: "safe resolve relay",
          payer: "orchestrator",
        });
        return sent.txHash;
      },
    );
    return jsonBig(c, {
      ...result,
      authorizedBy: input.authorizedBy,
      approver: input.safeApproval.safeAddress,
      safeTxHash: sent.safeTxHash,
    });
  };

  app.use("*", async (c, next) => {
    const cors = corsHeadersFor(c.req.header("origin"), corsOrigins);
    if (c.req.method === "OPTIONS") {
      // A preflight from an origin that is not allowed gets no CORS headers at
      // all, which is how the browser learns to refuse the actual request.
      return c.newResponse(null, 204, { ...cors, ...(cors.vary ? CORS_PREFLIGHT_HEADERS : {}) });
    }
    if (rejectsNonJsonBody(c)) {
      return jsonBig(c, { error: "content_type_must_be_json" }, 415);
    }
    // Health stays open so pools/load balancers can probe without the token.
    // Hook deliveries too: a webhook producer is an external system that has
    // the trigger's HMAC secret and no reason to hold the operator's bearer
    // token. `POST /hooks/:id` authenticates every request against that
    // signature and rejects an unsigned one — it is not an unauthenticated
    // route, it is one authenticated by a different, narrower credential.
    const isHookDelivery = c.req.method === "POST" && c.req.path.startsWith("/hooks/");
    if (authToken && !isHookDelivery && !(c.req.method === "GET" && c.req.path === "/health")) {
      if (!isAuthorized(c.req.header("authorization"), authToken)) {
        return jsonBig(c, { error: "unauthorized" }, 401);
      }
    }
    // A sandbox write is answered once its state is stored, and a write that
    // lost the version check to another process is reported as lost: its state
    // was discarded in favour of the stored one, so a 200 would be a lie.
    const sandbox = runtime.sandbox;
    const conflictsBefore = sandbox?.conflicts ?? 0;
    await next();
    if (sandbox && c.req.method !== "GET") {
      // Before the answer leaves: what the simulator did in this call is in
      // the stored trail, not only in this process's memory.
      await runtime.settleSandboxTrail();
      await sandbox.flush();
      if (sandbox.conflicts !== conflictsBefore) {
        c.res = jsonBig(
          c,
          {
            error: "sandbox_conflict",
            detail:
              "Another process wrote this sandbox first. Its state stands and this call was discarded; read the state again before retrying.",
          },
          409,
        );
      }
    }
    for (const [name, value] of Object.entries(cors)) c.res.headers.set(name, value);
  });

  app.onError(
    (err, c) => ledgerRefusal(c, err) ?? jsonBig(c, { error: err.message || "unknown" }, 500),
  );
  app.notFound((c) => jsonBig(c, { error: "not_found" }, 404));

  app.get("/health", async (c) =>
    jsonBig(c, {
      ok: true,
      service: "lacrew-orchestrator",
      // Derived, not asserted: a caller checking this field is asking whether
      // it can trust the data, and the runtime is the only thing that knows.
      mocked: runtime.mode === "mock",
      mode: runtime.mode,
      // Which ledger answers: `chain`, `sandbox` (simulated, enforced by no
      // contract), or null for the test client.
      ledger: runtime.ledger,
      chainId: runtime.chainId,
      // A sandbox has no chain to reach, and says so instead of claiming one.
      chain: sandboxed
        ? { reachable: false, chainId: null }
        : { reachable: true, chainId: runtime.chainId },
      ...(runtime.sandbox
        ? {
            sandbox: {
              simulated: true,
              version: runtime.sandbox.version,
              store: runtime.sandbox.storeName,
              clockOffsetSeconds: runtime.sandbox.clockOffset,
            },
          }
        : {}),
      db: { configured: options.isDbConfigured(), ready: options.isDbReady() },
      queue: queue.status(),
      // A deployment that believes revoke is root-anchored and is not needs to
      // learn it from its own health check, not from an incident.
      rootAuth: {
        ...(rootAuth?.status() ?? { required: false, kind: null, configError: null }),
        ...simulatedMark,
      },
      model: { provider: model.name },
      mcp: {
        tools: listLacrewMcpTools().length,
        useMock: mcpUseMock,
        // Whether this process considers itself shared, and what that means for
        // attaching a server. An operator debugging "attach is refused" should
        // find the answer on the health check rather than in the source.
        ...(externalMcp
          ? {
              external: {
                servers: externalMcp.list().length,
                ...externalMcp.egress(),
              },
            }
          : {}),
      },
      flows: {
        saved: (await flows.list()).length,
        templates: flows.templates().length,
        store: flows.storeName,
      },
      webhooks: webhooks
        ? {
            triggers: webhooks.list().length,
            enabled: webhooks.list().filter((t) => t.enabled).length,
            store: webhooks.storeName,
            maxBodyBytes: webhookMaxBodyBytes(),
          }
        : { triggers: 0, store: null },
      heartbeats: heartbeats
        ? {
            configured: heartbeats.list().length,
            enabled: heartbeats.list().filter((h) => h.enabled).length,
            store: heartbeats.storeName,
          }
        : { configured: 0, store: null },
      // Counts, and how many of them actually bite. An `enabled` budget that is
      // `soft` bounds nothing on its own, so reporting one number would let a
      // deployment read as protected when nothing would ever be refused.
      budgets: budgets
        ? await (async () => {
            const views = await budgets.list();
            const on = views.filter((v) => v.budget.enabled);
            return {
              configured: views.length,
              enabled: on.length,
              hard: on.filter((v) => v.budget.policy === "hard").length,
              warning: on.filter((v) => v.status.state === "warning").length,
              exceeded: on.filter((v) => v.status.state === "exceeded").length,
              store: budgets.storeName,
            };
          })()
        : { configured: 0, store: null },
      auth: { required: Boolean(authToken) },
      audit: { persisted: options.isDbReady() },
      governance: { autoExecute: options.autoExecute ?? autoExecuteEnabled() },
      // The schedule the next epoch runs on and when that is: what a caller
      // needs to offer "skip to the next pay period" on a sandbox.
      epoch: await epochStatus(),
      runtimeStore: runtime.runtimeStoreName,
      ...options.healthExtra?.(),
    }),
  );

  app.post("/model/complete", async (c) => {
    const body = await bodyOf<{
      system?: string;
      prompt?: string;
      model?: string;
      /** Who to charge (F2.28). Unattributed calls are still metered. */
      crewId?: string;
      agentId?: string;
    }>(c);
    if (!body.prompt?.trim()) return jsonBig(c, { error: "prompt_required" }, 400);
    try {
      const result = await model.complete({
        system: body.system,
        prompt: body.prompt,
        model: body.model,
        meta: {
          ...(body.crewId ? { crewId: body.crewId } : {}),
          ...(body.agentId ? { agentId: body.agentId } : {}),
        },
      });
      return jsonBig(c, { ...result, provider: model.name });
    } catch (err) {
      // 429, not 400: the request is well-formed and the same call succeeds
      // once the cap is raised or the period rolls. The code is the stable one
      // flows and MCP see, so a caller branches on one string everywhere.
      if (isInferenceBudgetExceeded(err)) {
        return jsonBig(
          c,
          {
            error: err.code,
            scopeKey: err.scopeKey,
            dimension: err.dimension,
            periodKey: err.periodKey,
          },
          429,
        );
      }
      throw err;
    }
  });

  /**
   * The tools an agent can actually call: the first-party `lacrew_*` set, plus
   * whatever external MCP tools are allowlisted **for that seat** (`?as=`).
   *
   * Served together because that union is the honest answer to "what can this
   * agent do", and a surface that listed only the first-party half would tell
   * an operator their crew cannot reach GitHub while it merges pull requests.
   */
  app.get("/mcp/tools", async (c) => {
    const as = c.req.query("as");
    const subject = as ? { principal: as, managers: await managersOf(as) } : {};
    return jsonBig(c, {
      tools: listLacrewMcpTools(),
      external: externalMcp?.toolNames(subject) ?? [],
      useMock: mcpUseMock,
      mode: runtime.mode,
    });
  });

  /* ——— external MCP servers (F2.30) ——— */

  /**
   * Attached servers, their tools, and what each one resolves to for a seat.
   *
   * `?as=` for the same reason `/connectors` takes it: the workspace's answer is
   * the one nobody's flow runs under once a single seat overrides it. Every
   * response is credential-free by construction — the auth block names env vars
   * and says whether they are set, and nothing here can read a value.
   */
  app.get("/mcp/servers", async (c) => {
    if (!externalMcp) return jsonBig(c, { error: "external_mcp_unavailable" }, 503);
    const as = c.req.query("as");
    const subject = as ? { principal: as, managers: await managersOf(as) } : {};
    return jsonBig(c, {
      servers: externalMcp.describe(subject),
      rules: externalMcp.rules(),
      modes: CONNECTOR_WRITE_MODES,
      // Where this process may reach at all, so a setup form can say "your
      // operator allows these hosts" instead of offering a field that will be
      // refused after the operator has typed a URL into it.
      egress: externalMcp.egress(),
    });
  });

  /**
   * Attach a server — or replace one under the same id — without a restart.
   *
   * Two refusals matter here and read differently on purpose. An invalid config
   * is a 400: the operator wrote something this runtime cannot use. An **egress**
   * refusal is a 403: the config is fine and this deployment will not reach it,
   * which is a policy answer and names which rule said no.
   *
   * Attaching admits nothing. Discovery runs immediately and every tool it
   * finds is recorded blocked, exactly as a boot-configured server's are, so
   * "attached" and "callable" stay two separate decisions.
   */
  app.post("/mcp/servers/attach", async (c) => {
    if (!externalMcp) return jsonBig(c, { error: "external_mcp_unavailable" }, 503);
    const body = await bodyOf<{ server?: unknown }>(c);
    const read = readExternalMcpServer(body.server ?? body);
    if (!read.server) return jsonBig(c, { error: "invalid_mcp_server", errors: read.errors }, 400);
    try {
      const result = await externalMcp.attach(read.server);
      runtime.recordAudit({
        type: "ExternalMcpServerChanged",
        at: new Date().toISOString(),
        payload: {
          server: result.server.id,
          action: "attached",
          transport: result.server.transport,
          endpoint: result.server.endpoint,
          ...(read.server.owner ? { owner: read.server.owner } : {}),
          // Named, not counted: an operator reading the trail needs to know
          // which tools arrived blocked to decide what to allow next.
          blocked: result.refresh.added,
        },
      });
      return jsonBig(c, {
        server: result.server,
        refresh: result.refresh,
        rules: externalMcp.rules(),
      });
    } catch (err) {
      const message = msgOf(err, "mcp_attach_failed");
      return jsonBig(c, { error: message }, message.startsWith("mcp_egress_denied") ? 403 : 400);
    }
  });

  /**
   * Detach a runtime-attached server. A boot-configured one is refused (409):
   * env is its source of truth, and a removal the next restart undoes would be
   * a lie told by a 200.
   *
   * Tool records survive a detach on purpose. A server re-attached under the
   * same id must not come back with a tool silently still admitted, so the
   * records stay and the re-attached server's tools resolve against them —
   * the alternative is an operator's `deny` disappearing because somebody
   * detached and re-attached.
   */
  app.post("/mcp/servers/detach", async (c) => {
    if (!externalMcp) return jsonBig(c, { error: "external_mcp_unavailable" }, 503);
    const body = await bodyOf<{ server?: string }>(c);
    const server = body.server?.trim();
    if (!server) return jsonBig(c, { error: "server_required" }, 400);
    const as = c.req.query("as");
    const subject = as ? { principal: as, managers: await managersOf(as) } : {};
    try {
      const detached = await externalMcp.detach(server, subject);
      if (!detached) return jsonBig(c, { error: `unknown_mcp_server:${server}` }, 404);
      runtime.recordAudit({
        type: "ExternalMcpServerChanged",
        at: new Date().toISOString(),
        payload: { server, action: "detached" },
      });
      return jsonBig(c, { detached: true, server });
    } catch (err) {
      const message = msgOf(err, "mcp_detach_failed");
      return jsonBig(
        c,
        { error: message },
        message.startsWith("mcp_server_is_boot_config") ? 409 : 400,
      );
    }
  });

  /**
   * Re-read tool lists. Newly seen tools are recorded **disabled**, so a
   * refresh can never widen what a crew may call — it only makes the gap
   * visible ("3 new tools blocked"). Omit `server` to sweep every one.
   */
  app.post("/mcp/servers/refresh", async (c) => {
    if (!externalMcp) return jsonBig(c, { error: "external_mcp_unavailable" }, 503);
    const body = await bodyOf<{ server?: string }>(c);
    const as = c.req.query("as");
    const subject = as ? { principal: as, managers: await managersOf(as) } : {};
    try {
      const results = await externalMcp.refresh(body.server?.trim() || undefined, subject);
      for (const result of results) {
        if (!result.ok) continue;
        runtime.recordAudit({
          type: "ExternalMcpDiscovered",
          at: new Date().toISOString(),
          payload: {
            server: result.server,
            added: result.added.length,
            removed: result.removed.length,
            blocked: result.added,
          },
        });
      }
      return jsonBig(c, { results });
    } catch (err) {
      return jsonBig(c, { error: msgOf(err, "mcp_refresh_failed") }, 400);
    }
  });

  /** Reachability check for a setup drawer: does it answer, and with how many tools. */
  app.post("/mcp/servers/ping", async (c) => {
    if (!externalMcp) return jsonBig(c, { error: "external_mcp_unavailable" }, 503);
    const body = await bodyOf<{ server?: string }>(c);
    if (!body.server?.trim()) return jsonBig(c, { error: "server_required" }, 400);
    const pingAs = c.req.query("as");
    const pingSubject = pingAs ? { principal: pingAs, managers: await managersOf(pingAs) } : {};
    try {
      return jsonBig(c, await externalMcp.ping(body.server.trim(), pingSubject));
    } catch (err) {
      return jsonBig(c, { error: msgOf(err, "unknown_mcp_server") }, 404);
    }
  });

  /**
   * Store or replace a credential an attached server may read.
   *
   * The one route in this feature that takes a *value*, and it exists because
   * on a shared worker the workspace attaching a server cannot set an
   * environment variable. Everything about it is shaped by that:
   *
   * - The value is sealed before it is stored and is **never** returned by any
   *   route, including this one. The response carries the ref and the last four
   *   characters, which is what an operator needs to tell one token from another.
   * - With no sealing key configured the write is **refused** (503), not stored
   *   in cleartext. A customer credential in a database column is the outcome
   *   this exists to prevent.
   * - It is scoped: a secret belongs to the owner that wrote it, and only a
   *   server with that owner resolves it. Two workspaces may both call their
   *   token `gh` without either reaching the other's.
   */
  app.put("/mcp/secrets", async (c) => {
    if (!mcpSecrets) return jsonBig(c, { error: "external_mcp_unavailable" }, 503);
    const body = await bodyOf<{ ref?: string; value?: string; owner?: unknown }>(c);
    const ref = body.ref?.trim() ?? "";
    const value = typeof body.value === "string" ? body.value : "";
    if (!ref || !value) return jsonBig(c, { error: "ref_and_value_required" }, 400);
    const owner = body.owner === undefined ? undefined : readExternalMcpScope(body.owner);
    if (body.owner !== undefined && !owner) {
      return jsonBig(c, { error: "owner must be crew:<ref> or agent:<ref>" }, 400);
    }
    try {
      const secret = await mcpSecrets.put({
        ref,
        value,
        ...(owner && owner.level !== "workspace" ? { owner } : {}),
      });
      runtime.recordAudit({
        type: "ExternalMcpSecretChanged",
        at: secret.at,
        payload: {
          action: "set",
          ref: secret.ref,
          // The hint, never the value: enough to say which credential is
          // installed, useless to anyone who reads the trail.
          hint: secret.hint,
          ...(secret.owner ? { owner: secret.owner } : {}),
        },
      });
      return jsonBig(c, { secret });
    } catch (err) {
      const message = msgOf(err, "mcp_secret_failed");
      return jsonBig(
        c,
        { error: message },
        message.startsWith("mcp_secret_sealing_unavailable") ? 503 : 400,
      );
    }
  });

  /** Refs and hints for one owner. There is no route that returns a value. */
  app.get("/mcp/secrets", async (c) => {
    if (!mcpSecrets) return jsonBig(c, { error: "external_mcp_unavailable" }, 503);
    const owner = c.req.query("owner");
    let ownerJson: unknown;
    try {
      ownerJson = owner ? JSON.parse(owner) : undefined;
    } catch {
      return jsonBig(c, { error: "owner_must_be_json" }, 400);
    }
    const scope = ownerJson !== undefined ? readExternalMcpScope(ownerJson) : undefined;
    return jsonBig(c, { secrets: mcpSecrets.describe(scope) });
  });

  /**
   * Forget a credential. The server that referenced it keeps its config and
   * starts failing with `mcp_missing_credential`, which is the honest state —
   * silently continuing on a token nobody has is the alternative.
   */
  app.post("/mcp/secrets/remove", async (c) => {
    if (!mcpSecrets) return jsonBig(c, { error: "external_mcp_unavailable" }, 503);
    const body = await bodyOf<{ ref?: string; owner?: unknown }>(c);
    const ref = body.ref?.trim() ?? "";
    if (!ref) return jsonBig(c, { error: "ref_required" }, 400);
    const owner = body.owner === undefined ? undefined : readExternalMcpScope(body.owner);
    if (body.owner !== undefined && !owner) {
      return jsonBig(c, { error: "owner must be crew:<ref> or agent:<ref>" }, 400);
    }
    const removed = await mcpSecrets.remove(
      ref,
      owner && owner.level !== "workspace" ? owner : undefined,
    );
    if (!removed) return jsonBig(c, { error: `unknown_mcp_secret:${ref}` }, 404);
    runtime.recordAudit({
      type: "ExternalMcpSecretChanged",
      at: new Date().toISOString(),
      payload: { action: "cleared", ref, ...(owner ? { owner } : {}) },
    });
    return jsonBig(c, { cleared: true, ref });
  });

  /**
   * Allow, disable, or re-mode one tool. `enabled` absent **clears** the record
   * at that scope, which is not the same as disabling it: clearing drops an
   * exception so the tool inherits again, while `enabled: false` pins the
   * refusal at this scope.
   *
   * A wildcard (`tool: "*"`) is refused unless it narrows — a rule that admitted
   * every tool a server publishes would undo the one property this feature is
   * built on.
   */
  app.put("/mcp/servers/tools", async (c) => {
    if (!externalMcp) return jsonBig(c, { error: "external_mcp_unavailable" }, 503);
    const body = await bodyOf<{
      scope?: unknown;
      server?: string;
      tool?: string;
      enabled?: boolean | null;
      effect?: string;
      mode?: string;
    }>(c);
    // An omitted scope is the workspace. A *malformed* one is a 400 rather than
    // the same default: silently widening a rule somebody meant for one seat
    // into one for the whole workspace is the wrong direction to fail in.
    const scope =
      body.scope === undefined ? { level: "workspace" as const } : parseModeScope(body.scope);
    if (!scope)
      return jsonBig(c, { error: "scope must be workspace, crew:<ref>, or agent:<ref>" }, 400);
    const server = body.server?.trim() ?? "";
    const tool = body.tool?.trim() ?? "";
    if (!server || !tool) return jsonBig(c, { error: "server_and_tool_required" }, 400);

    if (body.enabled === null || body.enabled === undefined) {
      const cleared = await externalMcp.clearTool(scope, server, tool);
      if (cleared) {
        runtime.recordAudit({
          type: "ExternalMcpToolPolicyChanged",
          at: new Date().toISOString(),
          payload: { scope, server, tool, action: "cleared" },
        });
      }
      return jsonBig(c, { cleared, rules: externalMcp.rules() });
    }

    const rule: ExternalMcpToolRule = {
      scope,
      server,
      tool,
      enabled: body.enabled === true,
      ...(body.effect === "read" || body.effect === "write" ? { effect: body.effect } : {}),
      ...(body.mode ? { mode: body.mode as ExternalMcpToolRule["mode"] } : {}),
    };
    const invalid = validateExternalMcpRule(rule);
    if (invalid.length > 0) return jsonBig(c, { error: invalid.join("; ") }, 400);
    if (rule.mode && !isConnectorWriteMode(rule.mode)) {
      return jsonBig(c, { error: `mode must be ${CONNECTOR_WRITE_MODES.join(" | ")}` }, 400);
    }
    const ruleAs = c.req.query("as");
    const ruleSubject = ruleAs ? { principal: ruleAs, managers: await managersOf(ruleAs) } : {};
    try {
      const record = await externalMcp.setTool(rule, ruleSubject);
      runtime.recordAudit({
        type: "ExternalMcpToolPolicyChanged",
        at: record.at,
        payload: {
          scope,
          server,
          tool,
          enabled: record.enabled,
          ...(record.effect ? { effect: record.effect } : {}),
          ...(record.mode ? { mode: record.mode } : {}),
          action: record.enabled ? "allowed" : "disabled",
        },
      });
      return jsonBig(c, { rule: record, rules: externalMcp.rules() });
    } catch (err) {
      const message = msgOf(err, "invalid_mcp_tool_rule");
      return jsonBig(c, { error: message }, message.startsWith("unknown_mcp_server") ? 404 : 400);
    }
  });

  /**
   * Wiring state for the external surfaces this orchestrator can reach.
   *
   * An operator surface has no other way to answer "is GitHub actually hooked
   * up?" — connectors are env-configured, so a control plane could only guess.
   * The response carries route shapes, which env vars each connector reads,
   * and whether they are set; never a credential value, and never a token. It
   * also lists the presets that ship but are not registered, because "you
   * could add this" and "this is wired" are different answers and a catalog
   * that conflates them is how an operator thinks a crew can merge when it
   * cannot.
   */
  app.get("/connectors", async (c) => {
    // `?as=` asks the question an operator actually has: what mode would *this
    // seat* run under. Without it the answer is the workspace's, which is the
    // one nobody's flow runs under once a single override exists. The chart is
    // read for the same reason: a crew rule applies through the reporting line,
    // so resolving without the ancestors would show a rule that does not exist.
    const as = c.req.query("as");
    const registered =
      connectors?.describe(as ? { principal: as, managers: await managersOf(as) } : {}) ?? [];
    const live = new Set(registered.map((r) => r.id));
    return jsonBig(c, {
      connectors: registered,
      available: connectorPresets
        .filter((p) => !live.has(p.id))
        .map((p) => ({
          id: p.id,
          title: p.title,
          summary: p.summary,
          // Null rather than absent, with the note beside it: a preset whose
          // host is the operator's own (a Ghost blog) will not build without
          // one, and a catalog that simply omitted the field would read as
          // "no base URL needed".
          baseUrl: p.baseUrl ?? null,
          ...(p.baseUrl === undefined ? { baseUrlRequired: true, baseUrlNote: p.baseUrlNote } : {}),
          ...(p.headers ? { headers: p.headers } : {}),
          auth: p.auth,
          routes: p.routes.map((r) => ({
            name: r.name,
            method: r.method,
            path: r.path,
            ...(r.description ? { description: r.description } : {}),
            effect: r.effect,
            params: r.params ?? [],
            requiresPolicyTarget: Boolean(r.policyTarget?.required),
            ...(r.policyTarget ? { policyTargetNote: r.policyTarget.note } : {}),
            // The name the address is bound under, which is the route's own
            // unless several share one authority. A catalog that printed the
            // route name there would hand back a command that fails at boot.
            ...(presetPolicyTargetKey(r) ? { policyTargetName: presetPolicyTargetKey(r) } : {}),
            // A write that lands on a branch will not register until the
            // operator names which ones, so the catalog's command has to carry
            // the flag. Leaving it out would print a line that fails at boot.
            ...(r.guards?.branchArg ? { requiresBranchAllowlist: true } : {}),
            // The mode this route would ship with, so the catalog says what
            // registering it actually turns on rather than leaving an operator
            // to discover their first merge stopped for a question.
            defaultMode: r.effect === "write" ? (r.mode ?? "auto") : null,
          })),
        })),
      mode: runtime.mode,
    });
  });

  /* ——— connector write policy (F2.24) ——— */

  /**
   * The rules narrowing write routes, and the vocabulary a UI renders.
   *
   * Served whole rather than per-connector: a rule may name a route whose
   * connector is not registered in this process, and hiding those would make an
   * operator's own configuration invisible to them.
   *
   * `?as=<address>[,<address>…]` also answers the question a surface actually
   * has — "what does *this* seat run under, and did anyone here decide that?" —
   * by resolving every registered write route the way a call would, against the
   * live chart. Several seats at once because a rule is addressed by one node
   * while an operator thinks in desks: expanding a team to its members is a
   * list of seats, and asking one request per member would make the honest
   * version of that screen the slow one. The reporting line comes back too, so
   * a surface can name the ancestor a mode was inherited from rather than
   * printing "inherited" and leaving the operator to guess from where.
   */
  app.get("/connectors/modes", async (c) => {
    if (!connectorModes) return jsonBig(c, { error: "connector_modes_unavailable" }, 503);
    const seats = (c.req.query("as") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (seats.length > MAX_MODE_SUBJECTS) {
      return jsonBig(c, { error: `at most ${MAX_MODE_SUBJECTS} seats per request` }, 400);
    }
    return jsonBig(c, {
      rules: connectorModes.list(),
      modes: CONNECTOR_WRITE_MODES,
      ...(seats.length ? { effective: await resolveModesFor(seats, connectorModes) } : {}),
    });
  });

  /**
   * Set or clear one rule. `mode` absent clears it, falling the route back to
   * what it inherits — which is not the same as setting `auto`, and the two are
   * kept distinct so an operator can remove an exception rather than pin it.
   */
  app.put("/connectors/modes", async (c) => {
    if (!connectorModes) return jsonBig(c, { error: "connector_modes_unavailable" }, 503);
    const body = await bodyOf<{ scope?: unknown; route?: string; mode?: string | null }>(c);
    const scope = parseModeScope(body.scope);
    if (!scope) return jsonBig(c, { error: "scope_required" }, 400);
    const route = body.route?.trim() ?? "";
    const invalid = validateModeRoute(route);
    if (invalid) return jsonBig(c, { error: invalid }, 400);

    if (body.mode === null || body.mode === undefined) {
      const cleared = await connectorModes.clear(scope, route);
      if (cleared) {
        runtime.recordAudit({
          type: "ConnectorWritePolicyChanged",
          at: new Date().toISOString(),
          payload: { scope, route, mode: null, action: "cleared" },
        });
      }
      return jsonBig(c, { cleared, rules: connectorModes.list() });
    }
    if (!isConnectorWriteMode(body.mode)) {
      return jsonBig(c, { error: `mode must be ${CONNECTOR_WRITE_MODES.join(" | ")}` }, 400);
    }
    try {
      const rule = await connectorModes.set({ scope, route, mode: body.mode });
      runtime.recordAudit({
        type: "ConnectorWritePolicyChanged",
        at: rule.at,
        payload: { scope, route, mode: rule.mode, action: "set" },
      });
      return jsonBig(c, { rule, rules: connectorModes.list() });
    } catch (err) {
      return jsonBig(c, { error: msgOf(err, "invalid_connector_mode") }, 400);
    }
  });

  /* ——— plan-required mode (F2.31) ——— */

  /**
   * The requirements in force, and the vocabulary a UI renders.
   *
   * `?as=<address>` also answers the question an operator actually has — "what
   * does *this* seat run under?" — by resolving the rules the way a call would,
   * so an inherited setting is legible without re-implementing precedence in a
   * dashboard.
   */
  app.get("/plan-required", async (c) => {
    if (!planRequired) return jsonBig(c, { error: "plan_required_unavailable" }, 503);
    const as = c.req.query("as")?.trim();
    return jsonBig(c, {
      rules: planRequired.list(),
      modes: PLAN_REQUIRED_MODES,
      ...(as
        ? { effective: planRequired.resolve({ principal: as, managers: await managersOf(as) }) }
        : {}),
    });
  });

  /**
   * Set or clear the rule at one scope. `mode` absent clears it, falling the
   * scope back to what it inherits — distinct from setting `off`, which pins it
   * against a broader rule someone adds later.
   */
  app.put("/plan-required", async (c) => {
    if (!planRequired) return jsonBig(c, { error: "plan_required_unavailable" }, 503);
    const body = await bodyOf<{
      scope?: unknown;
      mode?: string | null;
      windowMs?: number;
      minPlanChars?: number;
      acceptUpstreamPlan?: boolean;
    }>(c);
    const scope = parsePlanRequiredScope(body.scope);
    if (!scope) return jsonBig(c, { error: "scope_required" }, 400);

    if (body.mode === null || body.mode === undefined) {
      const cleared = await planRequired.clear(scope);
      if (cleared) {
        runtime.recordAudit({
          type: "PlanRequiredChanged",
          at: new Date().toISOString(),
          payload: { scope: planRequiredScopeKey(scope), mode: null, action: "cleared" },
        });
      }
      return jsonBig(c, { cleared, rules: planRequired.list() });
    }
    try {
      const rule = await planRequired.set({
        scope,
        mode: body.mode as PlanRequiredMode,
        ...(typeof body.windowMs === "number" ? { windowMs: body.windowMs } : {}),
        ...(typeof body.minPlanChars === "number" ? { minPlanChars: body.minPlanChars } : {}),
        ...(typeof body.acceptUpstreamPlan === "boolean"
          ? { acceptUpstreamPlan: body.acceptUpstreamPlan }
          : {}),
      });
      runtime.recordAudit({
        type: "PlanRequiredChanged",
        at: rule.at,
        payload: {
          scope: planRequiredScopeKey(scope),
          mode: rule.mode,
          windowMs: rule.windowMs,
          acceptUpstreamPlan: rule.acceptUpstreamPlan,
          action: "set",
        },
      });
      return jsonBig(c, { rule, rules: planRequired.list() });
    } catch (err) {
      return jsonBig(c, { error: msgOf(err, "invalid_plan_required") }, 400);
    }
  });

  /* ——— dual control (F2.32) ——— */

  /**
   * The rules in force, and the vocabulary a UI renders.
   *
   * `?as=<address>` answers the question an operator actually has — "what does
   * *this* seat run under, and who would review it?" — by resolving both the
   * rule and the reviewer the way a call would, against the live chart. A
   * reviewer resolved here is the same one the runtime would ask, so a
   * dashboard never has to re-implement the walk up the org tree.
   */
  app.get("/dual-control", async (c) => {
    if (!dualControl) return jsonBig(c, { error: "dual_control_unavailable" }, 503);
    const as = c.req.query("as")?.trim();
    return jsonBig(c, {
      rules: dualControl.list(),
      modes: DUAL_CONTROL_MODES,
      reviewers: DUAL_CONTROL_REVIEWERS,
      reviewScopes: DUAL_CONTROL_REVIEW_SCOPES,
      ...(as
        ? {
            effective: dualControl.resolve({ principal: as, managers: await managersOf(as) }),
            reviewer: await dualControl.reviewerFor(as, {
              principal: as,
              managers: await managersOf(as),
            }),
          }
        : {}),
    });
  });

  /**
   * Set or clear the rule at one scope. `mode` absent clears it, falling the
   * scope back to what it inherits — distinct from setting `off`, which pins it
   * against a broader rule someone adds later.
   */
  app.put("/dual-control", async (c) => {
    if (!dualControl) return jsonBig(c, { error: "dual_control_unavailable" }, 503);
    const body = await bodyOf<{
      scope?: unknown;
      mode?: string | null;
      reviewer?: string;
      minSpend?: string;
      connectorWrites?: boolean;
      orgMutators?: boolean;
      timeoutMs?: number;
      reviewScope?: string;
    }>(c);
    const scope = parseDualControlScope(body.scope);
    if (!scope) return jsonBig(c, { error: "scope_required" }, 400);

    if (body.mode === null || body.mode === undefined) {
      const cleared = await dualControl.clear(scope);
      if (cleared) {
        runtime.recordAudit({
          type: "DualControlChanged",
          at: new Date().toISOString(),
          payload: { scope: dualControlScopeKey(scope), mode: null, action: "cleared" },
        });
      }
      return jsonBig(c, { cleared, rules: dualControl.list() });
    }
    const reviewer = body.reviewer === undefined ? undefined : parseReviewer(body.reviewer);
    if (body.reviewer !== undefined && !reviewer) {
      return jsonBig(c, { error: `reviewer must be ${DUAL_CONTROL_REVIEWERS.join(" | ")}` }, 400);
    }
    if (body.reviewScope !== undefined && !isDualControlReviewScope(body.reviewScope)) {
      return jsonBig(
        c,
        { error: `reviewScope must be ${DUAL_CONTROL_REVIEW_SCOPES.join(" | ")}` },
        400,
      );
    }
    try {
      const rule = await dualControl.set({
        scope,
        mode: body.mode as DualControlMode,
        ...(reviewer ? { reviewer } : {}),
        ...(typeof body.timeoutMs === "number" ? { timeoutMs: body.timeoutMs } : {}),
        ...(body.reviewScope ? { reviewScope: body.reviewScope as DualControlReviewScope } : {}),
        threshold: {
          ...(typeof body.minSpend === "string" ? { minSpend: body.minSpend } : {}),
          ...(typeof body.connectorWrites === "boolean"
            ? { connectorWrites: body.connectorWrites }
            : {}),
          ...(typeof body.orgMutators === "boolean" ? { orgMutators: body.orgMutators } : {}),
        },
      });
      runtime.recordAudit({
        type: "DualControlChanged",
        at: rule.at,
        payload: {
          scope: dualControlScopeKey(scope),
          mode: rule.mode,
          reviewer: body.reviewer ?? "manager",
          minSpend: rule.threshold.minSpend,
          connectorWrites: rule.threshold.connectorWrites,
          orgMutators: rule.threshold.orgMutators,
          timeoutMs: rule.timeoutMs,
          reviewScope: rule.reviewScope,
          action: "set",
        },
      });
      return jsonBig(c, { rule, rules: dualControl.list() });
    } catch (err) {
      return jsonBig(c, { error: msgOf(err, "invalid_dual_control") }, 400);
    }
  });

  /**
   * The review queue. `?status=pending` is what is actually holding runs, which
   * is the distinction a Questions rail needs: a resolved review is history, a
   * pending one is a crew stopped mid-effect waiting on somebody.
   */
  app.get("/dual-control/reviews", (c) => {
    if (!dualControl) return jsonBig(c, { error: "dual_control_unavailable" }, 503);
    const status = c.req.query("status");
    const runId = c.req.query("runId");
    let all = dualControl.reviews();
    if (status) all = all.filter((r) => r.status === status);
    if (runId) all = all.filter((r) => r.runId === runId);
    return jsonBig(c, {
      reviews: all,
      // Concurring happens through the thread, not here: a route that resolved
      // a review directly would be a second way to release an effect, and one
      // that never sees whether the answer came from a different seat.
      answerVia:
        "POST /messages with kind=answer, replyTo=<questionId>, body=concur|reject, as a seat other than the actor",
    });
  });

  /**
   * Ask-mode confirmations. `?status=pending` is the queue a human works from;
   * the resolved ones stay readable because "who said yes to that merge" is the
   * question asked after the fact, not before.
   */
  app.get("/connectors/asks", (c) => {
    if (!connectorAsks) return jsonBig(c, { error: "connector_asks_unavailable" }, 503);
    const status = c.req.query("status");
    const all = connectorAsks.list();
    return jsonBig(c, {
      asks: status ? all.filter((a) => a.status === status) : all,
      // Answering happens through the thread, not here: a route that resolved
      // an ask directly would be a second, unauthenticated-by-conversation way
      // to release a write.
      answerVia: "POST /messages with kind=answer, replyTo=<questionId>, body=yes|no",
    });
  });

  /**
   * Blocking human gates (F2.27). `?status=pending` is the queue of runs that
   * are actually stopped, which is the distinction a Questions rail needs: an
   * informational ask can wait, a gate is holding a pipeline.
   */
  app.get("/flows/gates", (c) => {
    if (!humanGates) return jsonBig(c, { error: "human_gates_unavailable" }, 503);
    const status = c.req.query("status");
    const runId = c.req.query("runId");
    let all = humanGates.list();
    if (status) all = all.filter((g) => g.status === status);
    if (runId) all = all.filter((g) => g.runId === runId);
    return jsonBig(c, {
      gates: all,
      // Answering happens through the thread, not here: a route that resolved a
      // gate directly would be a second way to release a paused pipeline, and
      // one that never sees whether the answer came from a human seat. A gate
      // carrying an `assignee` takes that seat's answer only — anyone else is
      // refused `gate_assignee_mismatch` and the gate stays open.
      answerVia:
        "POST /messages with kind=answer, replyTo=<questionId>, body=<option id>, as a human seat",
    });
  });

  app.post("/mcp/call", async (c) => {
    const body = await bodyOf<{
      name?: string;
      arguments?: Record<string, unknown>;
      as?: string;
    }>(c);
    if (!body.name?.trim()) return jsonBig(c, { error: "name_required" }, 400);
    // Plan-required (F2.31) is asked here too, and first: a tool call outside a
    // flow is the same side effect, and a mode that only bound flows would be a
    // control an agent walks around by using the tool surface directly.
    if (planRequired) {
      const as = body.as?.trim();
      try {
        await planRequired.check({
          tool: body.name,
          // With no `as`, the call acts as the process-wide worker — the same
          // identity `runMcpTool` would sign it with.
          principal: as || runtime.defaultAgent,
          managers: as ? await managersOf(as) : [],
          effectOf: (tool) => connectors?.effectOf(tool) ?? externalMcp?.effectOf(tool),
        });
      } catch (err) {
        if (isPlanRequired(err)) return jsonBig(c, { error: err.message }, 409);
        // The checker failing is not the caller's problem: this control fails
        // open, and everything behind it is still bounded as before.
        console.error("[@lacrew/orchestrator] plan-required check failed:", err);
      }
    }
    // Dual control (F2.32) is asked here too, and for the same reason: a mode
    // that only bound flows would be a second pair of eyes an agent walks
    // around by calling the tool surface directly. Outside a flow there is no
    // run to park, so the caller is told a review was opened and answers by
    // calling again once a second seat has concurred — the review is keyed by
    // the call, so the retry finds this question rather than minting another.
    if (dualControl) {
      const as = body.as?.trim();
      try {
        await dualControl.check({
          tool: body.name,
          args: body.arguments ?? {},
          principal: as || runtime.defaultAgent,
          managers: as ? await managersOf(as) : [],
          effectOf: (tool) => connectors?.effectOf(tool) ?? externalMcp?.effectOf(tool),
        });
      } catch (err) {
        if (isFlowWaiting(err)) {
          return jsonBig(
            c,
            {
              status: "waiting",
              reason: "dual_control",
              reviewId: err.token,
              detail: err.detail,
              answerVia:
                "POST /messages with kind=answer, replyTo=<questionId>, body=concur|reject, as a different seat",
            },
            202,
          );
        }
        // Rejected, timed out, cancelled — or the checker itself failed. All
        // four refuse: this control fails closed, so a call it could not decide
        // about is a call that does not go out.
        if (isDualControlRefused(err)) return jsonBig(c, { error: err.message }, 409);
        console.error("[@lacrew/orchestrator] dual-control check failed:", err);
        return jsonBig(c, { error: "dual_control_unavailable" }, 503);
      }
    }
    // An external tool goes through the allowlist like any other caller would:
    // this route is how an operator tries one out, not a way around the policy.
    // `as` resolves the seat's rules; without it the workspace's apply.
    if (externalMcp?.handles(body.name)) {
      const as = body.as?.trim();
      try {
        const result = await externalMcp.call(body.name, body.arguments ?? {}, {
          ...(as ? { principal: as, managers: await managersOf(as) } : {}),
        });
        return jsonBig(c, { name: body.name, result, mode: runtime.mode });
      } catch (err) {
        const message = msgOf(err, "external_mcp_call_failed");
        const refused =
          message.startsWith("tool_not_allowlisted") || message.startsWith("mcp_mode_denied");
        // An ask-mode write did not fail — it asked. Reported as 202 with the
        // question's id, because a 5xx here reads as "the server broke" for the
        // one outcome the operator configured on purpose.
        if (message.startsWith("flow_waiting:connector_ask")) {
          return jsonBig(
            c,
            {
              status: "waiting",
              reason: "connector_ask",
              askId: message.split(":").at(-1),
              detail: "a human was asked to confirm this write; nothing was called",
            },
            202,
          );
        }
        return jsonBig(c, { error: message }, refused ? 403 : 502);
      }
    }
    const result = await runMcpTool(body.name, body.arguments ?? {}, {
      backend: mcpBackend,
      useMock: mcpUseMock,
    });
    return jsonBig(c, { name: body.name, result, useMock: mcpUseMock, mode: runtime.mode });
  });

  // ?as=<address> filters to the flows that agent is scoped to see.
  app.get("/flows", async (c) => {
    const as = c.req.query("as") as `0x${string}` | undefined;
    return jsonBig(c, { flows: await flows.list(as), mode: runtime.mode });
  });

  app.post("/flows", async (c) => {
    const body = await bodyOf<{ flow?: FlowDefinition }>(c);
    if (!body.flow?.id) return jsonBig(c, { error: "flow_required" }, 400);
    try {
      return jsonBig(c, { flow: await flows.save(body.flow), mode: runtime.mode });
    } catch (err) {
      return jsonBig(c, { error: err instanceof Error ? err.message : "invalid_flow" }, 400);
    }
  });

  app.post("/flows/delete", async (c) => {
    const body = await bodyOf<{ id?: string }>(c);
    if (!body.id) return jsonBig(c, { error: "id_required" }, 400);
    return jsonBig(c, { removed: await flows.remove(body.id) });
  });

  app.post("/flows/run", async (c) => {
    const body = await bodyOf<{
      id?: string;
      flow?: FlowDefinition;
      input?: string;
      as?: `0x${string}`;
    }>(c);
    if (!body.id && !body.flow) return jsonBig(c, { error: "id_or_flow_required" }, 400);
    try {
      return jsonBig(c, await flows.run(body));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "flow_run_failed";
      const status = msg === "flow_not_found" ? 404 : msg === "flow_out_of_scope" ? 403 : 400;
      return jsonBig(c, { error: msg }, status);
    }
  });

  app.get("/flows/runs", (c) => jsonBig(c, { runs: flows.runs(), mode: runtime.mode }));

  /**
   * Runs that have not finished: parked on a human or an event, or in flight.
   * The stalled-run list an operator scans — a run waiting three days on a
   * confirmation nobody saw is invisible in the run ring once it scrolls off.
   */
  app.get("/flows/runs/open", async (c) =>
    jsonBig(c, { runs: await flows.openRuns(), mode: runtime.mode }),
  );

  /** Where one run is, plus the checkpoint trail that got it there. */
  app.get("/flows/runs/state", async (c) => {
    const runId = c.req.query("runId");
    if (!runId) return jsonBig(c, { error: "runId_required" }, 400);
    const state = await flows.runState(runId);
    if (!state) return jsonBig(c, { error: "run_not_found" }, 404);
    return jsonBig(c, { state, checkpoints: await flows.checkpoints(runId) });
  });

  /**
   * Pause / resume / cancel (F2.26). The status codes matter to a caller: 404
   * is a run nobody has heard of, 409 is a run whose own state refuses the
   * change — a cancelled run asked to resume, a finished run asked to pause.
   */
  const lifecycleRoute = (
    path: string,
    act: (runId: string, detail?: string) => Promise<unknown>,
  ): void => {
    app.post(path, async (c) => {
      const body = await bodyOf<{ runId?: string; reason?: string }>(c);
      if (!body.runId) return jsonBig(c, { error: "runId_required" }, 400);
      try {
        return jsonBig(c, await act(body.runId, body.reason));
      } catch (err) {
        const msg = err instanceof Error ? err.message : "flow_run_lifecycle_failed";
        const status = msg === "run_not_found" ? 404 : 409;
        return jsonBig(c, { error: msg }, status);
      }
    });
  };
  lifecycleRoute("/flows/runs/pause", (runId, reason) => flows.pause(runId, reason));
  lifecycleRoute("/flows/runs/resume", (runId) => flows.resume(runId));
  lifecycleRoute("/flows/runs/cancel", (runId, reason) => flows.cancel(runId, reason));

  /* ——— eval suite (F2.29) ——— */

  /**
   * The scenarios this build ships, so a surface can offer them by name without
   * running anything. Filterable by the flow or blueprint they exercise, which
   * is how a crew page asks "what is there for *this* desk".
   */
  app.get("/flows/eval", async (c) => {
    if (!evals) return jsonBig(c, { error: "evals_unavailable" }, 503);
    const flow = c.req.query("flow");
    const blueprint = c.req.query("blueprint");
    try {
      const scenarios = await evals.list();
      return jsonBig(c, {
        scenarios: scenarios.filter(
          (s) => (!flow || s.flow === flow) && (!blueprint || s.blueprint === blueprint),
        ),
        running: evals.busy(),
      });
    } catch (err) {
      return jsonBig(c, { error: msgOf(err, "eval_list_failed") }, 500);
    }
  });

  /**
   * Run scenarios and report what they asserted.
   *
   * Runs in a child process (`evalRunner.ts`) so the harness's network block
   * cannot reach the calls this orchestrator is making for real crews. One run
   * at a time: a second is refused with 409 rather than queued, because the
   * caller is waiting for an answer about the state of things now.
   */
  app.post("/flows/eval", async (c) => {
    if (!evals) return jsonBig(c, { error: "evals_unavailable" }, 503);
    const body = await bodyOf<{ ids?: string[]; flow?: string; blueprint?: string }>(c);
    try {
      const result = await evals.run({
        ...(Array.isArray(body.ids) ? { ids: body.ids.map(String) } : {}),
        ...(body.flow ? { flow: String(body.flow) } : {}),
        ...(body.blueprint ? { blueprint: String(body.blueprint) } : {}),
      });
      runtime.recordAudit({
        type: "FlowEvalRun",
        at: new Date().toISOString(),
        payload: {
          ...(body.flow ? { flow: body.flow } : {}),
          ...(body.blueprint ? { blueprint: body.blueprint } : {}),
          matched: result.matched,
          passed: result.passed,
          failed: result.failed,
          ms: result.ms,
        },
      });
      return jsonBig(c, result);
    } catch (err) {
      const message = msgOf(err, "eval_failed");
      // A run already in flight is not a bad request and not a fault: the same
      // call succeeds once it finishes.
      const status =
        message === "eval_already_running" ? 409 : message === "eval_timeout" ? 504 : 500;
      return jsonBig(c, { error: message }, status);
    }
  });

  app.get("/flows/templates", (c) => jsonBig(c, { templates: flows.templates() }));

  /**
   * Webhook flow triggers (F2.22). The management routes sit behind the normal
   * bearer token; only `POST /hooks/:triggerId` is carved out of it, because
   * its caller is an external producer authenticating with an HMAC instead.
   */
  app.get("/flows/triggers", (c) =>
    webhooks
      ? jsonBig(c, {
          triggers: webhooks.list(),
          store: webhooks.storeName,
          maxBodyBytes: webhookMaxBodyBytes(),
          // Served rather than duplicated by consumers: a control plane that
          // hardcoded this list would offer a source the orchestrator it is
          // talking to cannot actually verify.
          sources: describeEventSources(),
        })
      : jsonBig(c, { error: "webhooks_unavailable" }, 503),
  );

  app.post("/flows/triggers", async (c) => {
    if (!webhooks) return jsonBig(c, { error: "webhooks_unavailable" }, 503);
    const body = await bodyOf<{
      flowId?: string;
      principal?: `0x${string}`;
      scheme?: EventSourceId;
      input?: WebhookInputMap;
      description?: string;
      secret?: string;
    }>(c);
    if (!body.flowId?.trim()) return jsonBig(c, { error: "flow_id_required" }, 400);
    try {
      const { trigger, secret } = await webhooks.create({ ...body, flowId: body.flowId });
      // The only time the secret is ever served. It is sealed at rest and the
      // process holds it to verify with; there is no read-it-back route.
      return jsonBig(c, { trigger, secret, secretShownOnce: true }, 201);
    } catch (err) {
      return jsonBig(c, { error: msgOf(err, "invalid_trigger") }, triggerErrorStatus(err));
    }
  });

  app.post("/flows/triggers/rotate", async (c) => {
    if (!webhooks) return jsonBig(c, { error: "webhooks_unavailable" }, 503);
    const body = await bodyOf<{ id?: string; secret?: string }>(c);
    if (!body.id) return jsonBig(c, { error: "id_required" }, 400);
    try {
      const { trigger, secret } = await webhooks.rotate(body.id, body.secret);
      return jsonBig(c, { trigger, secret, secretShownOnce: true });
    } catch (err) {
      return jsonBig(c, { error: msgOf(err, "rotate_failed") }, triggerErrorStatus(err));
    }
  });

  app.post("/flows/triggers/enabled", async (c) => {
    if (!webhooks) return jsonBig(c, { error: "webhooks_unavailable" }, 503);
    const body = await bodyOf<{ id?: string; enabled?: boolean }>(c);
    if (!body.id) return jsonBig(c, { error: "id_required" }, 400);
    if (typeof body.enabled !== "boolean") return jsonBig(c, { error: "enabled_required" }, 400);
    try {
      return jsonBig(c, { trigger: await webhooks.setEnabled(body.id, body.enabled) });
    } catch (err) {
      return jsonBig(c, { error: msgOf(err, "update_failed") }, triggerErrorStatus(err));
    }
  });

  app.post("/flows/triggers/delete", async (c) => {
    if (!webhooks) return jsonBig(c, { error: "webhooks_unavailable" }, 503);
    const body = await bodyOf<{ id?: string }>(c);
    if (!body.id) return jsonBig(c, { error: "id_required" }, 400);
    return jsonBig(c, { removed: await webhooks.remove(body.id) });
  });

  app.get("/flows/triggers/deliveries", async (c) => {
    if (!webhooks) return jsonBig(c, { error: "webhooks_unavailable" }, 503);
    return jsonBig(c, {
      deliveries: await webhooks.deliveries(
        clampLimit(c.req.query("limit"), 50, 200),
        c.req.query("triggerId") ?? undefined,
      ),
    });
  });

  /**
   * The hook surface itself. Reads the raw body — not `bodyOf` — because the
   * HMAC covers the exact bytes sent, and re-serializing a parsed object would
   * verify a different string than the producer signed.
   */
  app.post("/hooks/:triggerId", async (c) => {
    if (!webhooks) return jsonBig(c, { error: "webhooks_unavailable" }, 503);
    const declared = Number(c.req.header("content-length") ?? Number.NaN);
    // Refuse on the declared length before reading, so an oversized body is
    // never buffered in the first place.
    if (Number.isFinite(declared) && declared > webhookMaxBodyBytes()) {
      return jsonBig(c, { error: "webhook_body_too_large" }, 413);
    }
    // A chunked body declares nothing, so it is counted as it streams and cut
    // off at the same cap instead of being buffered whole first.
    const rawBody = await readBodyBounded(c.req.raw, webhookMaxBodyBytes());
    if (rawBody === null) return jsonBig(c, { error: "webhook_body_too_large" }, 413);
    const accepted = await webhooks.accept({
      triggerId: c.req.param("triggerId"),
      rawBody,
      header: (name) => c.req.header(name),
      ...(Number.isFinite(declared) ? { contentLength: declared } : {}),
    });
    if (!accepted.ok) return jsonBig(c, { error: accepted.error }, accepted.status);
    if ("skipped" in accepted) {
      return jsonBig(
        c,
        {
          accepted: true,
          skipped: accepted.skipped,
          ...(accepted.eventType ? { eventType: accepted.eventType } : {}),
        },
        200,
      );
    }
    if ("duplicate" in accepted) {
      return jsonBig(
        c,
        { accepted: true, duplicate: true, deliveryKey: accepted.deliveryKey },
        200,
      );
    }
    return jsonBig(
      c,
      { accepted: true, runId: accepted.runId, deliveryKey: accepted.deliveryKey },
      202,
    );
  });

  /**
   * Crew heartbeats (F2.21) — the standing checklist a crew works through on
   * its own cadence. Every route here edits or inspects a *declaration*; the
   * only one that causes work is `run`, and it runs exactly what the checklist
   * already named.
   */
  app.get("/heartbeats", async (c) => {
    if (!heartbeats) return jsonBig(c, { error: "heartbeats_unavailable" }, 503);
    return jsonBig(c, {
      heartbeats: heartbeats.list(),
      // Beside the configs rather than behind a second call: "when did this
      // last run, and did it work" is the question a heartbeat surface opens
      // with, and a config alone cannot distinguish a quiet crew from a stopped
      // one. Each tick carries its items' statuses and details — what failed,
      // what was skipped and why — and its metered spend when a meter saw it.
      lastTicks: await heartbeats.lastTicks(),
      presets: HEARTBEAT_PRESETS,
      minIntervalMinutes: HEARTBEAT_MIN_INTERVAL_MINUTES,
      maxItems: HEARTBEAT_MAX_ITEMS,
      store: heartbeats.storeName,
    });
  });

  app.post("/heartbeats", async (c) => {
    if (!heartbeats) return jsonBig(c, { error: "heartbeats_unavailable" }, 503);
    const body = await bodyOf<{ heartbeat?: Partial<CrewHeartbeat> & { crewId?: string } }>(c);
    const input = body.heartbeat;
    if (!input?.crewId?.trim()) return jsonBig(c, { error: "crewId_required" }, 400);
    try {
      return jsonBig(c, {
        heartbeat: await heartbeats.save({ ...input, crewId: input.crewId }),
      });
    } catch (err) {
      return jsonBig(c, { error: msgOf(err, "invalid_heartbeat") }, heartbeatErrorStatus(err));
    }
  });

  app.post("/heartbeats/enabled", async (c) => {
    if (!heartbeats) return jsonBig(c, { error: "heartbeats_unavailable" }, 503);
    const body = await bodyOf<{ crewId?: string; enabled?: boolean }>(c);
    if (!body.crewId?.trim()) return jsonBig(c, { error: "crewId_required" }, 400);
    if (typeof body.enabled !== "boolean") {
      return jsonBig(c, { error: "enabled_must_be_boolean" }, 400);
    }
    try {
      return jsonBig(c, {
        heartbeat: await heartbeats.setEnabled(body.crewId, body.enabled),
      });
    } catch (err) {
      return jsonBig(c, { error: msgOf(err, "invalid_heartbeat") }, heartbeatErrorStatus(err));
    }
  });

  app.post("/heartbeats/delete", async (c) => {
    if (!heartbeats) return jsonBig(c, { error: "heartbeats_unavailable" }, 503);
    const body = await bodyOf<{ crewId?: string }>(c);
    if (!body.crewId?.trim()) return jsonBig(c, { error: "crewId_required" }, 400);
    return jsonBig(c, { removed: await heartbeats.remove(body.crewId) });
  });

  /**
   * Work the checklist now. Fires whatever the list names, whatever the clock
   * says — an operator pressing this is being explicit, and a config they
   * cannot test until 03:00 is one they cannot check at all. It takes its own
   * window key so it never suppresses the scheduled tick it was testing.
   */
  app.post("/heartbeats/run", async (c) => {
    if (!heartbeats) return jsonBig(c, { error: "heartbeats_unavailable" }, 503);
    const body = await bodyOf<{ crewId?: string }>(c);
    if (!body.crewId?.trim()) return jsonBig(c, { error: "crewId_required" }, 400);
    try {
      return jsonBig(c, { tick: await heartbeats.runNow(body.crewId) });
    } catch (err) {
      return jsonBig(c, { error: msgOf(err, "heartbeat_failed") }, heartbeatErrorStatus(err));
    }
  });

  app.get("/heartbeats/ticks", async (c) => {
    if (!heartbeats) return jsonBig(c, { error: "heartbeats_unavailable" }, 503);
    return jsonBig(c, {
      ticks: await heartbeats.ticks(
        clampLimit(c.req.query("limit"), 20, 200),
        c.req.query("crewId") ?? undefined,
      ),
    });
  });

  /**
   * Inference & API cost budgets (F2.28).
   *
   * Every route here reads or edits an *operational* limit on model spend. None
   * of them moves funds, changes a policy stack, or touches an allowance — a
   * crew that has burned its inference budget can still propose a spend, and
   * that spend is judged exactly as before. Raising a cap is the one action
   * that lets a stopped crew spend again, so it is audited.
   */
  app.get("/budgets", async (c) => {
    if (!budgets) return jsonBig(c, { error: "budgets_unavailable" }, 503);
    return jsonBig(c, {
      budgets: await budgets.list(),
      warnRatio: INFERENCE_BUDGET_WARN_RATIO,
      store: budgets.storeName,
    });
  });

  /**
   * One budget with its live standing. `agentId` asks about that seat's own
   * budget, not the crew budget it also sits under — the two are separate rows
   * and conflating them would report a limit nobody set on that seat.
   */
  app.get("/budgets/one", async (c) => {
    if (!budgets) return jsonBig(c, { error: "budgets_unavailable" }, 503);
    const crewId = c.req.query("crewId");
    if (!crewId?.trim()) return jsonBig(c, { error: "crewId_required" }, 400);
    const view = await budgets.get({
      crewId,
      ...(c.req.query("agentId") ? { agentId: c.req.query("agentId")! } : {}),
    });
    if (!view) return jsonBig(c, { error: "budget_not_found" }, 404);
    return jsonBig(c, { budget: view });
  });

  app.post("/budgets", async (c) => {
    if (!budgets) return jsonBig(c, { error: "budgets_unavailable" }, 503);
    const body = await bodyOf<{ budget?: Partial<InferenceBudget> & { crewId?: string } }>(c);
    const input = body.budget;
    if (!input?.crewId?.trim()) return jsonBig(c, { error: "crewId_required" }, 400);
    try {
      const budget = await budgets.save({ ...input, crewId: input.crewId });
      runtime.recordAudit({
        type: "InferenceBudgetChanged",
        at: budget.updatedAt,
        payload: {
          crewId: budget.crewId,
          ...(budget.agentId ? { agentId: budget.agentId } : {}),
          action: "saved",
          period: budget.period,
          policy: budget.policy,
          // Numbers an operator typed. No prompt, no key, nothing from a call.
          limits: budget.limits,
          enabled: budget.enabled,
        },
      });
      return jsonBig(c, { budget });
    } catch (err) {
      return jsonBig(c, { error: msgOf(err, "invalid_inference_budget") }, 400);
    }
  });

  app.post("/budgets/enabled", async (c) => {
    if (!budgets) return jsonBig(c, { error: "budgets_unavailable" }, 503);
    const body = await bodyOf<{ crewId?: string; agentId?: string; enabled?: boolean }>(c);
    if (!body.crewId?.trim()) return jsonBig(c, { error: "crewId_required" }, 400);
    if (typeof body.enabled !== "boolean") {
      return jsonBig(c, { error: "enabled_must_be_boolean" }, 400);
    }
    try {
      const budget = await budgets.setEnabled(
        { crewId: body.crewId, ...(body.agentId ? { agentId: body.agentId } : {}) },
        body.enabled,
      );
      runtime.recordAudit({
        type: "InferenceBudgetChanged",
        at: budget.updatedAt,
        payload: {
          crewId: budget.crewId,
          ...(budget.agentId ? { agentId: budget.agentId } : {}),
          action: body.enabled ? "enabled" : "disabled",
          policy: budget.policy,
          limits: budget.limits,
        },
      });
      return jsonBig(c, { budget });
    } catch (err) {
      const msg = msgOf(err, "invalid_inference_budget");
      return jsonBig(c, { error: msg }, msg.startsWith("unknown_inference_budget") ? 404 : 400);
    }
  });

  app.post("/budgets/delete", async (c) => {
    if (!budgets) return jsonBig(c, { error: "budgets_unavailable" }, 503);
    const body = await bodyOf<{ crewId?: string; agentId?: string }>(c);
    if (!body.crewId?.trim()) return jsonBig(c, { error: "crewId_required" }, 400);
    const subject = {
      crewId: body.crewId,
      ...(body.agentId ? { agentId: body.agentId } : {}),
    };
    const removed = await budgets.remove(subject);
    if (removed) {
      runtime.recordAudit({
        type: "InferenceBudgetChanged",
        at: new Date().toISOString(),
        payload: { ...subject, action: "removed" },
      });
    }
    return jsonBig(c, { removed });
  });

  /**
   * The calls behind the number. Model id, tokens, estimated USD and the run
   * that made each one — so "why is this crew at 90%?" is answerable without
   * reading a provider's console.
   */
  app.get("/budgets/usage", async (c) => {
    if (!budgets) return jsonBig(c, { error: "budgets_unavailable" }, 503);
    const crewId = c.req.query("crewId");
    if (!crewId?.trim()) return jsonBig(c, { error: "crewId_required" }, 400);
    const subject = {
      crewId,
      ...(c.req.query("agentId") ? { agentId: c.req.query("agentId")! } : {}),
    };
    return jsonBig(c, {
      budget: await budgets.get(subject),
      events: await budgets.events(subject, clampLimit(c.req.query("limit"), 100, 500)),
    });
  });

  /**
   * Unified crew / seat P&L for a period (F2.33).
   *
   * `?crewId=` is required and `?agentId=` narrows to one seat. The window is
   * either `?period=calendar_month|calendar_week|epoch` or an explicit
   * `?from=&to=`; `?epochSeconds=` and `?epochAnchorAt=` say where an epoch
   * period starts, because the deployment's cadence is a workspace setting this
   * package is not the owner of.
   *
   * `?format=csv` returns the accountant's flat export of the same figures —
   * the same aggregate, one representation, so the CSV cannot disagree with the
   * page.
   *
   * A read. It approves nothing, moves nothing, and takes no lock.
   */
  app.get("/pnl", async (c) => {
    if (!pnl) return jsonBig(c, { error: "pnl_unavailable" }, 503);
    const crewId = c.req.query("crewId");
    if (!crewId?.trim()) return jsonBig(c, { error: "crewId_required" }, 400);
    const epochSeconds = c.req.query("epochSeconds");
    try {
      const report = await pnl.report({
        crewId,
        ...(c.req.query("agentId") ? { agentId: c.req.query("agentId")! } : {}),
        ...(c.req.query("period") ? { period: c.req.query("period")! } : {}),
        ...(c.req.query("from") ? { from: c.req.query("from")! } : {}),
        ...(c.req.query("to") ? { to: c.req.query("to")! } : {}),
        ...(epochSeconds ? { epochSeconds: Number(epochSeconds) } : {}),
        ...(c.req.query("epochAnchorAt") ? { epochAnchorAt: c.req.query("epochAnchorAt")! } : {}),
      });
      if (c.req.query("format") === "csv") {
        return c.newResponse(pnlToCsv(report), 200, {
          "content-type": "text/csv; charset=utf-8",
          // Both ids are caller-supplied; only filename-safe characters reach the header.
          "content-disposition": `attachment; filename="pnl-${report.scope.crewId.replace(/[^\w.-]/g, "_")}-${report.period.key.replace(/[^\w.-]/g, "_")}.csv"`,
        });
      }
      return jsonBig(c, { ...report, mode: runtime.mode });
    } catch (err) {
      const msg = msgOf(err, "pnl_failed");
      // A seat that is not in the crew is a 404 for the same reason a foreign
      // budget is: whether it exists elsewhere is not this caller's business.
      const status = msg === "agent_not_in_crew" ? 404 : 400;
      return jsonBig(c, { error: msg }, status);
    }
  });

  /**
   * Boot (or rotate) a session key. Scopes narrow what the key may do; omitting
   * them grants the full vocabulary, which is what an unmodified caller expects.
   * An unknown scope is a 400 rather than a silent drop — issuing a key with
   * less authority than asked for fails later and far from the typo.
   */
  app.post("/boot", async (c) => {
    const body = await bodyOf<{
      agent?: string;
      scopes?: string[];
      maxValue?: string;
      allowedTarget?: string;
      window?: { start: number; end: number };
      rate?: { maxProposals: number; ratePeriod: number };
    }>(c);

    let scopes: SessionScope[] | undefined;
    if (body.scopes !== undefined) {
      if (!Array.isArray(body.scopes) || body.scopes.length === 0) {
        return jsonBig(c, { error: "scopes_must_be_a_non_empty_array" }, 400);
      }
      const unknown = body.scopes.filter((s) => !isSessionScope(s));
      if (unknown.length > 0) {
        return jsonBig(
          c,
          { error: `unknown_scopes: ${unknown.join(", ")}`, known: SESSION_SCOPES },
          400,
        );
      }
      scopes = body.scopes as SessionScope[];
    }

    // Validated here so a bad window/rate is a 400, not a chain revert far from
    // the caller. The chain checks them again at issue.
    if (body.window !== undefined) {
      const { start, end } = body.window;
      if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start || end > 86400) {
        return jsonBig(
          c,
          { error: "invalid_window: need integers 0 <= start < end <= 86400" },
          400,
        );
      }
    }
    if (body.rate !== undefined) {
      const { maxProposals, ratePeriod } = body.rate;
      if (
        !Number.isInteger(maxProposals) ||
        !Number.isInteger(ratePeriod) ||
        maxProposals <= 0 ||
        ratePeriod <= 0
      ) {
        return jsonBig(
          c,
          { error: "invalid_rate: need positive integers maxProposals and ratePeriod" },
          400,
        );
      }
    }

    const maxValue = body.maxValue ? parseBigInt(body.maxValue) : undefined;
    if (maxValue === null) return jsonBig(c, { error: "maxValue_must_be_an_integer" }, 400);
    const session = await runtime.boot(body.agent as `0x${string}` | undefined, {
      scopes,
      maxValue,
      allowedTarget: body.allowedTarget as `0x${string}` | undefined,
      window: body.window,
      rate: body.rate,
    });
    return jsonBig(c, { session });
  });

  app.get("/sessions", async (c) =>
    jsonBig(c, {
      sessions: await runtime.listSessions(),
      mode: runtime.mode,
      chainId: runtime.chainId,
    }),
  );

  app.get("/sessions/history", async (c) => {
    const limit = clampLimit(c.req.query("limit"), 50, 500);
    return jsonBig(c, {
      sessions: await runtime.sessionHistory(limit),
      store: runtime.runtimeStoreName,
      mode: runtime.mode,
    });
  });

  /* ——— root-authorized session lifecycle (F0.7 / F1.3) ——— */

  /**
   * Whether this orchestrator will demand a root proof, and of what kind. A
   * caller has to be able to ask before it builds a revoke button: an operator
   * told "sign with your passkey" by a deployment that has no passkey
   * configured learns nothing except that the product is lying to them.
   */
  app.get("/root-auth", (c) =>
    jsonBig(c, {
      ...(rootAuth?.status() ?? {
        required: false,
        kind: null,
        configError: null,
        pendingChallenges: 0,
        challengeTtlSec: 0,
      }),
      ...simulatedMark,
      mode: runtime.mode,
    }),
  );

  app.post("/root-auth/challenge", async (c) => {
    const body = await bodyOf<{ action?: string; subject?: string }>(c);
    const action = body.action as RootAuthAction | undefined;
    if (!action || !ROOT_AUTH_ACTIONS.includes(action)) {
      return jsonBig(c, { error: `action_must_be_one_of: ${ROOT_AUTH_ACTIONS.join(", ")}` }, 400);
    }
    if (!body.subject) return jsonBig(c, { error: "subject_required" }, 400);
    if (!rootAuth?.required) {
      // No challenge is minted for a root that does not exist. Handing back a
      // nonce here would let a client render a signing prompt whose result
      // nothing would ever check.
      return jsonBig(c, { required: false, challenge: null, kind: null, ...simulatedMark }, 200);
    }
    // An approval only needs the root when the intent has actually climbed to
    // the root. Minting a challenge for a manager-depth intent would put an
    // authenticator prompt in front of a decision the manager is entitled to
    // make alone, and a prompt that is not really required is one operators
    // learn to click through.
    if (action === "intent:approve" || action === "intent:deny") {
      let authority: ApprovalAuthority;
      try {
        authority = await runtime.approvalAuthority(body.subject);
      } catch (err) {
        return jsonBig(
          c,
          {
            error: "approver_unreadable",
            detail: err instanceof Error ? err.message.split("\n")[0] : "unknown error",
          },
          502,
        );
      }
      if (!authority.found) return jsonBig(c, { error: "intent_not_pending" }, 404);
      if (!authority.isRoot) {
        return jsonBig(c, {
          required: false,
          challenge: null,
          kind: null,
          awaitingApprover: authority.awaitingApprover,
          resolver: authority.resolver,
        });
      }
      // A Safe root signs its own transaction, so the nonce is not ours to
      // invent: the challenge *is* the Safe transaction hash, which makes one
      // assertion both the proof checked here and the signature the Safe checks
      // onchain. Two ceremonies would be two consents that can disagree.
      if (rootAuth.kind === "safe-passkey") {
        if (!safeApproval) {
          return jsonBig(
            c,
            {
              error: "safe_approval_unavailable",
              detail:
                "This root is a Safe but no Safe approval path is wired — a proof collected now would settle nothing.",
            },
            501,
          );
        }
        let planned: Awaited<ReturnType<SafeApprovalSurface["challengeFor"]>>;
        try {
          planned = await safeApproval.challengeFor(body.subject, action === "intent:approve");
        } catch (err) {
          return jsonBig(
            c,
            {
              error: "safe_tx_unbuildable",
              detail: err instanceof Error ? err.message.split("\n")[0] : "unknown error",
            },
            502,
          );
        }
        return jsonBig(c, {
          required: true,
          kind: rootAuth.kind,
          ...rootAuth.issueChallenge(action, body.subject, planned.challenge),
          safeAddress: planned.safeAddress,
          safeTxHash: planned.safeTxHash,
          /**
           * The Safe's signer requires it, so a "preferred" ceremony would
           * produce an assertion that passes here and reverts onchain.
           */
          userVerification: "required" as const,
          /** False means the caller's own wallet has to send the built transaction. */
          relayed: await safeApproval.canRelay(),
        });
      }
    }
    return jsonBig(c, {
      required: true,
      kind: rootAuth.kind,
      ...rootAuth.issueChallenge(action, body.subject),
    });
  });

  /**
   * Retire a session key.
   *
   * Gated on a fresh root proof whenever a root is configured, because a key's
   * revocation is the user's decision and not the control plane's.
   *
   * `containment: true` is the one exception, reserved for automated narrowing
   * (a guardian lockdown, an agent pause). It can only ever take authority
   * away, never issue any — rotate refuses it outright — and it is audited
   * under its own name so the trail never reads as though a root signed.
   */
  app.post("/sessions/revoke", async (c) => {
    const body = await bodyOf<{
      sessionId?: string;
      challenge?: string;
      rootProof?: RootProof;
      containment?: boolean;
    }>(c);
    if (!body.sessionId) return jsonBig(c, { error: "sessionId_required" }, 400);
    let authorizedBy = "containment";
    if (!body.containment) {
      const proof = await proveRoot({
        action: "session:revoke",
        subject: body.sessionId,
        ...(body.challenge ? { challenge: body.challenge } : {}),
        ...(body.rootProof ? { proof: body.rootProof } : {}),
      });
      if (!proof.ok) return jsonBig(c, { error: proof.error }, proof.status);
      authorizedBy = proof.via === "unconfigured" ? "unauthenticated" : `root:${proof.via}`;
    }
    const result = await runtime.revokeSessionById(body.sessionId, authorizedBy);
    return jsonBig(c, { ...result, authorizedBy, ...simulatedMark, mode: runtime.mode });
  });

  /**
   * Retire a key and issue its replacement under the retired key's own bounds.
   *
   * Lives here rather than being composed by a caller out of revoke + boot: a
   * caller composing it supplies the new key's scopes, and a rotation whose
   * scopes are an argument is an issue endpoint. The bounds are read from the
   * chain, so the replacement can only ever be equal or narrower.
   */
  app.post("/sessions/rotate", async (c) => {
    const body = await bodyOf<{
      sessionId?: string;
      challenge?: string;
      rootProof?: RootProof;
    }>(c);
    if (!body.sessionId) return jsonBig(c, { error: "sessionId_required" }, 400);
    const proof = await proveRoot({
      action: "session:rotate",
      subject: body.sessionId,
      ...(body.challenge ? { challenge: body.challenge } : {}),
      ...(body.rootProof ? { proof: body.rootProof } : {}),
    });
    if (!proof.ok) return jsonBig(c, { error: proof.error }, proof.status);
    const authorizedBy = proof.via === "unconfigured" ? "unauthenticated" : `root:${proof.via}`;
    const result = await runtime.rotateSessionById(body.sessionId, authorizedBy);
    return jsonBig(c, { ...result, authorizedBy, ...simulatedMark, mode: runtime.mode });
  });

  /* ——— standing agent controls (F1.7) ——— */

  app.get("/agents/controls", async (c) =>
    jsonBig(c, {
      paused: runtime.listPausedAgents(),
      briefs: runtime.listAgentBriefs(),
      approverNarrative: runtime.approverNarrativeSettings(),
      // False when stored controls were never read — an empty list then means
      // "unknown", not "nothing is paused and nobody is briefed".
      hydrated: runtime.agentControlsHydrated,
      mode: runtime.mode,
    }),
  );

  /**
   * Stop an agent acting through this orchestrator: no new session keys, and
   * every live one revoked. Deliberately not 500 on a partial revoke — the
   * gate holds either way, and the caller is told exactly which keys survived
   * so it can say so rather than reporting an unknown state.
   */
  app.post("/agents/pause", async (c) => {
    const body = await bodyOf<{ agent?: string; reason?: string }>(c);
    if (!body.agent) return jsonBig(c, { error: "agent_required" }, 400);
    const agent = body.agent as `0x${string}`;
    const result = await runtime.pauseAgent(agent, body.reason);
    // A run parked on a human is authority waiting to be spent, and pausing an
    // agent is an operator saying it should spend none. Leaving its paused runs
    // resumable would make the pause a delay rather than a stop, so they are
    // cancelled here with the reason attached (F2.26).
    const wanted = agent.toLowerCase();
    const cancelled: string[] = [];
    for (const state of await flows.openRuns()) {
      if (state.status !== "waiting") continue;
      if ((state.principal ?? "").toLowerCase() !== wanted) continue;
      try {
        await flows.cancel(state.runId, `principal paused${body.reason ? `: ${body.reason}` : ""}`);
        cancelled.push(state.runId);
      } catch (err) {
        console.error(
          `[@lacrew/orchestrator] could not cancel run ${state.runId} for paused agent ${agent}:`,
          err,
        );
      }
    }
    return jsonBig(c, { ...result, cancelledRuns: cancelled, mode: runtime.mode });
  });

  app.post("/agents/resume", async (c) => {
    const body = await bodyOf<{ agent?: string }>(c);
    if (!body.agent) return jsonBig(c, { error: "agent_required" }, 400);
    return jsonBig(c, { ...runtime.resumeAgent(body.agent as `0x${string}`), mode: runtime.mode });
  });

  /**
   * Replace an agent's standing brief. Layers are applied in the order given
   * and their labels are stored, never interpreted — see agentControls.ts.
   *
   * A layer carries three things and all three are read here. Taking only
   * `text` would make every save through this route a silent uninstall of the
   * resources and skills the layer already had, which is how an installed pack
   * disappears the next time somebody edits the guidelines above it.
   */
  app.put("/agents/brief", async (c) => {
    const body = await bodyOf<{
      agent?: string;
      layers?: Array<{
        label?: string;
        text?: string;
        resources?: Array<{ kind?: string; ref?: string; note?: string }>;
        skills?: Array<{
          name?: string;
          when?: string;
          instructions?: string;
          source?: { pack?: string; version?: string; skill?: string };
        }>;
      }>;
    }>(c);
    if (!body.agent) return jsonBig(c, { error: "agent_required" }, 400);
    if (!Array.isArray(body.layers)) return jsonBig(c, { error: "layers_required" }, 400);
    const layers = body.layers.map((l) => ({
      label: String(l.label ?? ""),
      text: String(l.text ?? ""),
      resources: (Array.isArray(l.resources) ? l.resources : []).map((r) => ({
        kind: String(r.kind ?? ""),
        ref: String(r.ref ?? ""),
        ...(r.note ? { note: String(r.note) } : {}),
      })),
      skills: (Array.isArray(l.skills) ? l.skills : []).map((s) => ({
        name: String(s.name ?? ""),
        ...(s.when ? { when: String(s.when) } : {}),
        instructions: String(s.instructions ?? ""),
        // Provenance round-trips so an edit through the directive editor does
        // not orphan a pack's skills from the pack that installed them.
        ...(s.source?.pack && s.source.skill
          ? {
              source: {
                pack: String(s.source.pack),
                version: String(s.source.version ?? ""),
                skill: String(s.source.skill),
              },
            }
          : {}),
      })),
    }));
    try {
      const brief = runtime.setAgentBrief(body.agent as `0x${string}`, layers);
      return jsonBig(c, {
        agent: body.agent,
        brief,
        systemPrompt: runtime.systemPromptFor(body.agent),
        mode: runtime.mode,
      });
    } catch (err) {
      return jsonBig(c, { error: err instanceof Error ? err.message : "brief_failed" }, 400);
    }
  });

  /**
   * What an approving seat is shown of a requester's own words (F2.6).
   * `off` withholds it entirely, `quarantine` keeps it bounded and labelled,
   * `inherit` (or null) clears the seat back to the workspace default.
   */
  app.put("/agents/approver-narrative", async (c) => {
    const body = await bodyOf<{ agent?: string; mode?: string | null }>(c);
    if (!body.agent || !/^0x[0-9a-fA-F]{40}$/.test(body.agent)) {
      return jsonBig(c, { error: "agent_required" }, 400);
    }
    const mode =
      body.mode === null || body.mode === undefined || body.mode === "inherit" ? null : body.mode;
    if (mode !== null && !isApproverNarrativeMode(mode)) {
      return jsonBig(c, { error: "invalid_approver_narrative" }, 400);
    }
    const result = runtime.setApproverNarrative(body.agent as `0x${string}`, mode);
    return jsonBig(c, {
      agent: body.agent.toLowerCase(),
      mode: mode ?? "inherit",
      ...result,
      workspaceDefault: runtime.approverNarrativeSettings().default,
    });
  });

  /* ——— target ABIs (F2.6) ——— */

  app.get("/targets/abi", (c) =>
    jsonBig(c, { abis: runtime.targetAbis.list(), hydrated: runtime.targetAbis.hydrated }),
  );

  /**
   * Register (or replace) the ABI the approver view decodes one target's
   * calldata with. Only function fragments are kept; a body with none is
   * refused, since an entry that decodes nothing would read as registered.
   */
  app.put("/targets/abi", async (c) => {
    const body = await bodyOf<{ target?: unknown; name?: unknown; abi?: unknown }>(c);
    try {
      const record = runtime.targetAbis.set(body);
      runtime.recordAudit({
        type: "TargetAbiChanged",
        at: record.updatedAt,
        payload: {
          target: record.target,
          name: record.name,
          functions: record.abi.length,
          action: "set",
        },
      });
      return jsonBig(c, { abi: record });
    } catch (err) {
      if (err instanceof TargetAbiError) return jsonBig(c, { error: err.message }, 400);
      throw err;
    }
  });

  app.delete("/targets/abi", (c) => {
    const target = c.req.query("target") ?? "";
    if (!/^0x[0-9a-fA-F]{40}$/.test(target)) return jsonBig(c, { error: "invalid_target" }, 400);
    const removed = runtime.targetAbis.remove(target);
    if (removed) {
      runtime.recordAudit({
        type: "TargetAbiChanged",
        at: new Date().toISOString(),
        payload: { target: target.toLowerCase(), action: "remove" },
      });
    }
    return jsonBig(c, { removed });
  });

  /* ——— skill packs (F2.23) ——— */

  const skillPacks = createSkillPacksSurface({
    runtime,
    listFlowIds: async () => (await flows.list()).map((f) => f.id),
    /**
     * Registered **and** credentialed.
     *
     * `list()` answers "is this connector configured", which is not the
     * question a pack's `requires` is asking. A GitHub connector registered
     * with no token is a connector every call through fails on, so a merge
     * procedure installed against it is a procedure that fails at the step
     * that matters — the same defect an unregistered connector causes, and the
     * one `requires` exists to refuse. Readiness is presence of the env vars,
     * never a value, so nothing here reads a credential.
     */
    listConnectors: () => {
      const ready = (connectors?.describe() ?? []).filter((conn) => conn.auth.ready);
      return {
        ids: ready.map((conn) => conn.id),
        tools: ready.flatMap((conn) => conn.routes.map((route) => `${conn.id}.${route.name}`)),
      };
    },
    /**
     * The first-party tools every seat has, plus the external MCP tools this
     * one may actually call.
     *
     * The external half is the seat's admitted slice rather than the servers'
     * catalogue, for the same reason `listConnectors` filters on credentials: a
     * `requires` naming a tool that is registered-but-refused would install a
     * procedure that fails at the step it exists for. And on a shared
     * orchestrator the process-wide list is another workspace's answer.
     */
    listMcpTools: (subject) => [
      ...listLacrewMcpTools().map((tool) => tool.name),
      ...(externalMcp?.toolNames(subject ?? {}) ?? []),
    ],
    subjectFor: async (agent) => ({ principal: agent, managers: await managersOf(agent) }),
  });

  /**
   * The packs that ship, each with what it needs and whether this deployment
   * has it.
   *
   * The readiness is computed rather than stored: a connector registered after
   * this list was last read must not leave a pack showing as uninstallable, and
   * a credential unset since must not leave one showing as ready.
   *
   * Bodies are served, not withheld. A pack is instruction that lands in a
   * model's system prompt, and "reviewable before install" is the reason it is
   * data rather than prose typed into a dialog — a catalog that shows only the
   * triggers would leave every consumer of this route asking an operator to
   * approve text nobody can read here.
   */
  app.get("/skills/packs", async (c) => {
    // `?as=` for the same reason the tools page takes it: whether a pack is
    // installable depends on which external tools that seat may call.
    const packsAs = c.req.query("as");
    const available = await skillPacks.availability(
      packsAs ? { principal: packsAs, managers: await managersOf(packsAs) } : undefined,
    );
    return jsonBig(c, {
      packs: firstPartySkillPacks.map((pack) => {
        const missing = missingRequirements(pack, available);
        return {
          id: pack.id,
          version: pack.version,
          name: pack.name,
          summary: pack.summary,
          scope: pack.scope,
          skills: pack.skills.map((s) => ({
            id: s.id,
            name: s.name,
            trigger: s.trigger,
            body: s.body,
          })),
          requires: pack.requires ?? {},
          missing,
          installable:
            missing.flows.length + missing.connectors.length + missing.mcpTools.length === 0,
        };
      }),
      available,
      mode: runtime.mode,
    });
  });

  /** Which packs one agent's directive currently carries. */
  app.get("/agents/skills", async (c) => {
    const agent = c.req.query("agent");
    if (!agent) return jsonBig(c, { error: "agent_required" }, 400);
    return jsonBig(c, {
      agent,
      packs: skillPacks.installed(agent as `0x${string}`),
      brief: runtime.agentBrief(agent as `0x${string}`),
      mode: runtime.mode,
    });
  });

  /**
   * Install a pack onto an agent's directive — either one that ships (`packId`)
   * or one the caller supplies inline (`pack`), which is the path a file, an
   * export, or a marketplace payload takes.
   *
   * Three refusals, each with its own status because they need different
   * fixes: a malformed pack is 400, a requirement this deployment does not
   * meet is 409 (register the thing, then retry), and a directive that would
   * blow its rendered ceiling is 413.
   */
  app.post("/agents/skills/install", async (c) => {
    const body = await bodyOf<{ agent?: string; packId?: string; pack?: unknown; label?: string }>(
      c,
    );
    if (!body.agent) return jsonBig(c, { error: "agent_required" }, 400);

    let pack: SkillPack | undefined;
    if (body.pack !== undefined) {
      const read = readSkillPack(body.pack);
      if (!read.pack) return jsonBig(c, { error: "invalid_skill_pack", errors: read.errors }, 400);
      pack = read.pack;
    } else if (body.packId) {
      pack = getSkillPack(body.packId);
      if (!pack) return jsonBig(c, { error: `unknown_skill_pack: ${body.packId}` }, 404);
    } else {
      return jsonBig(c, { error: "pack_or_packId_required" }, 400);
    }

    try {
      const report = await skillPacks.install(body.agent as `0x${string}`, pack, {
        ...(body.label ? { label: body.label } : {}),
      });
      return jsonBig(c, {
        ...report,
        systemPrompt: runtime.systemPromptFor(body.agent),
        mode: runtime.mode,
      });
    } catch (err) {
      if (err instanceof SkillPackRequirementsError) {
        return jsonBig(c, { error: err.message, pack: err.pack, missing: err.missing }, 409);
      }
      if (err instanceof SkillPackTooLargeError) {
        return jsonBig(c, { error: err.message, pack: err.pack, chars: err.chars }, 413);
      }
      return jsonBig(c, { error: msgOf(err, "skill_pack_install_failed") }, 400);
    }
  });

  /** Remove every skill a pack installed, leaving hand-written ones in place. */
  app.post("/agents/skills/remove", async (c) => {
    const body = await bodyOf<{ agent?: string; packId?: string }>(c);
    if (!body.agent) return jsonBig(c, { error: "agent_required" }, 400);
    if (!body.packId) return jsonBig(c, { error: "packId_required" }, 400);
    try {
      const result = skillPacks.remove(body.agent as `0x${string}`, body.packId);
      return jsonBig(c, {
        ...result,
        brief: runtime.agentBrief(body.agent as `0x${string}`),
        mode: runtime.mode,
      });
    } catch (err) {
      return jsonBig(c, { error: msgOf(err, "skill_pack_remove_failed") }, 400);
    }
  });

  /* ——— conversation (F1.7) ——— */

  app.get("/messages", async (c) => {
    const limit = clampLimit(c.req.query("limit"), 100, 1000);
    const threadId = c.req.query("thread");
    if (threadId) {
      const scope = scopeOfThread(threadId);
      if (!scope) return jsonBig(c, { error: "unknown_thread" }, 400);
      return jsonBig(c, {
        thread: threadId,
        messages: runtime.thread(scope, limit),
        openQuestions: runtime.openQuestions(scope),
        mode: runtime.mode,
      });
    }
    return jsonBig(c, {
      messages: runtime.recentMessages(limit),
      threads: runtime.listThreads(),
      // Every unanswered question, so a caller can show the queue without
      // reading each thread to find out one was waiting.
      openQuestions: runtime.allOpenQuestions(),
      mode: runtime.mode,
    });
  });

  /**
   * Post a message. Never a decision: this endpoint returns no verdict and
   * grants no authority, and a caller routing an approval through it has
   * reintroduced the trust the protocol exists to remove.
   */
  app.post("/messages", async (c) => {
    const body = await bodyOf<{
      thread?: string;
      author?: string;
      authorId?: string;
      authorKind?: string;
      kind?: string;
      body?: string;
      options?: string[];
      replyTo?: string;
      to?: string;
      refs?: Array<{ kind?: string; id?: string }>;
      blocks?: unknown[];
      via?: string;
    }>(c);
    if (!body.thread) return jsonBig(c, { error: "thread_required" }, 400);
    if (!body.author) return jsonBig(c, { error: "author_required" }, 400);
    if (!body.body) return jsonBig(c, { error: "body_required" }, 400);
    const scope = scopeOfThread(body.thread);
    if (!scope) return jsonBig(c, { error: "unknown_thread" }, 400);
    const authorKind = body.authorKind === "human" ? "human" : "agent";
    // An assigned gate (F2.27) refuses before the message is stored, so the
    // person is told their answer decided nothing rather than watching it land
    // in the thread and change nothing. The gate stays open for its assignee;
    // a non-assignee who wants to say something posts a note, not an answer.
    const refusal =
      body.kind === "answer"
        ? humanGates?.assigneeRefusal({
            author: body.author,
            authorKind,
            ...(body.authorId ? { authorId: body.authorId } : {}),
            ...(body.replyTo ? { replyTo: body.replyTo } : {}),
          })
        : null;
    if (refusal) {
      return jsonBig(
        c,
        {
          error: "gate_assignee_mismatch",
          gateId: refusal.gateId,
          stepId: refusal.stepId,
          assignee: refusal.assignee,
        },
        403,
      );
    }
    try {
      const message = runtime.postMessage({
        scope,
        author: body.author,
        ...(body.authorId ? { authorId: body.authorId } : {}),
        authorKind,
        kind: body.kind,
        body: body.body,
        options: body.options,
        replyTo: body.replyTo,
        to: body.to,
        blocks: body.blocks,
        // Where it came from, when the caller bridged it in from somewhere the
        // app is not (F2.19). Dropped unless it looks like a channel slug.
        via: body.via,
        refs: (body.refs ?? [])
          .filter((r) => r?.id)
          .map((r) => ({ kind: (r.kind ?? "intent") as "intent", id: String(r.id) })),
      });
      return jsonBig(c, { message, mode: runtime.mode });
    } catch (err) {
      return jsonBig(c, { error: err instanceof Error ? err.message : "post_failed" }, 400);
    }
  });

  app.post("/tick", async (c) => {
    const body = await bodyOf<{ value?: string }>(c);
    const value = body.value ? parseBigInt(body.value) : 75n * 10n ** 6n;
    if (value === null) return jsonBig(c, { error: "value_must_be_an_integer" }, 400);
    return jsonBig(c, await runtime.tick(value));
  });

  app.get("/intents", async (c) => jsonBig(c, { intents: await runtime.listPending() }));

  app.get("/intents/history", async (c) => {
    const limit = clampLimit(c.req.query("limit"), 50, 500);
    return jsonBig(c, {
      intents: await runtime.intentHistory(limit),
      store: runtime.runtimeStoreName,
      mode: runtime.mode,
    });
  });

  app.get("/audit", async (c) => jsonBig(c, { events: await runtime.audit() }));

  app.get("/usage", async (c) => {
    // Raw operation counts by audit-event type for a period (?since=ISO, or
    // the current UTC month). The cloud folds these into billing meters;
    // billing semantics deliberately do not live in this package. `complete`
    // says whether the full persisted trail answered or only the bounded
    // in-memory ring — a partial count served as a total is a billing lie.
    const since = c.req.query("since") || undefined;
    if (since && Number.isNaN(Date.parse(since))) {
      return jsonBig(c, { error: "invalid_since" }, 400);
    }
    const usage = await runtime.usage(since);
    return jsonBig(c, { ...usage, mode: runtime.mode });
  });

  app.get("/usage/daily", async (c) => {
    // The same raw counts as /usage, cut per UTC day over [from, to) so a UI
    // can chart them (?by=agent groups by the payload's agent instead). `to`
    // defaults to now and `from` to 30 days before `to`; the window is capped
    // so one request cannot ask for an unbounded scan. `complete` carries the
    // same promise as on /usage. Each row also carries what the recorded
    // transactions cost: `gasFeeWei` (summed fees somebody in the org paid, a
    // decimal string), `gasTxCount` (how many had a fee) and `gasByPayer` (the
    // same per payer, sponsored included); `gasComplete` is `complete` for those.
    const toParam = c.req.query("to") || undefined;
    const fromParam = c.req.query("from") || undefined;
    const by = c.req.query("by") || undefined;
    if (by !== undefined && by !== "agent") {
      return jsonBig(c, { error: "invalid_by" }, 400);
    }
    const to = toParam ? Date.parse(toParam) : Date.now();
    if (Number.isNaN(to)) return jsonBig(c, { error: "invalid_to" }, 400);
    const from = fromParam ? Date.parse(fromParam) : to - USAGE_DAILY_DEFAULT_DAYS * DAY_MS;
    if (Number.isNaN(from)) return jsonBig(c, { error: "invalid_from" }, 400);
    if (from >= to) return jsonBig(c, { error: "invalid_window" }, 400);
    if (to - from > USAGE_DAILY_MAX_DAYS * DAY_MS) {
      return jsonBig(c, { error: "window_too_large", maxDays: USAGE_DAILY_MAX_DAYS }, 400);
    }
    const fromIso = new Date(from).toISOString();
    const toIso = new Date(to).toISOString();
    const usage =
      by === "agent"
        ? await runtime.usageByAgent(fromIso, toIso)
        : await runtime.usageDaily(fromIso, toIso);
    return jsonBig(c, {
      ...usage,
      // Nothing simulated costs gas: the zeros beside this are "no chain", not
      // "free transactions".
      ...(sandboxed ? { gas: { available: false, reason: "sandbox" } } : {}),
      mode: runtime.mode,
    });
  });

  /**
   * Report a transaction somebody other than this orchestrator sent — the
   * CLI's own client, a deploy, an agent's wallet — so its fee joins the same
   * ledger `/usage/daily` sums.
   *
   * The body names a hash and says who paid; everything else is read from this
   * orchestrator's chain. The transaction must have been sent to a contract of
   * this deployment or to the root Safe (or have deployed one of them), so an
   * arbitrary hash cannot be charged to the org. `sponsored` is not accepted:
   * that is a property of a user operation, which a transaction hash cannot
   * prove.
   */
  app.post("/usage/gas", async (c) => {
    const body = await bodyOf<{
      txHash?: string;
      kind?: string;
      payer?: string;
      agent?: string;
    }>(c);
    if (typeof body.txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(body.txHash)) {
      return jsonBig(c, { error: "txHash_required" }, 400);
    }
    const payer = body.payer ?? "orchestrator";
    if (payer !== "orchestrator" && payer !== "agent" && payer !== "approver") {
      return jsonBig(c, { error: "invalid_payer" }, 400);
    }
    if (body.agent !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(String(body.agent))) {
      return jsonBig(c, { error: "invalid_agent" }, 400);
    }
    const kind = typeof body.kind === "string" ? body.kind.trim().slice(0, 64) : "";
    const outcome = await runtime.recordTransactionGas(body.txHash as `0x${string}`, {
      kind: kind || "reported",
      payer,
      ...(body.agent ? { agent: body.agent as `0x${string}` } : {}),
      targets: [
        ...runtime.deploymentAddresses(),
        ...(safeApproval ? [safeApproval.safeAddress] : []),
      ],
    });
    if (!outcome.recorded) {
      const status =
        outcome.reason === "no_chain" ? 409 : outcome.reason === "receipt_not_found" ? 404 : 422;
      return jsonBig(c, { error: outcome.reason }, status);
    }
    return jsonBig(c, outcome);
  });

  /**
   * The org chart, with each seat's blueprint role id where one was bound.
   *
   * The chain carries `{account, kind, parent, active}` and no names, so the
   * role id is layered on from this orchestrator's own record (F2.25) — which
   * is what lets a checklist find the `reviewer` seat after somebody renamed
   * it. A node nothing bound is served exactly as it arrived.
   */
  app.get("/org", async (c) => {
    const nodes = (await runtime.getClient().getOrgTree()) as OrgNode[];
    // Each seat's allowance rides along: what it can still spend and what a
    // payroll run grants it, in the primary asset or `?asset=SYMBOL|token`.
    // A chart is still a chart when that read fails, so the nodes are served
    // without it and `allowancesAvailable` says the figures are missing, not zero.
    const asset = c.req.query("asset") || undefined;
    const allowances = await runtime.getAllowanceStatus(asset).catch((err) => {
      console.error("[@lacrew/orchestrator] /org: allowance read failed:", err);
      return null;
    });
    const allowanceOf = new Map((allowances ?? []).map((a) => [a.account.toLowerCase(), a]));
    const bound = crewBindings ? crewBindings.apply(nodes) : nodes;
    return jsonBig(c, {
      nodes: bound.map((node) => {
        const allowance = allowanceOf.get(node.account.toLowerCase());
        if (!allowance) return node;
        const { account: _account, ...figures } = allowance;
        return { ...node, allowance: figures };
      }),
      allowancesAvailable: allowances !== null,
      mode: runtime.mode,
      chainId: runtime.chainId,
    });
  });

  /**
   * Every node's remaining allowance beside its per-epoch grant, as base-unit
   * strings. `remaining` is the Treasury's own balance for the node, so a
   * caller budgeting against it needs no second read and no inference.
   * Optional ?asset=SYMBOL|token; omit for the primary (USDC) stack.
   */
  app.get("/allowances", async (c) => {
    const asset = c.req.query("asset") || undefined;
    try {
      const allowances = await runtime.getAllowanceStatus(asset);
      return jsonBig(c, { allowances, asset, mode: runtime.mode });
    } catch (err) {
      return jsonBig(c, { error: msgOf(err, "allowances_read_failed") }, 400);
    }
  });

  /* ——— blueprint seat bindings (F2.25) ——— */

  /**
   * Which account each blueprint seat landed on.
   *
   * `?crew=` / `?blueprint=` narrow to one scope and also return `roles` in the
   * shape `bindCrewFlow` takes, so a caller installing flows does not have to
   * reshape the list itself.
   */
  app.get("/crew/bindings", async (c) => {
    if (!crewBindings) return jsonBig(c, { error: "crew_bindings_unavailable" }, 503);
    const crewId = c.req.query("crew")?.trim();
    const blueprintId = c.req.query("blueprint")?.trim();
    const scope =
      crewId || blueprintId
        ? { ...(crewId ? { crewId } : {}), ...(blueprintId ? { blueprintId } : {}) }
        : undefined;
    return jsonBig(c, {
      bindings: crewBindings.list(scope),
      roles: crewBindings.roles(scope),
      ...(scope ? { scope: crewBindingScope(scope) } : {}),
    });
  });

  /**
   * Record what an install bound. Merges, never replaces: a second pass that
   * lands one more hire must not erase the seats the first one bound, and a
   * blank address clears one entry rather than storing an empty string.
   *
   * Nothing here is authority — a bound role id *finds* a seat whose readiness
   * is still derived live, and it admits no target and grants no budget.
   */
  app.put("/crew/bindings", async (c) => {
    if (!crewBindings) return jsonBig(c, { error: "crew_bindings_unavailable" }, 503);
    const body = await bodyOf<{
      crewId?: string;
      blueprintId?: string;
      roles?: Record<string, string>;
      labels?: Record<string, string>;
    }>(c);
    const roles = body.roles;
    if (!roles || typeof roles !== "object" || Array.isArray(roles)) {
      return jsonBig(c, { error: "roles_required" }, 400);
    }
    const scope = {
      ...(body.crewId?.trim() ? { crewId: body.crewId.trim() } : {}),
      ...(body.blueprintId?.trim() ? { blueprintId: body.blueprintId.trim() } : {}),
    };
    const cleared: string[] = [];
    try {
      for (const [roleId, account] of Object.entries(roles)) {
        if (typeof account !== "string") throw new Error("crew_binding_account_invalid");
        if (!account.trim()) {
          if (await crewBindings.clear({ ...scope, roleId })) cleared.push(roleId.trim());
          continue;
        }
        const label = body.labels?.[roleId];
        await crewBindings.set({
          ...scope,
          roleId,
          account,
          ...(typeof label === "string" && label.trim() ? { label } : {}),
        });
      }
    } catch (err) {
      // The bindings written before the bad one stand. Rolling them back would
      // discard seats that were named correctly because a later line had a
      // typo, and this map is merged on every write anyway.
      return jsonBig(
        c,
        {
          error: msgOf(err, "invalid_crew_binding"),
          bindings: crewBindings.list(scope),
        },
        400,
      );
    }
    return jsonBig(c, {
      bindings: crewBindings.list(scope),
      roles: crewBindings.roles(scope),
      ...(cleared.length > 0 ? { cleared } : {}),
    });
  });

  /**
   * Settle a pending intent (PRD F2.6 / F1.3).
   *
   * The chain already refuses a `resolve` from anyone but the intent's
   * `awaitingApprover` (or, once that node is inactive or removed, the org root
   * standing in for it). What this route adds is the half the chain cannot see:
   * when the seat that must resolve is the human root, holding this
   * orchestrator's credential is not being the root. Without the gate, a deployment whose keyring happens
   * to include the root key — every Anvil fixture, and any self-host that put
   * root in `LACREW_PRIVATE_KEY` — would let a bearer token spend the root's
   * reserved authority, and the receipt would name the root as the approver.
   *
   * Manager-depth intents are untouched: the manager's own key is the authority
   * there, and demanding a root passkey for a spend inside a manager's bounds
   * would make the tree meaningless.
   */
  app.post("/intents/resolve", async (c) => {
    const body = await bodyOf<{
      intentId?: string;
      approved?: boolean;
      approver?: `0x${string}`;
      challenge?: string;
      rootProof?: RootProof;
    }>(c);
    if (!body.intentId || typeof body.approved !== "boolean") {
      return jsonBig(c, { error: "intentId_and_approved_required" }, 400);
    }

    let authority: ApprovalAuthority;
    try {
      authority = await runtime.approvalAuthority(body.intentId);
    } catch (err) {
      // Refused, not resolved. This read is what decides whether a proof is
      // demanded, and an unreadable answer that fell through to "resolve it"
      // would drop the gate exactly when the chain is having a bad day.
      return jsonBig(
        c,
        {
          error: "approver_unreadable",
          detail: err instanceof Error ? err.message.split("\n")[0] : "unknown error",
        },
        502,
      );
    }
    if (!authority.found) return jsonBig(c, { error: "intent_not_pending" }, 404);
    // The ledger refuses to approve for an agent that is inactive or gone
    // (`InactiveAgent`), so no proof is collected and nothing is signed for a
    // decision that cannot land. Rejection stays open: it is how such an
    // intent is closed.
    if (body.approved && !authority.agentActive) {
      return jsonBig(
        c,
        {
          error: "agent_inactive",
          detail:
            "The agent that proposed this intent is no longer an active node; it can only be denied.",
        },
        409,
      );
    }

    let authorizedBy = "approver";
    if (authority.isRoot) {
      const proof = await proveRoot({
        action: body.approved ? "intent:approve" : "intent:deny",
        subject: body.intentId,
        ...(body.challenge ? { challenge: body.challenge } : {}),
        ...(body.rootProof ? { proof: body.rootProof } : {}),
      });
      if (!proof.ok) return jsonBig(c, { error: proof.error }, proof.status);
      authorizedBy = proof.via === "unconfigured" ? "unauthenticated" : `root:${proof.via}`;

      // A Safe root is the sender, not merely the signer. The proof above says
      // the root consented; this is what makes the chain see the Safe on
      // `resolve`, and there is deliberately no fallback to a key this process
      // holds — an approval settled by the orchestrator's own EOA is exactly
      // the substitution a Safe root exists to rule out.
      if (proof.via === "safe-passkey") {
        if (!safeApproval) {
          return jsonBig(c, { error: "safe_approval_unavailable" }, 501);
        }
        if (body.rootProof?.kind !== "passkey") {
          return jsonBig(c, { error: "root_is_a_passkey" }, 400);
        }
        return resolveThroughSafe(c, {
          safeApproval,
          intentId: body.intentId,
          approved: body.approved,
          // The seat that must send: the Safe when the intent awaits it, and
          // equally when it stands in for an approver that is gone.
          awaitingApprover: authority.resolver,
          proof: body.rootProof,
          authorizedBy,
        });
      }
    }

    // The seat the ledger accepts, not the caller's suggestion: a body that
    // could name its own approver would pick which of this process's keys signs.
    const result = await runtime.resolve(
      body.intentId,
      body.approved,
      authority.resolver ?? undefined,
      authorizedBy,
    );
    return jsonBig(c, {
      ...result,
      authorizedBy,
      approver: authority.resolver,
      ...(authority.standIn ? { standInFor: authority.awaitingApprover } : {}),
      ...simulatedMark,
    });
  });

  /**
   * Record a Safe-root approval whose transaction the caller broadcast.
   *
   * Only reachable after `/intents/resolve` answered `safe_exec_unsigned` —
   * this deployment has no relayer for the chain, so the user's own wallet is
   * the sender. The chain is re-read rather than believed: a browser saying it
   * sent something is not a spend that happened, and an intent still awaiting
   * its approver comes back `confirmed: false` instead of clearing a queue.
   */
  app.post("/intents/confirm", async (c) => {
    const body = await bodyOf<{
      intentId?: string;
      approved?: boolean;
      txHash?: `0x${string}`;
    }>(c);
    if (!body.intentId || typeof body.approved !== "boolean") {
      return jsonBig(c, { error: "intentId_and_approved_required" }, 400);
    }
    if (sandboxed) throw new SandboxNeedsChainError("A Safe approval");
    if (!safeApproval) return jsonBig(c, { error: "safe_approval_unavailable" }, 501);
    try {
      const outcome = await runtime.confirmSafeResolve({
        intentId: body.intentId,
        approved: body.approved,
        approver: safeApproval.safeAddress,
        ...(body.txHash ? { txHash: body.txHash } : {}),
      });
      return jsonBig(c, {
        ...outcome,
        authorizedBy: "root:safe-passkey",
        approver: safeApproval.safeAddress,
      });
    } catch (err) {
      return jsonBig(
        c,
        { error: "approver_unreadable", detail: msgOf(err, "unknown error").split("\n")[0] },
        502,
      );
    }
  });

  app.get("/marketplace/quote", async (c) => {
    const catalogId = c.req.query("catalogId");
    if (!catalogId) return jsonBig(c, { error: "catalogId_required" }, 400);
    const seller = c.req.query("seller");
    if (!seller || !/^0x[0-9a-fA-F]{40}$/.test(seller)) {
      return jsonBig(c, { error: "seller_required" }, 400);
    }
    const buyer = c.req.query("buyer") as `0x${string}` | undefined;
    const quote = await runtime.marketplaceQuote(seller as `0x${string}`, catalogId);
    const entitlement = buyer
      ? await runtime.marketplaceEntitlement(seller as `0x${string}`, catalogId, buyer)
      : { purchased: false };
    return jsonBig(c, { ...quote, ...entitlement, mode: runtime.mode, chainId: runtime.chainId });
  });

  /**
   * Batch receipt reads: `buyers` is a comma-separated address list, answered
   * with a per-buyer map plus `purchased` (true when any buyer holds a
   * receipt). Lets a control plane gate paid-content delivery on "does any
   * agent in this org hold an entitlement?" in one round trip.
   */
  app.get("/marketplace/entitlement", async (c) => {
    const catalogId = c.req.query("catalogId");
    if (!catalogId) return jsonBig(c, { error: "catalogId_required" }, 400);
    const seller = c.req.query("seller");
    if (!seller || !/^0x[0-9a-fA-F]{40}$/.test(seller)) {
      return jsonBig(c, { error: "seller_required" }, 400);
    }
    const buyers = (c.req.query("buyers") ?? "")
      .split(",")
      .map((b) => b.trim())
      .filter(Boolean);
    if (buyers.length === 0) return jsonBig(c, { error: "buyers_required" }, 400);
    if (buyers.length > 100) return jsonBig(c, { error: "too_many_buyers" }, 400);
    if (!buyers.every((b) => /^0x[0-9a-fA-F]{40}$/.test(b))) {
      return jsonBig(c, { error: "buyers_must_be_addresses" }, 400);
    }
    const result = await runtime.marketplaceEntitlements(
      seller as `0x${string}`,
      catalogId,
      buyers as `0x${string}`[],
    );
    return jsonBig(c, {
      seller,
      catalogId,
      ...result,
      mode: runtime.mode,
      chainId: runtime.chainId,
    });
  });

  app.get("/marketplace/earnings", async (c) => {
    const payee = c.req.query("payee") as `0x${string}` | undefined;
    if (!payee) return jsonBig(c, { error: "payee_required" }, 400);
    return jsonBig(c, { ...(await runtime.marketplaceEarnings(payee)), mode: runtime.mode });
  });

  app.post("/marketplace/list", async (c) => {
    const body = await bodyOf<{ catalogId?: string; price?: string }>(c);
    if (!body.catalogId?.trim()) return jsonBig(c, { error: "catalogId_required" }, 400);
    if (body.price === undefined) return jsonBig(c, { error: "price_required" }, 400);
    try {
      const result = await runtime.marketplaceRegister({
        catalogId: body.catalogId.trim(),
        price: String(body.price),
      });
      return jsonBig(c, { ...result, mode: runtime.mode });
    } catch (err) {
      const refused = ledgerRefusal(c, err);
      if (refused) return refused;
      const message = err instanceof Error ? err.message : "register_failed";
      return jsonBig(c, { error: message }, message === "marketplace_requires_chain" ? 409 : 400);
    }
  });

  /**
   * Withdraw this runtime's own accrued seller balance. No payee input: the
   * contract pays `msg.sender`, so accepting one would only misdescribe where
   * the money can go.
   */
  app.post("/marketplace/withdraw", async (c) => {
    try {
      const result = await runtime.marketplaceWithdraw();
      return jsonBig(c, { ...result, mode: runtime.mode });
    } catch (err) {
      const refused = ledgerRefusal(c, err);
      if (refused) return refused;
      const message = err instanceof Error ? err.message : "withdraw_failed";
      const status =
        message === "marketplace_requires_chain" ? 409 : message === "nothing_owed" ? 409 : 400;
      return jsonBig(c, { error: message }, status);
    }
  });

  app.post("/marketplace/purchase", async (c) => {
    const body = await bodyOf<{
      catalogId?: string;
      seller?: `0x${string}`;
      agent?: `0x${string}`;
      buyer?: `0x${string}`;
    }>(c);
    if (!body.catalogId?.trim()) return jsonBig(c, { error: "catalogId_required" }, 400);
    if (!body.seller || !/^0x[0-9a-fA-F]{40}$/.test(body.seller)) {
      return jsonBig(c, { error: "seller_required" }, 400);
    }
    if (!body.agent) return jsonBig(c, { error: "agent_required" }, 400);
    try {
      const result = await runtime.marketplacePurchase({
        catalogId: body.catalogId.trim(),
        seller: body.seller,
        agent: body.agent,
        buyer: body.buyer,
      });
      return jsonBig(c, { ...result, mode: runtime.mode });
    } catch (err) {
      const refused = ledgerRefusal(c, err);
      if (refused) return refused;
      const message = err instanceof Error ? err.message : "purchase_failed";
      // A chainless runtime cannot settle, and saying so beats a fake receipt.
      return jsonBig(
        c,
        { error: message },
        message === "marketplace_purchase_requires_chain" ? 409 : 400,
      );
    }
  });

  app.get("/governance/proposals", async (c) =>
    jsonBig(c, {
      proposals: await runtime.listProposals(),
      mode: runtime.mode,
      chainId: runtime.chainId,
    }),
  );

  /**
   * The electorate and the quorum thresholds `execute()` gates on.
   *
   * Weight is enforced onchain, so this is a read of `votingPower` / `seatRole`
   * and the two quorums — not a policy this process decides. A consumer showing
   * a quorum should use these numbers: the contract's deployed defaults are
   * mutable by the human root.
   */
  app.get("/governance/electorate", async (c) => {
    try {
      const { seats, config, mode } = await runtime.listElectorate();
      return jsonBig(c, { seats, config, mode, chainId: runtime.chainId });
    } catch (err) {
      const message = err instanceof Error ? err.message : "electorate_failed";
      // A client that cannot read seats says so rather than inventing an
      // electorate — a fabricated seat list is worse than an absent one.
      return jsonBig(c, { error: message }, 501);
    }
  });

  app.post("/governance/propose-hire", async (c) => {
    const body = await bodyOf<{
      label?: string;
      kind?: "manager_agent" | "worker_agent";
      parent?: `0x${string}`;
      tier?: "low" | "high";
    }>(c);
    if (!body.label?.trim()) return jsonBig(c, { error: "label_required" }, 400);
    const result = await runtime.proposeHire({
      label: body.label.trim(),
      kind: body.kind,
      parent: body.parent,
      tier: body.tier,
    });
    return jsonBig(c, { ...result, mode: runtime.mode });
  });

  /**
   * Seat a human. Always a High-tier proposal — the module refuses seat admin
   * from any caller but itself, so there is no orchestrator-only route to a
   * second human and this endpoint cannot invent one.
   */
  app.post("/governance/propose-admit-human", async (c) => {
    const body = await bodyOf<{ account?: `0x${string}`; power?: string | number }>(c);
    if (!body.account) return jsonBig(c, { error: "account_required" }, 400);
    let power: bigint | undefined;
    if (body.power !== undefined && body.power !== "") {
      try {
        power = BigInt(body.power);
      } catch {
        return jsonBig(c, { error: "power_must_be_an_integer" }, 400);
      }
      if (power <= 0n) return jsonBig(c, { error: "power_must_be_positive" }, 400);
    }
    try {
      const result = await runtime.proposeAdmitHuman({ account: body.account, power });
      return jsonBig(c, { ...result, mode: runtime.mode });
    } catch (err) {
      const message = err instanceof Error ? err.message : "propose_failed";
      // A chainless runtime has no electorate to seat into; say so rather than
      // returning a proposal id for a seat that will never exist.
      return jsonBig(c, { error: message }, message.endsWith("unsupported_by_client") ? 501 : 400);
    }
  });

  /** Revoke a human's seat. The contract refuses the last one (`LastHumanSeat`). */
  app.post("/governance/propose-remove-human", async (c) => {
    const body = await bodyOf<{ account?: `0x${string}` }>(c);
    if (!body.account) return jsonBig(c, { error: "account_required" }, 400);
    try {
      const result = await runtime.proposeRemoveHuman({ account: body.account });
      return jsonBig(c, { ...result, mode: runtime.mode });
    } catch (err) {
      const message = err instanceof Error ? err.message : "propose_failed";
      return jsonBig(c, { error: message }, message.endsWith("unsupported_by_client") ? 501 : 400);
    }
  });

  app.post("/governance/propose-fire", async (c) => {
    const body = await bodyOf<{ account?: `0x${string}`; tier?: "low" | "high" }>(c);
    if (!body.account) return jsonBig(c, { error: "account_required" }, 400);
    const result = await runtime.proposeFire({ account: body.account, tier: body.tier });
    return jsonBig(c, { ...result, mode: runtime.mode });
  });

  app.post("/governance/propose-reparent", async (c) => {
    const body = await bodyOf<{
      account?: `0x${string}`;
      newParent?: `0x${string}`;
      tier?: "low" | "high";
    }>(c);
    if (!body.account || !body.newParent) {
      return jsonBig(c, { error: "account_and_newParent_required" }, 400);
    }
    const result = await runtime.proposeReparent({
      account: body.account,
      newParent: body.newParent,
      tier: body.tier,
    });
    return jsonBig(c, { ...result, mode: runtime.mode });
  });

  app.post("/governance/propose-set-grant", async (c) => {
    const body = await bodyOf<{
      account?: `0x${string}`;
      amount?: string | number;
      tier?: "low" | "high";
      /** Asset stack to fund (symbol or token); omit for the primary (USDC) stack. */
      asset?: string;
    }>(c);
    if (!body.account || body.amount === undefined || body.amount === "") {
      return jsonBig(c, { error: "account_and_amount_required" }, 400);
    }
    const amount = parseBigInt(body.amount);
    if (amount === null) return jsonBig(c, { error: "amount_must_be_an_integer" }, 400);
    try {
      const result = await runtime.proposeSetGrant({
        account: body.account,
        amount,
        tier: body.tier,
        asset: body.asset,
      });
      return jsonBig(c, {
        ...result,
        mode: runtime.mode,
        amount: amount.toString(),
        asset: body.asset,
      });
    } catch (err) {
      // The asset selector is operator input — an unknown asset (or a
      // non-primary asset in mock mode, which cannot resolve a stack) is a 400,
      // not the generic 500 the primary path keeps for chain/config failures.
      if (body.asset) {
        return jsonBig(c, { error: err instanceof Error ? err.message : "propose_failed" }, 400);
      }
      throw err;
    }
  });

  app.post("/governance/propose-set-grants", async (c) => {
    // Batch grant change in one proposal — the cadence-rescale path. Entries
    // carry base-unit amount strings; amount 0 clears that node's grant.
    const body = await bodyOf<{
      entries?: Array<{ account?: `0x${string}`; amount?: string | number }>;
      tier?: "low" | "high";
      asset?: string;
    }>(c);
    const raw = body.entries ?? [];
    if (raw.length === 0) {
      return jsonBig(c, { error: "entries_required" }, 400);
    }
    if (raw.some((e) => !e.account || e.amount === undefined || e.amount === "")) {
      return jsonBig(c, { error: "each_entry_needs_account_and_amount" }, 400);
    }
    const entries = raw.map((e) => ({ account: e.account!, amount: BigInt(e.amount!) }));
    try {
      const result = await runtime.proposeSetGrants({
        entries,
        tier: body.tier,
        asset: body.asset,
      });
      return jsonBig(c, { ...result, mode: runtime.mode, asset: body.asset });
    } catch (err) {
      if (body.asset) {
        return jsonBig(c, { error: err instanceof Error ? err.message : "propose_failed" }, 400);
      }
      throw err;
    }
  });

  app.post("/governance/propose-set-node-policy", async (c) => {
    const body = await bodyOf<{
      node?: `0x${string}`;
      policyModule?: `0x${string}`;
      tier?: "low" | "high";
    }>(c);
    if (!body.node || !body.policyModule) {
      return jsonBig(c, { error: "node_and_policyModule_required" }, 400);
    }
    const result = await runtime.proposeSetNodePolicy({
      node: body.node,
      policyModule: body.policyModule,
      tier: body.tier,
    });
    return jsonBig(c, { ...result, mode: runtime.mode });
  });

  app.post("/governance/propose-node-stack", async (c) => {
    // Deploy a node's desired stack (fresh rate/window modules with the given
    // params, shared whitelist/spend-cap) and propose binding it — the route
    // that makes a custom rate limit or time window a governance amendment
    // rather than a workspace annotation. Deploys are inert until governance
    // executes the bind, so this holds no authority the chain doesn't check.
    const body = await bodyOf<{
      node?: string;
      modules?: Array<Record<string, unknown>>;
      tier?: "low" | "high";
      asset?: string;
    }>(c);
    if (!body.node || !/^0x[0-9a-fA-F]{40}$/.test(body.node)) {
      return jsonBig(c, { error: "node_required" }, 400);
    }
    if (!Array.isArray(body.modules) || body.modules.length === 0 || body.modules.length > 8) {
      return jsonBig(c, { error: "modules_required" }, 400);
    }
    const specs: NodeStackModuleSpec[] = [];
    for (const m of body.modules) {
      if (m.kind === "whitelist" || m.kind === "spend_cap") {
        specs.push({ kind: m.kind });
      } else if (m.kind === "rate_limit") {
        const maxActions = Number(m.maxActions);
        const windowSeconds = Number(m.windowSeconds);
        if (
          !Number.isInteger(maxActions) ||
          maxActions < 1 ||
          maxActions > 1_000_000 ||
          !Number.isInteger(windowSeconds) ||
          windowSeconds < 1 ||
          windowSeconds > 7 * 86_400
        ) {
          return jsonBig(c, { error: "invalid_rate_limit_params" }, 400);
        }
        specs.push({ kind: "rate_limit", maxActions, windowSeconds });
      } else if (m.kind === "cumulative_value") {
        // Base-unit integers as decimal strings; per-payee "0" (or absent) = off.
        const maxValue = String(m.maxValue ?? "");
        const maxValuePerTarget = String(m.maxValuePerTarget ?? "0");
        const windowSeconds = Number(m.windowSeconds);
        if (
          !/^[1-9][0-9]{0,30}$/.test(maxValue) ||
          !/^(0|[1-9][0-9]{0,30})$/.test(maxValuePerTarget) ||
          !Number.isInteger(windowSeconds) ||
          windowSeconds < 1 ||
          windowSeconds > 365 * 86_400
        ) {
          return jsonBig(c, { error: "invalid_cumulative_value_params" }, 400);
        }
        specs.push({ kind: "cumulative_value", maxValue, maxValuePerTarget, windowSeconds });
      } else if (m.kind === "time_window") {
        const start = Number(m.startSecondOfDay);
        const end = Number(m.endSecondOfDay);
        // Mirrors TimeWindowPolicy's constructor guard (end > start, end ≤ 1 day)
        // so a bad window is refused here instead of as a deploy revert.
        if (
          !Number.isInteger(start) ||
          !Number.isInteger(end) ||
          start < 0 ||
          end <= start ||
          end > 86_400
        ) {
          return jsonBig(c, { error: "invalid_time_window_params" }, 400);
        }
        specs.push({ kind: "time_window", startSecondOfDay: start, endSecondOfDay: end });
      } else {
        return jsonBig(c, { error: "unknown_module_kind" }, 400);
      }
    }
    try {
      const result = await runtime.proposeNodePolicyStack({
        node: body.node as `0x${string}`,
        modules: specs,
        tier: body.tier,
        asset: body.asset || undefined,
      });
      return jsonBig(c, { ...result, asset: body.asset || undefined, mode: runtime.mode });
    } catch (err) {
      const refused = ledgerRefusal(c, err);
      if (refused) return refused;
      const message = err instanceof Error ? err.message : "propose_node_stack_failed";
      // No chain → 409 (nothing can be deployed honestly); anything else on
      // this route traces to input or wiring the caller can see.
      return jsonBig(c, { error: message }, message === "policy_deploy_requires_chain" ? 409 : 400);
    }
  });

  app.post("/governance/attach-policy-module", async (c) => {
    // Install a marketplace policy-module listing (F3.1): resolve the module
    // the payload names, append it to the stack the chain binds for this node,
    // and propose the bind. Nothing here changes what the node is allowed to
    // do — the purchase bought a payload, the vote binds the module.
    const body = await bodyOf<{
      node?: string;
      listing?: unknown;
      tier?: "low" | "high";
      asset?: string;
    }>(c);
    if (!body.node || !/^0x[0-9a-fA-F]{40}$/.test(body.node)) {
      return jsonBig(c, { error: "node_required" }, 400);
    }
    if (!body.listing) {
      return jsonBig(c, { error: "listing_required" }, 400);
    }
    try {
      const result = await runtime.proposeAttachPolicyModule({
        node: body.node as `0x${string}`,
        listing: body.listing,
        tier: body.tier,
        asset: body.asset || undefined,
      });
      return jsonBig(c, { ...result, asset: body.asset || undefined, mode: runtime.mode });
    } catch (err) {
      const refused = ledgerRefusal(c, err);
      if (refused) return refused;
      const message = err instanceof Error ? err.message : "attach_policy_module_failed";
      // No chain → 409: nothing can be proposed, and that is a deployment
      // fact rather than something the caller phrased wrong.
      return jsonBig(c, { error: message }, message === "policy_attach_requires_chain" ? 409 : 400);
    }
  });

  app.post("/governance/propose-set-whitelist", async (c) => {
    const body = await bodyOf<{
      target?: `0x${string}`;
      allowed?: boolean;
      tier?: "low" | "high";
      asset?: string;
    }>(c);
    if (!body.target || typeof body.allowed !== "boolean") {
      return jsonBig(c, { error: "target_and_allowed_required" }, 400);
    }
    try {
      const result = await runtime.proposeSetWhitelist({
        target: body.target,
        allowed: body.allowed,
        tier: body.tier,
        asset: body.asset || undefined,
      });
      return jsonBig(c, { ...result, asset: body.asset || undefined, mode: runtime.mode });
    } catch (err) {
      // A failing asset selector is operator input, like the agent-cap route.
      if (body.asset) {
        return jsonBig(
          c,
          { error: err instanceof Error ? err.message : "propose_set_whitelist_failed" },
          400,
        );
      }
      throw err;
    }
  });

  app.post("/governance/propose-set-agent-cap", async (c) => {
    const body = await bodyOf<{
      agent?: `0x${string}`;
      cap?: string | number;
      tier?: "low" | "high";
      asset?: string;
    }>(c);
    if (!body.agent || body.cap === undefined || body.cap === "") {
      return jsonBig(c, { error: "agent_and_cap_required" }, 400);
    }
    const cap = parseBigInt(body.cap);
    if (cap === null) return jsonBig(c, { error: "cap_must_be_an_integer" }, 400);
    try {
      const result = await runtime.proposeSetAgentCap({
        agent: body.agent,
        cap,
        tier: body.tier,
        asset: body.asset || undefined,
      });
      return jsonBig(c, {
        ...result,
        mode: runtime.mode,
        cap: cap.toString(),
        asset: body.asset || undefined,
      });
    } catch (err) {
      // The asset selector is operator input — an unknown asset is a 400,
      // not the generic 500 the primary path keeps for chain/config failures.
      if (body.asset) {
        return jsonBig(c, { error: err instanceof Error ? err.message : "propose_failed" }, 400);
      }
      throw err;
    }
  });

  app.post("/governance/vote", async (c) => {
    const body = await bodyOf<{ proposalId?: string; support?: boolean }>(c);
    if (!body.proposalId || typeof body.support !== "boolean") {
      return jsonBig(c, { error: "proposalId_and_support_required" }, 400);
    }
    const result = await runtime.voteGovernance(body.proposalId, body.support);
    return jsonBig(c, { ...result, mode: runtime.mode });
  });

  app.post("/governance/veto", async (c) => {
    const body = await bodyOf<{ proposalId?: string }>(c);
    if (!body.proposalId) return jsonBig(c, { error: "proposalId_required" }, 400);
    const result = await runtime.vetoGovernance(body.proposalId);
    return jsonBig(c, { ...result, mode: runtime.mode });
  });

  app.post("/governance/execute", async (c) => {
    const body = await bodyOf<{ proposalId?: string }>(c);
    if (!body.proposalId) return jsonBig(c, { error: "proposalId_required" }, 400);
    const result = await runtime.executeGovernance(body.proposalId);
    return jsonBig(c, { ...result, mode: runtime.mode });
  });

  app.get("/treasury/balances", async (c) => {
    // Real per-asset holdings read from each Treasury; [] in mock mode, so the
    // cloud can replace its demo holdings book with figures the chain holds.
    const balances = await runtime.getTreasuryBalances();
    return jsonBig(c, { balances, mode: runtime.mode });
  });

  app.get("/agents/balances", async (c) => {
    // What each node's own account holds — native float and one row per ERC-20
    // in the address book — grouped by chain. Distinct from allowances: this is
    // the balance in the account, not what the Treasury has reserved for it.
    // [] in mock mode; an empty list means no chain answered, not empty wallets.
    const chains = await runtime.getAgentWallets();
    return jsonBig(c, { chains, mode: runtime.mode });
  });

  /**
   * Whether this deployment has a play-money faucet — a test chain whose Treasury spends
   * the deployment's MockUSDC — and what a top-up gives. `available: false`
   * carries a stable `reason`; it is an answer, not an error. In sandbox mode
   * both faucet routes refuse with 409 `needs_chain`: a faucet mints a token on
   * a test chain, and a sandbox has `POST /sandbox/fund` instead.
   */
  app.get("/faucet", async (c) =>
    jsonBig(c, { ...(await runtime.faucetStatus()), mode: runtime.mode }),
  );

  /**
   * Credit play money to an org account: `{ account }`, nothing else.
   *
   * Play money is MockUSDC, a mock token with no value, and this route refuses
   * (`faucet_unavailable`) on every deployment without one. A top-up is not
   * an approval and adds no authority — no allowance, cap, grant, or policy
   * changes, and enforcement of every spend stays onchain. The amount is the
   * contract's fixed faucet amount; a body naming one is refused rather than
   * ignored, so no caller is left believing they chose it. The account must be
   * the Treasury or an active org node, so this is not a faucet to arbitrary
   * addresses.
   */
  app.post("/faucet/top-up", async (c) => {
    const body = await bodyOf<{ account?: unknown; amount?: unknown }>(c);
    if (body.amount !== undefined) return jsonBig(c, { error: "amount_is_fixed" }, 400);
    try {
      const result = await runtime.faucetTopUp({ account: body.account as string });
      return jsonBig(c, { ...result, mode: runtime.mode });
    } catch (err) {
      if (!(err instanceof FaucetError)) throw err;
      const status = {
        faucet_unavailable: 409,
        invalid_account: 400,
        account_not_in_org: 403,
        faucet_cooldown: 429,
      }[err.code];
      const res = jsonBig(c, { error: err.code, ...err.detail }, status);
      if (err.detail.retryAfterSeconds !== undefined) {
        res.headers.set("retry-after", String(err.detail.retryAfterSeconds));
      }
      return res;
    }
  });

  /* ——— the simulator's controls (sandbox mode only) ——— */

  /**
   * The simulator as it stands: its clock, its treasury of play money, and the
   * version of its stored state. Everything here is simulated. On an
   * orchestrator bound to a chain, every `/sandbox` route answers 409
   * `not_sandbox` — there is no simulator to report on, and none is started.
   */
  /** The simulator's status with the epoch cadence a caller skips its clock towards. */
  const sandboxView = async (): Promise<Record<string, unknown>> => ({
    ...(await runtime.sandboxStatus()),
    epoch: await epochStatus(),
    mode: runtime.mode,
  });

  app.get("/sandbox", async (c) => jsonBig(c, await sandboxView()));

  /**
   * Credit play money to the simulated treasury: `{ amount }`, a positive
   * integer in the token's base units, at most `limits.maxFund` per call.
   * Not an approval — no allowance, grant, cap or policy changes, and a spend
   * of it still goes through the simulated policy stack.
   */
  app.post("/sandbox/fund", async (c) => {
    const body = await bodyOf<{ amount?: unknown }>(c);
    const amount =
      typeof body.amount === "string" || typeof body.amount === "number"
        ? parseBigInt(body.amount)
        : null;
    if (!runtime.sandbox) throw new NotSandboxError();
    if (amount === null) return jsonBig(c, { error: "invalid_amount" }, 400);
    const funded = await runtime.sandboxFund(amount);
    return jsonBig(c, { ...funded, ...(await sandboxView()) });
  });

  /**
   * Move the simulator's clock forward: `{ seconds }`, a positive integer of
   * at most `limits.maxAdvanceSeconds`. Session keys expire, rate windows
   * roll and timelocks lapse as they would have. Time only moves forward; a
   * reset puts the clock back on wall time.
   *
   * An org with a cadence of its own (`epoch.clock: "org"`) has its scheduled
   * epoch run here, before the answer, when the clock moves past
   * `epoch.nextAt`: `epochRan` says whether it did. Advancing by
   * `epoch.secondsUntilNext` is "skip to the next pay period".
   */
  app.post("/sandbox/time/advance", async (c) => {
    const body = await bodyOf<{ seconds?: unknown }>(c);
    if (!runtime.sandbox) throw new NotSandboxError();
    if (typeof body.seconds !== "number") return jsonBig(c, { error: "invalid_seconds" }, 400);
    const advanced = await runtime.sandboxAdvanceTime(body.seconds);
    const epoch = (await epochCadence?.clockMoved("advanced")) ?? { ran: false };
    return jsonBig(c, {
      advancedSeconds: advanced.seconds,
      epochRan: epoch.ran,
      ...(await sandboxView()),
    });
  });

  /**
   * Start the simulation over: genesis again (one root node, no funds), the
   * clock back on wall time, and every simulated audit, intent and session
   * record deleted. Flows, directives, pauses and the conversation are kept.
   * Takes no body; there is nothing to choose.
   */
  app.post("/sandbox/reset", async (c) => {
    await runtime.sandboxReset();
    // The clock is back on wall time: the next epoch is worked out from there.
    await epochCadence?.clockMoved("reset");
    return jsonBig(c, { reset: true, ...(await sandboxView()) });
  });

  /**
   * The chains and tokens agent balances are read on. The cloud pushes this on
   * a settings change; a self-hoster sets WALLET_WATCHLIST instead. RPC URLs
   * are echoed back with their credentials masked — an operator needs to see
   * *which* endpoint is configured, never the key inside it.
   */
  app.get("/wallets/watchlist", (c) =>
    jsonBig(c, {
      watchlist: runtime.getWatchlist().map((w) => ({
        ...w,
        ...(w.rpcUrl ? { rpcUrl: maskRpcUrl(w.rpcUrl) } : {}),
      })),
      mode: runtime.mode,
    }),
  );

  app.post("/wallets/watchlist", async (c) => {
    const body = await bodyOf<{ watchlist?: unknown }>(c);
    const parsed = parseWatchlist(body.watchlist);
    if (!parsed.ok) return jsonBig(c, { error: parsed.error }, 400);
    // A watchlist rpcUrl is a URL this worker will POST JSON-RPC to, so it is
    // egress like any MCP server's and goes through the same perimeter check:
    // on a hosted pool that is the allowlist plus a refusal of private ranges,
    // which keeps a settings change from pointing the worker at its own network.
    const egress = options.mcpEgress ?? loadMcpEgressPolicyFromEnv();
    for (const chain of parsed.value) {
      if (!chain.rpcUrl) continue;
      const target = { transport: "http" as const, url: chain.rpcUrl };
      const verdict = checkMcpEgress(target, egress, "runtime");
      const resolved = verdict.ok
        ? await checkMcpEgressResolves(target, egress, async (host) => {
            const { lookup } = await import("node:dns/promises");
            return (await lookup(host, { all: true })).map((entry) => entry.address);
          })
        : verdict;
      if (!resolved.ok) {
        return jsonBig(
          c,
          {
            error: `rpc_url_refused:${resolved.reason}`,
            chainId: chain.chainId,
            detail: resolved.detail,
          },
          403,
        );
      }
    }
    runtime.setWatchlist(parsed.value);
    return jsonBig(c, { watchlist: parsed.value.length, mode: runtime.mode });
  });

  /**
   * An ERC-20's own symbol and decimals, read from the chain.
   *
   * The check before an operator saves a hand-entered token. A wrong decimals
   * renders a balance with the point in the wrong place; a wrong address reads
   * zero rather than erroring. Neither fails loudly, so the contract is asked
   * directly and 404 means "this address did not answer as an ERC-20 here" —
   * a refusal to guess, not a failed request.
   */
  app.get("/wallets/token", async (c) => {
    const chainId = Number(c.req.query("chainId"));
    const address = c.req.query("address") ?? "";
    if (!Number.isInteger(chainId) || chainId <= 0) {
      return jsonBig(c, { error: "invalid_chain_id" }, 400);
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
      return jsonBig(c, { error: "invalid_address" }, 400);
    }
    const found = await runtime.readWatchedToken(chainId, address as `0x${string}`);
    if (!found.ok) {
      // 404 = the chain answered and this is not a token. 503 = we could not
      // ask. Collapsing them would tell an operator to fix a correct address
      // because a shared endpoint happened to throttle.
      return jsonBig(
        c,
        { error: found.reason, detail: found.detail },
        found.reason === "not_erc20" ? 404 : 503,
      );
    }
    return jsonBig(c, {
      symbol: found.symbol,
      decimals: found.decimals,
      chainId,
      address,
      mode: runtime.mode,
    });
  });

  app.get("/assets", async (c) => {
    // The asset stacks this org can budget in (primary first). Drives the
    // cloud's grant/cap asset picker; [] in mock mode — the list is read from
    // the deployment's address book, never invented.
    return jsonBig(c, { assets: runtime.listAssets(), mode: runtime.mode });
  });

  app.get("/policies", async (c) => {
    // Per-node policy-stack composition (the module EscalationRouter binds per
    // node, plus each module's kind and enforced params) read from the chain —
    // what the cloud shows as a node's real stack instead of "unknown".
    // [] in mock mode; ?asset=SYMBOL|token selects a stack, ?node=0x… one node.
    const asset = c.req.query("asset") || undefined;
    const node = c.req.query("node") || undefined;
    if (node && !/^0x[0-9a-fA-F]{40}$/.test(node)) {
      return jsonBig(c, { error: "invalid_node" }, 400);
    }
    try {
      const policies = await runtime.getNodePolicies({
        asset,
        node: node as `0x${string}` | undefined,
      });
      return jsonBig(c, { policies, asset, mode: runtime.mode });
    } catch (err) {
      // A failing selector is operator input; a bare read failure is not.
      if (asset || node) {
        return jsonBig(
          c,
          { error: err instanceof Error ? err.message : "policies_read_failed" },
          400,
        );
      }
      throw err;
    }
  });

  app.get("/governance/grants", async (c) => {
    // Configured per-epoch grants for an asset's EpochStreamer — the current
    // budget the cloud reads to rescale when the workspace cadence changes.
    // Each grant carries the node's `remaining` allowance beside it (null when
    // the balance could not be read: missing is not zero).
    // Optional ?asset=SYMBOL|token; omit for the primary (USDC) stack.
    const asset = c.req.query("asset") || undefined;
    try {
      const configured = await runtime.getGrants(asset);
      const allowances = await runtime.getAllowanceStatus(asset).catch((err) => {
        console.error("[@lacrew/orchestrator] /governance/grants: allowance read failed:", err);
        return [];
      });
      const remainingOf = new Map(allowances.map((a) => [a.account.toLowerCase(), a.remaining]));
      const grants = configured.map((grant) => ({
        ...grant,
        remaining: remainingOf.get(grant.account.toLowerCase()) ?? null,
      }));
      return jsonBig(c, { grants, asset, mode: runtime.mode });
    } catch (err) {
      return jsonBig(c, { error: err instanceof Error ? err.message : "grants_read_failed" }, 400);
    }
  });

  app.get("/epoch", async (c) => {
    const q = queue.status();
    // Optional ?asset=SYMBOL|token reads that asset's own EpochStreamer.
    const asset = c.req.query("asset") || undefined;
    try {
      const currentEpoch = await runtime.getCurrentEpoch(asset);
      const cadence = await epochStatus();
      return jsonBig(c, {
        currentEpoch,
        asset,
        mode: runtime.mode,
        chainId: runtime.chainId,
        schedule: cadence.schedule,
        cadence,
        queue: q.provider,
      });
    } catch (err) {
      if (asset) {
        return jsonBig(c, { error: err instanceof Error ? err.message : "epoch_read_failed" }, 400);
      }
      throw err;
    }
  });

  app.post("/epoch", async (c) => {
    // Optional { asset } streams that asset's own EpochStreamer; omit for USDC.
    const body = await bodyOf<{ asset?: string }>(c);
    // Epoch-triggered flows fire even when the onchain stream can't run
    // (mock mode) — the automation layer stays testable everywhere.
    let result: Record<string, unknown> = {};
    let epochError: string | undefined;
    try {
      result = (await runtime.runEpoch(body.asset)) as unknown as Record<string, unknown>;
    } catch (err) {
      epochError = err instanceof Error ? err.message : "epoch_failed";
    }
    const epochRuns = await flows.runTriggered("epoch");
    return jsonBig(
      c,
      {
        ...result,
        ...(body.asset ? { asset: body.asset } : {}),
        ...(epochError ? { epochError } : {}),
        mode: runtime.mode,
        flowRuns: epochRuns.map((r) => ({
          runId: r.runId,
          flowId: r.flowId,
          status: r.status,
          steps: r.steps.length,
        })),
      },
      epochError && epochRuns.length === 0 ? 400 : 200,
    );
  });

  app.post("/epoch/schedule", async (c) => {
    // Reschedule the recurring epoch at runtime. The cadence is a workspace
    // setting owned by the cloud; it pushes the chosen cron here, and the
    // durable queue persists it so the schedule survives restart.
    const body = await bodyOf<{ cron?: string | null }>(c);
    const cron = typeof body.cron === "string" ? body.cron.trim().replace(/\s+/g, " ") : "";
    // An org with a cadence of its own keeps it with the org: nothing about
    // the queue's schedule changes, and no other org is touched. `cron: null`
    // goes back to the operator's default.
    if (epochCadence) {
      if (body.cron !== null && !isValidCron(cron)) {
        return jsonBig(
          c,
          { error: "invalid_cron", detail: "Expected a 5-field cron expression, or null." },
          400,
        );
      }
      let cadence: EpochCadenceStatus;
      try {
        cadence = await epochCadence.setSchedule(body.cron === null ? null : cron);
      } catch (err) {
        if (!(err instanceof InvalidEpochCronError)) throw err;
        return jsonBig(
          c,
          { error: "invalid_cron", detail: "That expression never matches a date." },
          400,
        );
      }
      return jsonBig(c, {
        schedule: cadence.schedule,
        cadence,
        queue: queue.status().provider,
        mode: runtime.mode,
      });
    }
    // A single-org orchestrator has no default to fall back to: `cron: null`
    // stops the epoch job, so a cleared cadence fires nothing.
    if (body.cron === null) {
      try {
        await queue.unscheduleEpoch();
      } catch (err) {
        return jsonBig(c, { error: err instanceof Error ? err.message : "unschedule_failed" }, 400);
      }
      return jsonBig(c, {
        schedule: null,
        cadence: await epochStatus(),
        queue: queue.status().provider,
        mode: runtime.mode,
      });
    }
    if (!isValidCron(cron)) {
      return jsonBig(
        c,
        { error: "invalid_cron", detail: "Expected a 5-field cron expression." },
        400,
      );
    }
    try {
      await queue.scheduleEpoch(cron);
    } catch (err) {
      return jsonBig(c, { error: err instanceof Error ? err.message : "reschedule_failed" }, 400);
    }
    const q = queue.status();
    return jsonBig(c, {
      schedule: q.epochSchedule ?? null,
      cadence: await epochStatus(),
      queue: q.provider,
      mode: runtime.mode,
    });
  });

  return app;
}

/**
 * The app served when no chain could be reached.
 *
 * It exists so the process still listens: a connection refused tells a caller
 * nothing, and the cloud cannot distinguish "orchestrator down" from "chain
 * misconfigured" without being told which. `/health` answers 200 with the
 * reason; every data route answers 503.
 *
 * Never `[]`. An empty array is a claim about the organisation — that it has no
 * agents, no intents, no history. 503 is a claim about this process. Collapsing
 * the two is what let a misconfigured orchestrator render as an empty workspace.
 */
export function createUnavailableApp(options: {
  reason: string;
  detail: string;
  isDbReady: () => boolean;
  isDbConfigured: () => boolean;
  authToken?: string;
  corsOrigins?: ReadonlySet<string>;
  /** Fields added to `GET /health`, read on every call. */
  healthExtra?: () => Record<string, unknown>;
}): Hono {
  const app = new Hono();
  const jsonBig = sendJson;
  const corsOrigins = options.corsOrigins ?? parseCorsOrigins(process.env.LACREW_ORCH_CORS_ORIGINS);

  app.use("*", async (c, next) => {
    const cors = corsHeadersFor(c.req.header("origin"), corsOrigins);
    if (c.req.method === "OPTIONS") {
      return c.newResponse(null, 204, { ...cors, ...(cors.vary ? CORS_PREFLIGHT_HEADERS : {}) });
    }
    if (rejectsNonJsonBody(c)) {
      return jsonBig(c, { error: "content_type_must_be_json" }, 415);
    }
    if (options.authToken && !(c.req.method === "GET" && c.req.path === "/health")) {
      if (!isAuthorized(c.req.header("authorization"), options.authToken)) {
        return jsonBig(c, { error: "unauthorized" }, 401);
      }
    }
    await next();
    for (const [name, value] of Object.entries(cors)) c.res.headers.set(name, value);
  });

  app.get("/health", (c) =>
    jsonBig(c, {
      // `ok` describes the process, which is running and answering. Whether it
      // can reach a chain is a separate question, answered separately.
      ok: true,
      service: "lacrew-orchestrator",
      mode: "unavailable",
      chainId: null,
      chain: { reachable: false, reason: options.reason, detail: options.detail },
      db: { configured: options.isDbConfigured(), ready: options.isDbReady() },
      ...options.healthExtra?.(),
    }),
  );

  app.all("*", (c) =>
    jsonBig(c, { error: "chain_unavailable", reason: options.reason, detail: options.detail }, 503),
  );

  return app;
}
