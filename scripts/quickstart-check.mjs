#!/usr/bin/env node
/**
 * Walk steps 2-8 of QUICKSTART.md and fail, naming the step, when one of them
 * no longer does what the page says.
 *
 *   pnpm quickstart:check
 *
 * Every command run here must appear in QUICKSTART.md, so the page and this
 * check cannot drift apart unnoticed. It deploys to a fresh Anvil, so :8545
 * and :8788 must be free. The Anvil and the orchestrator this run started are
 * stopped on the way out, however the run ends.
 *
 * Zero dependencies: on a fresh checkout it runs before `pnpm install` has.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ORCH = "http://127.0.0.1:8788";

const WORKER = "0xCcBcac53a38c585bA0caf2270dd2d906f14dac88";
const TARGET = "0xC7240d92d1bd7114fB3eeaDC9934d11AaCebe27a";
const USDC = "0x5FbDB2315678afecb367f032d93F642f64180aa3";

const CLI = "pnpm --filter @lacrew/cli exec tsx src/index.ts";
const PROPOSE = `${CLI} propose ${WORKER} ${TARGET} 30000000 --rpc http://127.0.0.1:8545`;
const TICK = `curl -X POST -H 'content-type: application/json' -d '{}' ${ORCH}/tick`;
const APPROVE = `${CLI} approve 1 --rpc http://127.0.0.1:8545`;
const BALANCE = `cast call ${USDC} "balanceOf(address)(uint256)" ${TARGET} --rpc-url http://127.0.0.1:8545`;

const PID_FILE = join(root, ".local", "anvil.pid");
const anvilPid = () => (existsSync(PID_FILE) ? readFileSync(PID_FILE, "utf8") : null);

const squash = (text) => text.replace(/\\\n/g, " ").replace(/\s+/g, " ");
const doc = squash(readFileSync(join(root, "QUICKSTART.md"), "utf8"));

let step = "preflight";
let orchestrator = null;
let orchestratorLog = "";
// What .local/anvil.pid held before step 2; undefined until this run gets there.
let pidBefore;
const running = new Set();

function begin(name) {
  step = name;
  console.log(`\n=== QUICKSTART ${name} ===`);
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function equal(actual, expected, what) {
  check(
    actual === expected,
    `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  );
}

function documented(command) {
  check(doc.includes(squash(command)), `QUICKSTART.md does not contain the command: ${command}`);
}

/** Run a documented command in a shell, echoing its output, and return stdout. */
function run(command, { timeoutMs = 120_000 } = {}) {
  documented(command);
  console.log(`$ ${command}`);
  return new Promise((resolve, reject) => {
    // Its own process group, so a timeout or Ctrl-C takes the whole tree down.
    const child = spawn(command, {
      cwd: root,
      shell: true,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    running.add(child);
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    const timer = setTimeout(() => signalGroup(child, "SIGKILL"), timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      running.delete(child);
      if (stdout && !stdout.endsWith("\n")) console.log();
      if (code === 0) resolve(stdout);
      else reject(new Error(`\`${command}\` failed (${signal ?? `exit ${code}`})`));
    });
  });
}

/** The CLI and curl print one JSON document, possibly after other lines. */
async function json(command) {
  const out = await run(command);
  const start = out.search(/^\{/m);
  try {
    return JSON.parse(out.slice(start, out.lastIndexOf("}") + 1));
  } catch {
    throw new Error(`\`${command}\` did not print JSON: ${out.trim() || "(nothing)"}`);
  }
}

function signalGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    // Already gone.
  }
}

function listening(port) {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" });
    const done = (up) => {
      socket.destroy();
      resolve(up);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(probe, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return true;
    await sleep(500);
  }
  return false;
}

/** The `/org` node of the worker, wherever it sits in the tree. */
function findWorker(value) {
  if (!value || typeof value !== "object") return null;
  if (value.account === WORKER && value.allowance) return value;
  for (const child of Object.values(value)) {
    const found = findWorker(child);
    if (found) return found;
  }
  return null;
}

async function workerAllowance() {
  const worker = findWorker(await json(`curl ${ORCH}/org`));
  check(worker, `/org has no worker ${WORKER} with an allowance`);
  return worker.allowance;
}

async function startOrchestrator() {
  documented("pnpm dev");
  console.log("$ pnpm dev   (background)");
  orchestrator = spawn("pnpm", ["dev"], {
    cwd: root,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    // As in a terminal: on GitHub Actions turbo otherwise holds a task's output
    // until it exits, and this one never does.
    env: { ...process.env, TURBO_LOG_ORDER: "stream" },
  });
  for (const stream of [orchestrator.stdout, orchestrator.stderr]) {
    stream.on("data", (chunk) => {
      orchestratorLog += chunk;
      process.stdout.write(chunk);
    });
  }
  const ready = "onchain server listening on :8788 (chain 31337)";
  const up = await waitFor(
    () => orchestrator.exitCode !== null || orchestratorLog.includes(ready),
    120_000,
  );
  check(orchestrator.exitCode === null, `\`pnpm dev\` exited with ${orchestrator.exitCode}`);
  check(up, `\`pnpm dev\` did not print "${ready}" within 120s`);
}

async function walk() {
  for (const port of [8545, 8788]) {
    check(
      !(await listening(port)),
      `something already listens on :${port}; stop it first (pnpm local:stop, or lsof -i :${port})`,
    );
  }

  begin("step 2 (pnpm local)");
  pidBefore = anvilPid();
  const setup = await run("pnpm local", { timeoutMs: 900_000 });
  for (const line of [
    "LaCrew is set up locally: Anvil on http://127.0.0.1:8545, a mock org deployed.",
    `"worker": "${WORKER}"`,
    `"x402Target": "${TARGET}"`,
    `"mockUSDC": "${USDC}"`,
  ]) {
    check(setup.includes(line), `the output does not contain: ${line}`);
  }

  begin("step 3 (pnpm dev, GET /health)");
  await startOrchestrator();
  const health = await json(`curl ${ORCH}/health`);
  equal(health.ok, true, "/health ok");
  equal(health.mode, "onchain", "/health mode");
  equal(health.chainId, 31337, "/health chainId");

  begin("step 4 (GET /org)");
  const before = await workerAllowance();
  equal(before.remaining, "200000000", "worker remaining");
  equal(before.grant, "200000000", "worker grant");
  equal(before.cap, "50000000", "worker cap");

  begin("step 5 (propose 30 USDC)");
  const spend = await json(PROPOSE);
  equal(spend.verdict, "ALLOW", "verdict");
  equal(spend.intentId, null, "intentId");

  begin("step 6 (POST /tick)");
  const tick = await json(TICK);
  equal(tick.verdict, "ESCALATE", "verdict");
  equal(tick.intentId, "1", "intentId");
  const pending = await json(`curl ${ORCH}/intents`);
  equal(pending.intents?.length, 1, "number of pending intents");
  equal(pending.intents[0].value, "75000000", "pending value");
  equal(pending.intents[0].resolved, false, "pending resolved");

  begin("step 7 (approve)");
  const approval = await json(APPROVE);
  equal(approval.intent?.resolved, true, "intent.resolved");
  equal(approval.intent?.approved, true, "intent.approved");
  equal(approval.intent?.verdict, "ALLOW", "intent.verdict");

  begin("step 8 (check the result)");
  const left = await json(`curl ${ORCH}/intents`);
  equal(left.intents?.length, 0, "number of intents left");
  equal((await workerAllowance()).remaining, "95000000", "worker remaining");
  const balance = await run(BALANCE);
  equal(balance.trim().split(" ")[0], "105000000", "target balance");
}

let stopping = null;

/**
 * Stop everything this run started. Resolves to a message when something
 * survives. Every caller gets the same promise, so none exits before it is done.
 */
function teardown() {
  stopping ??= stopAll();
  return stopping;
}

async function stopAll() {
  for (const child of running) signalGroup(child, "SIGKILL");
  const problems = [];
  if (orchestrator) {
    signalGroup(orchestrator, "SIGINT");
    if (!(await waitFor(async () => !(await listening(8788)), 10_000))) {
      signalGroup(orchestrator, "SIGKILL");
      if (!(await waitFor(async () => !(await listening(8788)), 5_000))) {
        problems.push("the orchestrator still listens on :8788");
      }
    }
  }
  // `pnpm local` records the pid of the Anvil it starts. An unchanged file is a
  // leftover, naming a process this run does not own.
  if (pidBefore !== undefined && anvilPid() !== null && anvilPid() !== pidBefore) {
    documented("pnpm local:stop");
    const stop = spawnSync("pnpm", ["local:stop"], { cwd: root, encoding: "utf8" });
    process.stdout.write(`${stop.stdout ?? ""}${stop.stderr ?? ""}`);
    if (!stop.stdout?.includes("Stopped Anvil (pid")) problems.push("`pnpm local:stop` failed");
    else if (!(await waitFor(async () => !(await listening(8545)), 5_000))) {
      problems.push("Anvil still listens on :8545");
    }
  }
  return problems.join("; ") || null;
}

function report(message) {
  console.error(`\nQuickstart check FAILED at ${step}: ${message}`);
  if (process.env.GITHUB_ACTIONS) {
    console.log(`::error title=Quickstart ${step}::${message.replace(/\n/g, " ")}`);
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    await teardown();
    process.exit(130);
  });
}

let failed = false;
try {
  await walk();
} catch (err) {
  failed = true;
  report(err.message);
}
if (!failed) step = "teardown (stop)";
const leftover = await teardown();
if (leftover) {
  failed = true;
  report(leftover);
}
if (!failed) console.log("\nQuickstart check passed: steps 2-8 behave as QUICKSTART.md says.");
process.exit(failed ? 1 : 0);
