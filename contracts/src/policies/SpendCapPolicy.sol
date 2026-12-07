// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IPolicyModule, Verdict} from "../interfaces/IPolicyModule.sol";
import {IValueRecorder} from "../interfaces/IValueRecorder.sol";

/// @title SpendCapPolicy
/// @notice Allows spends at or under a per-agent cap; escalates overages. With an epoch
///         budget set, it also escalates a spend that would take the agent's settled
///         value in the current epoch over its budget.
/// @dev Mutators gated by admin (deployer) until `setGovernor` binds, then by the governor
///      alone: binding the governor drops `admin` to zero, so the deployer keeps no authority.
///
///      Epoch budget. A per-call cap admits any number of calls just under it, so the
///      cap alone does not bound what an agent spends without a human. The epoch budget
///      sums what the router settled for the agent (`recordValue`, wired as the node's
///      or the org's value recorder on `EscalationRouter`) over fixed epochs of
///      `epochSeconds` starting at `epochStart`, the payroll cadence of `EpochStreamer`.
///      Epochs are aligned, not anchored: up to twice the budget can settle across one
///      epoch boundary. Setting a new schedule starts a fresh epoch for every agent.
///      With `epochSeconds == 0` (the default) the budget is off and only the cap applies.
///
///      Who may record is the whole security of the budget, exactly as for
///      `CumulativeValuePolicy`: the recorder is bound once (by the admin or the
///      governor), and until then only the admin records.
contract SpendCapPolicy is IPolicyModule, IValueRecorder {
    uint256 public immutable defaultCap;
    mapping(address => uint256) public agentCap;
    mapping(address => bool) public hasAgentCap;
    address public admin;
    address public governor;
    /// @notice Address named by the governor to take over; it has no power until it accepts.
    address public pendingGovernor;

    /// @notice First second of epoch 0. Meaningful only while `epochSeconds != 0`.
    uint64 public epochStart;
    /// @notice Epoch length in seconds; 0 = no epoch budget.
    uint64 public epochSeconds;
    /// @notice Bumped by every `setEpochSchedule`, so spend recorded under an earlier
    ///         schedule never counts against the new one.
    uint32 public scheduleId;
    /// @notice Budget per epoch for an agent with no override.
    uint256 public defaultEpochBudget;
    mapping(address => uint256) public agentEpochBudget;
    mapping(address => bool) public hasAgentEpochBudget;

    /// @notice The only account that may call `recordValue` once bound (typically EscalationRouter).
    address public recorder;
    bool public recorderLocked;

    struct EpochSpend {
        uint32 scheduleId;
        uint64 epoch;
        uint160 spent;
    }

    mapping(address => EpochSpend) public epochSpends;

    event AgentCapSet(address indexed agent, uint256 cap);
    event GovernorUpdated(address indexed governor);
    event EpochScheduleSet(uint32 indexed scheduleId, uint64 epochStart, uint64 epochSeconds, uint256 defaultBudget);
    event AgentEpochBudgetSet(address indexed agent, uint256 budget);
    event RecorderBound(address indexed recorder);
    event ValueRecorded(address indexed agent, address indexed target, uint256 value, uint64 epoch);
    event PendingGovernorUpdated(address indexed pendingGovernor);

    error NotAuthorized(address caller);
    error ZeroAddress();
    error GovernorAlreadySet();
    error NotRecorder(address caller);
    error RecorderLocked();
    error EpochStartInFuture(uint64 epochStart);
    /// @dev `acceptGovernor` was called by an address that is not the pending governor.
    error NotPendingGovernor(address caller);

    constructor(uint256 defaultCap_) {
        defaultCap = defaultCap_;
        admin = msg.sender;
    }

    modifier onlyAuthority() {
        if (msg.sender != admin && msg.sender != governor) revert NotAuthorized(msg.sender);
        _;
    }

    /// @notice Bind constitutional authority. Callable once by admin, which it then drops. Handing it on
    ///         afterwards is `setPendingGovernor` then `acceptGovernor`.
    function setGovernor(address governor_) external {
        if (msg.sender != admin) revert NotAuthorized(msg.sender);
        if (governor_ == address(0)) revert ZeroAddress();
        if (governor != address(0)) revert GovernorAlreadySet();
        governor = governor_;
        admin = address(0);
        emit GovernorUpdated(governor_);
    }

    /// @notice Name the address that may take over governance. Current governor only;
    ///         naming another address replaces the pending one, and the zero address
    ///         cancels it. The governor keeps every power until the pending address calls
    ///         `acceptGovernor`, so a wrong address is corrected by naming the right one.
    function setPendingGovernor(address pending) external {
        if (governor == address(0) || msg.sender != governor) revert NotAuthorized(msg.sender);
        pendingGovernor = pending;
        emit PendingGovernorUpdated(pending);
    }

    /// @notice Complete the hand-over: only the pending governor may call it.
    function acceptGovernor() external {
        if (pendingGovernor == address(0) || msg.sender != pendingGovernor) {
            revert NotPendingGovernor(msg.sender);
        }
        governor = msg.sender;
        pendingGovernor = address(0);
        emit GovernorUpdated(msg.sender);
    }

    /// @notice Override the spend cap for a specific agent.
    function setAgentCap(address agent, uint256 cap_) external onlyAuthority {
        agentCap[agent] = cap_;
        hasAgentCap[agent] = true;
        emit AgentCapSet(agent, cap_);
    }

    /// @notice Turn on (or reschedule) the epoch budget. `epochSeconds_ == 0` turns it off.
    /// @dev `epochStart_` must not be in the future, so the current epoch is always defined.
    function setEpochSchedule(uint64 epochStart_, uint64 epochSeconds_, uint256 defaultBudget_)
        external
        onlyAuthority
    {
        if (epochStart_ > block.timestamp) revert EpochStartInFuture(epochStart_);
        epochStart = epochStart_;
        epochSeconds = epochSeconds_;
        defaultEpochBudget = defaultBudget_;
        uint32 id = ++scheduleId;
        emit EpochScheduleSet(id, epochStart_, epochSeconds_, defaultBudget_);
    }

    /// @notice Override the epoch budget for a specific agent.
    function setAgentEpochBudget(address agent, uint256 budget) external onlyAuthority {
        agentEpochBudget[agent] = budget;
        hasAgentEpochBudget[agent] = true;
        emit AgentEpochBudgetSet(agent, budget);
    }

    /// @notice Bind who may call `recordValue` (typically EscalationRouter). Once.
    function setRecorder(address recorder_) external onlyAuthority {
        if (recorderLocked) revert RecorderLocked();
        if (recorder_ == address(0)) revert ZeroAddress();
        recorder = recorder_;
        recorderLocked = true;
        emit RecorderBound(recorder_);
    }

    function capOf(address agent) public view returns (uint256) {
        if (hasAgentCap[agent]) return agentCap[agent];
        return defaultCap;
    }

    function epochBudgetOf(address agent) public view returns (uint256) {
        if (hasAgentEpochBudget[agent]) return agentEpochBudget[agent];
        return defaultEpochBudget;
    }

    /// @notice Index of the current epoch (0 while the budget is off).
    function currentEpoch() public view returns (uint64) {
        if (epochSeconds == 0) return 0;
        return uint64((block.timestamp - epochStart) / epochSeconds);
    }

    /// @notice Value the agent has settled in the current epoch.
    function spentThisEpoch(address agent) public view returns (uint256) {
        if (epochSeconds == 0) return 0;
        EpochSpend memory s = epochSpends[agent];
        if (s.scheduleId != scheduleId || s.epoch != currentEpoch()) return 0;
        return s.spent;
    }

    /// @inheritdoc IPolicyModule
    function check(
        address agent,
        address,
        uint256 value,
        bytes calldata
    ) external view returns (Verdict verdict) {
        if (value > capOf(agent)) return Verdict.ESCALATE;
        if (epochSeconds != 0 && value != 0) {
            uint256 spent = spentThisEpoch(agent);
            uint256 budget = epochBudgetOf(agent);
            // `spent + value > budget` without the addition, so a huge value escalates
            // rather than reverting the propose on overflow.
            if (spent > budget || value > budget - spent) return Verdict.ESCALATE;
        }
        return Verdict.ALLOW;
    }

    /// @inheritdoc IValueRecorder
    /// @dev Records settled value, including spends a parent approved over budget, so an
    ///      approved overage still fills the epoch it landed in. A no-op while the budget is off.
    function recordValue(address agent, address target, uint256 value) external {
        address allowed = recorder == address(0) ? admin : recorder;
        if (msg.sender != allowed) revert NotRecorder(msg.sender);
        if (value == 0 || epochSeconds == 0) return;

        uint64 epoch = currentEpoch();
        uint32 id = scheduleId;
        EpochSpend storage s = epochSpends[agent];
        uint256 spent = value;
        if (s.scheduleId == id && s.epoch == epoch) spent = uint256(s.spent) + (value > type(uint160).max ? type(uint160).max : value);
        // Saturate: an epoch this full escalates every spend anyway, and reverting here
        // would undo a settlement a parent already approved.
        s.scheduleId = id;
        s.epoch = epoch;
        s.spent = spent > type(uint160).max ? type(uint160).max : uint160(spent);
        emit ValueRecorded(agent, target, value, epoch);
    }
}
