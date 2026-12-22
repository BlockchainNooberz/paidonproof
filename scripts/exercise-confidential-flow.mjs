import { ethers } from "ethers";
import { createFhevmClient, initFhevmRuntime, setFhevmRuntimeConfig } from "@fhevm/sdk/ethers";
import { bscTestnet, sepolia } from "@fhevm/sdk/chains";
import crypto from "node:crypto";

const CONTRACT = process.env.CONTRACT_ADDRESS || "0xAF33027dC7Af59055a69f3EA67B9Bb2a1360B5d3";
const RPC = "https://bsc-testnet-dataseed.bnbchain.org";
const ABI = [
  "function topUp(bytes32 encAmount, bytes inputProof)",
  "function createJob(address merchant, bytes32 invoiceHash, uint64 deadline, uint64 disputeWindow) returns (uint256)",
  "function fund(uint256 id, bytes32 encDeposit, bytes32 encBalance, bytes inputProof)",
  "function anchorProof(uint256 id, bytes32 proofHash)",
  "function release(uint256 id)",
  "function jobCount() view returns (uint256)",
  "function getJob(uint256 id) view returns (address customer, address merchant, bytes32 deposit, bytes32 locked, bytes32 invoiceHash, bytes32 proofHash, uint64 deadline, uint64 disputeWindow, uint64 proofAt, uint8 state)",
  "function confidentialBalanceOf(address account) view returns (bytes32)",
  "function getReputation(address account) view returns (uint32 jobsCompleted, uint32 jobsDisputed, uint32 jobsRefunded, uint32 jobsPaid, uint32 disputesRaised, int64 score)",
  "event JobCreated(uint256 indexed id, address customer, address merchant, bytes32 invoiceHash)",
];
const STATES = ["Created","Funded","ProofAnchored","Released","Refunded","Disputed"];
const provider = new ethers.JsonRpcProvider(RPC);
const customer = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
const merchant = ethers.Wallet.createRandom().connect(provider);
console.log("customer", customer.address);
console.log("merchant (disposable)", merchant.address);
console.log("balance tBNB", ethers.formatEther(await provider.getBalance(customer.address)));

setFhevmRuntimeConfig({ wasmAssetLoadMode: "embedded-base64" });
await initFhevmRuntime();
const sepoliaProvider = new ethers.JsonRpcProvider("https://ethereum-sepolia-rpc.publicnode.com");
const fhevm = createFhevmClient({ provider, chain: bscTestnet, options: { keyVerification: { chain: sepolia, client: sepoliaProvider } } });
console.log("fhevm client created, chain id", bscTestnet.id, JSON.stringify(bscTestnet).slice(0,400));

async function encrypt(values) {
  const r = await fhevm.encryptValues({
    values: values.map(v => ({ type: "euint64", value: v })),
    contractAddress: CONTRACT,
    userAddress: customer.address,
  });
  return r;
}
const cCust = new ethers.Contract(CONTRACT, ABI, customer);
const cMerch = new ethers.Contract(CONTRACT, ABI, merchant);

async function send(label, contract, method, args) {
  const est = await contract[method].estimateGas(...args);
  const fee = await provider.getFeeData();
  const price = fee.gasPrice ?? fee.maxFeePerGas;
  const bal = await provider.getBalance(customer.address);
  const merchBal = await provider.getBalance(merchant.address);
  console.log(`${label}: est gas ${est} est cost ${ethers.formatEther(est*price)} tBNB (cust bal ${ethers.formatEther(bal)}, merch bal ${ethers.formatEther(merchBal)})`);
  const tx = await contract[method](...args);
  const rc = await tx.wait();
  console.log(`${label}: tx ${tx.hash} gasUsed ${rc.gasUsed} status ${rc.status}`);
  return { tx, rc };
}

// fund merchant gas for anchorProof
{
  const tx = await customer.sendTransaction({ to: merchant.address, value: ethers.parseEther("0.00005") });
  await tx.wait();
  console.log("merchant gas funding tx", tx.hash);
}

// amounts: $2,800 total, 50/50, units = cents
const total = 280000n, deposit = 140000n, locked = 140000n;
let enc = await encrypt([total]);
console.log("topUp encrypted handle", enc.encryptedValues[0]);
await send("topUp", cCust, "topUp", [enc.encryptedValues[0], enc.inputProof]);
console.log("customer confidential balance handle", await cCust.confidentialBalanceOf(customer.address));

const invoice = { merchant: merchant.address, job: "Confidential milestone invoice demo (BSC testnet)", total_usd: 2800, deposit_usd: 1400, balance_usd: 1400 };
const invoiceHash = "0x" + crypto.createHash("sha256").update(JSON.stringify(invoice)).digest("hex");
const deadline = Math.floor(Date.now()/1000) + 14*86400;
const disputeWindow = 72*3600;
console.log("invoiceHash", invoiceHash);
const { rc } = await send("createJob", cCust, "createJob", [merchant.address, invoiceHash, deadline, disputeWindow]);
let id = null;
for (const l of rc.logs) { try { const p = cCust.interface.parseLog(l); if (p?.name === "JobCreated") id = p.args.id; } catch {} }
if (id === null) id = (await cCust.jobCount()) - 1n;
console.log("job id", id.toString());

enc = await encrypt([deposit, locked]);
console.log("fund encrypted handles", enc.encryptedValues);
await send("fund", cCust, "fund", [id, enc.encryptedValues[0], enc.encryptedValues[1], enc.inputProof]);
let j = await cCust.getJob(id);
console.log("after fund state", STATES[Number(j.state)], "deposit handle", j.deposit, "locked handle", j.locked);

const proofHash = "0x" + crypto.createHash("sha256").update("PaidOnProof proof-of-completion demo evidence " + new Date().toISOString()).digest("hex");
console.log("proofHash", proofHash);
await send("anchorProof", cMerch, "anchorProof", [id, proofHash]);
j = await cCust.getJob(id);
console.log("after anchor state", STATES[Number(j.state)], "proofHash onchain", j.proofHash);

await send("release", cCust, "release", [id]);
j = await cCust.getJob(id);
console.log("after release state", STATES[Number(j.state)], "deposit handle", j.deposit, "locked handle", j.locked);
console.log("merchant confidential balance handle", await cCust.confidentialBalanceOf(merchant.address));
console.log("customer confidential balance handle", await cCust.confidentialBalanceOf(customer.address));

// decrypt attempt (customer, ACL granted on deposit; locked now zero handle granted)
try {
  const pairs = [j.deposit, j.locked].map(h => ({ encryptedValue: h, contractAddress: CONTRACT }));
  const transportKeyPair = await fhevm.generateTransportKeyPair();
  const signedPermit = await fhevm.signDecryptionPermit({
    contractAddresses: [CONTRACT],
    startTimestamp: Math.floor(Date.now()/1000),
    durationSeconds: 7*24*3600,
    signerAddress: customer.address,
    signer: customer,
    transportKeyPair,
  });
  const values = await fhevm.decryptValuesFromPairs({ pairs, transportKeyPair, signedPermit });
  console.log("DECRYPT OK deposit/locked values:", values.map(v=>String(v.value)));
} catch (e) {
  console.log("DECRYPT FAILED:", e?.message || e);
}
console.log("final customer balance tBNB", ethers.formatEther(await provider.getBalance(customer.address)));
console.log("final merchant balance tBNB", ethers.formatEther(await provider.getBalance(merchant.address)));
console.log("RESULT jobId", id.toString(), "merchant", merchant.address, "invoiceHash", invoiceHash, "proofHash", proofHash);

// reputation check (v2+)
try {
  const rm = await cCust.getReputation(merchant.address);
  const rc = await cCust.getReputation(customer.address);
  console.log("merchant reputation", rm.toString());
  console.log("customer reputation", rc.toString());
} catch (e) { console.log("reputation unavailable (v1 contract):", e.shortMessage || e.message); }
