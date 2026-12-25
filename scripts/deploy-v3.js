// Deploy ConfidentialEscrowV3 (ERC-7984 cUSDCMock settlement) to BSC testnet.
// PRIVATE_KEY=0x... node scripts/deploy-v3.js [--estimate]
const solc = require("solc");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const CUSDC = "0xbD875FBC6048461f703691793049Da082CeF9e78"; // Zama official cUSDCMock, BSC testnet
const USDC = "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC";  // underlying USDCMock

async function main() {
  const root = path.join(__dirname, "..");
  const src = fs.readFileSync(path.join(root, "contracts/ConfidentialEscrowV3.sol"), "utf8");
  const input = {
    language: "Solidity",
    sources: { "ConfidentialEscrowV3.sol": { content: src } },
    settings: { optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode"] } } },
  };
  const findImports = (p) => {
    const f = path.join(root, "node_modules", p);
    return fs.existsSync(f) ? { contents: fs.readFileSync(f, "utf8") }
                            : { error: "not found: " + p };
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input), { import: findImports }));
  const errors = (out.errors || []).filter((e) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
  const c = out.contracts["ConfidentialEscrowV3.sol"].ConfidentialEscrowV3;

  const provider = new ethers.JsonRpcProvider(
    process.env.BSC_TESTNET_RPC || "https://bsc-testnet-dataseed.bnbchain.org");
  const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
  const bal = await provider.getBalance(wallet.address);
  const factory = new ethers.ContractFactory(c.abi, c.evm.bytecode.object, wallet);
  const deployTx = await factory.getDeployTransaction(CUSDC);
  const est = await provider.estimateGas({ ...deployTx, from: wallet.address });
  const price = (await provider.getFeeData()).gasPrice;
  console.log("deployer", wallet.address, "balance", ethers.formatEther(bal));
  console.log("deploy est gas", est.toString(), "cost", ethers.formatEther(est * price), "tBNB");
  if (process.argv.includes("--estimate")) return;
  if (bal < est * price) throw new Error("insufficient tBNB for deploy");
  const contract = await factory.deploy(CUSDC);
  const receipt = await contract.deploymentTransaction().wait();
  console.log("ConfidentialEscrowV3 deployed:", await contract.getAddress());
  console.log("token cUSDCMock:", CUSDC, "underlying USDCMock:", USDC);
  console.log("tx:", receipt.hash, "gasUsed:", receipt.gasUsed.toString());
  console.log("balance after:", ethers.formatEther(await provider.getBalance(wallet.address)));
}
main().catch((e) => { console.error(e.message || e); process.exit(1); });
