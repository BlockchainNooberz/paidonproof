# PaidOnProof

Stablecoin milestone invoices for local service businesses, drafted by an AI agent.

**Problem.** Local trades and creative services (painters, printers, contractors) lose
money to no-pay and late-pay jobs, while customers fear paying a deposit to a stranger.
Cards charge ~3% and chargebacks punish the merchant; cash leaves no proof.

**Product.** The agent turns a job quote into a milestone invoice (e.g. 50% deposit /
50% on completion). The customer pays the deposit in USDC. The merchant uploads
proof of completion (photo); its SHA-256 hash is anchored on-chain. The balance is
released against that proof. Every step leaves a public, timestamped receipt either
side can show a bank, a court, or a reviewer.

**Entity plan.** A standalone DBA under IntelliHome Innovations, LLC (Missouri
fictitious-name registration, $7 / 5 years — not yet filed), separate from the
owner's other DBA. Demo invoice: a generic $2,800 local service job, 50% deposit.
No traction is claimed yet; first pilot merchants are the path to it.

**What runs today (built Dec 20, 2026)**
- `index.html` — invoice builder: milestone split, invoice SHA-256, Stellar payment URI.
- `stellar_demo.py` — end-to-end Stellar **testnet** proof: disposable accounts funded
  by Friendbot, a deposit payment carrying the invoice hash as memo, and a
  proof-of-completion hash anchored with `manage_data`. Secret keys are generated in
  memory and never stored. See `testnet-proof.json` for tx hashes.
- Testnet XLM stands in for USDC until mainnet launch.

**Run it**
```bash
python3 -m venv .venv && .venv/bin/pip install stellar-sdk
cd paidonproof && ../.venv/bin/python stellar_demo.py   # fresh testnet proof
python3 -m http.server 8000                              # open index.html
```

**Roadmap (grant milestones)**
1. USDC on Stellar mainnet + wallet connect (Freighter), invoice links + QR.
2. Soroban escrow contract: deposit locked, release on proof hash + customer confirm,
   timeout/refund path. Open-source, audit-ready.
3. Agent layer: quote → invoice → reminders → proof check, with human approval gates.
4. Pilot: first 10 jobs across 3 local service merchants; publish volume + completion stats.
5. Template library for other trades; Celo/Avalanche/Base ports of the escrow.

**Honesty box.** Solo founder, self-taught, AI-assisted build (disclosed). Pre-revenue.
No users yet. This is a working prototype with a named first customer, not a launched
product.

**Also in this repo**
- `contracts/PaidOnProofEscrow.sol` — EVM milestone escrow (Avalanche/Base/Celo
  port), compiles clean with solc 0.8.28, unaudited testnet prototype.
  Deposit forwards to merchant on funding; balance locks until proof hash is
  anchored and the customer confirms or the dispute window passes; no proof
  by deadline refunds the balance.
- `agent/paidonproof_agent.py` — Fetch.ai uAgents adapter: other agents can
  request a milestone invoice or register a proof-of-completion hash over
  the Agentverse mailbox protocol (ASI Alliance compatible).
