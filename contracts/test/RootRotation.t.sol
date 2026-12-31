// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {SessionWiring} from "./utils/SessionWiring.sol";
import {OrgRegistry} from "../src/OrgRegistry.sol";
import {SessionRegistry} from "../src/SessionRegistry.sol";
import {SessionScopes} from "../src/SessionScopes.sol";
import {GovernanceModule} from "../src/GovernanceModule.sol";
import {EscalationRouter} from "../src/EscalationRouter.sol";
import {Treasury} from "../src/Treasury.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";
import {SpendCapPolicy} from "../src/policies/SpendCapPolicy.sol";
import {IOrgRegistry} from "../src/interfaces/IOrgRegistry.sol";

/// Root key rotation: a lost or compromised root is replaced by a High-tier proposal
/// that moves the tree's top, session issuance, the governance seat and the router's
/// fallback resolve authority together — and governance can act on a compromised
/// session issuer without the root's signature.
contract RootRotationTest is SessionWiring {
    uint256 internal constant ONE = 1e6;

    address internal root = makeAddr("root");
    address internal partner = makeAddr("partner");
    address internal fresh = makeAddr("fresh");
    address internal manager = makeAddr("manager");
    address internal worker = makeAddr("worker");
    address internal payee = makeAddr("payee");
    address internal orchestrator = makeAddr("orchestrator");
    address internal stranger = makeAddr("stranger");

    OrgRegistry internal registry;
    SessionRegistry internal sessions;
    GovernanceModule internal gov;
    EscalationRouter internal router;
    Treasury internal treasury;
    MockUSDC internal usdc;

    function setUp() public {
        registry = new OrgRegistry(root);
        sessions = new SessionRegistry(root, address(registry));
        gov = new GovernanceModule(root, 2);

        vm.startPrank(root);
        registry.addNode(partner, IOrgRegistry.NodeKind.HumanRoot, root);
        registry.addNode(manager, IOrgRegistry.NodeKind.ManagerAgent, root);
        registry.addNode(worker, IOrgRegistry.NodeKind.WorkerAgent, manager);
        sessions.setIssuer(orchestrator);
        gov.setVotingPower(manager, 1, GovernanceModule.SeatRole.Agent);
        vm.stopPrank();

        SpendCapPolicy spendCap = new SpendCapPolicy(100 * ONE);
        spendCap.setAgentCap(manager, 300 * ONE);
        router = new EscalationRouter(address(registry), address(spendCap));
        {
            address[] memory agents_ = new address[](2);
            agents_[0] = manager;
            agents_[1] = worker;
            _wireSessions(router, registry, root, agents_);
        }
        usdc = new MockUSDC();
        treasury = new Treasury(address(registry), address(usdc), address(router));
        router.setTreasury(address(treasury));
        // Governance rounds below advance time past the default intent lifetime.
        router.setIntentTtl(365 days);
        usdc.mint(address(this), 10_000 * ONE);
        usdc.approve(address(treasury), type(uint256).max);
        treasury.deposit(10_000 * ONE);
        treasury.streamAllowance(worker, 5_000 * ONE, 1);

        vm.startPrank(root);
        registry.setGovernor(address(gov));
        sessions.setGovernor(address(gov));
        vm.stopPrank();
    }

    // ——— helpers ———

    function _rooted() internal view returns (address[] memory r) {
        r = new address[](2);
        r[0] = address(registry);
        r[1] = address(sessions);
    }

    /// Seat the partner as a second human through governance (root clears it alone).
    function _seatPartner() internal {
        _pass(address(gov), abi.encodeCall(GovernanceModule.admitHuman, (partner, 2)), _voters(root));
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

    /// Propose High tier, vote yes with `voters`, wait out the timelock, execute.
    function _pass(address target, bytes memory data, address[] memory voters) internal returns (uint256 id) {
        vm.prank(voters[0]);
        id = gov.propose(GovernanceModule.Tier.High, target, data);
        for (uint256 i = 0; i < voters.length; i++) {
            vm.prank(voters[i]);
            gov.vote(id, true);
        }
        vm.warp(block.timestamp + gov.votingPeriod() + gov.highTierTimelock() + 1);
        gov.execute(id);
    }

    function _rotate(address newRoot, address[] memory voters) internal {
        _pass(address(gov), abi.encodeCall(GovernanceModule.rotateRoot, (newRoot, _rooted())), voters);
    }

    /// With a second human seated the human quorum moves only by governance.
    function _raiseQuorum(uint256 quorum) internal {
        _pass(address(gov), abi.encodeCall(GovernanceModule.setQuorumHumanYes, (quorum)), _voters(root));
    }

    // ——— full rotation to a fresh key ———

    function test_rotationToFreshKeyMovesEveryRoot() public {
        _rotate(fresh, _voters(root));

        assertEq(registry.root(), fresh);
        assertEq(sessions.humanRoot(), fresh);
        assertEq(gov.humanRoot(), fresh);

        // The tree hangs from the new root; the old root's node is gone.
        IOrgRegistry.Node memory n = registry.getNode(fresh);
        assertEq(uint8(n.kind), uint8(IOrgRegistry.NodeKind.HumanRoot));
        assertEq(n.parent, address(0));
        assertEq(registry.getNode(manager).parent, fresh);
        assertEq(registry.getNode(partner).parent, fresh);
        assertEq(registry.getChildren(fresh).length, 2);
        assertEq(registry.getChildren(root).length, 0);
        vm.expectRevert(abi.encodeWithSelector(OrgRegistry.NodeNotFound.selector, root));
        registry.getNode(root);

        // The seat moved with its weight; the old key holds none.
        assertEq(uint8(gov.seatRole(fresh)), uint8(GovernanceModule.SeatRole.Human));
        assertEq(gov.votingPower(fresh), 2);
        assertEq(gov.votingPower(root), 0);
        assertEq(gov.humanSeatCount(), 1);
        assertEq(gov.totalHumanVotingPower(), 2);

        // A separate issuer (the orchestrator) is untouched.
        assertEq(sessions.issuer(), orchestrator);
    }

    function test_retiredRootLosesDirectAuthority() public {
        _rotate(fresh, _voters(root));

        vm.startPrank(root);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.NotHumanRoot.selector, root));
        gov.setQuorumYes(3);
        vm.expectRevert(abi.encodeWithSelector(SessionRegistry.NotAuthorized.selector, root));
        sessions.setMaxIssuerTtl(1 days);
        vm.expectRevert(abi.encodeWithSelector(SessionRegistry.NotAuthorized.selector, root));
        sessions.issue(worker, root, uint64(block.timestamp + 1 hours), SessionScopes.ALL, 1, address(0));
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.NotHumanSeat.selector, root));
        gov.veto(1);
        vm.stopPrank();

        // The new root has them.
        vm.startPrank(fresh);
        gov.setQuorumYes(3);
        sessions.setMaxIssuerTtl(1 days);
        sessions.issue(worker, fresh, uint64(block.timestamp + 1 hours), SessionScopes.ALL, 1, address(0));
        vm.stopPrank();
    }

    function test_issuerThatWasTheRootFollowsTheRotation() public {
        vm.prank(root);
        sessions.setIssuer(root);
        _rotate(fresh, _voters(root));
        assertEq(sessions.issuer(), fresh);
    }

    function test_routerFallbackResolveFollowsTheRoot() public {
        (uint256 id,) = router.propose(worker, payee, 150 * ONE, "");
        _rotate(fresh, _voters(root));
        _pass(address(registry), abi.encodeCall(OrgRegistry.setActive, (manager, false)), _voters(fresh));

        vm.prank(root);
        vm.expectRevert(abi.encodeWithSelector(EscalationRouter.NotAwaitingApprover.selector, root));
        router.resolve(id, false);

        vm.prank(fresh);
        router.resolve(id, false);
        (,,,,, bool resolved,) = router.intents(id);
        assertTrue(resolved);
    }

    // ——— promoting a seated partner ———

    function test_promotingAPartnerRevokesTheOldSeat() public {
        _seatPartner();
        _rotate(partner, _voters(root, partner));

        assertEq(registry.root(), partner);
        assertEq(registry.getNode(partner).parent, address(0));
        assertEq(registry.getNode(manager).parent, partner);
        assertEq(registry.getChildren(partner).length, 1);
        assertEq(gov.humanRoot(), partner);
        assertEq(sessions.humanRoot(), partner);
        // The partner keeps its own weight; the retired seat is simply gone.
        assertEq(gov.votingPower(partner), 2);
        assertEq(gov.votingPower(root), 0);
        assertEq(gov.humanSeatCount(), 1);
    }

    function test_anyHumanVetoBlocksARotation() public {
        _seatPartner();
        vm.prank(root);
        uint256 id = gov.propose(
            GovernanceModule.Tier.High, address(gov), abi.encodeCall(GovernanceModule.rotateRoot, (stranger, _rooted()))
        );
        vm.prank(root);
        gov.vote(id, true);
        vm.prank(partner);
        gov.veto(id);
        vm.warp(block.timestamp + 10 days);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.ProposalNotActive.selector, id));
        gov.execute(id);
        assertEq(registry.root(), root);
    }

    function test_outgoingRootVetoIgnoredOnceAnotherHumanVotedYes() public {
        _seatPartner();
        vm.prank(partner);
        uint256 id = gov.propose(
            GovernanceModule.Tier.High, address(gov), abi.encodeCall(GovernanceModule.rotateRoot, (fresh, _rooted()))
        );
        vm.prank(partner);
        gov.vote(id, true);
        vm.prank(root);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.OutgoingRootVetoIgnored.selector, id));
        gov.veto(id);
        // another human's veto still works
        vm.prank(partner);
        gov.veto(id);
    }

    function test_outgoingRootVetoStandsOnceTheYesVoterIsUnseated() public {
        _seatPartner();
        vm.prank(partner);
        uint256 id = gov.propose(
            GovernanceModule.Tier.High, address(gov), abi.encodeCall(GovernanceModule.rotateRoot, (fresh, _rooted()))
        );
        vm.prank(partner);
        gov.vote(id, true);
        vm.prank(root);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.OutgoingRootVetoIgnored.selector, id));
        gov.veto(id);
        // the partner's seat is revoked: its recorded yes no longer counts
        _pass(address(gov), abi.encodeCall(GovernanceModule.removeHuman, (partner)), _voters(root));
        assertEq(gov.votingPower(partner), 0);
        vm.prank(root);
        gov.veto(id);
    }

    function test_outgoingRootVetoStandsUntilAnotherHumanVotesYes() public {
        _seatPartner();
        vm.prank(partner);
        uint256 id = gov.propose(
            GovernanceModule.Tier.High, address(gov), abi.encodeCall(GovernanceModule.rotateRoot, (fresh, _rooted()))
        );
        vm.prank(root);
        gov.vote(id, true); // the root's own yes is not another human's
        vm.prank(root);
        gov.veto(id);
    }

    function test_soloHumanRootKeepsVetoOnItsOwnRotation() public {
        vm.prank(root);
        uint256 id = gov.propose(
            GovernanceModule.Tier.High, address(gov), abi.encodeCall(GovernanceModule.rotateRoot, (fresh, _rooted()))
        );
        vm.prank(root);
        gov.vote(id, true);
        vm.prank(root);
        gov.veto(id);
    }

    function test_rootVetoStillWorksOnNonRotationProposals() public {
        _seatPartner();
        vm.prank(partner);
        uint256 id = gov.propose(
            GovernanceModule.Tier.High, address(gov), abi.encodeCall(GovernanceModule.setQuorumHumanYes, (1))
        );
        vm.prank(partner);
        gov.vote(id, true);
        vm.prank(root);
        gov.veto(id);
    }

    // ——— the quorum cannot hold the outgoing root in place ———

    function _proposeRotation(address proposer) internal returns (uint256 id) {
        vm.prank(proposer);
        id = gov.propose(
            GovernanceModule.Tier.High, address(gov), abi.encodeCall(GovernanceModule.rotateRoot, (fresh, _rooted()))
        );
    }

    function _voteAndWait(uint256 id, address voter) internal {
        vm.prank(voter);
        gov.vote(id, true);
        vm.warp(block.timestamp + gov.votingPeriod() + gov.highTierTimelock() + 1);
    }

    function _quorumOf(uint256 id) internal view returns (uint256 quorum) {
        (,, quorum,,) = gov.proposalSnapshots(id);
    }

    function test_quorumRaisedBeforeTheRotationDoesNotBlockIt() public {
        _seatPartner();
        _raiseQuorum(type(uint256).max);

        uint256 id = _proposeRotation(partner);
        assertEq(_quorumOf(id), 2); // the partner's weight, not the root's 2 on top
        _voteAndWait(id, partner);
        gov.execute(id);
        assertEq(gov.humanRoot(), fresh);
        assertEq(registry.root(), fresh);
    }

    function test_quorumRaisedAfterTheRotationIsProposedDoesNotMoveIt() public {
        _seatPartner();
        uint256 id = _proposeRotation(partner);
        uint256 quorum = _quorumOf(id);
        vm.prank(partner);
        gov.vote(id, true);

        // The raise is proposed in the same block, so it shares the rotation's eta.
        vm.prank(root);
        uint256 raise = gov.propose(
            GovernanceModule.Tier.High,
            address(gov),
            abi.encodeCall(GovernanceModule.setQuorumHumanYes, (type(uint256).max))
        );
        vm.prank(root);
        gov.vote(raise, true);
        vm.warp(block.timestamp + gov.votingPeriod() + gov.highTierTimelock() + 1);
        gov.execute(raise);
        assertEq(gov.quorumHumanYes(), type(uint256).max);

        assertEq(_quorumOf(id), quorum);
        gov.execute(id);
        assertEq(gov.humanRoot(), fresh);
    }

    function test_oneHumanAloneCannotRotateWhenTheQuorumNeedsMore() public {
        _seatPartner();
        address second = makeAddr("second");
        _pass(address(gov), abi.encodeCall(GovernanceModule.admitHuman, (second, 2)), _voters(root, partner));
        _raiseQuorum(type(uint256).max);

        uint256 id = _proposeRotation(partner);
        assertEq(_quorumOf(id), 4); // both humans other than the root
        _voteAndWait(id, partner);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.QuorumNotMet.selector, id));
        gov.execute(id);

        id = _proposeRotation(partner);
        vm.prank(second);
        gov.vote(id, true);
        _voteAndWait(id, partner);
        gov.execute(id);
        assertEq(gov.humanRoot(), fresh);
    }

    function test_quorumBelowTheOtherHumansIsUnchangedForARotation() public {
        _seatPartner();
        assertEq(_quorumOf(_proposeRotation(partner)), 1);
    }

    function test_otherProposalsKeepTheRaisedQuorum() public {
        _seatPartner();
        _raiseQuorum(type(uint256).max);
        vm.prank(partner);
        uint256 id =
            gov.propose(GovernanceModule.Tier.High, address(gov), abi.encodeCall(GovernanceModule.removeHuman, (root)));
        assertEq(_quorumOf(id), 4);
    }

    function test_soloHumanRootStillRotatesUnderARaisedQuorum() public {
        vm.prank(root);
        gov.setQuorumHumanYes(type(uint256).max);
        _rotate(fresh, _voters(root));
        assertEq(gov.humanRoot(), fresh);
    }

    // ——— what the capped quorum costs: two humans, a quorum meant to need both ———

    function _raisedQuorumRotation(uint256 partnerWeight) internal returns (uint256 id) {
        _pass(address(gov), abi.encodeCall(GovernanceModule.admitHuman, (partner, partnerWeight)), _voters(root));
        _raiseQuorum(type(uint256).max);
        id = _proposeRotation(partner);
        assertEq(_quorumOf(id), partnerWeight);
        vm.prank(partner);
        gov.vote(id, true);
    }

    function _assertRotationDefeated(uint256 id) internal {
        vm.warp(block.timestamp + gov.votingPeriod() + gov.highTierTimelock() + 1);
        gov.execute(id);
        (,,,,,,,,,, GovernanceModule.ProposalState state) = gov.proposals(id);
        assertEq(uint8(state), uint8(GovernanceModule.ProposalState.Defeated));
        assertEq(gov.humanRoot(), root);
        assertEq(registry.root(), root);
    }

    function test_rootNoAtEqualWeightStopsTheRotation() public {
        uint256 id = _raisedQuorumRotation(2);
        vm.prank(root);
        gov.vote(id, false);
        _assertRotationDefeated(id);
    }

    function test_lighterPartnerCannotCarryARotationAgainstTheRootsNo() public {
        uint256 id = _raisedQuorumRotation(1);
        vm.prank(root);
        gov.vote(id, false);
        _assertRotationDefeated(id);
    }

    function test_partnerAloneRotatesOnlyAfterTheWindowAndTimelock() public {
        uint256 id = _raisedQuorumRotation(2);
        (,,,,,,,, uint256 deadline, uint256 eta,) = gov.proposals(id);
        assertEq(eta, deadline + gov.highTierTimelock());

        vm.warp(eta - 1);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.TimelockNotElapsed.selector, id, eta));
        gov.execute(id);
        vm.warp(eta);
        gov.execute(id);
        assertEq(gov.humanRoot(), fresh);
        assertEq(registry.root(), fresh);
    }

    /// The cap does not ask who votes: the root's own weight meets it too, and the
    /// other human's defence is the veto.
    function test_rootAloneMeetsTheCappedQuorumUnlessVetoed() public {
        _seatPartner();
        _raiseQuorum(type(uint256).max);
        uint256 id = _proposeRotation(root);
        vm.prank(root);
        gov.vote(id, true);
        uint256 beforeVeto = vm.snapshotState();

        vm.prank(partner);
        gov.veto(id);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.ProposalNotActive.selector, id));
        gov.execute(id);

        vm.revertToState(beforeVeto);
        vm.warp(block.timestamp + gov.votingPeriod() + gov.highTierTimelock() + 1);
        gov.execute(id);
        assertEq(gov.humanRoot(), fresh);
    }

    /// One contract's `rotateRoot` leaves the root's seat in place, so it is held to
    /// the configured quorum.
    function test_singleContractRotationKeepsTheRaisedQuorum() public {
        _seatPartner();
        _raiseQuorum(type(uint256).max);

        address[2] memory targets = [address(registry), address(sessions)];
        for (uint256 i = 0; i < targets.length; i++) {
            vm.prank(partner);
            uint256 id = gov.propose(
                GovernanceModule.Tier.High, targets[i], abi.encodeCall(OrgRegistry.rotateRoot, (fresh))
            );
            assertEq(_quorumOf(id), 4);
            _voteAndWait(id, partner);
            vm.expectRevert(abi.encodeWithSelector(GovernanceModule.QuorumNotMet.selector, id));
            gov.execute(id);
        }
        assertEq(registry.root(), root);
        assertEq(sessions.humanRoot(), root);
    }

    // ——— what a rotation refuses ———

    function test_rootAuthorityCannotRideTheLowTier() public {
        vm.startPrank(root);
        vm.expectRevert(GovernanceModule.RootAuthorityNotHighTier.selector);
        gov.propose(GovernanceModule.Tier.Low, address(registry), abi.encodeCall(OrgRegistry.rotateRoot, (stranger)));
        vm.expectRevert(GovernanceModule.RootAuthorityNotHighTier.selector);
        gov.propose(GovernanceModule.Tier.Low, address(sessions), abi.encodeCall(SessionRegistry.rotateRoot, (stranger)));
        vm.expectRevert(GovernanceModule.RootAuthorityNotHighTier.selector);
        gov.propose(GovernanceModule.Tier.Low, address(sessions), abi.encodeCall(SessionRegistry.setIssuer, (stranger)));
        vm.expectRevert(GovernanceModule.SelfTargetNotHighTier.selector);
        gov.propose(
            GovernanceModule.Tier.Low, address(gov), abi.encodeCall(GovernanceModule.rotateRoot, (stranger, _rooted()))
        );
        vm.stopPrank();
    }

    function test_noKeyRotatesAGovernedRoot() public {
        vm.startPrank(root);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.NotGovernance.selector, root));
        gov.rotateRoot(stranger, _rooted());
        vm.expectRevert(abi.encodeWithSelector(OrgRegistry.NotAuthorized.selector, root));
        registry.rotateRoot(stranger);
        vm.expectRevert(abi.encodeWithSelector(SessionRegistry.NotAuthorized.selector, root));
        sessions.rotateRoot(stranger);
        vm.stopPrank();
    }

    function test_rotationToAnAgentSeatReverts() public {
        vm.prank(root);
        uint256 id = gov.propose(
            GovernanceModule.Tier.High, address(gov), abi.encodeCall(GovernanceModule.rotateRoot, (manager, _rooted()))
        );
        vm.prank(root);
        gov.vote(id, true);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.ActionFailed.selector, address(gov)));
        gov.execute(id);
        assertEq(gov.humanRoot(), root);
    }

    function test_rotationFailingOnAnyContractRevertsAsAWhole() public {
        // A rooted contract the module does not govern refuses, so nothing moves.
        SessionRegistry ungoverned = new SessionRegistry(root, address(registry));
        address[] memory r = new address[](2);
        r[0] = address(registry);
        r[1] = address(ungoverned);
        vm.prank(root);
        uint256 id =
            gov.propose(GovernanceModule.Tier.High, address(gov), abi.encodeCall(GovernanceModule.rotateRoot, (fresh, r)));
        vm.prank(root);
        gov.vote(id, true);
        vm.expectRevert(abi.encodeWithSelector(GovernanceModule.ActionFailed.selector, address(gov)));
        gov.execute(id);
        assertEq(registry.root(), root);
        assertEq(gov.humanRoot(), root);
    }

    // ——— OrgRegistry.rotateRoot directly ———

    function test_registryRefusesAnAgentOrADeepHumanAsRoot() public {
        OrgRegistry tree = new OrgRegistry(root);
        address deepHuman = makeAddr("deepHuman");
        vm.startPrank(root);
        tree.addNode(manager, IOrgRegistry.NodeKind.ManagerAgent, root);
        tree.addNode(deepHuman, IOrgRegistry.NodeKind.HumanRoot, manager);
        vm.expectRevert(abi.encodeWithSelector(OrgRegistry.InvalidRoot.selector, manager));
        tree.rotateRoot(manager);
        vm.expectRevert(abi.encodeWithSelector(OrgRegistry.InvalidRoot.selector, deepHuman));
        tree.rotateRoot(deepHuman);
        vm.expectRevert(OrgRegistry.ZeroAddress.selector);
        tree.rotateRoot(address(0));
        // Before a governor is bound the root may hand itself on.
        tree.rotateRoot(fresh);
        vm.stopPrank();
        assertEq(tree.root(), fresh);
        assertEq(tree.getNode(manager).parent, fresh);
    }

    function test_registryRefusesARotationThatOverfillsThePromotedRoot() public {
        // #624 caps every node at MAX_CHILDREN. Promoting a peer that already has a full
        // set of reports would take the old root's remaining child past that cap.
        OrgRegistry tree = new OrgRegistry(root);
        address peer = makeAddr("peer");
        vm.startPrank(root);
        tree.addNode(peer, IOrgRegistry.NodeKind.HumanRoot, root);
        tree.addNode(manager, IOrgRegistry.NodeKind.ManagerAgent, root);
        for (uint160 i = 0; i < 100; i++) {
            tree.addNode(address(uint160(0x10000) + i), IOrgRegistry.NodeKind.WorkerAgent, peer);
        }
        vm.expectRevert(abi.encodeWithSelector(OrgRegistry.TooManyChildren.selector, peer));
        tree.rotateRoot(peer);
        vm.stopPrank();
        assertEq(tree.root(), root);
    }

    // ——— SessionRegistry governor ———

    function test_governorReplacesACompromisedIssuer() public {
        vm.prank(orchestrator);
        uint256 sid = sessions.issue(worker, stranger, uint64(block.timestamp + 1 hours), SessionScopes.ALL, 1, address(0));

        // Governance acts on the issuer and its sessions without the root's key.
        vm.startPrank(address(gov));
        sessions.revoke(sid);
        sessions.setIssuer(fresh);
        vm.stopPrank();
        assertFalse(sessions.isValid(sid));
        assertEq(sessions.issuer(), fresh);

        vm.prank(orchestrator);
        vm.expectRevert(abi.encodeWithSelector(SessionRegistry.NotAuthorized.selector, orchestrator));
        sessions.issue(worker, stranger, uint64(block.timestamp + 1 hours), SessionScopes.ALL, 1, address(0));
    }

    function test_governorIssuerChangeThroughAProposal() public {
        _pass(address(sessions), abi.encodeCall(SessionRegistry.setIssuer, (fresh)), _voters(root));
        assertEq(sessions.issuer(), fresh);
    }

    function test_sessionGovernorBinding() public {
        SessionRegistry s = new SessionRegistry(root, address(registry));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(SessionRegistry.NotAuthorized.selector, stranger));
        s.setGovernor(stranger);
        vm.prank(root);
        s.setGovernor(address(gov));
        assertEq(s.governor(), address(gov));
        // The bind is once: a second one reverts for everyone, the governor included.
        vm.prank(root);
        vm.expectRevert(SessionRegistry.GovernorAlreadySet.selector);
        s.setGovernor(root);
        vm.prank(address(gov));
        vm.expectRevert(SessionRegistry.GovernorAlreadySet.selector);
        s.setGovernor(root);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(SessionRegistry.NotAuthorized.selector, stranger));
        s.setIssuer(stranger);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(SessionRegistry.NotAuthorized.selector, stranger));
        s.revoke(1);
    }

    // ——— bootstrap ———

    function test_unseatedOrgRootRotatesDirectly() public {
        GovernanceModule bare = new GovernanceModule(root, 0);
        OrgRegistry tree = new OrgRegistry(root);
        vm.prank(root);
        tree.setGovernor(address(bare));
        address[] memory r = new address[](1);
        r[0] = address(tree);
        vm.prank(root);
        bare.rotateRoot(fresh, r);
        assertEq(bare.humanRoot(), fresh);
        assertEq(tree.root(), fresh);
        assertEq(bare.humanSeatCount(), 0);
    }
}
