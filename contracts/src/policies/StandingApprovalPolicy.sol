// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IPolicyModule, Verdict} from "../interfaces/IPolicyModule.sol";
import {IValueRecorder} from "../interfaces/IValueRecorder.sol";

/// @title StandingApprovalPolicy
/// @notice Turns an approved recurring payment into a standing approval. A payment to a
///         payee the agent already settled with runs without escalation while it matches
///         the approval: not above the last approved amount and not earlier than the
///         approved cadence. A higher amount, a new cadence or a new payee escalates, at
///         any size.
/// @dev The reference for "higher" is the last approved amount for that (agent, payee),
///      not a global cap, so a payment cannot creep up by small steps: each step above the
///      reference needs a parent's approval, and the approved amount becomes the new
///      reference. Use this module in place of `SpendCapPolicy` on a node whose recurring
///      payees should run autonomously: in a `PolicyStack` any ESCALATE is sticky, so a
///      per-call cap beside it would still escalate a matching payment above that cap.
///
///      Settlements are recorded by the bound recorder (EscalationRouter), exactly as for
///      `CumulativeValuePolicy`: `check` only ever allows a value at or under the reference
///      and a gap at or over the cadence floor, so a recorded value above the reference or
///      a gap under the floor was approved by a parent, and re-baselines the approval.
///
///      Cadence is learned. The first settlement opens the approval (no cadence yet). The
///      second must come at least `minIntervalSeconds` later and its gap becomes the
///      cadence; from then on a payment arriving earlier than the cadence minus
///      `toleranceBps` escalates, and an approved early payment re-baselines the cadence to
///      its gap. A late payment is not a new cadence and runs.
contract StandingApprovalPolicy is IPolicyModule, IValueRecorder {
    uint256 internal constant BPS = 10_000;

    /// @notice Floor on the gap before the second payment, which sets the cadence.
    uint256 public immutable minIntervalSeconds;
    /// @notice How much earlier than the cadence a payment may arrive and still match.
    uint256 public immutable toleranceBps;

    /// @notice Deployer; the only account that may bind the recorder.
    address public immutable admin;
    address public recorder;
    bool public recorderLocked;

    struct Standing {
        uint128 amount; // last approved amount, the reference
        uint64 lastPaid;
        uint64 interval; // learned cadence in seconds; 0 until the second settlement
    }

    mapping(address => mapping(address => Standing)) public standingOf;

    event RecorderBound(address indexed recorder);
    event StandingOpened(address indexed agent, address indexed payee, uint256 amount);
    event StandingUpdated(address indexed agent, address indexed payee, uint256 amount, uint256 interval);

    error NotRecorder(address caller);
    error NotAuthorized(address caller);
    error RecorderLocked();
    error ZeroAddress();
    error ZeroInterval();
    error ToleranceTooHigh();

    constructor(uint256 minIntervalSeconds_, uint256 toleranceBps_) {
        if (minIntervalSeconds_ == 0) revert ZeroInterval();
        if (toleranceBps_ >= BPS) revert ToleranceTooHigh();
        minIntervalSeconds = minIntervalSeconds_;
        toleranceBps = toleranceBps_;
        admin = msg.sender;
    }

    /// @notice Bind who may call `recordValue` (typically EscalationRouter). Deployer-only, once.
    function setRecorder(address recorder_) external {
        if (msg.sender != admin) revert NotAuthorized(msg.sender);
        if (recorderLocked) revert RecorderLocked();
        if (recorder_ == address(0)) revert ZeroAddress();
        recorder = recorder_;
        recorderLocked = true;
        emit RecorderBound(recorder_);
    }

    /// @notice Earliest timestamp at which the next payment still matches the cadence.
    /// @dev 0 when there is no standing approval for the pair.
    function nextEligibleAt(address agent, address payee) public view returns (uint256) {
        Standing memory s = standingOf[agent][payee];
        if (s.lastPaid == 0) return 0;
        return uint256(s.lastPaid) + _floor(s.interval);
    }

    /// @inheritdoc IPolicyModule
    function check(address agent, address target, uint256 value, bytes calldata)
        external
        view
        returns (Verdict verdict)
    {
        if (value == 0) return Verdict.ALLOW;
        Standing memory s = standingOf[agent][target];
        if (s.lastPaid == 0) return Verdict.ESCALATE; // new payee
        if (value > s.amount) return Verdict.ESCALATE; // higher amount
        if (block.timestamp < uint256(s.lastPaid) + _floor(s.interval)) return Verdict.ESCALATE; // new cadence
        return Verdict.ALLOW;
    }

    /// @inheritdoc IValueRecorder
    function recordValue(address agent, address target, uint256 value) external {
        address allowed = recorder == address(0) ? admin : recorder;
        if (msg.sender != allowed) revert NotRecorder(msg.sender);
        if (value == 0) return;

        Standing storage s = standingOf[agent][target];
        uint128 v = value > type(uint128).max ? type(uint128).max : uint128(value);

        if (s.lastPaid == 0) {
            s.amount = v;
            s.lastPaid = uint64(block.timestamp);
            emit StandingOpened(agent, target, v);
            return;
        }

        uint256 gap = block.timestamp - s.lastPaid;
        // First repeat sets the cadence; a payment under the floor was approved early and
        // re-baselines it. A late payment leaves the cadence alone.
        if (s.interval == 0 || gap < _floor(s.interval)) {
            s.interval = uint64(gap > type(uint64).max ? type(uint64).max : gap);
        }
        if (v > s.amount) s.amount = v;
        s.lastPaid = uint64(block.timestamp);
        emit StandingUpdated(agent, target, s.amount, s.interval);
    }

    /// @dev Minimum gap since the last payment: the cadence less tolerance, or the
    ///      configured floor while no cadence has been learned.
    function _floor(uint64 interval) private view returns (uint256) {
        if (interval == 0) return minIntervalSeconds;
        return (uint256(interval) * (BPS - toleranceBps)) / BPS;
    }
}
