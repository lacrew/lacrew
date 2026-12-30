// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {OrgRegistry} from "../src/OrgRegistry.sol";
import {SessionRegistry} from "../src/SessionRegistry.sol";
import {GovernanceModule} from "../src/GovernanceModule.sol";
import {Treasury} from "../src/Treasury.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";
import {IOrgRegistry} from "../src/interfaces/IOrgRegistry.sol";

/// What a compromised root cannot do alone once a second human is seated: take away
/// the others' time to veto, or block its own rotation with an agent seat.
contract RootAuthorityTest is Test {
    address internal root = makeAddr("root");
    address internal partner = makeAddr("partner");
    address internal fresh = makeAddr("fresh");
    address internal attacker = makeAddr("attacker");

    OrgRegistry internal registry;
    SessionRegistry internal sessions;
    GovernanceModule internal gov;
    Treasury internal treasury;
    MockUSDC internal usdc;

    function setUp() public {
        registry = new OrgRegistry(root);
        sessions = new SessionRegistry(root, address(registry));
        gov = new GovernanceModule(root, 2);
        usdc = new MockUSDC();
        treasury = new Treasury(address(registry), address(usdc), makeAddr("router"));
        usdc.mint(address(this), 1_000e6);
        usdc.approve(address(treasury), type(uint256).max);
        treasury.deposit(1_000e6);
        treasury.setGovernor(address(gov));
        vm.startPrank(root);
        registry.addNode(partner, IOrgRegistry.NodeKind.HumanRoot, root);
        registry.setGovernor(address(gov));
        sessions.setGovernor(address(gov));
        vm.stopPrank();
    }

    // ——— helpers ———

    /// Propose High tier, vote yes with the root (and the partner once seated), wait, execute.
    function _pass(address target, bytes memory data) internal {
        bool seated = gov.seatRole(partner) == GovernanceModule.SeatRole.Human;
        uint256 id = _propose(root, target, data);
        _yes(id, root);
        if (seated) _yes(id, partner);
        _waitOut();
        gov.execute(id);
    }

    function _seatPartner() internal {
        _pass(address(gov), abi.encodeCall(GovernanceModule.admitHuman, (partner, 2)));
    }

    function _propose(address who, address target, bytes memory data) internal returns (uint256) {
        vm.prank(who);
        return gov.propose(GovernanceModule.Tier.High, target, data);
    }

    function _yes(uint256 id, address who) internal {
        vm.prank(who);
        gov.vote(id, true);
    }

    function _waitOut() internal {
        vm.warp(block.timestamp + gov.votingPeriod() + gov.highTierTimelock() + 1);
    }

    function _rotation(address newRoot) internal view returns (bytes memory) {
        address[] memory rooted = new address[](2);
        rooted[0] = address(registry);
        rooted[1] = address(sessions);
        return abi.encodeCall(GovernanceModule.rotateRoot, (newRoot, rooted));
    }

    function _expectGovernanceOnly() internal {
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.NotGovernance.selector, root));
        vm.prank(root);
    }

    function _agentSeat(address who, uint256 power) internal {
        vm.prank(root);
        gov.setVotingPower(who, power, GovernanceModule.SeatRole.Agent);
    }

    function _assertRotatedTo(address newRoot) internal view {
        assertEq(gov.humanRoot(), newRoot);
        assertEq(registry.root(), newRoot);
        assertEq(sessions.humanRoot(), newRoot);
        assertEq(uint8(gov.seatRole(newRoot)), uint8(GovernanceModule.SeatRole.Human));
        assertEq(gov.votingPower(root), 0);
    }

    // ——— the veto window ———

    function test_rootCannotShortenTheTimingToDrainAPausedTreasury() public {
        _seatPartner();
        vm.prank(partner);
        treasury.pause();

        _expectGovernanceOnly();
        gov.setTiming(1 hours, 0);

        uint256 id = _propose(root, address(treasury), abi.encodeCall(Treasury.withdraw, (attacker, 1_000e6)));
        _yes(id, root);
        (,,,,,,,,, uint256 eta,) = gov.proposals(id);
        vm.warp(block.timestamp + 1 hours + 1);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.TimelockNotElapsed.selector, id, eta));
        gov.execute(id);
        vm.prank(partner);
        gov.veto(id);
        assertEq(usdc.balanceOf(attacker), 0);
    }

    /// Allow-listing the spender and dropping the delay would move funds in one block.
    function test_rootCannotPutASpenderOnAZeroDelayLowTier() public {
        _seatPartner();
        _expectGovernanceOnly();
        gov.setLowTierSelector(Treasury.setSpender.selector, true);
        _expectGovernanceOnly();
        gov.setLowTierDelay(0);

        vm.expectRevert(
            abi.encodeWithSelector(GovernanceModule.ActionNotLowTier.selector, Treasury.setSpender.selector)
        );
        vm.prank(root);
        gov.propose(GovernanceModule.Tier.Low, address(treasury), abi.encodeCall(Treasury.setSpender, (attacker)));
    }

    function test_rootStillTightensTheLowTierAlone() public {
        _seatPartner();
        vm.startPrank(root);
        gov.setLowTierDelay(2 days);
        gov.setLowTierSelector(OrgRegistry.addNode.selector, false);
        vm.stopPrank();
        assertEq(gov.lowTierDelay(), 2 days);
        assertFalse(gov.lowTierSelector(OrgRegistry.addNode.selector));
    }

    function test_governanceStillSetsTheTimingAndTheLowTier() public {
        _seatPartner();
        _pass(address(gov), abi.encodeCall(GovernanceModule.setTiming, (1 hours, 0)));
        _pass(address(gov), abi.encodeCall(GovernanceModule.setLowTierDelay, (0)));
        _pass(address(gov), abi.encodeCall(GovernanceModule.setLowTierSelector, (Treasury.setSpender.selector, true)));
        assertEq(gov.votingPeriod(), 1 hours);
        assertEq(gov.highTierTimelock(), 0);
        assertEq(gov.lowTierDelay(), 0);
        assertTrue(gov.lowTierSelector(Treasury.setSpender.selector));
    }

    function test_soloHumanRootSetsTheTimingAndTheLowTierDirectly() public {
        _agentSeat(makeAddr("agent"), 1);
        vm.startPrank(root);
        gov.setTiming(1 hours, 0);
        gov.setLowTierDelay(0);
        gov.setLowTierSelector(Treasury.setSpender.selector, true);
        vm.stopPrank();
        assertEq(gov.votingPeriod(), 1 hours);
        assertEq(gov.highTierTimelock(), 0);
        assertEq(gov.lowTierDelay(), 0);
        assertTrue(gov.lowTierSelector(Treasury.setSpender.selector));
    }

    function test_openProposalKeepsTheTimingItWasCreatedWith() public {
        _seatPartner();
        uint256 open = _propose(partner, address(treasury), abi.encodeCall(Treasury.withdraw, (partner, 1)));
        (,,,,,,,, uint256 deadline, uint256 eta,) = gov.proposals(open);
        _pass(address(gov), abi.encodeCall(GovernanceModule.setTiming, (1 hours, 0)));
        (,,,,,,,, uint256 deadlineAfter, uint256 etaAfter,) = gov.proposals(open);
        assertEq(deadlineAfter, deadline);
        assertEq(etaAfter, eta);
    }

    // ——— the rotation ———

    function test_agentSeatOnTheNewRootDoesNotBlockTheRotation() public {
        _seatPartner();
        uint256 id = _propose(partner, address(gov), _rotation(fresh));
        _yes(id, partner);
        _agentSeat(fresh, 7);
        _waitOut();
        gov.execute(id);

        _assertRotatedTo(fresh);
        assertEq(gov.votingPower(fresh), 2);
        assertEq(gov.totalVotingPower(), 4);
        assertEq(gov.totalHumanVotingPower(), 4);
        assertEq(gov.humanSeatCount(), 2);
    }

    /// The same when the root is the only human and rotates its own key.
    function test_soloHumanRotatesOntoAnAgentSeat() public {
        _agentSeat(fresh, 1);
        _pass(address(gov), _rotation(fresh));
        _assertRotatedTo(fresh);
        assertEq(gov.humanSeatCount(), 1);
        assertEq(gov.totalVotingPower(), 2);
    }

    function test_agentWeightFillingTheTotalDoesNotBlockTheRotation() public {
        _seatPartner();
        uint256 id = _propose(partner, address(gov), _rotation(fresh));
        _yes(id, partner);
        _agentSeat(makeAddr("filler"), type(uint256).max - gov.totalVotingPower());
        _waitOut();
        gov.execute(id);

        _assertRotatedTo(fresh);
        assertEq(gov.totalVotingPower(), type(uint256).max);
    }

    /// With no Human seat to move there is nothing to convert the agent seat into.
    function test_unseatedRootCannotBeAnAgentSeat() public {
        GovernanceModule bare = new GovernanceModule(root, 0);
        vm.startPrank(root);
        bare.setVotingPower(fresh, 1, GovernanceModule.SeatRole.Agent);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.RootIsAgentSeat.selector, fresh));
        bare.rotateRoot(fresh, new address[](0));
        vm.stopPrank();
    }
}
