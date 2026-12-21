// Deploy ConfidentialEscrow to BSC testnet (chain 97).
// Usage:
//   npm i @fhevm/solidity@0.14 solc@0.8.28 ethers@6
//   PRIVATE_KEY=0x... node scripts/deploy-confidential.js
// Use a disposable testnet wallet funded from the BNB Chain faucet.
// Never put a real-funds key in the environment of a shared machine.
const solc = require("solc");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

async function main() {
  const root = path.join(__dirname, "..");
  const src = fs.readFileSync(path.join(root, "contracts/ConfidentialEscrow.sol"), "utf8");
  const input = {
    language: "Solidity",
    sources: { "ConfidentialEscrow.sol": { content: src } },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode"] } },
    },
  };
  const findImports = (p) => {
    const f = path.join(root, "node_modules", p);
    return fs.existsSync(f)
      ? { contents: fs.readFileSync(f, "utf8") }
      : { error: "not found: " + p };
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input), { import: findImports }));
  const errors = (out.errors || []).filter((e) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
  const c = out.contracts["ConfidentialEscrow.sol"].ConfidentialEscrow;

  const rpc = process.env.BSC_TESTNET_RPC || "https://bsc-testnet-dataseed.bnbchain.org";
  const provider = new ethers.JsonRpcProvider(rpc);
  const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
  console.log("deployer:", wallet.address);
  console.log("balance (tBNB):", ethers.formatEther(await provider.getBalance(wallet.address)));

  const factory = new ethers.ContractFactory(c.abi, c.evm.bytecode.object, wallet);
  const contract = await factory.deploy();
  const receipt = await contract.deploymentTransaction().wait();
  console.log("ConfidentialEscrow deployed:", await contract.getAddress());
  console.log("tx:", receipt.hash);
}

main().catch((e) => { console.error(e); process.exit(1); });
