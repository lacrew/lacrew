// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {OrgRegistry} from "../src/OrgRegistry.sol";
import {EscalationRouter} from "../src/EscalationRouter.sol";
import {WhitelistPolicy} from "../src/policies/WhitelistPolicy.sol";
import {StandingApprovalPolicy} from "../src/policies/StandingApprovalPolicy.sol";
import {PolicyStack} from "../src/policies/PolicyStack.sol";
import {IOrgRegistry} from "../src/interfaces/IOrgRegistry.sol";
import {IPolicyModule, Verdict} from "../src/interfaces/IPolicyModule.sol";
import {SessionWiring} from "./utils/SessionWiring.sol";

contract StandingApprovalPolicyTest is Test {
    address internal agent = makeAddr("agent");
    address internal payee = makeAddr("payee");
    address internal other = makeAddr("other");

    StandingApprovalPolicy internal policy;

    function setUp() public {
        vm.warp(1_000_000);
        // Cadence floor 1 day before one is learned; 10% tolerance.
        policy = new StandingApprovalPolicy(1 days, 1_000);
    }

    function _check(address who, uint256 value) internal view returns (Verdict) {
        return policy.check(agent, who, value, "");
    }

    function test_newPayeeEscalatesAtAnySize() public view {
        assertEq(uint8(_check(payee, 1)), uint8(Verdict.ESCALATE));
        assertEq(uint8(_check(payee, 1_000_000 ether)), uint8(Verdict.ESCALATE));
    }

    function test_matchingPaymentRunsAutonomously() public {
        policy.recordValue(agent, payee, 100 ether);
        skip(30 days);
        assertEq(uint8(_check(payee, 100 ether)), uint8(Verdict.ALLOW));
        policy.recordValue(agent, payee, 100 ether);
        skip(30 days);
        assertEq(uint8(_check(payee, 100 ether)), uint8(Verdict.ALLOW));
        // A lower amount also matches.
        assertEq(uint8(_check(payee, 40 ether)), uint8(Verdict.ALLOW));
    }

    function test_higherAmountEscalatesFromTheLastApprovedAmount() public {
        policy.recordValue(agent, payee, 100 ether);
        skip(30 days);
        assertEq(uint8(_check(payee, 100 ether + 1)), uint8(Verdict.ESCALATE));
    }

    function test_slowCreepEscalatesEveryStep() public {
        uint256 amount = 100 ether;
        policy.recordValue(agent, payee, amount);
        for (uint256 i = 0; i < 5; i++) {
            skip(30 days);
            amount += 1 ether;
            // Every 1% step is above the reference, so each one needs an approval.
            assertEq(uint8(_check(payee, amount)), uint8(Verdict.ESCALATE));
            policy.recordValue(agent, payee, amount); // parent approved it
            skip(30 days);
            assertEq(uint8(_check(payee, amount)), uint8(Verdict.ALLOW)); // the approved amount now recurs
        }
    }

    function test_approvedIncreaseBecomesTheNewReference() public {
        policy.recordValue(agent, payee, 100 ether);
        skip(30 days);
        policy.recordValue(agent, payee, 150 ether);
        skip(30 days);
        assertEq(uint8(_check(payee, 150 ether)), uint8(Verdict.ALLOW));
        assertEq(uint8(_check(payee, 151 ether)), uint8(Verdict.ESCALATE));
    }

    function test_lowerPaymentDoesNotLowerTheReference() public {
        policy.recordValue(agent, payee, 100 ether);
        skip(30 days);
        policy.recordValue(agent, payee, 10 ether);
        skip(30 days);
        assertEq(uint8(_check(payee, 100 ether)), uint8(Verdict.ALLOW));
    }

    function test_secondPaymentBeforeTheFloorEscalates() public {
        policy.recordValue(agent, payee, 5 ether);
        skip(1 days - 1);
        assertEq(uint8(_check(payee, 5 ether)), uint8(Verdict.ESCALATE));
        skip(1);
        assertEq(uint8(_check(payee, 5 ether)), uint8(Verdict.ALLOW));
    }

    function test_cadenceIsLearnedFromTheSecondPayment() public {
        policy.recordValue(agent, payee, 5 ether);
        skip(30 days);
        policy.recordValue(agent, payee, 5 ether);
        (,, uint64 interval) = policy.standingOf(agent, payee);
        assertEq(interval, 30 days);

        // Weekly instead of monthly is a new cadence.
        skip(7 days);
        assertEq(uint8(_check(payee, 5 ether)), uint8(Verdict.ESCALATE));
        // Within tolerance (27 days, floor is 90% of 30) it still matches.
        skip(20 days);
        assertEq(uint8(_check(payee, 5 ether)), uint8(Verdict.ALLOW));
    }

    function test_latePaymentKeepsTheCadence() public {
        policy.recordValue(agent, payee, 5 ether);
        skip(30 days);
        policy.recordValue(agent, payee, 5 ether);
        skip(45 days);
        assertEq(uint8(_check(payee, 5 ether)), uint8(Verdict.ALLOW));
        policy.recordValue(agent, payee, 5 ether);
        (,, uint64 interval) = policy.standingOf(agent, payee);
        assertEq(interval, 30 days);
    }

    function test_approvedEarlyPaymentRebaselinesTheCadence() public {
        policy.recordValue(agent, payee, 5 ether);
        skip(30 days);
        policy.recordValue(agent, payee, 5 ether);
        skip(7 days);
        policy.recordValue(agent, payee, 5 ether); // parent approved weekly
        skip(7 days);
        assertEq(uint8(_check(payee, 5 ether)), uint8(Verdict.ALLOW));
    }

    function test_approvalIsPerAgentAndPayee() public {
        policy.recordValue(agent, payee, 5 ether);
        skip(30 days);
        assertEq(uint8(_check(other, 5 ether)), uint8(Verdict.ESCALATE));
        assertEq(uint8(policy.check(makeAddr("agent2"), payee, 5 ether, "")), uint8(Verdict.ESCALATE));
    }

    function test_zeroValueAllowed() public view {
        assertEq(uint8(_check(payee, 0)), uint8(Verdict.ALLOW));
    }

    function test_hugeValueEscalatesAndRecordSaturates() public {
        policy.recordValue(agent, payee, 1 ether);
        skip(30 days);
        assertEq(uint8(_check(payee, type(uint256).max)), uint8(Verdict.ESCALATE));
        policy.recordValue(agent, payee, type(uint256).max);
        (uint128 amount,,) = policy.standingOf(agent, payee);
        assertEq(amount, type(uint128).max);
    }

    function test_nextEligibleAt() public {
        assertEq(policy.nextEligibleAt(agent, payee), 0);
        policy.recordValue(agent, payee, 1 ether);
        assertEq(policy.nextEligibleAt(agent, payee), block.timestamp + 1 days);
    }

    function test_constructorRejectsBadConfig() public {
        vm.expectRevert(StandingApprovalPolicy.ZeroInterval.selector);
        new StandingApprovalPolicy(0, 0);
        vm.expectRevert(StandingApprovalPolicy.ToleranceTooHigh.selector);
        new StandingApprovalPolicy(1, 10_000);
    }

    function test_recorderBoundOnceByDeployer() public {
        address router = makeAddr("router");
        address stranger = makeAddr("stranger");

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(StandingApprovalPolicy.NotAuthorized.selector, stranger));
        policy.setRecorder(stranger);

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(StandingApprovalPolicy.NotRecorder.selector, stranger));
        policy.recordValue(agent, payee, 1);

        vm.expectRevert(StandingApprovalPolicy.ZeroAddress.selector);
        policy.setRecorder(address(0));

        policy.setRecorder(router);
        vm.expectRevert(StandingApprovalPolicy.RecorderLocked.selector);
        policy.setRecorder(stranger);

        vm.expectRevert(abi.encodeWithSelector(StandingApprovalPolicy.NotRecorder.selector, address(this)));
        policy.recordValue(agent, payee, 1);

        vm.prank(router);
        policy.recordValue(agent, payee, 1);
        (uint128 amount,,) = policy.standingOf(agent, payee);
        assertEq(amount, 1);
    }

    /// Whatever sequence of spends is autonomously allowed, none exceeds the reference
    /// that was last approved.
    function testFuzz_autonomousNeverExceedsApprovedAmount(uint96[6] memory values, uint32[6] memory gaps) public {
        policy.recordValue(agent, payee, 10 ether);
        uint256 approved = 10 ether;
        for (uint256 i = 0; i < values.length; i++) {
            skip(uint256(gaps[i]) + 1);
            uint256 v = uint256(values[i]);
            if (policy.check(agent, payee, v, "") == Verdict.ALLOW) {
                assertLe(v, approved);
            } else if (v > approved) {
                approved = v; // escalated, then approved by a parent
            }
            policy.recordValue(agent, payee, v);
        }
    }
}

/// End to end through the router: the approved payment recurs without a parent.
contract StandingApprovalRouterTest is SessionWiring {
    address internal root = makeAddr("root");
    address internal manager = makeAddr("manager");
    address internal worker = makeAddr("worker");
    address internal payee = makeAddr("payee");

    OrgRegistry internal registry;
    EscalationRouter internal router;
    StandingApprovalPolicy internal standing;

    function setUp() public {
        vm.warp(1_000_000);
        registry = new OrgRegistry(root);
        vm.prank(root);
        registry.addNode(manager, IOrgRegistry.NodeKind.ManagerAgent, root);
        vm.prank(root);
        registry.addNode(worker, IOrgRegistry.NodeKind.WorkerAgent, manager);

        WhitelistPolicy whitelist = new WhitelistPolicy();
        whitelist.setAllowed(payee, true);
        standing = new StandingApprovalPolicy(1 days, 1_000);

        IPolicyModule[] memory mods = new IPolicyModule[](2);
        mods[0] = whitelist;
        mods[1] = standing;
        PolicyStack stack = new PolicyStack(mods);

        router = new EscalationRouter(address(registry), address(stack));
        address[] memory agents_ = new address[](2);
        agents_[0] = manager;
        agents_[1] = worker;
        _wireSessions(router, registry, root, agents_);
        router.setValueRecorder(address(standing));
        standing.setRecorder(address(router));
    }

    /// The manager has no standing approval of its own for the payee, so its own stack
    /// escalates the intent to the root, which approves.
    function _approve(uint256 id) internal {
        vm.prank(manager);
        router.resolve(id, true);
        vm.prank(root);
        router.resolve(id, true);
    }

    function test_recurringPaymentRunsAfterOneApproval() public {
        (uint256 id, Verdict v0) = router.propose(worker, payee, 100 ether, "");
        assertEq(uint8(v0), uint8(Verdict.ESCALATE));
        _approve(id);

        skip(30 days);
        (, Verdict v1) = router.propose(worker, payee, 100 ether, "");
        assertEq(uint8(v1), uint8(Verdict.ALLOW));

        skip(30 days);
        (, Verdict v2) = router.propose(worker, payee, 100 ether, "");
        assertEq(uint8(v2), uint8(Verdict.ALLOW));
    }

    function test_changeEscalatesThroughTheRouter() public {
        (uint256 id,) = router.propose(worker, payee, 100 ether, "");
        _approve(id);
        skip(30 days);
        router.propose(worker, payee, 100 ether, "");
        // A week in is a new cadence for a monthly payment.
        skip(7 days);
        (, Verdict early) = router.propose(worker, payee, 100 ether, "");
        assertEq(uint8(early), uint8(Verdict.ESCALATE));

        // On schedule, but above the last approved amount.
        skip(23 days);
        (, Verdict higher) = router.propose(worker, payee, 101 ether, "");
        assertEq(uint8(higher), uint8(Verdict.ESCALATE));
    }
}
