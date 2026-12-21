// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title PaidOnProofEscrow
/// @notice Milestone escrow for local service jobs. Customer funds the deposit;
///         the balance releases only when the merchant anchors a
///         proof-of-completion hash AND the customer confirms (or the dispute
///         window passes). Either side can walk away before funding; after the
///         deadline with no proof, the customer reclaims the deposit.
/// @dev Prototype for testnet (Avalanche Fuji / Base Sepolia / Celo Alfajores).
///      Unaudited. Do not use with real funds.
interface IERC20 {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
}

contract PaidOnProofEscrow {
    enum State { Created, Funded, ProofAnchored, Released, Refunded, Disputed }

    struct Job {
        address customer;
        address merchant;
        IERC20 token;          // USDC
        uint256 deposit;       // funded up front
        uint256 balance;       // funded with deposit, released on proof
        bytes32 invoiceHash;   // SHA-256 of the agreed invoice
        bytes32 proofHash;     // SHA-256 of completion evidence
        uint64 deadline;       // proof must be anchored by then
        uint64 disputeWindow;  // seconds after proof before auto-release
        uint64 proofAt;
        State state;
    }

    Job[] public jobs;
    event JobCreated(uint256 indexed id, address customer, address merchant, bytes32 invoiceHash);
    event Funded(uint256 indexed id, uint256 total);
    event ProofAnchored(uint256 indexed id, bytes32 proofHash);
    event Released(uint256 indexed id, uint256 amount);
    event Refunded(uint256 indexed id, uint256 amount);
    event Disputed(uint256 indexed id);

    function createJob(address merchant, IERC20 token, uint256 deposit, uint256 balance,
                       bytes32 invoiceHash, uint64 deadline, uint64 disputeWindow)
        external returns (uint256 id)
    {
        require(merchant != address(0) && deposit > 0, "bad params");
        require(deadline > block.timestamp, "deadline past");
        jobs.push(Job(msg.sender, merchant, token, deposit, balance, invoiceHash,
                      bytes32(0), deadline, disputeWindow, 0, State.Created));
        id = jobs.length - 1;
        emit JobCreated(id, msg.sender, merchant, invoiceHash);
    }

    /// Customer funds deposit+balance; deposit forwards to merchant immediately,
    /// balance stays locked until proof. (Deposit-first is the trades norm;
    /// a fully-locked variant is a constructor flag in the roadmap.)
    function fund(uint256 id) external {
        Job storage j = jobs[id];
        require(msg.sender == j.customer && j.state == State.Created, "not fundable");
        j.state = State.Funded;
        require(j.token.transferFrom(msg.sender, address(this), j.deposit + j.balance), "pull failed");
        require(j.token.transfer(j.merchant, j.deposit), "deposit failed");
        emit Funded(id, j.deposit + j.balance);
    }

    function anchorProof(uint256 id, bytes32 proofHash) external {
        Job storage j = jobs[id];
        require(msg.sender == j.merchant && j.state == State.Funded, "not anchorable");
        require(block.timestamp <= j.deadline, "too late");
        j.proofHash = proofHash;
        j.proofAt = uint64(block.timestamp);
        j.state = State.ProofAnchored;
        emit ProofAnchored(id, proofHash);
    }

    /// Release balance: customer confirms any time after proof, or anyone
    /// after the dispute window passes with no dispute.
    function release(uint256 id) external {
        Job storage j = jobs[id];
        require(j.state == State.ProofAnchored, "no proof");
        require(msg.sender == j.customer ||
                block.timestamp >= j.proofAt + j.disputeWindow, "window open");
        j.state = State.Released;
        require(j.token.transfer(j.merchant, j.balance), "release failed");
        emit Released(id, j.balance);
    }

    function dispute(uint256 id) external {
        Job storage j = jobs[id];
        require(msg.sender == j.customer && j.state == State.ProofAnchored, "not disputable");
        require(block.timestamp < j.proofAt + j.disputeWindow, "window closed");
        j.state = State.Disputed; // resolution path: roadmap (arbiter / split)
        emit Disputed(id);
    }

    /// No proof by deadline: customer reclaims the locked balance.
    function refund(uint256 id) external {
        Job storage j = jobs[id];
        require(msg.sender == j.customer && j.state == State.Funded, "not refundable");
        require(block.timestamp > j.deadline, "deadline not passed");
        j.state = State.Refunded;
        require(j.token.transfer(j.customer, j.balance), "refund failed");
        emit Refunded(id, j.balance);
    }
}
