// PaidOnProof Confidential frontend — Zama FHE milestone escrow on BSC testnet.
// Static app, no build step. Amounts are encrypted in the browser with
// @fhevm/sdk@0.14.10 (bscTestnet preset) before any transaction is sent.
// Without a contract address (or wallet) it runs in clearly-labeled demo mode.
//
// v3: settlement in Zama ERC-7984 cUSDCMock. Mint USDCMock -> wrap ->
// setOperator(escrow) -> fund pulls via confidentialTransferFrom.
// Honest limits: testnet mock token (no real value), unaudited.

const CFG = window.PAIDONPROOF_CONFIG || {};
const STATES = ["Created", "Funded", "ProofAnchored", "Released", "Refunded", "Disputed"];
const ABI = [
  "function createJob(address merchant, bytes32 invoiceHash, uint64 deadline, uint64 disputeWindow) returns (uint256)",
  "function fund(uint256 id, bytes32 encDeposit, bytes32 encBalance, bytes inputProof)",
  "function anchorProof(uint256 id, bytes32 proofHash)",
  "function release(uint256 id)",
  "function dispute(uint256 id)",
  "function refund(uint256 id)",
  "function jobCount() view returns (uint256)",
  "function getJob(uint256 id) view returns (address customer, address merchant, bytes32 deposit, bytes32 locked, bytes32 invoiceHash, bytes32 proofHash, uint64 deadline, uint64 disputeWindow, uint64 proofAt, uint8 state)",
  "function confidentialBalanceOf(address account) view returns (bytes32)",
  "function getReputation(address account) view returns (uint32 jobsCompleted, uint32 jobsDisputed, uint32 jobsRefunded, uint32 jobsPaid, uint32 disputesRaised, int64 score)",
  "event JobCreated(uint256 indexed id, address customer, address merchant, bytes32 invoiceHash)",
];

const $ = (id) => document.getElementById(id);
const logEl = $("log");
function log(msg, cls = "") {
  const line = document.createElement("div");
  if (cls) line.className = cls;
  line.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}

// ---------------------------------------------------------------- state
let ethers = null;          // loaded lazily from CDN
let provider = null, signer = null, account = null;
let fhevm = null;           // @fhevm/sdk client, created on first encrypt
let demoJob = null;         // simulated job in demo mode
let proofHash = null;

function contractAddress() {
  const fromUrl = new URLSearchParams(location.search).get("contract");
  return (fromUrl || localStorage.getItem("pop_contract") ||
          $("contractAddr").value.trim() || CFG.CONTRACT_ADDRESS || "").trim();
}
function isDemo() {
  return !/^0x[0-9a-fA-F]{40}$/.test(contractAddress());
}
function refreshMode() {
  const demo = isDemo();
  const badge = $("modeBadge");
  badge.textContent = demo
    ? "DEMO MODE — simulated, no chain calls"
    : `LIVE TESTNET — contract ${contractAddress().slice(0, 10)}…`;
  badge.className = "badge" + (demo ? " demo" : "");
  return demo;
}

// ---------------------------------------------------------------- utils
async function sha256Hex(data) {
  const buf = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return "0x" + [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}
function split() {
  const total = parseFloat($("total").value) || 0;
  const pct = Math.min(99, Math.max(1, parseFloat($("pct").value) || 50));
  const deposit = Math.round(total * pct) / 100;
  const balance = Math.round((total - deposit) * 100) / 100;
  return { total, pct, deposit, balance };
}
function renderSplit() {
  const s = split();
  $("splitOut").textContent =
    `Deposit $${s.deposit.toFixed(2)} to merchant at funding · ` +
    `$${s.balance.toFixed(2)} locked until proof. Amounts encrypted before sending.`;
}
function units(dollars) {
  return BigInt(Math.round(dollars * (CFG.UNITS_PER_DOLLAR || 100)));
}
async function loadEthers() {
  if (!ethers) ethers = await import("ethers");
  return ethers;
}
async function getContract(withSigner = true) {
  const e = await loadEthers();
  const runner = withSigner && signer ? signer
    : provider || new e.JsonRpcProvider(CFG.RPC_URL);
  return new e.Contract(contractAddress(), ABI, runner);
}

// ---------------------------------------------------------------- wallet
async function connectWallet() {
  if (!window.ethereum) {
    log("No injected wallet found. Install MetaMask (or use demo mode).", "warn");
    return;
  }
  const e = await loadEthers();
  provider = new e.BrowserProvider(window.ethereum);
  try {
    await provider.send("wallet_switchEthereumChain",
      [{ chainId: CFG.CHAIN_ID_HEX || "0x61" }]);
  } catch (err) {
    if (err && (err.code === 4902 || /Unrecognized chain/i.test(err.message || ""))) {
      await provider.send("wallet_addEthereumChain", [{
        chainId: CFG.CHAIN_ID_HEX || "0x61",
        chainName: "BNB Smart Chain Testnet",
        nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 },
        rpcUrls: [CFG.RPC_URL],
        blockExplorerUrls: [CFG.EXPLORER_URL],
      }]);
    } else if (err && err.code !== 4001) {
      log(`Chain switch note: ${err.message || err}`, "warn");
    }
  }
  signer = await provider.getSigner();
  account = await signer.getAddress();
  const net = await provider.getNetwork();
  $("walletStatus").textContent =
    `${account} · chain ${net.chainId}` +
    (Number(net.chainId) === (CFG.CHAIN_ID || 97) ? "" : " (switch to BSC testnet 97!)");
  log(`Wallet connected: ${account} on chain ${net.chainId}`, "ok");
  if (!$("merchant").value) $("merchant").placeholder = "merchant address (not your own)";
}

// ---------------------------------------------------------------- FHE
// Verified against @fhevm/sdk@0.14.10 type definitions:
//   import { createFhevmClient, initFhevmRuntime } from "@fhevm/sdk/ethers"
//   import { bscTestnet } from "@fhevm/sdk/chains"  (relayer preset built in)
//   client.encryptValues({ values:[{type:"euint64",value}], contractAddress, userAddress })
//     -> { encryptedValues, inputProof }
async function getFhevm() {
  if (fhevm) return fhevm;
  if (!provider) throw new Error("Connect wallet first (encryption needs your address).");
  log("Loading Zama FHE SDK (WASM + relayer keys)…");
  const [{ createFhevmClient, initFhevmRuntime, setFhevmRuntimeConfig },
         { bscTestnet, sepolia }] = await Promise.all([
    import("@fhevm/sdk/ethers"),
    import("@fhevm/sdk/chains"),
  ]);
  setFhevmRuntimeConfig({ wasmAssetLoadMode: "embedded-base64" });
  await initFhevmRuntime();
  // BSC testnet has no KMSGeneration contract; the SDK verifies the FHE
  // public key/CRS against Ethereum Sepolia (same Zama testnet relayer).
  const e = await loadEthers();
  const sepoliaProvider = new e.JsonRpcProvider(
    CFG.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com");
  fhevm = createFhevmClient({
    provider, chain: bscTestnet,
    options: { keyVerification: { chain: sepolia, client: sepoliaProvider } },
  });
  log("FHE client ready (bscTestnet preset, relayer " + (CFG.RELAYER_URL || "") + ").", "ok");
  return fhevm;
}
async function encryptAmounts(amountsUnits) {
  const client = await getFhevm();
  const { encryptedValues, inputProof } = await client.encryptValues({
    values: amountsUnits.map((v) => ({ type: "euint64", value: v })),
    contractAddress: contractAddress(),
    userAddress: account,
  });
  return { handles: encryptedValues, inputProof };
}

// ---------------------------------------------------------------- demo
function demoNote(action) {
  log(`DEMO (simulated): ${action}`, "warn");
}
function renderJob(job, source) {
  const rows = [
    ["Source", source],
    ["State", STATES[job.state] ?? job.state],
    ["Customer", job.customer],
    ["Merchant", job.merchant],
    ["Invoice hash (public)", job.invoiceHash],
    ["Proof hash (public)", job.proofHash || "—"],
    ["Deposit amount", "🔒 encrypted (euint64 handle " +
      String(job.deposit).slice(0, 18) + "…)"],
    ["Locked balance", "🔒 encrypted (euint64 handle " +
      String(job.locked).slice(0, 18) + "…)"],
    ["Deadline", job.deadline ? new Date(Number(job.deadline) * 1000).toLocaleString() : "—"],
    ["Dispute window (s)", String(job.disputeWindow ?? "—")],
  ];
  $("jobOut").innerHTML = "<table>" + rows.map(
    ([k, v]) => `<tr><td>${k}</td><td><code>${v}</code></td></tr>`).join("") + "</table>";
}

async function lookupReputation(addr) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(addr || "")) return null;
  if (refreshMode()) return { jobsCompleted: 3, jobsDisputed: 0, jobsRefunded: 0,
    jobsPaid: 1, disputesRaised: 0, score: 36, demo: true };
  try {
    const c = await getContract();
    const r = await c.getReputation(addr);
    return { jobsCompleted: Number(r.jobsCompleted), jobsDisputed: Number(r.jobsDisputed),
      jobsRefunded: Number(r.jobsRefunded), jobsPaid: Number(r.jobsPaid),
      disputesRaised: Number(r.disputesRaised), score: Number(r.score) };
  } catch { return null; } // v1 contract has no reputation
}
function repBadge(r) {
  if (!r) return "reputation: —";
  return `⭐ score ${r.score} · ${r.jobsCompleted} completed · ${r.jobsDisputed} disputed · ${r.jobsRefunded} refunded${r.demo ? " (demo)" : ""}`;
}
async function showMerchantRep() {
  const r = await lookupReputation($("merchant").value.trim());
  $("merchantRep").textContent = repBadge(r);
}

// ---------------------------------------------------------------- actions
async function topUp() {
  const s = split();
  if (refreshMode()) {
    demoNote(`mint USDCMock -> wrap ${units(s.total)} cUSDCMock units -> setOperator(escrow).`);
    return;
  }
  if (!signer) return log("Connect wallet first.", "bad");
  const e = await loadEthers();
  const usdc = new e.Contract(CFG.USDC_ADDRESS, [
    "function mint(address,uint256)", "function approve(address,uint256) returns (bool)"], signer);
  const cusdc = new e.Contract(CFG.CUSDC_ADDRESS, [
    "function wrap(address,uint256) returns (bytes32)",
    "function setOperator(address,uint48)"], signer);
  const amt = units(s.total);
  log("Minting USDCMock (public test token)…");
  await (await usdc.mint(account, amt)).wait();
  await (await usdc.approve(CFG.CUSDC_ADDRESS, amt)).wait();
  log("Wrapping into confidential cUSDCMock (ERC-7984)…");
  await (await cusdc.wrap(account, amt)).wait();
  await (await cusdc.setOperator(contractAddress(), 4102444800)).wait();
  log("Wrapped + escrow set as operator. Ready to fund — amounts encrypted.", "ok");
}

async function createAndFund() {
  const s = split();
  const merchant = $("merchant").value.trim();
  const invoice = {
    merchant, job: $("jobDesc").value, total_usd: s.total,
    deposit_usd: s.deposit, balance_usd: s.balance,
  };
  const invoiceHash = await sha256Hex(JSON.stringify(invoice));
  const deadline = Math.floor(Date.now() / 1000) +
    (parseFloat($("deadlineDays").value) || 14) * 86400;
  const disputeWindow = Math.round((parseFloat($("disputeHours").value) || 72) * 3600);

  if (refreshMode()) {
    demoJob = {
      customer: account || "0xDEMO_CUSTOMER", merchant: merchant || "0xDEMO_MERCHANT",
      deposit: "0x" + "de".repeat(32), locked: "0x" + "10".repeat(32),
      invoiceHash, proofHash: "0x" + "00".repeat(32),
      deadline, disputeWindow, proofAt: 0, state: 1,
    };
    $("jobId").value = 0;
    demoNote(`createJob + fund: $${s.deposit} deposit / $${s.balance} locked, ` +
      `invoice hash ${invoiceHash.slice(0, 18)}… Amounts would be euint64 ciphertexts.`);
    renderJob(demoJob, "DEMO — simulated");
    return;
  }
  if (!signer) return log("Connect wallet first.", "bad");
  if (!/^0x[0-9a-fA-F]{40}$/.test(merchant)) return log("Enter a valid merchant address.", "bad");
  const c = await getContract();
  log("Creating job (hashes + parties public, amounts not yet sent)…");
  const tx1 = await c.createJob(merchant, invoiceHash, deadline, disputeWindow);
  const receipt = await tx1.wait();
  let id = null;
  for (const l of receipt.logs) {
    try {
      const parsed = c.interface.parseLog(l);
      if (parsed && parsed.name === "JobCreated") id = parsed.args.id;
    } catch { /* not our event */ }
  }
  if (id === null) id = (await c.jobCount()) - 1n;
  $("jobId").value = id.toString();
  log(`Job ${id} created. Encrypting deposit + balance in browser…`);
  const { handles, inputProof } =
    await encryptAmounts([units(s.deposit), units(s.balance)]);
  const tx2 = await c.fund(id, handles[0], handles[1], inputProof);
  log(`fund tx ${tx2.hash} — waiting…`);
  await tx2.wait();
  log("Funded. Deposit credited to merchant, balance locked — amounts encrypted.", "ok");
  await refreshJob();
}

async function refreshJob() {
  const id = $("jobId").value;
  if (refreshMode()) {
    if (demoJob) renderJob(demoJob, "DEMO — simulated");
    else log("Demo: create + fund an invoice first.", "warn");
    return;
  }
  const c = await getContract(false);
  const j = await c.getJob(id);
  renderJob({
    customer: j.customer, merchant: j.merchant, deposit: j.deposit,
    locked: j.locked, invoiceHash: j.invoiceHash, proofHash: j.proofHash,
    deadline: j.deadline, disputeWindow: j.disputeWindow, state: Number(j.state),
  }, `BSC testnet contract ${contractAddress()}`);
}

async function jobAction(name) {
  const id = $("jobId").value;
  if (refreshMode()) {
    if (!demoJob) return log("Demo: create + fund an invoice first.", "warn");
    if (name === "anchorProof") {
      if (!proofHash) return log("Choose a proof file first so it can be hashed.", "bad");
      demoJob.proofHash = proofHash; demoJob.state = 2;
    } else if (name === "release") demoJob.state = 3;
    else if (name === "dispute") demoJob.state = 5;
    else if (name === "refund") demoJob.state = 4;
    demoNote(`${name}(job ${id}) → state ${STATES[demoJob.state]}`);
    renderJob(demoJob, "DEMO — simulated");
    return;
  }
  if (!signer) return log("Connect wallet first.", "bad");
  const c = await getContract();
  const tx = name === "anchorProof"
    ? await c.anchorProof(id, proofHash || (() => { throw new Error("Choose a proof file first."); })())
    : await c[name](id);
  log(`${name} tx ${tx.hash} — waiting…`);
  await tx.wait();
  log(`${name} confirmed.`, "ok");
  await refreshJob();
}

// Party-only decryption via relayer permit (SDK 0.14.10 API):
// generateTransportKeyPair + signDecryptionPermit + decryptValuesFromPairs.
async function decryptMine() {
  if (refreshMode()) {
    $("decryptOut").textContent =
      "Demo mode: in live mode only the customer/merchant (ACL-granted) can decrypt " +
      "their amounts here; everyone else sees handles only.";
    return;
  }
  if (!signer) return log("Connect wallet first.", "bad");
  const client = await getFhevm();
  const c = await getContract(false);
  const j = await c.getJob($("jobId").value);
  const pairs = [j.deposit, j.locked].map((h) => ({
    encryptedValue: h, contractAddress: contractAddress(),
  }));
  const transportKeyPair = await client.generateTransportKeyPair();
  const signedPermit = await client.signDecryptionPermit({
    contractAddresses: [contractAddress()],
    startTimestamp: Math.floor(Date.now() / 1000),
    durationSeconds: 7 * 24 * 3600,
    signerAddress: account,
    signer,
    transportKeyPair,
  });
  const values = await client.decryptValuesFromPairs({
    pairs, transportKeyPair, signedPermit,
  });
  const fmt = (v) => "$" + (Number(v?.value ?? v) / (CFG.UNITS_PER_DOLLAR || 100)).toFixed(2);
  $("decryptOut").innerHTML =
    `Deposit: <b>${fmt(values[0])}</b> · Locked: <b>${fmt(values[1])}</b> ` +
    `<span class="muted">(decrypted locally; cleartext never went on-chain)</span>`;
}

// ---------------------------------------------------------------- wiring
function guard(fn) {
  return async () => {
    try { await fn(); }
    catch (err) { log(`Error: ${err?.shortMessage || err?.message || err}`, "bad"); }
  };
}
$("connectBtn").onclick = guard(connectWallet);
$("merchant").addEventListener("change", () => showMerchantRep());
$("saveContractBtn").onclick = () => {
  localStorage.setItem("pop_contract", $("contractAddr").value.trim());
  log(refreshMode() ? "No valid contract address — demo mode."
                    : `Using contract ${contractAddress()}`);
};
$("topUpBtn").onclick = guard(topUp);
$("createFundBtn").onclick = guard(createAndFund);
$("refreshBtn").onclick = guard(refreshJob);
$("anchorBtn").onclick = guard(() => jobAction("anchorProof"));
$("releaseBtn").onclick = guard(() => jobAction("release"));
$("disputeBtn").onclick = guard(() => jobAction("dispute"));
$("refundBtn").onclick = guard(() => jobAction("refund"));
$("decryptBtn").onclick = guard(decryptMine);
$("total").oninput = renderSplit;
$("pct").oninput = renderSplit;
$("proofFile").onchange = async (ev) => {
  const file = ev.target.files[0];
  if (!file) return;
  proofHash = await sha256Hex(await file.arrayBuffer());
  $("proofHashOut").innerHTML =
    `Proof SHA-256 (file stays in your browser): <code>${proofHash}</code>`;
};

const preset = contractAddress();
if (preset) $("contractAddr").value = preset;
renderSplit();
log(refreshMode()
  ? "Demo mode: no contract address configured. Flow is simulated and labeled."
  : `Live testnet mode: contract ${preset}`);
