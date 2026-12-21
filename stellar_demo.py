#!/usr/bin/env python3
"""PaidOnProof Stellar testnet proof.

Creates two disposable TESTNET accounts, funds them with Friendbot,
then records (1) a customer deposit payment carrying the invoice hash
as memo and (2) a merchant proof-of-completion hash anchored with
manage_data. No mainnet funds, no real customer data. Secret keys are
generated in memory and never written to disk.
"""
import hashlib, json, sys, urllib.request
from stellar_sdk import Asset, Keypair, Network, Server, TransactionBuilder

HORIZON = "https://horizon-testnet.stellar.org"
server = Server(HORIZON)

def friendbot(pub):
    req = urllib.request.Request(f"https://friendbot.stellar.org/?addr={pub}",
                                 headers={"User-Agent": "PaidOnProof-demo/0.1"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.status

def sha(s): return hashlib.sha256(s.encode()).hexdigest()

invoice = {
    "id": "MP-DEMO-001", "merchant": "Example Mural Co.",
    "job": "80 sq ft wall mural", "total_usd": 2800,
    "milestones": [{"name": "50% deposit", "usd": 1400},
                   {"name": "50% on completion + photo proof", "usd": 1400}],
}
invoice_hash = sha(json.dumps(invoice, sort_keys=True))
proof_hash = sha("completion-photo-bytes-placeholder:" + invoice_hash)

merchant, customer = Keypair.random(), Keypair.random()
print("merchant", merchant.public_key)
print("customer", customer.public_key)
print("friendbot merchant", friendbot(merchant.public_key))
print("friendbot customer", friendbot(customer.public_key))

# 1) Deposit payment (testnet XLM standing in for stablecoin) + invoice hash memo
acct = server.load_account(customer.public_key)
tx = (TransactionBuilder(acct, Network.TESTNET_NETWORK_PASSPHRASE, base_fee=100)
      .append_payment_op(merchant.public_key, Asset.native(), "10")
      .add_hash_memo(bytes.fromhex(invoice_hash))
      .set_timeout(60).build())
tx.sign(customer)
resp = server.submit_transaction(tx)
print("deposit_tx", resp["hash"])

# 2) Anchor proof-of-completion hash on the merchant account
acct = server.load_account(merchant.public_key)
tx = (TransactionBuilder(acct, Network.TESTNET_NETWORK_PASSPHRASE, base_fee=100)
      .append_manage_data_op("mp_proof_MP-DEMO-001", bytes.fromhex(proof_hash))
      .set_timeout(60).build())
tx.sign(merchant)
resp2 = server.submit_transaction(tx)
print("proof_tx", resp2["hash"])

out = {"network": "stellar-testnet", "invoice": invoice,
       "invoice_sha256": invoice_hash, "proof_sha256": proof_hash,
       "merchant_account": merchant.public_key,
       "customer_account": customer.public_key,
       "deposit_tx": resp["hash"], "proof_tx": resp2["hash"],
       "explorer": [f"https://stellar.expert/explorer/testnet/tx/{resp['hash']}",
                    f"https://stellar.expert/explorer/testnet/tx/{resp2['hash']}"]}
with open("testnet-proof.json", "w") as f: json.dump(out, f, indent=2)
print(json.dumps(out, indent=2))
