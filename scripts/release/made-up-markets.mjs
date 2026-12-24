#!/usr/bin/env node
// Write made-up market files into a temporary copy of the site source, for
// test-deploy.sh and test-first-deploy.sh only.
// Usage: node scripts/release/made-up-markets.mjs <repository> <copy>
//
// Writes deployments/fresh.json and deployments/loan-evidence.json from the
// local loan fixture, and web/src/sandbox/market.testnet.json from the local
// sandbox fixture, with the public network's name and addresses. None of these
// addresses exists on testnet, so the copy must never be published.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [repository, copy] = process.argv.slice(2);
if (!repository || !copy) {
  console.error("Usage: node scripts/release/made-up-markets.mjs <repository> <copy>");
  process.exit(2);
}
if (existsSync(path.join(copy, "scripts/testnet/fresh.env"))) {
  console.error(`${copy} holds the live market's records; made-up files only go into a stripped copy`);
  process.exit(2);
}

const read = (file) => JSON.parse(readFileSync(path.join(repository, file), "utf8"));
const write = (file, value) =>
  writeFileSync(path.join(copy, file), `${JSON.stringify(value, null, 2)}\n`);
const testnet = {
  network: "testnet",
  networkPassphrase: "Test SDF Network ; September 2015",
  rpcUrl: "https://soroban-testnet.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
};

const evidence = read("web/src/lib/fixtures/loan-evidence-local.json");
delete evidence.fixtureNote;
evidence.network = "testnet";
// A release build only accepts evidence from the released contract files.
const { templates } = read("deployments/release.json");
for (const name of Object.keys(evidence.wasmHashes)) {
  evidence.wasmHashes[name] = templates[name === "governor" ? "poolGovernor" : name].sha256;
}
write("deployments/loan-evidence.json", evidence);
write("deployments/fresh.json", {
  ...testnet,
  contracts: evidence.contracts,
  loans: [],
  titleEscrows: [],
});
write("web/src/sandbox/market.testnet.json", {
  ...read("web/test-fixtures/sandbox-market.local.json"),
  ...testnet,
  friendbotUrl: "https://friendbot.stellar.org",
});
