#!/usr/bin/env python3
"""Deploy PaidOnProof Soroban escrow to Stellar testnet and exercise the
full flow: initialize -> create_job -> fund -> anchor_proof -> confirm,
then read back job + reputation. Disposable Friendbot accounts; secrets
generated in memory, never stored. Testnet XLM stands in for USDC.

Usage: ../../../../.venv/bin/python deploy_and_exercise.py [path-to-wasm]
"""
import hashlib
import json
import sys
import time
import urllib.request
from pathlib import Path

from stellar_sdk import (
    Asset,
    Keypair,
    Network,
    SorobanServer,
    TransactionBuilder,
    scval,
)
from stellar_sdk import xdr as stellar_xdr

RPC = "https://soroban-testnet.stellar.org"
HORIZON = "https://horizon-testnet.stellar.org"
PASSPHRASE = Network.TESTNET_NETWORK_PASSPHRASE
WASM = Path(
    sys.argv[1]
    if len(sys.argv) > 1
    else Path(__file__).parent.parent
    / "target/wasm32v1-none/release/paidonproof_escrow.wasm"
)

server = SorobanServer(RPC)


def friendbot(pub: str) -> None:
    for _ in range(5):
        try:
            import subprocess
            out = subprocess.run(["curl","-s",f"https://friendbot.stellar.org/?addr={pub}"],capture_output=True,text=True,timeout=60)
            if "successful" in out.stdout or "already" in out.stdout.lower():
                return
            raise RuntimeError(out.stdout[:200])
        except Exception:
            time.sleep(3)
    raise RuntimeError(f"friendbot failed for {pub}")


def submit(source: Keypair, ops, label: str):
    account = server.load_account(source.public_key)
    tx = (
        TransactionBuilder(account, PASSPHRASE, base_fee=100_000)
        .set_timeout(300)
    )
    for op in ops:
        tx.append_operation(op)
    tx = tx.build()
    tx = server.prepare_transaction(tx)
    tx.sign(source)
    send = server.send_transaction(tx)
    if send.status.name == "ERROR":
        raise RuntimeError(f"{label}: send error {send.error_result_xdr}")
    for _ in range(60):
        got = server.get_transaction(send.hash)
        if got.status.name == "SUCCESS":
            print(f"{label}: {send.hash}")
            return send.hash, got
        if got.status.name == "FAILED":
            raise RuntimeError(f"{label}: failed {got.result_xdr}")
        time.sleep(2)
    raise RuntimeError(f"{label}: timeout")


def return_value(got):
    meta = stellar_xdr.TransactionMeta.from_xdr(got.result_meta_xdr)
    return (meta.v4 or meta.v3).soroban_meta.return_value


def invoke(source: Keypair, contract: str, fn: str, args, label: str):
    from stellar_sdk import InvokeHostFunction

    op = InvokeHostFunction(
        host_function=stellar_xdr.HostFunction(
            stellar_xdr.HostFunctionType.HOST_FUNCTION_TYPE_INVOKE_CONTRACT,
            invoke_contract=stellar_xdr.InvokeContractArgs(
                contract_address=stellar_xdr.SCAddress(
                    stellar_xdr.SCAddressType.SC_ADDRESS_TYPE_CONTRACT,
                    contract_id=stellar_xdr.Hash(
                        __import__("stellar_sdk").StrKey.decode_contract(contract)
                    ),
                ),
                function_name=stellar_xdr.SCSymbol(fn.encode()),
                args=args,
            ),
        ),
        auth=[],
    )
    return submit(source, [op], label)


def main() -> None:
    deployer, merchant, customer = Keypair.random(), Keypair.random(), Keypair.random()
    for kp in (deployer, merchant, customer):
        friendbot(kp.public_key)
    print("deployer", deployer.public_key)
    print("merchant", merchant.public_key)
    print("customer", customer.public_key)

    wasm = WASM.read_bytes()
    print(f"wasm {len(wasm)} bytes sha256 {hashlib.sha256(wasm).hexdigest()}")

    from stellar_sdk import InvokeHostFunction

    upload_op = InvokeHostFunction(
        host_function=stellar_xdr.HostFunction(
            stellar_xdr.HostFunctionType.HOST_FUNCTION_TYPE_UPLOAD_CONTRACT_WASM,
            wasm=wasm,
        ),
        auth=[],
    )
    upload_hash, got = submit(deployer, [upload_op], "upload_wasm")
    wasm_hash = return_value(got).bytes.sc_bytes.hex()
    print("wasm_hash", wasm_hash)

    # Create contract instance with random salt
    import os

    salt = os.urandom(32)
    create_op = InvokeHostFunction(
        host_function=stellar_xdr.HostFunction(
            stellar_xdr.HostFunctionType.HOST_FUNCTION_TYPE_CREATE_CONTRACT,
            create_contract=stellar_xdr.CreateContractArgs(
                contract_id_preimage=stellar_xdr.ContractIDPreimage(
                    stellar_xdr.ContractIDPreimageType.CONTRACT_ID_PREIMAGE_FROM_ADDRESS,
                    from_address=stellar_xdr.ContractIDPreimageFromAddress(
                        address=stellar_xdr.SCAddress(
                            stellar_xdr.SCAddressType.SC_ADDRESS_TYPE_ACCOUNT,
                            account_id=stellar_xdr.AccountID(
                                stellar_xdr.PublicKey(
                                    stellar_xdr.PublicKeyType.PUBLIC_KEY_TYPE_ED25519,
                                    ed25519=stellar_xdr.Uint256(deployer.raw_public_key()),
                                )
                            ),
                        ),
                        salt=stellar_xdr.Uint256(salt),
                    ),
                ),
                executable=stellar_xdr.ContractExecutable(
                    stellar_xdr.ContractExecutableType.CONTRACT_EXECUTABLE_WASM,
                    wasm_hash=stellar_xdr.Hash(bytes.fromhex(wasm_hash)),
                ),
            ),
        ),
        auth=[],
    )
    create_hash, got = submit(deployer, [create_op], "create_contract")
    from stellar_sdk import StrKey

    contract_id = StrKey.encode_contract(return_value(got).address.contract_id.contract_id.hash)
    print("contract_id", contract_id)

    native_sac = Asset.native().contract_id(PASSPHRASE)
    print("native XLM SAC", native_sac)

    txs = {"upload_wasm": upload_hash, "create_contract": create_hash}
    txs["initialize"], _ = invoke(
        deployer, contract_id, "initialize", [scval.to_address(native_sac)], "initialize"
    )

    invoice = json.dumps(
        {"merchant": "demo local service job", "total_usd": 2800, "split": "50/50"},
        sort_keys=True,
    ).encode()
    invoice_hash = hashlib.sha256(invoice).digest()
    proof_hash = hashlib.sha256(b"proof-of-completion-photo-demo").digest()
    amount = 2800 * 10_000_000  # 2,800 XLM in stroops, stands in for $2,800
    deadline = int(time.time()) + 7 * 24 * 3600

    txs["create_job"], got = invoke(
        customer,
        contract_id,
        "create_job",
        [
            scval.to_address(merchant.public_key),
            scval.to_address(customer.public_key),
            scval.to_int128(amount),
            scval.to_bytes(invoice_hash),
            scval.to_uint64(deadline),
        ],
        "create_job",
    )
    job_id = return_value(got).u64.uint64
    print("job_id", job_id)

    txs["fund"], _ = invoke(customer, contract_id, "fund", [scval.to_uint64(job_id)], "fund")
    txs["anchor_proof"], _ = invoke(
        merchant,
        contract_id,
        "anchor_proof",
        [scval.to_uint64(job_id), scval.to_bytes(proof_hash)],
        "anchor_proof",
    )
    txs["confirm"], _ = invoke(
        customer, contract_id, "confirm", [scval.to_uint64(job_id)], "confirm"
    )

    # Read-only simulations for job + reputation
    def simulate(fn, args):
        from stellar_sdk import InvokeHostFunction as IHF

        account = server.load_account(deployer.public_key)
        op = IHF(
            host_function=stellar_xdr.HostFunction(
                stellar_xdr.HostFunctionType.HOST_FUNCTION_TYPE_INVOKE_CONTRACT,
                invoke_contract=stellar_xdr.InvokeContractArgs(
                    contract_address=stellar_xdr.SCAddress(
                        stellar_xdr.SCAddressType.SC_ADDRESS_TYPE_CONTRACT,
                        contract_id=stellar_xdr.Hash(StrKey.decode_contract(contract_id)),
                    ),
                    function_name=stellar_xdr.SCSymbol(fn.encode()),
                    args=args,
                ),
            ),
            auth=[],
        )
        tx = (
            TransactionBuilder(account, PASSPHRASE, base_fee=100)
            .append_operation(op)
            .set_timeout(60)
            .build()
        )
        sim = server.simulate_transaction(tx)
        return sim.results[0].xdr

    job_xdr = simulate("get_job", [scval.to_uint64(job_id)])
    merchant_rep = simulate("get_reputation", [scval.to_address(merchant.public_key)])
    customer_rep = simulate("get_reputation", [scval.to_address(customer.public_key)])
    print("get_job xdr", job_xdr)
    print("merchant reputation xdr", merchant_rep)
    print("customer reputation xdr", customer_rep)

    proof = {
        "network": "stellar-testnet",
        "contract_id": contract_id,
        "wasm_hash": wasm_hash,
        "native_xlm_sac": native_sac,
        "deployer": deployer.public_key,
        "merchant": merchant.public_key,
        "customer": customer.public_key,
        "job_id": job_id,
        "amount_stroops": amount,
        "invoice_sha256": invoice_hash.hex(),
        "proof_sha256": proof_hash.hex(),
        "deadline_unix": deadline,
        "txs": txs,
        "get_job_xdr": job_xdr,
        "merchant_reputation_xdr": merchant_rep,
        "customer_reputation_xdr": customer_rep,
    }
    out = Path(__file__).parent.parent / "testnet-proof.json"
    out.write_text(json.dumps(proof, indent=2))
    print("wrote", out)
    print(json.dumps(proof, indent=2))


if __name__ == "__main__":
    main()
