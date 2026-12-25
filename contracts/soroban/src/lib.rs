//! PaidOnProof milestone escrow for Soroban (Stellar).
//!
//! Flow: customer creates a job (merchant, amount, invoice SHA-256, deadline)
//! -> `fund` sends the 50% deposit straight to the merchant and locks the
//! balance in this contract -> merchant `anchor_proof` (SHA-256 of proof of
//! completion, e.g. a photo; the photo itself never goes on-chain) ->
//! customer `confirm` releases the locked balance, or anyone can
//! `release_after_window` once the dispute window passes -> no proof by the
//! deadline means `refund` returns the locked balance to the customer.
//! Customer may `dispute` inside the window to freeze the balance.
//!
//! Reputation counters mirror the EVM/Zama version: release merchant +12 /
//! customer +5, dispute merchant -15 (provisional), refund merchant -10.
//! Per-address scores are Sybil-weak; production would weight by settled
//! volume and real business identity.
//!
//! Testnet prototype, unaudited. Token is the Stellar Asset Contract for
//! native XLM on testnet (stands in for USDC until mainnet).

#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, token, Address, BytesN, Env,
};

pub const DISPUTE_WINDOW_SECS: u64 = 3 * 24 * 60 * 60;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[contracttype]
pub enum JobState {
    Created = 0,
    Funded = 1,
    ProofAnchored = 2,
    Released = 3,
    Refunded = 4,
    Disputed = 5,
}

#[derive(Clone)]
#[contracttype]
pub struct Job {
    pub merchant: Address,
    pub customer: Address,
    pub amount: i128,
    pub deposit: i128,
    pub locked: i128,
    pub invoice_hash: BytesN<32>,
    pub proof_hash: BytesN<32>,
    pub deadline: u64,
    pub proof_at: u64,
    pub state: JobState,
}

#[derive(Clone, Default)]
#[contracttype]
pub struct Reputation {
    pub jobs_completed: u32,
    pub jobs_disputed: u32,
    pub jobs_refunded: u32,
    pub jobs_paid: u32,
    pub disputes_raised: u32,
    pub score: i64,
}

#[contracttype]
enum DataKey {
    Token,
    NextJobId,
    Job(u64),
    Rep(Address),
}

#[contracterror]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    JobNotFound = 3,
    BadState = 4,
    BadAmount = 5,
    DeadlinePassed = 6,
    DeadlineNotReached = 7,
    WindowNotPassed = 8,
    SameParty = 9,
}

#[contract]
pub struct PaidOnProofEscrow;

fn load_job(env: &Env, id: u64) -> Result<Job, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Job(id))
        .ok_or(Error::JobNotFound)
}

fn save_job(env: &Env, id: u64, job: &Job) {
    env.storage().persistent().set(&DataKey::Job(id), job);
    env.storage()
        .persistent()
        .extend_ttl(&DataKey::Job(id), 100_000, 500_000);
}

fn bump_rep(env: &Env, who: &Address, f: impl Fn(&mut Reputation)) {
    let key = DataKey::Rep(who.clone());
    let mut rep: Reputation = env.storage().persistent().get(&key).unwrap_or_default();
    f(&mut rep);
    env.storage().persistent().set(&key, &rep);
    env.storage().persistent().extend_ttl(&key, 100_000, 500_000);
}

#[contractimpl]
impl PaidOnProofEscrow {
    /// One-time setup: token contract used for settlement (native XLM SAC
    /// on testnet, USDC SAC on mainnet).
    pub fn initialize(env: Env, token: Address) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Token) {
            return Err(Error::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::Token, &token);
        env.storage().instance().set(&DataKey::NextJobId, &0u64);
        Ok(())
    }

    pub fn create_job(
        env: Env,
        merchant: Address,
        customer: Address,
        amount: i128,
        invoice_hash: BytesN<32>,
        deadline: u64,
    ) -> Result<u64, Error> {
        customer.require_auth();
        if merchant == customer {
            return Err(Error::SameParty);
        }
        if amount < 2 {
            return Err(Error::BadAmount);
        }
        if deadline <= env.ledger().timestamp() {
            return Err(Error::DeadlinePassed);
        }
        let id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextJobId)
            .ok_or(Error::NotInitialized)?;
        let deposit = amount / 2;
        let job = Job {
            merchant,
            customer,
            amount,
            deposit,
            locked: amount - deposit,
            invoice_hash,
            proof_hash: BytesN::from_array(&env, &[0u8; 32]),
            deadline,
            proof_at: 0,
            state: JobState::Created,
        };
        save_job(&env, id, &job);
        env.storage().instance().set(&DataKey::NextJobId, &(id + 1));
        Ok(id)
    }

    /// Customer funds the job: deposit goes to the merchant immediately,
    /// the balance locks in this contract until proof + confirm.
    pub fn fund(env: Env, job_id: u64) -> Result<(), Error> {
        let mut job = load_job(&env, job_id)?;
        job.customer.require_auth();
        if job.state != JobState::Created {
            return Err(Error::BadState);
        }
        if env.ledger().timestamp() > job.deadline {
            return Err(Error::DeadlinePassed);
        }
        let token_addr: Address = env
            .storage()
            .instance()
            .get(&DataKey::Token)
            .ok_or(Error::NotInitialized)?;
        let client = token::Client::new(&env, &token_addr);
        client.transfer(&job.customer, &job.merchant, &job.deposit);
        client.transfer(
            &job.customer,
            &env.current_contract_address(),
            &job.locked,
        );
        job.state = JobState::Funded;
        save_job(&env, job_id, &job);
        Ok(())
    }

    pub fn anchor_proof(env: Env, job_id: u64, proof_hash: BytesN<32>) -> Result<(), Error> {
        let mut job = load_job(&env, job_id)?;
        job.merchant.require_auth();
        if job.state != JobState::Funded {
            return Err(Error::BadState);
        }
        if env.ledger().timestamp() > job.deadline {
            return Err(Error::DeadlinePassed);
        }
        job.proof_hash = proof_hash;
        job.proof_at = env.ledger().timestamp();
        job.state = JobState::ProofAnchored;
        save_job(&env, job_id, &job);
        Ok(())
    }

    /// Customer confirms completion: locked balance releases to merchant.
    pub fn confirm(env: Env, job_id: u64) -> Result<(), Error> {
        let mut job = load_job(&env, job_id)?;
        job.customer.require_auth();
        Self::release(&env, job_id, &mut job)
    }

    /// Anyone can release after the dispute window passes unchallenged.
    pub fn release_after_window(env: Env, job_id: u64) -> Result<(), Error> {
        let mut job = load_job(&env, job_id)?;
        if job.state != JobState::ProofAnchored {
            return Err(Error::BadState);
        }
        if env.ledger().timestamp() < job.proof_at + DISPUTE_WINDOW_SECS {
            return Err(Error::WindowNotPassed);
        }
        Self::release(&env, job_id, &mut job)
    }

    fn release(env: &Env, job_id: u64, job: &mut Job) -> Result<(), Error> {
        if job.state != JobState::ProofAnchored {
            return Err(Error::BadState);
        }
        let token_addr: Address = env
            .storage()
            .instance()
            .get(&DataKey::Token)
            .ok_or(Error::NotInitialized)?;
        token::Client::new(env, &token_addr).transfer(
            &env.current_contract_address(),
            &job.merchant,
            &job.locked,
        );
        job.state = JobState::Released;
        save_job(env, job_id, job);
        bump_rep(env, &job.merchant, |r| {
            r.jobs_completed += 1;
            r.score += 12;
        });
        bump_rep(env, &job.customer, |r| {
            r.jobs_paid += 1;
            r.score += 5;
        });
        Ok(())
    }

    pub fn dispute(env: Env, job_id: u64) -> Result<(), Error> {
        let mut job = load_job(&env, job_id)?;
        job.customer.require_auth();
        if job.state != JobState::ProofAnchored {
            return Err(Error::BadState);
        }
        if env.ledger().timestamp() >= job.proof_at + DISPUTE_WINDOW_SECS {
            return Err(Error::WindowNotPassed);
        }
        job.state = JobState::Disputed;
        save_job(&env, job_id, &job);
        bump_rep(&env, &job.merchant, |r| {
            r.jobs_disputed += 1;
            r.score -= 15;
        });
        bump_rep(&env, &job.customer, |r| {
            r.disputes_raised += 1;
        });
        Ok(())
    }

    /// No proof by the deadline: locked balance returns to the customer.
    /// (Deposit already paid to the merchant is not clawed back.)
    pub fn refund(env: Env, job_id: u64) -> Result<(), Error> {
        let mut job = load_job(&env, job_id)?;
        if job.state != JobState::Funded {
            return Err(Error::BadState);
        }
        if env.ledger().timestamp() <= job.deadline {
            return Err(Error::DeadlineNotReached);
        }
        let token_addr: Address = env
            .storage()
            .instance()
            .get(&DataKey::Token)
            .ok_or(Error::NotInitialized)?;
        token::Client::new(&env, &token_addr).transfer(
            &env.current_contract_address(),
            &job.customer,
            &job.locked,
        );
        job.state = JobState::Refunded;
        save_job(&env, job_id, &job);
        bump_rep(&env, &job.merchant, |r| {
            r.jobs_refunded += 1;
            r.score -= 10;
        });
        Ok(())
    }

    pub fn get_job(env: Env, job_id: u64) -> Result<Job, Error> {
        load_job(&env, job_id)
    }

    pub fn get_reputation(env: Env, who: Address) -> Reputation {
        env.storage()
            .persistent()
            .get(&DataKey::Rep(who))
            .unwrap_or_default()
    }

    pub fn job_count(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::NextJobId)
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{testutils::Address as _, Address, BytesN, Env};

    #[test]
    fn full_flow() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let token_id = env.register_stellar_asset_contract_v2(admin.clone());
        let merchant = Address::generate(&env);
        let customer = Address::generate(&env);
        token::StellarAssetClient::new(&env, &token_id.address())
            .mint(&customer, &10_000);

        let contract_id = env.register(PaidOnProofEscrow, ());
        let client = PaidOnProofEscrowClient::new(&env, &contract_id);
        client.initialize(&token_id.address());

        let deadline = env.ledger().timestamp() + 86_400;
        let job_id = client.create_job(
            &merchant,
            &customer,
            &2_800,
            &BytesN::from_array(&env, &[7u8; 32]),
            &deadline,
        );
        client.fund(&job_id);
        let tok = token::Client::new(&env, &token_id.address());
        assert_eq!(tok.balance(&merchant), 1_400);
        assert_eq!(tok.balance(&contract_id), 1_400);

        client.anchor_proof(&job_id, &BytesN::from_array(&env, &[9u8; 32]));
        client.confirm(&job_id);
        assert_eq!(tok.balance(&merchant), 2_800);
        assert_eq!(client.get_job(&job_id).state, JobState::Released);
        assert_eq!(client.get_reputation(&merchant).score, 12);
        assert_eq!(client.get_reputation(&customer).score, 5);
    }
}
