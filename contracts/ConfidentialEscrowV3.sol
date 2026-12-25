// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// Minimal ERC-7984 subset (EIP-7984 / OpenZeppelin IERC7984 signatures).
interface IERC7984 {
    function confidentialBalanceOf(address account) external view returns (euint64);
    function isOperator(address holder, address spender) external view returns (bool);
    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred);
    function confidentialTransferFrom(address from, address to, euint64 amount)
        external returns (euint64 transferred);
}

/// @title ConfidentialEscrowV3 (PaidOnProof)
/// @notice Milestone escrow settling in a real ERC-7984 confidential token
///         (Zama's official cUSDCMock on BSC testnet) instead of the v1/v2
///         internal test-credit ledger. Deposit transfers customer->merchant
///         at funding; balance transfers customer->escrow and is held as an
///         encrypted token balance until proof-of-completion release
///         (escrow->merchant) or deadline refund (escrow->customer).
///         Amounts never appear in plaintext; parties/hashes/deadlines/state
///         and reputation counters are public.
/// @dev HONEST LIMITS: testnet, unaudited. cUSDCMock is Zama's mock
///      confidential USDC (underlying USDCMock has a public mint) — real
///      ERC-7984 mechanics, no real value. Customer must setOperator(escrow)
///      on the token before fund(). ERC-7984 transfers are branchless:
///      insufficient balance/allowance transfers 0 instead of reverting, so
///      job state alone does not prove amounts moved — parties verify by
///      decrypting their own balances/handles. Dispute resolution: roadmap.
contract ConfidentialEscrowV3 is ZamaBscConfig {
    enum State { Created, Funded, ProofAnchored, Released, Refunded, Disputed }

    struct Job {
        address customer;
        address merchant;
        euint64 deposit;   // actual transferred handle returned by token
        euint64 locked;    // actual transferred handle held by escrow
        bytes32 invoiceHash;
        bytes32 proofHash;
        uint64 deadline;
        uint64 disputeWindow;
        uint64 proofAt;
        State state;
    }
    Job[] private _jobs;

    struct Reputation {
        uint32 jobsCompleted;
        uint32 jobsDisputed;
        uint32 jobsRefunded;
        uint32 jobsPaid;
        uint32 disputesRaised;
        int64 score;
    }
    mapping(address => Reputation) private _reputation;

    IERC7984 public immutable token;

    event JobCreated(uint256 indexed id, address customer, address merchant, bytes32 invoiceHash);
    event Funded(uint256 indexed id);
    event ProofAnchored(uint256 indexed id, bytes32 proofHash);
    event Released(uint256 indexed id);
    event Refunded(uint256 indexed id);
    event Disputed(uint256 indexed id);
    event ReputationUpdated(address indexed account, int64 score,
                            uint32 jobsCompleted, uint32 jobsPaid);

    constructor(address token_) {
        require(token_ != address(0), "bad token");
        token = IERC7984(token_);
    }

    function createJob(address merchant, bytes32 invoiceHash,
                       uint64 deadline, uint64 disputeWindow)
        external returns (uint256 id)
    {
        require(merchant != address(0) && merchant != msg.sender, "bad merchant");
        require(deadline > block.timestamp, "deadline past");
        id = _jobs.length;
        _jobs.push();
        Job storage j = _jobs[id];
        j.customer = msg.sender;
        j.merchant = merchant;
        j.invoiceHash = invoiceHash;
        j.deadline = deadline;
        j.disputeWindow = disputeWindow;
        j.state = State.Created;
        emit JobCreated(id, msg.sender, merchant, invoiceHash);
    }

    /// Customer must first call token.setOperator(address(this), until).
    /// Deposit goes straight to merchant; balance is pulled into escrow.
    /// Stored handles are the token's actual `transferred` returns, so a
    /// zero-balance customer records encrypted zeros, never phantom amounts.
    function fund(uint256 id,
                  externalEuint64 encDeposit, externalEuint64 encBalance,
                  bytes calldata inputProof) external
    {
        Job storage j = _jobs[id];
        require(msg.sender == j.customer && j.state == State.Created, "not fundable");
        require(token.isOperator(j.customer, address(this)), "escrow not operator");

        euint64 deposit = FHE.fromExternal(encDeposit, inputProof);
        euint64 balance = FHE.fromExternal(encBalance, inputProof);
        FHE.allow(deposit, address(token));
        FHE.allow(balance, address(token));

        j.deposit = token.confidentialTransferFrom(j.customer, j.merchant, deposit);
        j.locked = token.confidentialTransferFrom(j.customer, address(this), balance);

        _grant(j.deposit, j.customer); FHE.allow(j.deposit, j.merchant);
        _grant(j.locked, j.customer);  FHE.allow(j.locked, j.merchant);

        j.state = State.Funded;
        emit Funded(id);
    }

    function anchorProof(uint256 id, bytes32 proofHash) external {
        Job storage j = _jobs[id];
        require(msg.sender == j.merchant && j.state == State.Funded, "not anchorable");
        require(block.timestamp <= j.deadline, "too late");
        require(proofHash != bytes32(0), "empty proof");
        j.proofHash = proofHash;
        j.proofAt = uint64(block.timestamp);
        j.state = State.ProofAnchored;
        emit ProofAnchored(id, proofHash);
    }

    function release(uint256 id) external {
        Job storage j = _jobs[id];
        require(j.state == State.ProofAnchored, "no proof");
        require(msg.sender == j.customer ||
                block.timestamp >= j.proofAt + j.disputeWindow, "window open");
        j.state = State.Released;
        FHE.allow(j.locked, address(token));
        euint64 paid = token.confidentialTransfer(j.merchant, j.locked);
        _grant(paid, j.customer); FHE.allow(paid, j.merchant);
        j.locked = FHE.asEuint64(0);
        _grant(j.locked, j.customer); FHE.allow(j.locked, j.merchant);
        Reputation storage rm = _reputation[j.merchant];
        rm.jobsCompleted += 1; rm.score += 12;
        emit ReputationUpdated(j.merchant, rm.score, rm.jobsCompleted, rm.jobsPaid);
        Reputation storage rc = _reputation[j.customer];
        rc.jobsPaid += 1; rc.score += 5;
        emit ReputationUpdated(j.customer, rc.score, rc.jobsCompleted, rc.jobsPaid);
        emit Released(id);
    }

    function dispute(uint256 id) external {
        Job storage j = _jobs[id];
        require(msg.sender == j.customer && j.state == State.ProofAnchored,
                "not disputable");
        require(block.timestamp < j.proofAt + j.disputeWindow, "window closed");
        j.state = State.Disputed;
        Reputation storage rm = _reputation[j.merchant];
        rm.jobsDisputed += 1; rm.score -= 15;
        emit ReputationUpdated(j.merchant, rm.score, rm.jobsCompleted, rm.jobsPaid);
        _reputation[j.customer].disputesRaised += 1;
        emit Disputed(id);
    }

    function refund(uint256 id) external {
        Job storage j = _jobs[id];
        require(msg.sender == j.customer && j.state == State.Funded, "not refundable");
        require(block.timestamp > j.deadline, "deadline not passed");
        j.state = State.Refunded;
        FHE.allow(j.locked, address(token));
        euint64 back = token.confidentialTransfer(j.customer, j.locked);
        _grant(back, j.customer); FHE.allow(back, j.merchant);
        j.locked = FHE.asEuint64(0);
        _grant(j.locked, j.customer); FHE.allow(j.locked, j.merchant);
        Reputation storage rm = _reputation[j.merchant];
        rm.jobsRefunded += 1; rm.score -= 10;
        emit ReputationUpdated(j.merchant, rm.score, rm.jobsCompleted, rm.jobsPaid);
        emit Refunded(id);
    }

    function jobCount() external view returns (uint256) { return _jobs.length; }

    function getJob(uint256 id) external view returns (
        address customer, address merchant,
        euint64 deposit, euint64 locked,
        bytes32 invoiceHash, bytes32 proofHash,
        uint64 deadline, uint64 disputeWindow, uint64 proofAt, State state)
    {
        Job storage j = _jobs[id];
        return (j.customer, j.merchant, j.deposit, j.locked,
                j.invoiceHash, j.proofHash,
                j.deadline, j.disputeWindow, j.proofAt, j.state);
    }

    function getReputation(address account) external view returns (
        uint32 jobsCompleted, uint32 jobsDisputed, uint32 jobsRefunded,
        uint32 jobsPaid, uint32 disputesRaised, int64 score)
    {
        Reputation storage r = _reputation[account];
        return (r.jobsCompleted, r.jobsDisputed, r.jobsRefunded,
                r.jobsPaid, r.disputesRaised, r.score);
    }

    function _grant(euint64 value, address account) internal {
        FHE.allowThis(value);
        FHE.allow(value, account);
    }
}
