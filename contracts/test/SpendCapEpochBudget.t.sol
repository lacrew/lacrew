// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {SessionWiring} from "./utils/SessionWiring.sol";
import {OrgRegistry} from "../src/OrgRegistry.sol";
import {EscalationRouter} from "../src/EscalationRouter.sol";
import {SpendCapPolicy} from "../src/policies/SpendCapPolicy.sol";
import {WhitelistPolicy} from "../src/policies/WhitelistPolicy.sol";
import {PolicyStack} from "../src/policies/PolicyStack.sol";
import {IOrgRegistry} from "../src/interfaces/IOrgRegistry.sol";
import {IPolicyModule, Verdict} from "../src/interfaces/IPolicyModule.sol";

/// Unit behaviour of the per-epoch budget, recorded by the deployer.
contract SpendCapEpochBudgetTest is Test {
    address internal agent = makeAddr("agent");
    address internal payee = makeAddr("payee");
    SpendCapPolicy internal policy;
    uint64 internal start;

    function setUp() public {
        vm.warp(1_000_000);
        start = uint64(block.timestamp);
        // Per call 5, per day 10.
        policy = new SpendCapPolicy(5 ether);
        policy.setEpochSchedule(start, 1 days, 10 ether);
    }

    function _check(uint256 value) internal view returns (Verdict) {
        return policy.check(agent, payee, value, "");
    }

    function test_offByDefault() public {
        SpendCapPolicy plain = new SpendCapPolicy(5 ether);
        plain.recordValue(agent, payee, 100 ether);
        assertEq(plain.spentThisEpoch(agent), 0);
        assertEq(uint8(plain.check(agent, payee, 5 ether, "")), uint8(Verdict.ALLOW));
    }

    function test_splitsEscalateOnceTheEpochBudgetIsUsed() public {
        assertEq(uint8(_check(5 ether)), uint8(Verdict.ALLOW));
        policy.recordValue(agent, payee, 5 ether);
        policy.recordValue(agent, payee, 4 ether);
        assertEq(policy.spentThisEpoch(agent), 9 ether);
        assertEq(uint8(_check(1 ether)), uint8(Verdict.ALLOW));
        assertEq(uint8(_check(1 ether + 1)), uint8(Verdict.ESCALATE));
    }

    function test_perCallCapStillApplies() public view {
        assertEq(uint8(_check(5 ether + 1)), uint8(Verdict.ESCALATE));
    }

    function test_epochsAreAlignedToTheSchedule() public {
        vm.warp(start + 1 days - 1);
        policy.recordValue(agent, payee, 10 ether);
        assertEq(policy.currentEpoch(), 0);
        assertEq(uint8(_check(1)), uint8(Verdict.ESCALATE));
        // One second later is a new epoch, not a window anchored at the spend.
        vm.warp(start + 1 days);
        assertEq(policy.currentEpoch(), 1);
        assertEq(policy.spentThisEpoch(agent), 0);
        assertEq(uint8(_check(5 ether)), uint8(Verdict.ALLOW));
    }

    function test_perAgentBudgetOverride() public {
        policy.setAgentEpochBudget(agent, 2 ether);
        assertEq(policy.epochBudgetOf(agent), 2 ether);
        assertEq(uint8(_check(2 ether + 1)), uint8(Verdict.ESCALATE));
        policy.setAgentEpochBudget(agent, 0);
        // A zero budget escalates every non-zero spend; zero value stays allowed.
        assertEq(uint8(_check(1)), uint8(Verdict.ESCALATE));
        assertEq(uint8(_check(0)), uint8(Verdict.ALLOW));
    }

    function test_rescheduleStartsAFreshEpoch() public {
        policy.recordValue(agent, payee, 10 ether);
        policy.setEpochSchedule(start, 1 days, 10 ether);
        assertEq(policy.scheduleId(), 2);
        assertEq(policy.spentThisEpoch(agent), 0);
    }

    function test_turningOffDisablesTheBudget() public {
        policy.recordValue(agent, payee, 10 ether);
        policy.setEpochSchedule(0, 0, 0);
        assertEq(uint8(_check(5 ether)), uint8(Verdict.ALLOW));
        policy.recordValue(agent, payee, 1 ether);
        assertEq(policy.spentThisEpoch(agent), 0);
    }

    function test_epochStartInFutureRejected() public {
        vm.expectRevert(abi.encodeWithSelector(SpendCapPolicy.EpochStartInFuture.selector, start + 1));
        policy.setEpochSchedule(start + 1, 1 days, 1);
    }

    function test_hugeValueEscalatesWithoutOverflow() public {
        policy.setAgentCap(agent, type(uint256).max);
        policy.recordValue(agent, payee, 1 ether);
        assertEq(uint8(_check(type(uint256).max)), uint8(Verdict.ESCALATE));
    }

    function test_recordSaturatesInsteadOfReverting() public {
        policy.recordValue(agent, payee, type(uint256).max);
        policy.recordValue(agent, payee, type(uint256).max);
        assertEq(policy.spentThisEpoch(agent), type(uint160).max);
    }

    function test_mutatorsAreAuthorityOnly() public {
        address stranger = makeAddr("stranger");
        vm.startPrank(stranger);
        vm.expectRevert(abi.encodeWithSelector(SpendCapPolicy.NotAuthorized.selector, stranger));
        policy.setEpochSchedule(start, 1 days, 1);
        vm.expectRevert(abi.encodeWithSelector(SpendCapPolicy.NotAuthorized.selector, stranger));
        policy.setAgentEpochBudget(agent, 1);
        vm.expectRevert(abi.encodeWithSelector(SpendCapPolicy.NotAuthorized.selector, stranger));
        policy.setRecorder(stranger);
        vm.stopPrank();
    }

    function test_recorderBoundOnce() public {
        address router = makeAddr("router");
        address stranger = makeAddr("stranger");

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(SpendCapPolicy.NotRecorder.selector, stranger));
        policy.recordValue(agent, payee, 1);

        vm.expectRevert(SpendCapPolicy.ZeroAddress.selector);
        policy.setRecorder(address(0));

        policy.setRecorder(router);
        vm.expectRevert(SpendCapPolicy.RecorderLocked.selector);
        policy.setRecorder(stranger);

        // Once bound, even the deployer can no longer record.
        vm.expectRevert(abi.encodeWithSelector(SpendCapPolicy.NotRecorder.selector, address(this)));
        policy.recordValue(agent, payee, 1);

        vm.prank(router);
        policy.recordValue(agent, payee, 1);
        assertEq(policy.spentThisEpoch(agent), 1);
    }

    function test_governorBindsRecorderAfterTheAdminIsDropped() public {
        address gov = makeAddr("gov");
        policy.setGovernor(gov);
        vm.prank(gov);
        policy.setRecorder(makeAddr("router"));
        assertTrue(policy.recorderLocked());
    }

    function testFuzz_settledWithoutEscalationNeverExceedsBudget(uint96[8] memory spends) public {
        uint256 settled;
        for (uint256 i = 0; i < spends.length; i++) {
            uint256 v = uint256(spends[i]) % 6 ether;
            if (_check(v) == Verdict.ALLOW) {
                policy.recordValue(agent, payee, v);
                settled += v;
            }
        }
        assertLe(settled, 10 ether);
    }
}

/// End to end through the router: the epoch budget is fed by the router's value recorder.
contract SpendCapEpochBudgetRouterTest is SessionWiring {
    address internal root = makeAddr("root");
    address internal manager = makeAddr("manager");
    address internal worker = makeAddr("worker");
    address internal payee = makeAddr("payee");

    OrgRegistry internal registry;
    EscalationRouter internal router;
    SpendCapPolicy internal spendCap;

    function setUp() public {
        vm.warp(1_000_000);
        registry = new OrgRegistry(root);
        vm.prank(root);
        registry.addNode(manager, IOrgRegistry.NodeKind.ManagerAgent, root);
        vm.prank(root);
        registry.addNode(worker, IOrgRegistry.NodeKind.WorkerAgent, manager);

        WhitelistPolicy whitelist = new WhitelistPolicy();
        whitelist.setAllowed(payee, true);
        spendCap = new SpendCapPolicy(5 ether);
        spendCap.setEpochSchedule(uint64(block.timestamp), 1 days, 10 ether);
        spendCap.setAgentEpochBudget(manager, 100 ether);

        IPolicyModule[] memory mods = new IPolicyModule[](2);
        mods[0] = whitelist;
        mods[1] = spendCap;
        router = new EscalationRouter(address(registry), address(new PolicyStack(mods)));
        address[] memory agents_ = new address[](2);
        agents_[0] = manager;
        agents_[1] = worker;
        _wireSessions(router, registry, root, agents_);
        router.setValueRecorder(address(spendCap));
        spendCap.setRecorder(address(router));
    }

    function test_splitSpendEscalatesWithinTheEpoch() public {
        (, Verdict v0) = router.propose(worker, payee, 5 ether, "");
        (, Verdict v1) = router.propose(worker, payee, 5 ether, "");
        assertEq(uint8(v0), uint8(Verdict.ALLOW));
        assertEq(uint8(v1), uint8(Verdict.ALLOW));
        assertEq(spendCap.spentThisEpoch(worker), 10 ether);

        (uint256 intentId, Verdict v2) = router.propose(worker, payee, 1, "");
        assertEq(uint8(v2), uint8(Verdict.ESCALATE));
        assertEq(spendCap.spentThisEpoch(worker), 10 ether, "escalated intent spends nothing yet");

        // The manager approves under its own budget; the overage still lands in the worker's epoch.
        vm.prank(manager);
        router.resolve(intentId, true);
        assertEq(spendCap.spentThisEpoch(worker), 10 ether + 1);
    }

    function test_nextEpochReopensTheBudget() public {
        router.propose(worker, payee, 5 ether, "");
        router.propose(worker, payee, 5 ether, "");
        vm.warp(block.timestamp + 1 days);
        (, Verdict v) = router.propose(worker, payee, 5 ether, "");
        assertEq(uint8(v), uint8(Verdict.ALLOW));
    }

    function test_recorderIsAProtectedTarget() public {
        vm.expectRevert(abi.encodeWithSelector(EscalationRouter.ProtectedTarget.selector, address(spendCap)));
        router.propose(worker, address(spendCap), 0, "");
    }
}
