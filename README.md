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

## Confidential escrow (Zama FHE, BSC testnet)

`contracts/ConfidentialEscrow.sol` — BNB Chain Privacy Hackathon prototype
(Zama Confidential Onchain Finance track). Same milestone flow, but the
money is FHE-encrypted end to end with Zama Protocol (`@fhevm/solidity`
0.14, `ZamaBscConfig`, chain 97):

- **Private:** deposit amount, locked balance amount, each party's
  confidential balance. A contractor's pricing and a customer's budget
  never appear on-chain in plaintext; funding uses a branchless
  `FHE.select` affordability check so the contract neither learns nor
  leaks whether the customer could cover the total.
- **Public:** customer/merchant addresses, invoice SHA-256, proof-of-
  completion SHA-256, deadlines, job state. That is the receipt either
  side can show a bank or a court.
- **Flow:** customer `topUp` (test credits) → `createJob` → `fund` with
  client-encrypted deposit/balance (`externalEuint64` + input proof via
  the Zama relayer) → merchant `anchorProof` → customer confirms or the
  dispute window passes → `release`; no proof by deadline → `refund`;
  customer can `dispute` inside the window to freeze the balance.
- ACL grants (`allowThis` + `allow` for customer/merchant) are refreshed
  after every encrypted mutation, so only the two parties can decrypt
  their amounts client-side.

**Honest limitations.** Settlement is an internal encrypted-credit ledger,
not a real confidential stablecoin: `topUp` mints test credits so the demo
runs on testnet. Production would debit/credit an ERC-7984 confidential
token instead. Amounts are `euint64` base units. Dispute resolution
(arbiter/split) is roadmap. Unaudited; testnet only, no real funds.

**Compile / deploy**
```bash
npm i @fhevm/solidity@0.14 solc@0.8.28 ethers@6
# compiles clean with solc 0.8.28 (optimizer 200 runs)
PRIVATE_KEY=0x<disposable-testnet-wallet> node scripts/deploy-confidential.js
```
Client-side encryption/decryption uses `@fhevm/sdk` with the BSC testnet
preset and relayer `https://relayer.testnet.zama.org`.

**Frontend** (`frontend/`, static, no build step)
```bash
python3 -m http.server 8000 --directory frontend   # open http://localhost:8000
```
Connect a wallet (prompts switch/add BSC testnet, chain 97), create a
confidential invoice (merchant, total, deposit %), top up encrypted test
credits, fund, anchor a proof file's SHA-256 (hashed in-browser), then
release / dispute / refund. Job status shows public fields (parties,
hashes, state) vs encrypted amounts; the two parties can decrypt their
amounts client-side via a relayer permit. Amounts are encrypted in the
browser with `@fhevm/sdk@0.14.10` (`bscTestnet` preset) before any
transaction is sent; 1 unit = 1 cent in the UI.

Contract address is configurable three ways: `CONTRACT_ADDRESS` in
`frontend/config.js`, a `?contract=0x…` URL parameter, or the in-app
field (localStorage). With no address set the app runs in clearly-labeled
**demo mode** — the full flow simulated locally, no chain calls — so
judges can click through before/without a deployment.

**Deployed (BSC testnet, 2026-12-20):**
[`0xAF33027dC7Af59055a69f3EA67B9Bb2a1360B5d3`](https://testnet.bscscan.com/address/0xAF33027dC7Af59055a69f3EA67B9Bb2a1360B5d3)
— deploy tx
[`0x6ac3e7e4cf6be3ce27fb78a26a1db389fef7f5639d502a79680c042eea7fa29c`](https://testnet.bscscan.com/tx/0x6ac3e7e4cf6be3ce27fb78a26a1db389fef7f5639d502a79680c042eea7fa29c).
The frontend defaults to this address.

**Live testnet flow (exercised end-to-end, 2026-12-21).** Job 0 on the
deployed contract: a $2,800 invoice, 50/50 split, amounts encrypted
client-side with `@fhevm/sdk@0.14.10` (bscTestnet preset, relayer
`https://relayer.testnet.zama.org`; FHE key verified against Ethereum
Sepolia `KMSGeneration`, as BSC testnet has none). Customer
`0x43D2E7bE7Ee79A3D90b5abEbe12aE2cD3489AC3c`, disposable merchant
`0x583669639362Dd8636F9b8b27D86A138BD579e90`. Invoice SHA-256
`0x4aadae5d66d114c3ac7bc55b094f654f87ace72d63a69dd282a1896bf8c28740`,
proof SHA-256
`0xa621023210d9362a173843f8eebabd7f2cb13b75cc3f9ace9b54d648894a773c`.

| Step | Tx | Gas used |
|---|---|---|
| `topUp` (encrypted 280000 units) | [`0x45bf7e94…`](https://testnet.bscscan.com/tx/0x45bf7e948aa97deb7a012c0ff21d6d93f85c4bbcfdd739d389835ed46889be72) | 407,128 |
| `createJob` | [`0xe63fcf0a…`](https://testnet.bscscan.com/tx/0xe63fcf0abe80179a7490ad8e7c9bfb5655f55df5c3d5ab97bb3200a842674e75) | 136,100 |
| `fund` (encrypted 140000 / 140000) | [`0x86f535e8…`](https://testnet.bscscan.com/tx/0x86f535e8b526d33e868cfe26f4df85d8270a1e7226535dddd85091701d87003c) | 848,738 |
| `anchorProof` (merchant) | [`0xad9436f2…`](https://testnet.bscscan.com/tx/0xad9436f2fdfcdc8a2f1af9467481b3300dfa31a4baad78e6a946f55a5716f4b1) | 55,352 |
| `release` | [`0xdaa42d43…`](https://testnet.bscscan.com/tx/0xdaa42d43550d217bae99394a8cb19f4837a73b7502422cbdd7ff15bb2117c7d8) | 255,847 |

State verified on-chain at each step: `Funded` → `ProofAnchored` →
`Released`, with deposit/locked stored only as `euint64` handles
(deposit handle
`0xe1e24c7dd98ec5bf0ba8234be968ebd88da02912f9ff00000000000000610500`),
never plaintext amounts. Party-only decryption via relayer permit
verified: customer decrypted deposit = 140000 units ($1,400), locked =
0 after release, customer balance = 0; decrypting the merchant's
balance as the customer was rejected by ACL ("not authorized to
decrypt handle"). Reproduce with
`scripts/exercise-confidential-flow.mjs` (disposable testnet wallet via
`PRIVATE_KEY` env; needs ~0.0003 tBNB at 0.1 gwei).
