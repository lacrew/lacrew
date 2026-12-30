// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {GovernanceModule} from "../src/GovernanceModule.sol";

/// `quorumHumanYes` is the root's lever over High-tier proposals. A compromised root must
/// not move it alone once a second human is seated, in either direction: lowering it would
/// let the root's own yes carry a withdrawal, and raising it would let the root stall the org.
contract GovernanceQuorumHumanYesTest is Test {
    address internal root = makeAddr("root");
    address internal partner = makeAddr("partner");
    address internal fresh = makeAddr("fresh");
    address internal stranger = makeAddr("stranger");

    GovernanceModule internal gov;

    function setUp() public {
        gov = new GovernanceModule(root, 2);
    }

    /// Seat the partner through governance, the only path once the root is not alone.
    function _seatPartner() internal {
        _pass(abi.encodeCall(GovernanceModule.admitHuman, (partner, 2)), _voters(root));
    }

    function _voters(address a) internal pure returns (address[] memory v) {
        v = new address[](1);
        v[0] = a;
    }

    function _voters(address a, address b) internal pure returns (address[] memory v) {
        v = new address[](2);
        v[0] = a;
        v[1] = b;
    }

    /// Propose High tier on the module, vote yes with `voters`, wait out the timelock, execute.
    function _pass(bytes memory data, address[] memory voters) internal returns (uint256 id) {
        vm.prank(voters[0]);
        id = gov.propose(GovernanceModule.Tier.High, address(gov), data);
        for (uint256 i = 0; i < voters.length; i++) {
            vm.prank(voters[i]);
            gov.vote(id, true);
        }
        vm.warp(block.timestamp + gov.votingPeriod() + gov.highTierTimelock() + 1);
        gov.execute(id);
    }

    function _setQuorum(uint256 quorum) internal {
        _pass(abi.encodeCall(GovernanceModule.setQuorumHumanYes, (quorum)), _voters(root, partner));
    }

    // ——— a solo root keeps direct control ———

    function test_soloRootRaisesAndLowersDirectly() public {
        vm.prank(root);
        gov.setQuorumHumanYes(3);
        assertEq(gov.quorumHumanYes(), 3);

        vm.prank(root);
        gov.setQuorumHumanYes(1);
        assertEq(gov.quorumHumanYes(), 1);
    }

    function test_humanRemovedLeavesTheRootSoloAgain() public {
        _seatPartner();
        _pass(abi.encodeCall(GovernanceModule.removeHuman, (partner)), _voters(root));
        vm.prank(root);
        gov.setQuorumHumanYes(2);
        assertEq(gov.quorumHumanYes(), 2);
    }

    // ——— two humans: the root alone can neither lower nor raise ———

    function test_rootCannotRaiseWithAPartnerSeated() public {
        _seatPartner();
        vm.prank(root);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.NotGovernance.selector, root));
        gov.setQuorumHumanYes(2);
        assertEq(gov.quorumHumanYes(), 1);
    }

    function test_rootCannotLowerAPartnerRaisedQuorum() public {
        _seatPartner();
        _setQuorum(2);
        assertEq(gov.quorumHumanYes(), 2);

        vm.prank(root);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.NotGovernance.selector, root));
        gov.setQuorumHumanYes(1);
        assertEq(gov.quorumHumanYes(), 2);
    }

    function test_strangerStillCannotSetIt() public {
        _seatPartner();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.NotHumanRoot.selector, stranger));
        gov.setQuorumHumanYes(2);
    }

    // ——— two humans: governance can raise and lower ———

    function test_governanceRaisesAndLowersTheQuorum() public {
        _seatPartner();
        _setQuorum(2);
        assertEq(gov.quorumHumanYes(), 2);
        _setQuorum(1);
        assertEq(gov.quorumHumanYes(), 1);
    }

    function test_zeroQuorumStillRefusedThroughGovernance() public {
        _seatPartner();
        vm.prank(root);
        uint256 id = gov.propose(
            GovernanceModule.Tier.High, address(gov), abi.encodeCall(GovernanceModule.setQuorumHumanYes, (0))
        );
        vm.prank(root);
        gov.vote(id, true);
        vm.prank(partner);
        gov.vote(id, true);
        vm.warp(block.timestamp + gov.votingPeriod() + gov.highTierTimelock() + 1);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.ActionFailed.selector, address(gov)));
        gov.execute(id);
    }

    // ——— a rotation still passes under a quorum the humans raised ———

    function test_rotationPassesUnderAHumanRaisedQuorum() public {
        _seatPartner();
        _setQuorum(type(uint256).max);

        address[] memory rooted = new address[](0);
        vm.prank(partner);
        uint256 id = gov.propose(
            GovernanceModule.Tier.High, address(gov), abi.encodeCall(GovernanceModule.rotateRoot, (fresh, rooted))
        );
        // The rotation's quorum is capped at the weight of the humans other than the root.
        (,, uint256 quorum,,) = gov.proposalSnapshots(id);
        assertEq(quorum, 2);

        vm.prank(partner);
        gov.vote(id, true);
        vm.warp(block.timestamp + gov.votingPeriod() + gov.highTierTimelock() + 1);
        gov.execute(id);
        assertEq(gov.humanRoot(), fresh);
    }

    // ——— the humans raise the quorum and one of them cannot be reached ———

    function _propose(bytes memory data, address proposer) internal returns (uint256 id) {
        vm.prank(proposer);
        id = gov.propose(GovernanceModule.Tier.High, address(gov), data);
    }

    function _castYes(uint256 id, address[] memory voters) internal {
        for (uint256 i = 0; i < voters.length; i++) {
            vm.prank(voters[i]);
            gov.vote(id, true);
        }
    }

    /// Root and partner seated, a third human admitted, and the quorum raised to all human
    /// weight through governance. The third human then never votes.
    function _stalledOrg() internal returns (address third) {
        _seatPartner();
        third = makeAddr("third");
        _pass(abi.encodeCall(GovernanceModule.admitHuman, (third, 2)), _voters(root, partner));
        _setQuorum(type(uint256).max);
    }

    function test_unreachableHumanStallsALoweringProposal() public {
        _stalledOrg();
        uint256 id = _propose(abi.encodeCall(GovernanceModule.setQuorumHumanYes, (1)), root);
        _castYes(id, _voters(root, partner));
        vm.warp(block.timestamp + gov.votingPeriod() + gov.highTierTimelock() + 1);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.QuorumNotMet.selector, id));
        gov.execute(id);
    }

    /// A rotation is held to the others' weight, so the root's yes and the partner's carry it.
    /// The new root still faces the full quorum: the lowering proposal stalls again.
    function test_rotationAloneDoesNotFreeAStalledOrg() public {
        _stalledOrg();
        address[] memory rooted = new address[](0);
        uint256 rotation = _propose(abi.encodeCall(GovernanceModule.rotateRoot, (fresh, rooted)), root);
        _castYes(rotation, _voters(root, partner));
        vm.warp(block.timestamp + gov.votingPeriod() + gov.highTierTimelock() + 1);
        gov.execute(rotation);
        assertEq(gov.humanRoot(), fresh);

        uint256 lowering = _propose(abi.encodeCall(GovernanceModule.setQuorumHumanYes, (1)), fresh);
        _castYes(lowering, _voters(fresh, partner));
        vm.warp(block.timestamp + gov.votingPeriod() + gov.highTierTimelock() + 1);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.QuorumNotMet.selector, lowering));
        gov.execute(lowering);
    }

    /// Only a rotation that leaves one human seated frees the quorum: the root then acts alone.
    function test_rotationChainDownToOneHumanFreesTheQuorum() public {
        address third = _stalledOrg();
        address[] memory rooted = new address[](0);

        uint256 first = _propose(abi.encodeCall(GovernanceModule.rotateRoot, (fresh, rooted)), root);
        _castYes(first, _voters(root, partner));
        vm.warp(block.timestamp + gov.votingPeriod() + gov.highTierTimelock() + 1);
        gov.execute(first);

        uint256 second = _propose(abi.encodeCall(GovernanceModule.rotateRoot, (partner, rooted)), fresh);
        _castYes(second, _voters(fresh, partner));
        vm.warp(block.timestamp + gov.votingPeriod() + gov.highTierTimelock() + 1);
        gov.execute(second);
        assertEq(gov.humanRoot(), partner);

        uint256 last = _propose(abi.encodeCall(GovernanceModule.rotateRoot, (third, rooted)), partner);
        _castYes(last, _voters(partner));
        vm.warp(block.timestamp + gov.votingPeriod() + gov.highTierTimelock() + 1);
        gov.execute(last);
        assertEq(gov.humanRoot(), third);
        assertEq(gov.humanSeatCount(), 1);

        vm.prank(third);
        gov.setQuorumHumanYes(1);
        assertEq(gov.quorumHumanYes(), 1);
    }
}
