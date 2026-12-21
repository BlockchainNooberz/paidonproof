"""PaidOnProof agent (Fetch.ai uAgents / ASI Alliance compatible).

An autonomous invoicing agent for local service businesses: given a job
quote, it drafts a milestone invoice (deposit + balance), hashes it, and
tracks proof-of-completion hashes that unlock the balance. Settlement
rails: Stellar USDC today (see ../stellar_demo.py), EVM escrow prototype
in ../contracts/. This agent is the ASI-facing adapter: other agents can
request an invoice or register proof over the Agentverse mailbox protocol.

Run:  pip install uagents && python paidonproof_agent.py
"""
import hashlib, json, uuid
from uagents import Agent, Context, Model

class InvoiceRequest(Model):
    merchant: str
    job: str
    total_usd: float
    deposit_pct: int = 50

class Invoice(Model):
    invoice_id: str
    merchant: str
    job: str
    deposit_usd: float
    balance_usd: float
    invoice_hash: str

class ProofSubmission(Model):
    invoice_id: str
    proof_hash: str  # SHA-256 of completion evidence (photo etc.)

class ProofAck(Model):
    invoice_id: str
    status: str

agent = Agent(name="paidonproof", seed="paidonproof-agent-seed-change-me",
              port=8001, mailbox=True)
invoices: dict[str, Invoice] = {}

@agent.on_message(model=InvoiceRequest, replies={Invoice})
async def create_invoice(ctx: Context, sender: str, msg: InvoiceRequest):
    deposit = round(msg.total_usd * msg.deposit_pct / 100, 2)
    inv = Invoice(invoice_id=str(uuid.uuid4())[:8], merchant=msg.merchant,
                  job=msg.job, deposit_usd=deposit,
                  balance_usd=round(msg.total_usd - deposit, 2), invoice_hash="")
    inv.invoice_hash = hashlib.sha256(
        json.dumps(inv.dict(), sort_keys=True).encode()).hexdigest()
    invoices[inv.invoice_id] = inv
    ctx.logger.info(f"invoice {inv.invoice_id} hash {inv.invoice_hash[:16]}...")
    await ctx.send(sender, inv)

@agent.on_message(model=ProofSubmission, replies={ProofAck})
async def register_proof(ctx: Context, sender: str, msg: ProofSubmission):
    known = msg.invoice_id in invoices
    await ctx.send(sender, ProofAck(
        invoice_id=msg.invoice_id,
        status="proof registered; balance release pending customer confirm"
               if known else "unknown invoice"))

if __name__ == "__main__":
    agent.run()
