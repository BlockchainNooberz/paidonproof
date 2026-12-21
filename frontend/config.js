// PaidOnProof confidential frontend configuration.
//
// Set CONTRACT_ADDRESS after deploying ConfidentialEscrow to BSC testnet:
//   PRIVATE_KEY=0x<disposable-testnet-wallet> node scripts/deploy-confidential.js
// You can also override at runtime with ?contract=0x... in the URL, or paste
// the address into the app's config field (stored in localStorage).
// Empty address = demo mode (simulated, no chain calls).
window.PAIDONPROOF_CONFIG = {
  CONTRACT_ADDRESS: "0xAF33027dC7Af59055a69f3EA67B9Bb2a1360B5d3", // BSC testnet, deployed 2026-12-20
  CHAIN_ID: 97, // BSC testnet
  CHAIN_ID_HEX: "0x61",
  RPC_URL: "https://bsc-testnet-dataseed.bnbchain.org",
  EXPLORER_URL: "https://testnet.bscscan.com",
  RELAYER_URL: "https://relayer.testnet.zama.org",
  // Amounts are euint64 base units. The UI treats 1 unit = 1 cent, so a
  // $2,800 invoice is 280000 units. Production would use a confidential
  // stablecoin's own decimals (ERC-7984).
  UNITS_PER_DOLLAR: 100,
};
