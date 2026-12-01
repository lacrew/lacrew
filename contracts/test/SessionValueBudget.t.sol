// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {OrgRegistry} from "../src/OrgRegistry.sol";
import {EscalationRouter} from "../src/EscalationRouter.sol";
import {SessionRegistry} from "../src/SessionRegistry.sol";
import {SpendCapPolicy} from "../src/policies/SpendCapPolicy.sol";
import {WhitelistPolicy} from "../src/policies/WhitelistPolicy.sol";
import {PolicyStack} from "../src/policies/PolicyStack.sol";
import {IOrgRegistry} from "../src/interfaces/IOrgRegistry.sol";
import {IPolicyModule, Verdict} from "../src/interfaces/IPolicyModule.sol";

/// @dev A session key issued with `maxTotalValue` may propose at most that much value
///      over its whole life, escalated or not: `maxValue` bounds one call, this bounds
///      the sum, so a leaked key cannot split a large spend into many small ones.
contract SessionValueBudgetTest is Test {
    uint256 internal constant USDC = 1e6;

    address internal root = makeAddr("root");
    address internal manager = makeAddr("manager");
    address internal worker = makeAddr("worker");
    address internal target = makeAddr("target");
    address internal sessionKey = makeAddr("sessionKey");

    OrgRegistry internal registry;
    SessionRegistry internal sessions;
    EscalationRouter internal router;
    uint256 internal allScopes;

    function setUp() public {
        vm.warp(1_000_000);
        registry = new OrgRegistry(root);
        vm.prank(root);
        registry.addNode(manager, IOrgRegistry.NodeKind.ManagerAgent, root);
        vm.prank(root);
        registry.addNode(worker, IOrgRegistry.NodeKind.WorkerAgent, manager);

        WhitelistPolicy whitelist = new WhitelistPolicy();
        whitelist.setAllowed(target, true);
        SpendCapPolicy spendCap = new SpendCapPolicy(50 * USDC);

        IPolicyModule[] memory modules = new IPolicyModule[](2);
        modules[0] = whitelist;
        modules[1] = spendCap;
        router = new EscalationRouter(address(registry), address(new PolicyStack(modules)));
        sessions = new SessionRegistry(root, address(registry));
        router.setSessionRegistry(address(sessions));
        vm.prank(root);
        sessions.setEscalationRouter(address(router));
        allScopes = sessions.SCOPE_ALL();
    }

    function _issue(uint256 maxTotalValue) internal returns (uint256 id) {
        address[] memory targets;
        vm.prank(root);
        id = sessions.issueScopedTimedBudget(
            worker, sessionKey, uint64(block.timestamp + 30 days), allScopes, 40 * USDC, targets, 0, 0, 0, 0, maxTotalValue
        );
    }

    function _propose(uint256 value) internal returns (Verdict verdict) {
        vm.prank(sessionKey);
        (, verdict) = router.propose(worker, target, value, "");
    }

    function test_splitsUnderMaxValueStopAtTheTotal() public {
        uint256 id = _issue(100 * USDC);
        assertEq(uint8(_propose(40 * USDC)), uint8(Verdict.ALLOW));
        assertEq(uint8(_propose(40 * USDC)), uint8(Verdict.ALLOW));
        assertEq(sessions.remainingValue(worker, sessionKey), 20 * USDC);

        vm.prank(sessionKey);
        vm.expectRevert(
            abi.encodeWithSelector(
                SessionRegistry.SessionTotalValueExceeded.selector, worker, sessionKey, 80 * USDC, 100 * USDC
            )
        );
        router.propose(worker, target, 20 * USDC + 1, "");

        // Exactly reaching the ceiling is allowed.
        assertEq(uint8(_propose(20 * USDC)), uint8(Verdict.ALLOW));
        (uint256 max, uint256 total) = sessions.valueBudgets(id);
        assertEq(max, 100 * USDC);
        assertEq(total, 100 * USDC);
        assertEq(sessions.remainingValue(worker, sessionKey), 0);
    }

    function test_escalatedProposalsCount() public {
        // The session admits 75 per call, above the policy cap of 50, so the propose
        // escalates; it still counts against the key's total.
        address[] memory targets;
        vm.prank(root);
        sessions.issueScopedTimedBudget(
            worker, sessionKey, uint64(block.timestamp + 30 days), allScopes, 75 * USDC, targets, 0, 0, 0, 0, 100 * USDC
        );
        assertEq(uint8(_propose(75 * USDC)), uint8(Verdict.ESCALATE));
        assertEq(sessions.remainingValue(worker, sessionKey), 25 * USDC);
    }

    function test_zeroValueProposalsAreFree() public {
        _issue(1);
        assertEq(uint8(_propose(0)), uint8(Verdict.ALLOW));
        assertEq(sessions.remainingValue(worker, sessionKey), 1);
    }

    function test_noCeilingIsUnlimited() public {
        _issue(0);
        for (uint256 i = 0; i < 10; i++) {
            _propose(40 * USDC);
        }
        assertEq(sessions.remainingValue(worker, sessionKey), type(uint256).max);
    }

    function test_reissuedKeyStartsFresh() public {
        _issue(40 * USDC);
        _propose(40 * USDC);
        assertEq(sessions.remainingValue(worker, sessionKey), 0);
        _issue(40 * USDC);
        assertEq(sessions.remainingValue(worker, sessionKey), 40 * USDC);
    }

    function test_revokedKeyHasNoRemainingValue() public {
        uint256 id = _issue(40 * USDC);
        vm.prank(root);
        sessions.revoke(id);
        assertEq(sessions.remainingValue(worker, sessionKey), 0);
    }

    function test_budgetEmittedAtIssue() public {
        address[] memory targets;
        vm.expectEmit(true, false, false, true, address(sessions));
        emit SessionRegistry.SessionValueBudgetSet(1, 7);
        vm.prank(root);
        sessions.issueScopedTimedBudget(
            worker, sessionKey, uint64(block.timestamp + 1 days), allScopes, 1, targets, 0, 0, 0, 0, 7
        );
    }

    function test_hugeValueRevertsWithTheBudgetError() public {
        address[] memory targets;
        vm.prank(root);
        sessions.issueScopedTimedBudget(
            worker, sessionKey, uint64(block.timestamp + 1 days), allScopes, type(uint256).max, targets, 0, 0, 0, 0, 5
        );
        vm.prank(sessionKey);
        vm.expectRevert(
            abi.encodeWithSelector(SessionRegistry.SessionTotalValueExceeded.selector, worker, sessionKey, 0, 5)
        );
        router.propose(worker, target, type(uint256).max, "");
    }
}
