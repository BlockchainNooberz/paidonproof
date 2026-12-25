// PaidOnProof confidential frontend configuration.
//
// Set CONTRACT_ADDRESS after deploying ConfidentialEscrow to BSC testnet:
//   PRIVATE_KEY=0x<disposable-testnet-wallet> node scripts/deploy-confidential.js
// You can also override at runtime with ?contract=0x... in the URL, or paste
// the address into the app's config field (stored in localStorage).
// Empty address = demo mode (simulated, no chain calls).
window.PAIDONPROOF_CONFIG = {
  CONTRACT_ADDRESS: "0xe14f72c86E8D2A7e489ceCDA694555814B362380", // BSC testnet v3 (ERC-7984 cUSDCMock), deployed 2026-12-25
  CHAIN_ID: 97, // BSC testnet
  CHAIN_ID_HEX: "0x61",
  RPC_URL: "https://bsc-testnet-dataseed.bnbchain.org",
  EXPLORER_URL: "https://testnet.bscscan.com",
  RELAYER_URL: "https://relayer.testnet.zama.org",
  // v3 settles in Zama's ERC-7984 cUSDCMock (6 decimals).
  UNITS_PER_DOLLAR: 1000000,
  CUSDC_ADDRESS: "0xbD875FBC6048461f703691793049Da082CeF9e78",
  USDC_ADDRESS: "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC",
};
