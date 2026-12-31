/**
 * Root key rotation: the root of the tree, of session issuance and of the
 * governance seat is a key that can be replaced, by itself before governance
 * is bound and only by a High-tier proposal after.
 */

import {
  HIGH,
  KIND,
  LOW,
  SEAT,
  governed,
  scenario,
  type CallSpec,
  type Scenario,
} from "../scenario.js";

const ROOTED = ["@registry", "@sessions"];
const ROTATION: CallSpec = { to: "@gov", fn: "rotateRoot", args: ["stranger", ROOTED] };

export const rootRotationScenarios: Scenario[] = [
  scenario("root rotation by key, before governance is bound", (b) => {
    b.call("root", "@registry", "addNode", ["manager", KIND.manager, "root"]);
    b.call("root", "@registry", "addNode", ["worker", KIND.worker, "manager"]);
    b.call("root", "@registry", "addNode", ["human2", KIND.human, "root"]);

    b.reverts("NotAuthorized", "stranger", "@registry", "rotateRoot", ["stranger"]);
    b.reverts("ZeroAddress", "root", "@registry", "rotateRoot", ["zero"]);
    // Only a fresh key or a peer human seated under the root can take the top.
    b.reverts("InvalidRoot", "root", "@registry", "rotateRoot", ["manager"]);
    b.reverts("InvalidRoot", "root", "@registry", "rotateRoot", ["worker"]);

    // Promoting the partner: the old root's node goes, its reports follow.
    b.call("root", "@registry", "rotateRoot", ["human2"], {
      events: ["NodeReparented", "NodeReparented", "NodeRemoved", "RootRotated"],
    });
    b.expect({
      tree: ["human2", "manager", "worker"],
      nodes: {
        root: null,
        human2: { parent: null, kind: "human_root", active: true },
        manager: { parent: "human2" },
      },
    });
    b.reverts("NotAuthorized", "root", "@registry", "addNode", ["stranger", KIND.worker, "human2"]);
    b.call("human2", "@registry", "addNode", ["worker2", KIND.worker, "manager"]);

    // Session issuance: an issuer still set to the old root follows the rotation.
    b.reverts("NotAuthorized", "stranger", "@sessions", "rotateRoot", ["stranger"]);
    b.reverts("NotAuthorized", "stranger", "@sessions", "setGovernor", ["stranger"]);
    b.reverts("ZeroAddress", "root", "@sessions", "rotateRoot", ["zero"]);
    b.call("root", "@sessions", "rotateRoot", ["human2"], {
      events: ["RootRotated", "IssuerUpdated"],
    });
    b.sessionReverts("NotAuthorized", { from: "root" });
    const id = b.session({ from: "human2" });
    b.expect({ keys: [{ agent: "worker", key: "key", valid: true }] });

    // A bound governor can replace the issuer and revoke without the root.
    b.reverts("ZeroAddress", "human2", "@sessions", "setGovernor", ["zero"]);
    b.call("human2", "@sessions", "setGovernor", ["stranger"], { events: ["GovernorUpdated"] });
    b.reverts("GovernorAlreadySet", "human2", "@sessions", "setGovernor", ["human2"]);
    b.reverts("GovernorAlreadySet", "stranger", "@sessions", "setGovernor", ["human2"]);
    b.reverts("NotAuthorized", "human2", "@sessions", "rotateRoot", ["root"]);
    b.call("stranger", "@sessions", "setIssuer", ["issuer"], { events: ["IssuerUpdated"] });
    b.call("stranger", "@sessions", "revoke", [BigInt(id)], { events: ["SessionRevoked"] });
    b.expect({ keys: [{ agent: "worker", key: "key", valid: false }] });

    // A hand-over is two steps: only the governor names a pending one, naming another
    // replaces the first, and the pending one has no power until it accepts.
    b.reverts("NotAuthorized", "human2", "@sessions", "setPendingGovernor", ["human2"]);
    b.call("stranger", "@sessions", "setPendingGovernor", ["root"], {
      events: ["PendingGovernorUpdated"],
    });
    b.call("stranger", "@sessions", "setPendingGovernor", ["issuer"], {
      events: ["PendingGovernorUpdated"],
    });
    b.reverts("NotPendingGovernor", "root", "@sessions", "acceptGovernor", []);
    b.reverts("NotPendingGovernor", "stranger", "@sessions", "acceptGovernor", []);
    b.call("stranger", "@sessions", "setIssuer", ["stranger"], { events: ["IssuerUpdated"] });
    b.call("issuer", "@sessions", "acceptGovernor", [], { events: ["GovernorUpdated"] });
    b.reverts("NotAuthorized", "stranger", "@sessions", "setIssuer", ["issuer"]);
    b.call("issuer", "@sessions", "setIssuer", ["issuer"], { events: ["IssuerUpdated"] });
    b.reverts("NotPendingGovernor", "issuer", "@sessions", "acceptGovernor", []);
  }),

  governed("a compromised root is rotated by a High-tier proposal", (b) => {
    b.pass({ to: "@registry", fn: "addNode", args: ["manager", KIND.manager, "root"] });
    // A HumanRoot seat is never low tier: the router would take it as a final approver.
    b.pass({ to: "@registry", fn: "addNode", args: ["human2", KIND.human, "root"] }, HIGH);
    b.pass({ to: "@registry", fn: "addNode", args: ["worker", KIND.worker, "manager"] });
    b.pass({ to: "@gov", fn: "admitHuman", args: ["human2", 2n] }, HIGH);
    const sessionId = b.session();

    // No key and no low-tier vote reaches the root or the issuer.
    b.reverts("RootAuthorityNotHighTier", "root", "@gov", "propose", [
      LOW,
      "@registry",
      { call: { to: "@registry", fn: "rotateRoot", args: ["stranger"] } },
    ]);
    b.reverts("RootAuthorityNotHighTier", "root", "@gov", "propose", [
      LOW,
      "@sessions",
      { call: { to: "@sessions", fn: "setIssuer", args: ["stranger"] } },
    ]);
    b.reverts("NotGovernance", "root", "@gov", "rotateRoot", ["stranger", ROOTED]);
    b.reverts("NotAuthorized", "root", "@registry", "rotateRoot", ["stranger"]);
    b.reverts("NotAuthorized", "root", "@sessions", "rotateRoot", ["stranger"]);

    // One proposal moves every root and the seat together.
    b.pass({ to: "@gov", fn: "rotateRoot", args: ["human2", ROOTED] }, HIGH, ["root", "human2"]);
    b.expect({
      tree: ["human2", "manager", "worker"],
      nodes: {
        root: null,
        human2: { parent: null },
        manager: { parent: "human2" },
        worker: { parent: "manager" },
      },
      seats: {
        human2: { power: 2n, role: "human" },
        root: { power: 0n, role: "none" },
      },
      governance: { humanSeatCount: 1n },
    });

    // The retired key is a stranger everywhere; the new root holds what it held.
    b.reverts("NotHumanRoot", "root", "@gov", "setQuorumYes", [3n]);
    b.reverts("NotHumanSeat", "root", "@gov", "veto", [1n]);
    b.sessionReverts("NotAuthorized", { from: "root" });
    b.call("human2", "@gov", "setQuorumYes", [2n]);

    // Governance acts on issuance without any root signature.
    // The retired root is no longer seated, so the new root proposes. Revoking a
    // session is not allow-listed, so both steps are High tier.
    b.pass({ to: "@sessions", fn: "setIssuer", args: ["issuer"] }, HIGH, ["human2"], "human2");
    b.pass(
      { to: "@sessions", fn: "revoke", args: [BigInt(sessionId)] },
      HIGH,
      ["human2"],
      "human2",
    );
    b.expect({ keys: [{ agent: "worker", key: "key", valid: false }] });
    b.session({ from: "issuer", key: "key2" });
    b.expect({ keys: [{ agent: "worker", key: "key2", valid: true }] });
  }),

  governed(
    "an unseated org's root rotates itself",
    (b) => {
      b.call("root", "@gov", "setVotingPower", ["manager", 1n, SEAT.agent]);
      // A root is a human: an agent seat cannot take it.
      b.reverts("RootIsAgentSeat", "root", "@gov", "rotateRoot", ["manager", []]);
      b.reverts("ZeroAddress", "root", "@gov", "rotateRoot", ["zero", []]);
      b.call("root", "@gov", "rotateRoot", ["human2", ROOTED], {
        events: [
          "RootRotated",
          "NodeAdded",
          "NodeRemoved",
          "RootRotated",
          "RootRotated",
          "IssuerUpdated",
        ],
      });
      b.expect({
        tree: ["human2"],
        nodes: { root: null, human2: { parent: null, kind: "human_root" } },
        governance: { humanSeatCount: 0n },
      });
      b.reverts("NotGovernance", "root", "@gov", "rotateRoot", ["root", []]);
      // A contract that cannot rotate reverts the whole rotation.
      b.reverts("EvmRevert", "human2", "@gov", "rotateRoot", ["stranger", ["@treasury"]]);
      b.expect({ nodes: { human2: { parent: null } } });
    },
    { rootPower: 0n },
  ),

  governed(
    "the outgoing root cannot veto its own replacement once another human voted yes",
    (b) => {
      b.pass({ to: "@registry", fn: "addNode", args: ["human2", KIND.human, "root"] }, HIGH);
      b.pass({ to: "@gov", fn: "admitHuman", args: ["human2", 2n] }, HIGH);

      // Before the partner's yes, the root's veto stands.
      const early = b.propose("human2", HIGH, ROTATION);
      b.veto("root", early, { events: ["ProposalVetoed"] });
      b.expect({ proposals: { [early]: { state: "vetoed" } } });

      // The root's own yes is not another human's.
      const own = b.propose("human2", HIGH, ROTATION);
      b.vote("root", own);
      b.veto("root", own, { events: ["ProposalVetoed"] });

      // Once the other human votes yes, the root's veto is refused; theirs still works.
      const id = b.propose("human2", HIGH, ROTATION);
      b.vote("human2", id);
      b.reverts("OutgoingRootVetoIgnored", "root", "@gov", "veto", [BigInt(id)]);
      b.expect({ proposals: { [id]: { state: "active" } } });

      // The root's veto on any other proposal is untouched.
      const other = b.propose("human2", HIGH, { to: "@gov", fn: "setQuorumHumanYes", args: [1n] });
      b.vote("human2", other);
      b.veto("root", other, { events: ["ProposalVetoed"] });

      b.veto("human2", id, { events: ["ProposalVetoed"] });
      b.expect({ proposals: { [id]: { state: "vetoed" } } });
    },
  ),

  governed("a raised human quorum cannot keep the outgoing root in place", (b) => {
    b.pass({ to: "@registry", fn: "addNode", args: ["human2", KIND.human, "root"] }, HIGH);
    b.pass({ to: "@gov", fn: "admitHuman", args: ["human2", 2n] }, HIGH);
    b.pass({ to: "@gov", fn: "setQuorumHumanYes", args: [100n] }, HIGH, ["root", "human2"]);

    // Any other High-tier proposal asks for every human; the rotation only for the others.
    const other = b.propose("human2", HIGH, { to: "@gov", fn: "setQuorumHumanYes", args: [1n] });
    const rotation = b.propose("human2", HIGH, ROTATION);
    // One contract's `rotateRoot` leaves the root's seat in place: no cap.
    const partial = b.propose("human2", HIGH, {
      to: "@registry",
      fn: "rotateRoot",
      args: ["stranger"],
    });
    b.vote("human2", other);
    b.vote("human2", rotation);
    b.vote("human2", partial);
    b.warp(5 * 86_400);
    b.reverts("QuorumNotMet", "human2", "@gov", "execute", [BigInt(other)]);
    b.reverts("QuorumNotMet", "human2", "@gov", "execute", [BigInt(partial)]);
    b.execute("human2", rotation);
    b.expect({ seats: { stranger: { power: 2n, role: "human" } } });
  }),

  governed("with a second human seated the root cannot cut their veto window", (b) => {
    b.pass({ to: "@registry", fn: "addNode", args: ["human2", KIND.human, "root"] }, HIGH);
    b.pass({ to: "@gov", fn: "admitHuman", args: ["human2", 2n] }, HIGH);
    b.reverts("NotGovernance", "root", "@gov", "setTiming", [3600n, 0n]);
    b.reverts("NotGovernance", "root", "@gov", "setLowTierDelay", [0n]);
    b.reverts("NotGovernance", "root", "@gov", "setLowTierSelector", ["0xdeadbeef", true]);
    // Tightening the low tier stays with the root.
    b.call("root", "@gov", "setLowTierSelector", ["0xdeadbeef", false]);
    b.call("root", "@gov", "setLowTierDelay", [172_800n]);
    b.pass({ to: "@gov", fn: "setTiming", args: [3600n, 0n] }, HIGH, ["root", "human2"]);
  }),

  governed("an agent seat cannot keep the root from being rotated onto its holder", (b) => {
    b.pass({ to: "@registry", fn: "addNode", args: ["human2", KIND.human, "root"] }, HIGH);
    b.pass({ to: "@gov", fn: "admitHuman", args: ["human2", 2n] }, HIGH);
    const rotation = b.propose("human2", HIGH, ROTATION);
    b.vote("human2", rotation);
    b.call("root", "@gov", "setVotingPower", ["stranger", 7n, SEAT.agent]);
    b.warp(5 * 86_400);
    b.execute("human2", rotation);
    b.expect({ seats: { stranger: { power: 2n, role: "human" } } });
  }),

  governed("a sole human root keeps its veto on its own rotation", (b) => {
    const id = b.propose("root", HIGH, ROTATION);
    b.vote("root", id);
    b.veto("root", id, { events: ["ProposalVetoed"] });
    b.expect({ proposals: { [id]: { state: "vetoed" } } });
  }),

  // The old root holds 2^255. Adding the new seat while the old one still counts would
  // push the total past 2^256 - 1 and revert; freeing the old seat first keeps it at 2^255 + 1.
  governed(
    "with a second human seated, the old root's seat is freed before the new one is added",
    (b) => {
      b.pass({ to: "@gov", fn: "admitHuman", args: ["human2", 1n] }, HIGH);
      const rotation = b.propose("human2", HIGH, {
        to: "@gov",
        fn: "rotateRoot",
        args: ["stranger", []],
      });
      b.vote("root", rotation);
      b.vote("human2", rotation);
      b.execute("human2", rotation);
      b.expect({
        seats: {
          root: { power: 0n, role: "none" },
          human2: { power: 1n, role: "human" },
          stranger: { power: 2n ** 255n, role: "human" },
        },
        governance: { humanSeatCount: 2n },
      });
    },
    { rootPower: 2n ** 255n },
  ),

  // The sole human's seat can only go once its successor's exists: removing it first
  // would leave no human seated and revert with LastHumanSeat.
  governed(
    "a sole human root hands its seat to its successor",
    (b) => {
      const rotation = b.propose("root", HIGH, {
        to: "@gov",
        fn: "rotateRoot",
        args: ["human2", []],
      });
      b.vote("root", rotation);
      b.execute("root", rotation);
      b.expect({
        seats: {
          root: { power: 0n, role: "none" },
          human2: { power: 2n, role: "human" },
        },
        governance: { humanSeatCount: 1n },
      });
      b.reverts("NotHumanRoot", "root", "@gov", "setQuorumYes", [3n]);
      b.call("human2", "@gov", "setQuorumYes", [2n]);
    },
    { rootPower: 2n },
  ),
];
