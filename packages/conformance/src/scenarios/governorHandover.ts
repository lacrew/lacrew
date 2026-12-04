/**
 * Handing a governor on: the first bind is a one-time call by the contract's
 * bootstrap authority, every later hand-over is two steps — the governor names
 * `pendingGovernor`, and only that address calls `acceptGovernor`.
 */

import { KIND, scenario, type Arg, type Scenario, type ScenarioBuilder } from "../scenario.js";

/**
 * Walk one contract through the hand-over. `probe` is a call only the governor
 * may make; `governor` is already bound when this runs.
 */
function handOver(
  b: ScenarioBuilder,
  to: string,
  governor: string,
  probe: { fn: string; args: Arg[] },
): void {
  const wrong = "stranger";
  const right = "manager";

  // Nobody but the governor names a successor, and nothing is pending to accept.
  b.reverts("NotAuthorized", wrong, to, "setPendingGovernor", [wrong]);
  b.reverts("NotAuthorized", right, to, "setPendingGovernor", [right]);
  b.reverts("NotPendingGovernor", wrong, to, "acceptGovernor");

  // The governor names the wrong address: it holds nothing and the governor loses nothing.
  b.call(governor, to, "setPendingGovernor", [wrong], { events: ["PendingGovernorUpdated"] });
  b.reverts("NotAuthorized", wrong, to, probe.fn, probe.args);
  b.call(governor, to, probe.fn, probe.args);
  b.reverts("NotAuthorized", wrong, to, "setPendingGovernor", [wrong]);
  b.reverts("NotPendingGovernor", right, to, "acceptGovernor");

  // Correcting it replaces the pending address: the wrong one can no longer accept.
  b.call(governor, to, "setPendingGovernor", [right], { events: ["PendingGovernorUpdated"] });
  b.reverts("NotPendingGovernor", wrong, to, "acceptGovernor");
  b.reverts("NotPendingGovernor", "worker", to, "acceptGovernor");
  b.call(governor, to, probe.fn, probe.args);

  // A hand-over can be withdrawn with the zero address, then named again.
  b.call(governor, to, "setPendingGovernor", ["zero"], { events: ["PendingGovernorUpdated"] });
  b.reverts("NotPendingGovernor", right, to, "acceptGovernor");
  b.call(governor, to, "setPendingGovernor", [right], { events: ["PendingGovernorUpdated"] });

  // Acceptance moves every power in one call.
  b.call(right, to, "acceptGovernor", [], { events: ["GovernorUpdated"] });
  b.reverts("NotAuthorized", governor, to, probe.fn, probe.args);
  b.reverts("NotAuthorized", governor, to, "setPendingGovernor", [governor]);
  b.reverts("NotPendingGovernor", right, to, "acceptGovernor");
  b.call(right, to, probe.fn, probe.args);
}

export const governorHandoverScenarios: Scenario[] = [
  scenario("the registry hands its governor over in two steps", (b) => {
    b.call("root", "@registry", "addNode", ["worker", KIND.worker, "root"]);
    b.call("root", "@registry", "setGovernor", ["human2"], { events: ["GovernorUpdated"] });
    // The bind is one-time, for the root alone.
    b.reverts("GovernorAlreadySet", "root", "@registry", "setGovernor", ["root"]);
    b.reverts("GovernorAlreadySet", "human2", "@registry", "setGovernor", ["root"]);
    b.reverts("NotAuthorized", "root", "@registry", "setPendingGovernor", ["root"]);
    handOver(b, "@registry", "human2", { fn: "setActive", args: ["worker", true] });
  }),

  scenario("the session registry hands its governor over in two steps", (b) => {
    b.call("root", "@sessions", "setGovernor", ["human2"], { events: ["GovernorUpdated"] });
    b.reverts("GovernorAlreadySet", "root", "@sessions", "setGovernor", ["root"]);
    b.reverts("GovernorAlreadySet", "human2", "@sessions", "setGovernor", ["root"]);
    // The root is not the governor: it cannot name a successor.
    b.reverts("NotAuthorized", "root", "@sessions", "setPendingGovernor", ["root"]);
    // The root shares `setIssuer` with the governor; the probe only asks who else may call it.
    handOver(b, "@sessions", "human2", { fn: "setIssuer", args: ["issuer"] });
  }),

  scenario("the treasury hands its governor over in two steps", (b) => {
    b.reverts("NotAuthorized", "root", "@treasury", "setPendingGovernor", ["human2"]);
    b.call("root", "@treasury", "setGovernor", ["human2"], { events: ["GovernorUpdated"] });
    // The deployer's bootstrap authority ended at the bind.
    b.reverts("GovernorAlreadySet", "root", "@treasury", "setGovernor", ["root"]);
    b.reverts("NotAuthorized", "root", "@treasury", "setPendingGovernor", ["root"]);
    handOver(b, "@treasury", "human2", { fn: "setSpender", args: ["@router"] });
  }),

  scenario("the router hands its governor over in two steps", (b) => {
    b.call("root", "@router", "setGovernor", ["human2"], { events: ["GovernorUpdated"] });
    b.reverts("GovernorAlreadySet", "root", "@router", "setGovernor", ["root"]);
    b.reverts("NotAuthorized", "root", "@router", "setPendingGovernor", ["root"]);
    handOver(b, "@router", "human2", { fn: "setTreasury", args: ["@treasury"] });
  }),

  scenario("the epoch streamer hands its governor over in two steps", (b) => {
    b.call("root", "@registry", "addNode", ["worker", KIND.worker, "root"]);
    b.call("root", "@streamer", "setGovernor", ["human2"], { events: ["GovernorUpdated"] });
    b.reverts("GovernorAlreadySet", "root", "@streamer", "setGovernor", ["root"]);
    // The operator is not the governor: it cannot name a successor.
    b.reverts("NotAuthorized", "root", "@streamer", "setPendingGovernor", ["root"]);
    // `setGrant` is shared with the operator (root); only the governor's side is probed.
    handOver(b, "@streamer", "human2", { fn: "setGrant", args: ["worker", 1n] });
  }),

  scenario("a spend cap and a whitelist hand their governor over in two steps", (b) => {
    b.crew();
    b.deploy("stranger", "SpendCapPolicy", "cap4", [7n]);
    b.deploy("stranger", "WhitelistPolicy", "wl4");
    // Before the bind there is no governor to name a successor.
    b.reverts("NotAuthorized", "stranger", "$cap4", "setPendingGovernor", ["human2"]);
    b.reverts("NotAuthorized", "stranger", "$wl4", "setPendingGovernor", ["human2"]);
    b.call("stranger", "$cap4", "setGovernor", ["human2"], { events: ["GovernorUpdated"] });
    b.call("stranger", "$wl4", "setGovernor", ["human2"], { events: ["GovernorUpdated"] });
    // The bind dropped the deployer's admin, so it cannot name a successor either.
    b.reverts("NotAuthorized", "stranger", "$cap4", "setPendingGovernor", ["stranger"]);
    b.reverts("NotAuthorized", "stranger", "$wl4", "setPendingGovernor", ["stranger"]);
    handOver(b, "$cap4", "human2", { fn: "setAgentCap", args: ["worker", 3n] });
    handOver(b, "$wl4", "human2", { fn: "setAllowed", args: ["target", true] });
  }),
];
