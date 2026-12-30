// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {DeployOrg} from "../script/DeployOrg.s.sol";
import {DeployMockOrg} from "../script/DeployMockOrg.s.sol";
import {DeployProtocol} from "../script/DeployProtocol.s.sol";
import {DeployConfig} from "../script/DeployConfig.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";
import {MarketplacePayments} from "../src/MarketplacePayments.sol";
import {Verdict} from "../src/interfaces/IPolicyModule.sol";

/// @notice The release scripts refuse unsafe configs and end with a fully wired stack.
contract DeployScriptsTest is Test {
    DeployOrg internal org;
    DeployProtocol internal protocol;
    address internal root;

    function setUp() public {
        org = new DeployOrg();
        protocol = new DeployProtocol();
        // Forge's default broadcast sender: the key `vm.startBroadcast()` signs with in tests.
        root = 0x1804c8AB1F12E6bbf3894d4083f33e07309d1f38;
    }

    function _org(bool mock, address asset) internal view returns (DeployOrg.Config memory) {
        return DeployOrg.Config({
            root: root,
            asset: asset,
            mockAsset: mock,
            defaultCap: 50e6,
            epochDuration: 1 days,
            rootVotePower: 2,
            cumulativeMaxValue: 0,
            cumulativeMaxPerTarget: 0,
            cumulativeWindow: 0
        });
    }

    function _proto(bool mock, address governor, address fees) internal pure returns (DeployProtocol.Config memory) {
        return DeployProtocol.Config({
            governor: governor,
            feeRecipient: fees,
            asset: address(0),
            mockAsset: mock,
            feeBps: 2000
        });
    }

    function test_mockOrgDeploysOnSepoliaWithPostConditions() public {
        vm.chainId(DeployConfig.ETHEREUM_SEPOLIA);
        DeployOrg.Stack memory s = org.execute(_org(true, address(0)));
        assertEq(s.whitelist.admin(), address(0));
        assertEq(s.spendCap.admin(), address(0));
        assertEq(s.registry.governor(), address(s.gov));
        assertEq(address(s.treasury.token()), s.asset);
    }

    function test_refusesMockOnBase() public {
        vm.chainId(DeployConfig.BASE);
        vm.expectRevert(abi.encodeWithSelector(DeployConfig.MockAssetOnRealChain.selector, DeployConfig.BASE));
        org.execute(_org(true, address(0)));
    }

    function test_demoScriptRefusesMockOnBase() public {
        DeployMockOrg demo = new DeployMockOrg();
        vm.chainId(DeployConfig.BASE);
        vm.expectRevert(abi.encodeWithSelector(DeployConfig.MockAssetOnRealChain.selector, DeployConfig.BASE));
        demo.run();
    }

    function test_refusesMockOnUnlistedChain() public {
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(DeployConfig.MockAssetOnRealChain.selector, 1));
        org.execute(_org(true, address(0)));
    }

    function test_baseRejectsNonCanonicalAsset() public {
        vm.chainId(DeployConfig.BASE);
        MockUSDC fake = new MockUSDC();
        vm.expectRevert(
            abi.encodeWithSelector(
                DeployConfig.WrongCanonicalAsset.selector, DeployConfig.BASE, address(fake), DeployConfig.BASE_USDC
            )
        );
        org.execute(_org(false, address(fake)));
    }

    function test_baseAcceptsCanonicalUsdc() public {
        vm.chainId(DeployConfig.BASE);
        vm.etch(DeployConfig.BASE_USDC, address(new MockUSDC()).code);
        DeployOrg.Stack memory s = org.execute(_org(false, DeployConfig.BASE_USDC));
        assertEq(address(s.treasury.token()), DeployConfig.BASE_USDC);
    }

    function test_noRootFallbackOffAnvil() public {
        vm.chainId(DeployConfig.BASE_SEPOLIA);
        DeployOrg.Config memory c = _org(true, address(0));
        c.root = address(0);
        vm.expectRevert(DeployOrg.RootRequired.selector);
        org.execute(c);
    }

    function test_protocolRequiresExplicitRoles() public {
        vm.chainId(DeployConfig.BASE_SEPOLIA);
        vm.expectRevert(DeployProtocol.GovernorRequired.selector);
        protocol.execute(_proto(true, address(0), makeAddr("fees")));
        vm.expectRevert(DeployProtocol.FeeRecipientRequired.selector);
        protocol.execute(_proto(true, makeAddr("safe"), address(0)));
    }

    function test_protocolGovernorIsNeverTheDeployer() public {
        vm.chainId(DeployConfig.BASE_SEPOLIA);
        address safe = makeAddr("safe");
        MarketplacePayments m = protocol.execute(_proto(true, safe, makeAddr("fees")));
        assertEq(m.governor(), safe);
    }

    function test_protocolRefusesMockOnBase() public {
        vm.chainId(DeployConfig.BASE);
        vm.expectRevert(abi.encodeWithSelector(DeployConfig.MockAssetOnRealChain.selector, DeployConfig.BASE));
        protocol.execute(_proto(true, makeAddr("safe"), makeAddr("fees")));
    }

    function test_defaultStackCarriesCumulativeBudget() public {
        vm.chainId(DeployConfig.ETHEREUM_SEPOLIA);
        DeployOrg.Stack memory s = org.execute(_org(true, address(0)));
        assertEq(s.cumulativeValue.maxValue(), 20 * 50e6);
        assertEq(s.cumulativeValue.maxValuePerTarget(), 0);
        assertEq(s.cumulativeValue.windowSeconds(), 30 days);
        assertEq(address(s.policyStack.modules(4)), address(s.cumulativeValue));
        assertEq(address(s.router.valueRecorder()), address(s.cumulativeValue));
        assertEq(s.cumulativeValue.recorder(), address(s.router));
    }

    /// The root has no parent to escalate a budget to, so it gets its own 4-module stack.
    function test_rootStackHoldsFourModulesWithoutTheBudget() public {
        vm.chainId(DeployConfig.ETHEREUM_SEPOLIA);
        DeployOrg.Stack memory s = org.execute(_org(true, address(0)));
        assertEq(address(s.router.policyOf(root)), address(s.rootStack));
        assertEq(s.rootStack.moduleCount(), 4);
        assertEq(address(s.rootStack.modules(0)), address(s.timeWindow));
        assertEq(address(s.rootStack.modules(1)), address(s.whitelist));
        assertEq(address(s.rootStack.modules(2)), address(s.spendCap));
        assertEq(address(s.rootStack.modules(3)), address(s.rateLimit));
        for (uint256 i = 0; i < 4; i++) {
            assertTrue(address(s.rootStack.modules(i)) != address(s.cumulativeValue));
        }
    }

    /// Only the root is exempt: any other node still resolves to the default stack, budget included.
    function test_workerStillResolvesToDefaultStackWithBudget() public {
        vm.chainId(DeployConfig.ETHEREUM_SEPOLIA);
        DeployOrg.Stack memory s = org.execute(_org(true, address(0)));
        address worker = makeAddr("worker");
        assertEq(address(s.router.policyOf(worker)), address(0));
        assertEq(address(s.router.policy()), address(s.policyStack));
        assertEq(s.policyStack.moduleCount(), 5);
        assertEq(address(s.policyStack.modules(4)), address(s.cumulativeValue));
    }

    /// The split the per-call cap cannot see: calls just under the cap, settled until
    /// the window budget is spent, after which the next one escalates.
    function test_defaultStackEscalatesASplitSpend() public {
        vm.chainId(DeployConfig.ETHEREUM_SEPOLIA);
        DeployOrg.Stack memory s = org.execute(_org(true, address(0)));
        address agent = makeAddr("agent");
        address payee = makeAddr("payee");
        uint256 call = 50e6 - 1;
        assertEq(uint8(s.cumulativeValue.check(agent, payee, call, "")), uint8(Verdict.ALLOW));
        vm.startPrank(address(s.router));
        for (uint256 i; i < 20; ++i) {
            s.cumulativeValue.recordValue(agent, payee, call);
        }
        vm.stopPrank();
        assertEq(uint8(s.cumulativeValue.check(agent, payee, call, "")), uint8(Verdict.ESCALATE));
    }

    function test_cumulativeBudgetIsConfigurable() public {
        vm.chainId(DeployConfig.ETHEREUM_SEPOLIA);
        DeployOrg.Config memory c = _org(true, address(0));
        c.cumulativeMaxValue = 300e6;
        c.cumulativeMaxPerTarget = 30e6;
        c.cumulativeWindow = 7 days;
        DeployOrg.Stack memory s = org.execute(c);
        assertEq(s.cumulativeValue.maxValue(), 300e6);
        assertEq(s.cumulativeValue.maxValuePerTarget(), 30e6);
        assertEq(s.cumulativeValue.windowSeconds(), 7 days);
    }

    function test_refusesCumulativeBudgetBelowCap() public {
        vm.chainId(DeployConfig.ETHEREUM_SEPOLIA);
        DeployOrg.Config memory c = _org(true, address(0));
        c.cumulativeMaxValue = 49e6;
        vm.expectRevert(abi.encodeWithSelector(DeployOrg.CumulativeBudgetBelowCap.selector, 49e6, 50e6));
        org.execute(c);
    }
}
