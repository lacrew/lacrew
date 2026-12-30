// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {OrgRegistry} from "../src/OrgRegistry.sol";
import {Treasury} from "../src/Treasury.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";
import {MockWETH} from "../src/mocks/MockWETH.sol";
import {SpendCapPolicy} from "../src/policies/SpendCapPolicy.sol";
import {WhitelistPolicy} from "../src/policies/WhitelistPolicy.sol";
import {RateLimitPolicy} from "../src/policies/RateLimitPolicy.sol";
import {TimeWindowPolicy} from "../src/policies/TimeWindowPolicy.sol";
import {CumulativeValuePolicy} from "../src/policies/CumulativeValuePolicy.sol";
import {PolicyStack} from "../src/policies/PolicyStack.sol";
import {EscalationRouter} from "../src/EscalationRouter.sol";
import {GovernanceModule} from "../src/GovernanceModule.sol";
import {EpochStreamer} from "../src/EpochStreamer.sol";
import {SessionRegistry} from "../src/SessionRegistry.sol";
import {MarketplacePayments} from "../src/MarketplacePayments.sol";
import {IOrgRegistry} from "../src/interfaces/IOrgRegistry.sol";
import {IPolicyModule} from "../src/interfaces/IPolicyModule.sol";
import {DeployConfig} from "./DeployConfig.sol";

/// @notice Deploys a reference org stack for Anvil / Base Sepolia scaffolding.
/// @dev Deployer key must equal HUMAN_ROOT (default) so bootstrap addNode succeeds.
///      Deploys mock tokens, so it runs only on the chains `DeployConfig` lists for mocks.
///      On Anvil (31337), manager is Anvil account #1 so MANAGER_PRIVATE_KEY can sign resolve.
contract DeployMockOrg is Script {
    uint256 internal constant USDC = 1e6;
    uint256 internal constant WETH = 1e18;
    /// @dev Dev/demo chains only: 1s cadence so local loops can run epochs back to back.
    ///      Production deploys must pass a real period (e.g. 1 days).
    uint64 internal constant MOCK_EPOCH_DURATION = 1;
    /// @dev 20% platform take rate on marketplace sales.
    uint16 internal constant PLATFORM_FEE_BPS = 2000;
    /// @dev Anvil default account #1 — known key in lacrew/.env.example (demo only).
    address internal constant ANVIL_MANAGER = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8;
    /// @dev Worker per-call cap; the cumulative budget defaults to a multiple of it.
    uint256 internal constant WORKER_CAP = 50 * USDC;
    /// @dev Default settled-value budget per agent per window, in per-call caps.
    uint256 internal constant CUMULATIVE_CAP_MULTIPLE = 20;
    uint256 internal constant CUMULATIVE_WINDOW = 30 days;

    struct Deployed {
        MockUSDC usdc;
        OrgRegistry registry;
        Treasury treasury;
        EscalationRouter router;
        GovernanceModule gov;
        SpendCapPolicy spendCap;
        PolicyStack workerStack;
        PolicyStack managerStack;
        WhitelistPolicy whitelist;
        TimeWindowPolicy timeWindow;
        CumulativeValuePolicy cumulativeValue;
        PolicyStack rootStack;
        EpochStreamer epochStreamer;
        SessionRegistry sessionRegistry;
        MarketplacePayments marketplace;
        address humanRoot;
        address manager;
        address worker;
        address x402Target;
    }

    /// Flat, serializable view of one extra asset stack for the deployment JSON.
    struct AssetStackOut {
        string symbol;
        address token;
        uint8 decimals;
        address treasury;
        address escalationRouter;
        address epochStreamer;
        address spendCapPolicy;
        address whitelistPolicy;
        address policyStack;
    }

    function run() external {
        DeployConfig.requireMockAllowed(block.chainid);
        address humanRoot = vm.envOr("HUMAN_ROOT", msg.sender);
        uint256 fundAmount = vm.envOr("TREASURY_FUND_USDC", uint256(100_000 * USDC));
        address worker = address(uint160(uint256(keccak256("lacrew.worker"))));
        address x402Target = address(uint160(uint256(keccak256("lacrew.x402"))));
        address manager = vm.envOr(
            "MANAGER_ADDRESS",
            block.chainid == 31337 ? ANVIL_MANAGER : address(uint160(uint256(keccak256("lacrew.manager"))))
        );

        // A second asset stack (18-decimal MockWETH) over the same OrgRegistry,
        // for exercising multi-asset orgs (SPEC §4.1). Off by default so the
        // canonical single-asset deploy is unchanged.
        bool wantSecondAsset = vm.envOr("DEPLOY_SECOND_ASSET", false);

        vm.startBroadcast();
        Deployed memory d = _deploy(humanRoot, manager, worker, x402Target, fundAmount);
        AssetStackOut memory weth;
        if (wantSecondAsset) {
            weth = _deploySecondAsset(d, humanRoot);
        }
        vm.stopBroadcast();

        _writeDeployments(d, wantSecondAsset, weth);
    }

    function _deploy(address humanRoot, address manager, address worker, address x402Target, uint256 fundAmount)
        private
        returns (Deployed memory d)
    {
        d.humanRoot = humanRoot;
        d.manager = manager;
        d.worker = worker;
        d.x402Target = x402Target;

        d.usdc = new MockUSDC();
        d.registry = new OrgRegistry(humanRoot);
        // Root seeds with weight 2 vs agent weight 1: the human outweighs any single
        // agent seat and a solo founder clears the low-tier quorum of 2 alone.
        d.gov = new GovernanceModule(humanRoot, vm.envOr("ROOT_VOTE_POWER", uint256(2)));

        d.whitelist = new WhitelistPolicy();
        d.whitelist.setAllowed(x402Target, true);

        d.spendCap = new SpendCapPolicy(WORKER_CAP);
        d.spendCap.setAgentCap(manager, 200 * USDC);
        d.spendCap.setAgentCap(humanRoot, type(uint256).max);

        RateLimitPolicy rateLimit = new RateLimitPolicy(10, 1 hours);
        // Default window is the full UTC day (always ALLOW) so demos work at any hour;
        // set TIME_WINDOW_START / TIME_WINDOW_END (seconds since midnight UTC) to constrain.
        d.timeWindow = new TimeWindowPolicy(
            vm.envOr("TIME_WINDOW_START", uint256(0)), vm.envOr("TIME_WINDOW_END", uint256(1 days))
        );
        // A per-call cap admits any number of calls just under it; the window budget on
        // settled value is what stops a large spend split into small ones. Per-payee is
        // off unless CUMULATIVE_MAX_PER_TARGET is set: set it to the approved recurring
        // amount so a payee billing more than that escalates.
        d.cumulativeValue = new CumulativeValuePolicy(
            vm.envOr("CUMULATIVE_MAX_VALUE", WORKER_CAP * CUMULATIVE_CAP_MULTIPLE),
            vm.envOr("CUMULATIVE_MAX_PER_TARGET", uint256(0)),
            vm.envOr("CUMULATIVE_WINDOW", CUMULATIVE_WINDOW)
        );
        d.workerStack = _workerStack(d.whitelist, d.spendCap, rateLimit, d.timeWindow, d.cumulativeValue);
        d.managerStack = _managerStack(d.whitelist, d.spendCap);
        // The root spends under the worker defaults minus the window budget: it has no
        // parent, so a budget it crossed could only revert (NoApprover), never escalate.
        d.rootStack = _rootStack(d.whitelist, d.spendCap, rateLimit, d.timeWindow);

        d.router = new EscalationRouter(address(d.registry), address(d.workerStack));
        d.treasury = new Treasury(address(d.registry), address(d.usdc), address(d.router));

        d.router.setTreasury(address(d.treasury));
        d.router.setRateRecorder(address(rateLimit));
        rateLimit.setRecorder(address(d.router));
        d.router.setValueRecorder(address(d.cumulativeValue));
        d.cumulativeValue.setRecorder(address(d.router));

        require(msg.sender == humanRoot, "deployer must be HUMAN_ROOT");
        d.registry.addNode(manager, IOrgRegistry.NodeKind.ManagerAgent, humanRoot);
        d.registry.addNode(worker, IOrgRegistry.NodeKind.WorkerAgent, manager);
        d.router.setNodePolicy(worker, address(d.workerStack));
        d.router.setNodePolicy(manager, address(d.managerStack));
        d.router.setNodePolicy(humanRoot, address(d.rootStack));

        d.usdc.mint(msg.sender, fundAmount);
        d.usdc.approve(address(d.treasury), fundAmount);
        d.treasury.deposit(fundAmount);
        d.treasury.streamAllowance(worker, 200 * USDC, 1);

        d.epochStreamer = new EpochStreamer(address(d.treasury), humanRoot, uint64(block.timestamp), MOCK_EPOCH_DURATION);
        d.epochStreamer.setGrant(worker, 200 * USDC);
        d.treasury.setStreamer(address(d.epochStreamer));

        d.sessionRegistry = new SessionRegistry(humanRoot, address(d.registry));
        d.router.setSessionRegistry(address(d.sessionRegistry));
        // Let the router record proposals against a key's rate limit.
        d.sessionRegistry.setEscalationRouter(address(d.router));

        // Marketplace settlement is intentionally not wired into Treasury or the router:
        // a purchase is buyer-to-seller, not an org spend, so it must not be able to
        // reach org allowances. Fees accrue to the deployer's platform address.
        d.marketplace = new MarketplacePayments(
            address(d.usdc), vm.envOr("PLATFORM_FEE_RECIPIENT", humanRoot), humanRoot, PLATFORM_FEE_BPS
        );
        // An org buys a listing as a normal policy-checked spend: the router approves the
        // marketplace for the value and calls purchaseFor, which pulls the price, so it must
        // be both a whitelisted target and the authorised settler.
        d.marketplace.setSettlementRouter(address(d.router));
        d.whitelist.setAllowed(address(d.marketplace), true);

        // Root (weight 2, seeded in the constructor) decides high-tier final say and
        // clears the low-tier quorum of 2 alone; the manager is a review-only agent
        // seat whose vote can carry a low-tier proposal alongside future human seats.
        d.gov.setVotingPower(manager, 1, GovernanceModule.SeatRole.Agent);
        d.gov.setQuorumYes(2);
        d.gov.setQuorumHumanYes(1);

        // The marketplace was constructed with the root as governor, so governance reaches
        // it in two steps: the root names the module, then the module accepts through a
        // High-tier proposal. The root is still the whole human electorate here, so the
        // unanimity fast path executes it at once; this runs before `_seatSecondHuman`.
        d.marketplace.setPendingGovernor(address(d.gov));
        uint256 acceptId = d.gov.propose(
            GovernanceModule.Tier.High,
            address(d.marketplace),
            abi.encodeCall(MarketplacePayments.acceptGovernor, ())
        );
        d.gov.vote(acceptId, true);
        d.gov.execute(acceptId);

        _seatSecondHuman(d, humanRoot);

        d.registry.setGovernor(address(d.gov));
        d.sessionRegistry.setGovernor(address(d.gov));
        d.treasury.setGovernor(address(d.gov));
        d.router.setGovernor(address(d.gov));
        d.epochStreamer.setGovernor(address(d.gov));
        d.whitelist.setGovernor(address(d.gov));
        d.spendCap.setGovernor(address(d.gov));
    }

    /// @notice Seat an optional second human (`SECOND_HUMAN`) as a peer of the root.
    /// @dev Off by default so the canonical deploy is unchanged. Two things happen,
    ///      and they are deliberately different mechanisms: the *seat* (vote + veto)
    ///      is admitted by passing a High-tier proposal, because `GovernanceModule`
    ///      refuses to let any key hand out human seats — the root here clears it alone
    ///      only because it is still the whole human electorate, which is exactly the
    ///      unanimity fast path. The *node* is a `HumanRoot` child of the root node,
    ///      which is how one org tree carries more than one human (see OrgRegistry).
    ///      Must run before `setGovernor`, while the deployer can still write the tree.
    function _seatSecondHuman(Deployed memory d, address humanRoot) private {
        address secondHuman = vm.envOr("SECOND_HUMAN", address(0));
        if (secondHuman == address(0) || secondHuman == humanRoot) return;

        uint256 power = vm.envOr("SECOND_HUMAN_POWER", uint256(2));
        uint256 proposalId = d.gov.propose(
            GovernanceModule.Tier.High,
            address(d.gov),
            abi.encodeCall(GovernanceModule.admitHuman, (secondHuman, power))
        );
        d.gov.vote(proposalId, true);
        d.gov.execute(proposalId);

        d.registry.addNode(secondHuman, IOrgRegistry.NodeKind.HumanRoot, humanRoot);
        console2.log("secondHuman", secondHuman);
    }

    function _workerStack(
        WhitelistPolicy whitelist,
        SpendCapPolicy spendCap,
        RateLimitPolicy rateLimit,
        TimeWindowPolicy timeWindow,
        CumulativeValuePolicy cumulativeValue
    ) private returns (PolicyStack) {
        IPolicyModule[] memory modules = new IPolicyModule[](5);
        modules[0] = timeWindow;
        modules[1] = whitelist;
        modules[2] = spendCap;
        modules[3] = rateLimit;
        modules[4] = cumulativeValue;
        return new PolicyStack(modules);
    }

    function _rootStack(
        WhitelistPolicy whitelist,
        SpendCapPolicy spendCap,
        RateLimitPolicy rateLimit,
        TimeWindowPolicy timeWindow
    ) private returns (PolicyStack) {
        IPolicyModule[] memory modules = new IPolicyModule[](4);
        modules[0] = timeWindow;
        modules[1] = whitelist;
        modules[2] = spendCap;
        modules[3] = rateLimit;
        return new PolicyStack(modules);
    }

    function _managerStack(WhitelistPolicy whitelist, SpendCapPolicy spendCap) private returns (PolicyStack) {
        IPolicyModule[] memory modules = new IPolicyModule[](2);
        modules[0] = whitelist;
        modules[1] = spendCap;
        return new PolicyStack(modules);
    }

    /// @notice Deploy a second asset stack (18-decimal MockWETH) over the same
    ///         OrgRegistry, so the org funds two tokens independently (SPEC §4.1).
    /// @dev The tree, session registry and governance are shared; only the
    ///      Treasury + EscalationRouter + EpochStreamer + policy stack are new.
    function _deploySecondAsset(Deployed memory d, address humanRoot) private returns (AssetStackOut memory a) {
        uint256 fundAmount = vm.envOr("TREASURY_FUND_WETH", uint256(100 * WETH));

        MockWETH weth = new MockWETH();

        WhitelistPolicy whitelist = new WhitelistPolicy();
        whitelist.setAllowed(d.x402Target, true);

        // Caps are asset-denominated: a USDC cap (50e6) would be dust in 18
        // decimals, so this stack is capped in WETH units of its own.
        SpendCapPolicy spendCap = new SpendCapPolicy(2 * WETH);
        spendCap.setAgentCap(d.manager, 20 * WETH);
        spendCap.setAgentCap(humanRoot, type(uint256).max);

        IPolicyModule[] memory modules = new IPolicyModule[](2);
        modules[0] = whitelist;
        modules[1] = spendCap;
        PolicyStack stack = new PolicyStack(modules);

        EscalationRouter router = new EscalationRouter(address(d.registry), address(stack));
        Treasury treasury = new Treasury(address(d.registry), address(weth), address(router));
        router.setTreasury(address(treasury));
        router.setNodePolicy(d.worker, address(stack));
        router.setNodePolicy(d.manager, address(stack));
        // Reuse the shared SessionRegistry so session-gated proposes work per asset.
        router.setSessionRegistry(address(d.sessionRegistry));

        weth.mint(msg.sender, fundAmount);
        weth.approve(address(treasury), fundAmount);
        treasury.deposit(fundAmount);

        EpochStreamer streamer = new EpochStreamer(address(treasury), humanRoot, uint64(block.timestamp), MOCK_EPOCH_DURATION);
        streamer.setGrant(d.worker, 1 * WETH);
        treasury.setStreamer(address(streamer));

        // Governance owns the WETH stack too; the grant is seeded first, since
        // setGrant is governor-gated once the governor is set.
        treasury.setGovernor(address(d.gov));
        router.setGovernor(address(d.gov));
        streamer.setGovernor(address(d.gov));
        whitelist.setGovernor(address(d.gov));
        spendCap.setGovernor(address(d.gov));

        a = AssetStackOut({
            symbol: "WETH",
            token: address(weth),
            decimals: 18,
            treasury: address(treasury),
            escalationRouter: address(router),
            epochStreamer: address(streamer),
            spendCapPolicy: address(spendCap),
            whitelistPolicy: address(whitelist),
            policyStack: address(stack)
        });

        console2.log("WETH treasury", address(treasury));
        console2.log("WETH epochStreamer", address(streamer));
    }

    function _writeDeployments(Deployed memory d, bool hasSecondAsset, AssetStackOut memory weth) private {
        string memory obj = "deploy";
        vm.serializeUint(obj, "chainId", block.chainid);
        vm.serializeAddress(obj, "mockUSDC", address(d.usdc));
        vm.serializeAddress(obj, "orgRegistry", address(d.registry));
        vm.serializeAddress(obj, "treasury", address(d.treasury));
        vm.serializeAddress(obj, "escalationRouter", address(d.router));
        vm.serializeAddress(obj, "governanceModule", address(d.gov));
        vm.serializeAddress(obj, "spendCapPolicy", address(d.spendCap));
        vm.serializeAddress(obj, "policyStack", address(d.workerStack));
        vm.serializeAddress(obj, "managerPolicyStack", address(d.managerStack));
        vm.serializeAddress(obj, "whitelistPolicy", address(d.whitelist));
        vm.serializeAddress(obj, "timeWindowPolicy", address(d.timeWindow));
        vm.serializeAddress(obj, "cumulativeValuePolicy", address(d.cumulativeValue));
        vm.serializeAddress(obj, "epochStreamer", address(d.epochStreamer));
        vm.serializeAddress(obj, "sessionRegistry", address(d.sessionRegistry));
        vm.serializeAddress(obj, "marketplacePayments", address(d.marketplace));
        vm.serializeAddress(obj, "humanRoot", d.humanRoot);
        vm.serializeAddress(obj, "manager", d.manager);
        vm.serializeAddress(obj, "worker", d.worker);
        string memory json = vm.serializeAddress(obj, "x402Target", d.x402Target);

        vm.createDir("deployments", true);
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        vm.writeJson(json, path);

        // Set the `assets` key to a raw JSON array of the extra asset stacks.
        // Written after the main object so the array nests as JSON, not a string.
        if (hasSecondAsset) {
            string memory a = "asset_weth";
            vm.serializeString(a, "symbol", weth.symbol);
            vm.serializeAddress(a, "token", weth.token);
            vm.serializeUint(a, "decimals", uint256(weth.decimals));
            vm.serializeAddress(a, "treasury", weth.treasury);
            vm.serializeAddress(a, "escalationRouter", weth.escalationRouter);
            vm.serializeAddress(a, "epochStreamer", weth.epochStreamer);
            vm.serializeAddress(a, "spendCapPolicy", weth.spendCapPolicy);
            vm.serializeAddress(a, "whitelistPolicy", weth.whitelistPolicy);
            string memory assetJson = vm.serializeAddress(a, "policyStack", weth.policyStack);
            vm.writeJson(string.concat("[", assetJson, "]"), path, ".assets");
        }

        console2.log("EscalationRouter", address(d.router));
        console2.log("SessionRegistry", address(d.sessionRegistry));
        console2.log("MarketplacePayments", address(d.marketplace));
        console2.log("workerStack", address(d.workerStack));
        console2.log("managerStack", address(d.managerStack));
        console2.log("worker", d.worker);
        console2.log("manager", d.manager);
        console2.log("chainid", block.chainid);
    }
}
