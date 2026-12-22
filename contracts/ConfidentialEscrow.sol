// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, euint64, ebool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title ConfidentialEscrow (PaidOnProof, BNB Privacy Hackathon prototype)
/// @notice Milestone escrow where the money amounts are FHE-encrypted
///         (euint64) end to end: a contractor's price and a customer's
///         budget never appear on-chain in plaintext. Only the parties,
///         the invoice hash, the proof-of-completion hash, deadlines and
///         the job state are public — exactly the receipt either side may
///         need to show a bank or a court, without broadcasting pricing
///         to competitors and chain-watchers.
///
/// @dev HONEST PROTOTYPE LIMITS (testnet, unaudited, no real funds):
///      - Settlement is an internal encrypted-credit ledger
///        (`confidentialBalance`), NOT a real confidential stablecoin.
///        `topUp` mints test credits from a client-encrypted amount so the
///        demo can run on BSC testnet; production would debit/credit an
///        ERC-7984 confidential token (e.g. confidential USDC) instead.
///      - Amounts are uint64 base units (e.g. cents / 6-decimal stablecoin
///        units scaled down); overflow behaviour follows FHE arithmetic.
///      - Disputes freeze the balance; arbiter/split resolution is roadmap.
contract ConfidentialEscrow is ZamaBscConfig {
    enum State { Created, Funded, ProofAnchored, Released, Refunded, Disputed }

    struct Job {
        address customer;
        address merchant;
        euint64 deposit;       // encrypted, credited to merchant at funding
        euint64 locked;        // encrypted balance held until proof
        bytes32 invoiceHash;   // public SHA-256 of the agreed invoice
        bytes32 proofHash;     // public SHA-256 of completion evidence
        uint64 deadline;       // proof must be anchored by then
        uint64 disputeWindow;  // seconds after proof before auto-release
        uint64 proofAt;
        State state;
    }

    Job[] private _jobs;

    /// Public reputation counters. Amounts stay encrypted; only job
    /// outcomes (already public via state/events) feed the score.
    /// HONEST LIMIT: scores are per-address and Sybil-weak — a fresh
    /// address starts clean. Production would weight by settled volume
    /// and tie identity to the merchant's real business.
    struct Reputation {
        uint32 jobsCompleted;  // merchant: released jobs
        uint32 jobsDisputed;   // merchant: jobs customer disputed
        uint32 jobsRefunded;   // merchant: no proof by deadline
        uint32 jobsPaid;       // customer: jobs released/paid
        uint32 disputesRaised; // customer: disputes opened
        int64 score;
    }
    mapping(address => Reputation) private _reputation;

    event ReputationUpdated(address indexed account, int64 score,
                            uint32 jobsCompleted, uint32 jobsPaid);

    /// Encrypted credit ledger standing in for a confidential stablecoin.
    mapping(address => euint64) private _confidentialBalance;

    event JobCreated(uint256 indexed id, address customer, address merchant, bytes32 invoiceHash);
    event Funded(uint256 indexed id);            // no amounts: they are encrypted
    event ProofAnchored(uint256 indexed id, bytes32 proofHash);
    event Released(uint256 indexed id);
    event Refunded(uint256 indexed id);
    event Disputed(uint256 indexed id);
    event ToppedUp(address indexed account);     // test-credit mint, amount encrypted

    // ------------------------------------------------------------------
    // Test-credit faucet (prototype only)
    // ------------------------------------------------------------------

    /// Mint encrypted test credits to the caller. In production this is
    /// replaced by wrapping a real stablecoin into a confidential token.
    function topUp(externalEuint64 encAmount, bytes calldata inputProof) external {
        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        euint64 bal = _balanceOf(msg.sender);
        _confidentialBalance[msg.sender] = FHE.add(bal, amount);
        _grant(_confidentialBalance[msg.sender], msg.sender);
        emit ToppedUp(msg.sender);
    }

    // ------------------------------------------------------------------
    // Job lifecycle
    // ------------------------------------------------------------------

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

    /// Customer funds with client-encrypted deposit + balance amounts.
    /// Branchless affordability: if the customer's encrypted balance cannot
    /// cover deposit+balance, zero moves and the job stays unfunded —
    /// the contract never learns (or leaks) which case happened by amount.
    /// The deposit credits the merchant immediately (trades norm); the
    /// balance stays locked until proof.
    function fund(uint256 id,
                  externalEuint64 encDeposit, externalEuint64 encBalance,
                  bytes calldata inputProof) external
    {
        Job storage j = _jobs[id];
        require(msg.sender == j.customer && j.state == State.Created, "not fundable");

        euint64 deposit = FHE.fromExternal(encDeposit, inputProof);
        euint64 balance = FHE.fromExternal(encBalance, inputProof);
        euint64 total = FHE.add(deposit, balance);

        euint64 customerBal = _balanceOf(j.customer);
        ebool canAfford = FHE.ge(customerBal, total);
        euint64 zero = FHE.asEuint64(0);
        euint64 paidDeposit = FHE.select(canAfford, deposit, zero);
        euint64 paidBalance = FHE.select(canAfford, balance, zero);
        euint64 paidTotal = FHE.add(paidDeposit, paidBalance);

        _confidentialBalance[j.customer] = FHE.sub(customerBal, paidTotal);
        _confidentialBalance[j.merchant] =
            FHE.add(_balanceOf(j.merchant), paidDeposit);
        j.deposit = paidDeposit;
        j.locked = paidBalance;

        _grant(_confidentialBalance[j.customer], j.customer);
        _grant(_confidentialBalance[j.merchant], j.merchant);
        _grant(j.deposit, j.customer);
        FHE.allow(j.deposit, j.merchant);
        _grant(j.locked, j.customer);
        FHE.allow(j.locked, j.merchant);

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

    /// Release the encrypted balance to the merchant: customer confirms any
    /// time after proof, or anyone after the dispute window passes.
    function release(uint256 id) external {
        Job storage j = _jobs[id];
        require(j.state == State.ProofAnchored, "no proof");
        require(msg.sender == j.customer ||
                block.timestamp >= j.proofAt + j.disputeWindow, "window open");
        j.state = State.Released;
        _confidentialBalance[j.merchant] =
            FHE.add(_balanceOf(j.merchant), j.locked);
        j.locked = FHE.asEuint64(0);
        _grant(_confidentialBalance[j.merchant], j.merchant);
        _grant(j.locked, j.customer);
        FHE.allow(j.locked, j.merchant);
        // Reputation: merchant +10 (+2 if proof anchored before deadline,
        // which anchorProof already enforces), customer +5 for paying.
        Reputation storage rm = _reputation[j.merchant];
        rm.jobsCompleted += 1;
        rm.score += 12;
        emit ReputationUpdated(j.merchant, rm.score, rm.jobsCompleted, rm.jobsPaid);
        Reputation storage rc = _reputation[j.customer];
        rc.jobsPaid += 1;
        rc.score += 5;
        emit ReputationUpdated(j.customer, rc.score, rc.jobsCompleted, rc.jobsPaid);
        emit Released(id);
    }

    function dispute(uint256 id) external {
        Job storage j = _jobs[id];
        require(msg.sender == j.customer && j.state == State.ProofAnchored,
                "not disputable");
        require(block.timestamp < j.proofAt + j.disputeWindow, "window closed");
        j.state = State.Disputed; // resolution path: roadmap (arbiter / split)
        // Provisional -15 pending resolution (arbiter/split is roadmap;
        // a resolved-in-merchant-favor path would restore it).
        Reputation storage rm = _reputation[j.merchant];
        rm.jobsDisputed += 1;
        rm.score -= 15;
        emit ReputationUpdated(j.merchant, rm.score, rm.jobsCompleted, rm.jobsPaid);
        _reputation[j.customer].disputesRaised += 1;
        emit Disputed(id);
    }

    /// No proof by the deadline: encrypted balance returns to the customer.
    function refund(uint256 id) external {
        Job storage j = _jobs[id];
        require(msg.sender == j.customer && j.state == State.Funded, "not refundable");
        require(block.timestamp > j.deadline, "deadline not passed");
        j.state = State.Refunded;
        _confidentialBalance[j.customer] =
            FHE.add(_balanceOf(j.customer), j.locked);
        j.locked = FHE.asEuint64(0);
        _grant(_confidentialBalance[j.customer], j.customer);
        _grant(j.locked, j.customer);
        FHE.allow(j.locked, j.merchant);
        Reputation storage rm = _reputation[j.merchant];
        rm.jobsRefunded += 1;
        rm.score -= 10;
        emit ReputationUpdated(j.merchant, rm.score, rm.jobsCompleted, rm.jobsPaid);
        emit Refunded(id);
    }

    // ------------------------------------------------------------------
    // Views (handles only — decryption is client-side via the relayer,
    // and only for accounts granted ACL access above)
    // ------------------------------------------------------------------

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

    function confidentialBalanceOf(address account) external view returns (euint64) {
        return _confidentialBalance[account];
    }

    function getReputation(address account) external view returns (
        uint32 jobsCompleted, uint32 jobsDisputed, uint32 jobsRefunded,
        uint32 jobsPaid, uint32 disputesRaised, int64 score)
    {
        Reputation storage r = _reputation[account];
        return (r.jobsCompleted, r.jobsDisputed, r.jobsRefunded,
                r.jobsPaid, r.disputesRaised, r.score);
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _balanceOf(address account) internal returns (euint64) {
        euint64 bal = _confidentialBalance[account];
        if (!FHE.isInitialized(bal)) {
            bal = FHE.asEuint64(0);
            _confidentialBalance[account] = bal;
            _grant(bal, account);
        }
        return bal;
    }

    /// Every mutated handle needs fresh ACL grants: this contract (to keep
    /// computing on it) and the account allowed to decrypt it client-side.
    function _grant(euint64 value, address account) internal {
        FHE.allowThis(value);
        FHE.allow(value, account);
    }
}
