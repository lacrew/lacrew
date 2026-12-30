// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {GovernanceModule} from "../src/GovernanceModule.sol";

/// `quorumHumanYes` is the root's lever over High-tier proposals. Once a second human is
/// seated the root cannot set it directly, in either direction: lowering it alone would let
/// the root's own yes carry a withdrawal, and raising it alone would let the root stall the
/// org. The root can still propose a change, and its own yes carries that proposal when its
/// weight meets the current quorum, unless another human vetoes it or votes it down. A quorum
/// above the root's weight stops that, and the tests below show what it costs when a human
/// cannot be reached.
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

    /// Wait out the timelock and expect `id` to stall on the human quorum.
    function _expectStall(uint256 id) internal {
        vm.warp(block.timestamp + gov.votingPeriod() + gov.highTierTimelock() + 1);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.QuorumNotMet.selector, id));
        gov.execute(id);
    }

    /// Three equal-weight humans, `third` lost and never acting. The root and the partner rotate
    /// the root TO `third`: the rotation is held to the others' weight (4 of 6), so both yes are
    /// needed, and the old root loses its seat. The partner then rotates the root from `third`
    /// to a fresh key, held to its own weight alone. The two reachable humans, the fresh key and
    /// the partner, lower the quorum.
    function test_threeHumanExitRotatesToTheLostHumanThenAway() public {
        address third = _stalledOrg();
        address[] memory rooted = new address[](0);

        _pass(abi.encodeCall(GovernanceModule.rotateRoot, (third, rooted)), _voters(root, partner));
        assertEq(gov.humanRoot(), third);
        assertEq(gov.votingPower(root), 0);
        assertEq(gov.humanSeatCount(), 2);

        _pass(abi.encodeCall(GovernanceModule.rotateRoot, (fresh, rooted)), _voters(partner));
        assertEq(gov.humanRoot(), fresh);
        assertEq(gov.votingPower(third), 0);
        assertEq(gov.humanSeatCount(), 2);

        _pass(abi.encodeCall(GovernanceModule.setQuorumHumanYes, (1)), _voters(fresh, partner));
        assertEq(gov.quorumHumanYes(), 1);
    }

    /// The limit of that exit: the first rotation is held to the others' weight, so a lost human
    /// heavier than the root cannot be rotated to by the root and the partner alone.
    function test_heavierLostHumanStallsTheExit() public {
        _seatPartner();
        address third = makeAddr("third");
        _pass(abi.encodeCall(GovernanceModule.admitHuman, (third, 3)), _voters(root, partner));
        _setQuorum(type(uint256).max);

        address[] memory rooted = new address[](0);
        uint256 rotation = _propose(abi.encodeCall(GovernanceModule.rotateRoot, (third, rooted)), root);
        _castYes(rotation, _voters(root, partner));
        _expectStall(rotation);
    }

    /// Two humans, the quorum raised above the root's weight, and the partner lost. The root
    /// cannot lower it: its yes is short of the quorum. Its rotation to a fresh key passes, since
    /// it is held to the partner's weight, but the new root faces the same quorum and stalls too.
    /// Rotating to the lost partner would make it the sole human, so nothing reachable exits.
    function test_twoHumansNonRootLostHasNoExit() public {
        _seatPartner();
        _setQuorum(type(uint256).max);

        uint256 lowering = _propose(abi.encodeCall(GovernanceModule.setQuorumHumanYes, (1)), root);
        _castYes(lowering, _voters(root));
        _expectStall(lowering);

        address[] memory rooted = new address[](0);
        _pass(abi.encodeCall(GovernanceModule.rotateRoot, (fresh, rooted)), _voters(root));
        assertEq(gov.humanRoot(), fresh);
        assertEq(gov.votingPower(root), 0);

        uint256 again = _propose(abi.encodeCall(GovernanceModule.setQuorumHumanYes, (1)), fresh);
        _castYes(again, _voters(fresh));
        _expectStall(again);
        assertEq(gov.quorumHumanYes(), type(uint256).max);
    }

    /// Two humans, the quorum raised to both weights, and the root lost. The partner alone
    /// rotates the root to a fresh key, held to its own weight, which takes the lost root's seat
    /// away. The fresh key and the partner then lower the quorum.
    function test_twoHumansRootLostPartnerRecovers() public {
        _seatPartner();
        _setQuorum(type(uint256).max);

        address[] memory rooted = new address[](0);
        _pass(abi.encodeCall(GovernanceModule.rotateRoot, (fresh, rooted)), _voters(partner));
        assertEq(gov.humanRoot(), fresh);
        assertEq(gov.votingPower(root), 0);

        _pass(abi.encodeCall(GovernanceModule.setQuorumHumanYes, (1)), _voters(fresh, partner));
        assertEq(gov.quorumHumanYes(), 1);
    }
}
