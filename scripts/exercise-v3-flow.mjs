// Exercise ConfidentialEscrowV3 with real ERC-7984 cUSDCMock on BSC testnet.
// CONTRACT_ADDRESS=0x... PRIVATE_KEY=0x... node scripts/exercise-v3-flow.mjs
import { ethers } from "ethers";
import { createFhevmClient, initFhevmRuntime, setFhevmRuntimeConfig } from "@fhevm/sdk/ethers";
import { bscTestnet, sepolia } from "@fhevm/sdk/chains";
import crypto from "node:crypto";

const CONTRACT = process.env.CONTRACT_ADDRESS;
if (!CONTRACT) throw new Error("set CONTRACT_ADDRESS (v3 deployment)");
const CUSDC = "0xbD875FBC6048461f703691793049Da082CeF9e78";
const USDC = "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC";
const RPC = "https://bsc-testnet-dataseed.bnbchain.org";
const provider = new ethers.JsonRpcProvider(RPC);
const customer = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
const merchant = ethers.Wallet.createRandom().connect(provider);
console.log("customer", customer.address, "merchant (disposable)", merchant.address);
console.log("balance tBNB", ethers.formatEther(await provider.getBalance(customer.address)));

setFhevmRuntimeConfig({ wasmAssetLoadMode: "embedded-base64" });
await initFhevmRuntime();
const fhevm = createFhevmClient({ provider, chain: bscTestnet,
  options: { keyVerification: { chain: sepolia,
    client: new ethers.JsonRpcProvider("https://ethereum-sepolia-rpc.publicnode.com") } } });

const escrow = new ethers.Contract(CONTRACT, [
  "function createJob(address,bytes32,uint64,uint64) returns (uint256)",
  "function fund(uint256,bytes32,bytes32,bytes)",
  "function anchorProof(uint256,bytes32)",
  "function release(uint256)",
  "function jobCount() view returns (uint256)",
  "function getJob(uint256) view returns (address,address,bytes32,bytes32,bytes32,bytes32,uint64,uint64,uint64,uint8)",
  "function getReputation(address) view returns (uint32,uint32,uint32,uint32,uint32,int64)",
  "event JobCreated(uint256 indexed id, address customer, address merchant, bytes32 invoiceHash)",
], customer);
const escrowM = escrow.connect(merchant);
const usdc = new ethers.Contract(USDC, [
  "function mint(address,uint256)", "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)"], customer);
const cusdc = new ethers.Contract(CUSDC, [
  "function wrap(address,uint256) returns (bytes32)",
  "function setOperator(address,uint48)",
  "function confidentialBalanceOf(address) view returns (bytes32)"], customer);

async function send(label, fn) {
  const tx = await fn(); const rc = await tx.wait();
  console.log(`${label}: tx ${tx.hash} gasUsed ${rc.gasUsed} status ${rc.status}`);
  return rc;
}

// $2,800 invoice, 6-decimal cUSDCMock units, 50/50
const total = 2800_000000n, half = 1400_000000n;
await send("merchant gas", () => customer.sendTransaction({ to: merchant.address, value: ethers.parseEther("0.00005") }));
await send("mint USDCMock", () => usdc.mint(customer.address, total));
await send("approve wrapper", () => usdc.approve(CUSDC, total));
await send("wrap -> cUSDCMock", () => cusdc.wrap(customer.address, total));
console.log("customer cUSDC handle", await cusdc.confidentialBalanceOf(customer.address));
await send("setOperator escrow", () => cusdc.setOperator(CONTRACT, 4102444800)); // until 2100

const invoiceHash = "0x" + crypto.createHash("sha256")
  .update(JSON.stringify({ merchant: merchant.address, total_usd: 2800, token: "cUSDCMock" })).digest("hex");
const rc = await send("createJob", () => escrow.createJob(
  merchant.address, invoiceHash, Math.floor(Date.now() / 1000) + 14 * 86400, 72 * 3600));
let id = (await escrow.jobCount()) - 1n;
console.log("job id", id.toString());

const enc = await fhevm.encryptValues({
  values: [{ type: "euint64", value: half }, { type: "euint64", value: half }],
  contractAddress: CONTRACT, userAddress: customer.address });
await send("fund (deposit->merchant, balance->escrow)",
  () => escrow.fund(id, enc.encryptedValues[0], enc.encryptedValues[1], enc.inputProof));
let j = await escrow.getJob(id);
console.log("after fund state", j[9].toString(), "deposit handle", j[2], "locked handle", j[3]);
console.log("escrow cUSDC handle", await cusdc.confidentialBalanceOf(CONTRACT));
console.log("merchant cUSDC handle", await cusdc.confidentialBalanceOf(merchant.address));

const proofHash = "0x" + crypto.createHash("sha256")
  .update("PaidOnProof v3 proof " + new Date().toISOString()).digest("hex");
await send("anchorProof", () => escrowM.anchorProof(id, proofHash));
await send("release (escrow->merchant)", () => escrow.release(id));
j = await escrow.getJob(id);
console.log("after release state", j[9].toString(), "locked handle", j[3]);
console.log("merchant reputation", (await escrow.getReputation(merchant.address)).toString());
console.log("customer reputation", (await escrow.getReputation(customer.address)).toString());
console.log("balance tBNB after", ethers.formatEther(await provider.getBalance(customer.address)));
