#!/usr/bin/env node
// Scenario and verification helpers for long-redeem.sh. Uses the keeper's
// compiled contract bindings in keeper/dist, so run `npm run build` first.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { Client as ContractClient } from "@stellar/stellar-sdk/contract";
import { Server } from "@stellar/stellar-sdk/rpc";
import { Client as CoverClient } from "../../dist/contracts/cover.js";
import { Client as EscrowClient, Status } from "../../dist/contracts/covered-escrow.js";
import { Client as PoolClient } from "../../dist/contracts/pool.js";
import { positionAmount, readRedeemRequests } from "../../dist/chain.js";
import {
  debtFromPosition,
  noteCollateralFromPosition,
  orphansFrom,
} from "../../dist/domain.js";

const ONE = 10_000_000n;
const PASS = "Standalone Network ; February 2017";
const DAY_IN_LEDGERS = 17_280;

function fail(message) {
  throw new Error(message);
}

function loadJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function serialize(value) {
  return JSON.stringify(
    value,
    (_key, item) => (typeof item === "bigint" ? item.toString() : item),
    2,
  );
}

function serializeLine(value) {
  return JSON.stringify(value, (_key, item) =>
    typeof item === "bigint" ? item.toString() : item,
  );
}

function loadLocal(localDir) {
  return {
    deployment: loadJson(path.join(localDir, "deployment.json")),
    keys: loadJson(path.join(localDir, "keys.json")),
    state: loadJson(path.join(localDir, "scenario.json")),
  };
}

function saveState(localDir, state) {
  writeFileSync(path.join(localDir, "scenario.json"), `${serialize(state)}\n`);
}

function serverFor(deployment) {
  return new Server(deployment.rpcUrl, { allowHttp: deployment.rpcUrl.startsWith("http://") });
}

function clientOptions(deployment, contractId, signer) {
  const base = {
    contractId,
    rpcUrl: deployment.rpcUrl,
    networkPassphrase: deployment.networkPassphrase,
    allowHttp: deployment.rpcUrl.startsWith("http://"),
  };
  if (!signer) return base;
  return {
    ...base,
    publicKey: signer.publicKey(),
    signTransaction: signer,
    signAuthEntry: signer,
  };
}

function checkDeployment(deployment) {
  if (deployment.network !== "local") {
    fail(`deployment network is ${deployment.network}, expected local`);
  }
  if (deployment.networkPassphrase !== PASS) {
    fail(`unexpected network passphrase: ${deployment.networkPassphrase}`);
  }
}

async function send(tx, label, state) {
  // Soroban simulation can under-report writable bytes for a Blend position
  // update (the chain enforces the declared footprint). Add headroom before
  // signing, matching the integration test.
  const simulationData = tx.simulationData;
  const resources = simulationData.transactionData.resources();
  resources.writeBytes(resources.writeBytes() + 512);
  resources.instructions(resources.instructions() + 50_000);
  const sent = await tx.signAndSend();
  const status = sent.getTransactionResponse?.status;
  const hash = sent.sendTransactionResponse?.hash;
  if (status !== "SUCCESS" || !hash) {
    fail(`${label} failed: status=${status ?? "unknown"} hash=${hash ?? "none"}`);
  }
  if (!/^[0-9a-f]{64}$/.test(hash)) fail(`${label} returned a bad hash ${hash}`);
  const ledger = sent.getTransactionResponse?.ledger ?? null;
  console.log(`[long-redeem] ${label} tx=${hash} ledger=${ledger ?? "unknown"}`);
  if (state) state.hashes[label] = hash;
  return { hash, result: sent.result, ledger };
}

async function readGatedBalance(deployment, holder) {
  const token = await ContractClient.from(
    clientOptions(deployment, deployment.contracts.gated),
  );
  const tx = await token.balance({ id: holder });
  return tx.result;
}

async function openLoan(ctx, label, reserve, collateral, borrow, maturity) {
  const { deployment, buyer, borrower, issuer, state } = ctx;
  const coverAsBuyer = new CoverClient(
    clientOptions(deployment, deployment.contracts.cover, buyer),
  );
  const tx = await coverAsBuyer.open_loan({
    borrower: borrower.publicKey(),
    buyer: buyer.publicKey(),
    reserve,
    maturity,
  });
  const needed = tx.needsNonInvokerSigningBy();
  console.log(`[long-redeem] ${label} extra auth signers: ${needed.join(",") || "none"}`);
  const signers = new Map([
    [borrower.publicKey(), borrower],
    [buyer.publicKey(), buyer],
  ]);
  for (const address of needed) {
    const signer = signers.get(address);
    if (!signer) fail(`${label}: unexpected auth signer ${address}`);
    await tx.signAuthEntries({ address, signAuthEntry: signer });
  }
  const opened = await send(tx, `${label}_open_loan`, state);
  const escrow = opened.result;
  const gatedAsIssuer = await ContractClient.from(
    clientOptions(deployment, deployment.contracts.gated, issuer),
  );
  await send(
    await gatedAsIssuer.set_authorized({ id: escrow, authorize: true }),
    `${label}_authorize_escrow`,
    state,
  );
  const escrowAsBorrower = new EscrowClient(
    clientOptions(deployment, escrow, borrower),
  );
  const openEscrow = await escrowAsBorrower.open({
    collateral_amount: collateral,
    borrow_amount: borrow,
  });
  const openSigners = new Map([
    [borrower.publicKey(), borrower],
    [buyer.publicKey(), buyer],
  ]);
  for (const address of openEscrow.needsNonInvokerSigningBy()) {
    const signer = openSigners.get(address);
    if (!signer) fail(`${label}_open: unexpected auth signer ${address}`);
    await openEscrow.signAuthEntries({ address, signAuthEntry: signer });
  }
  await send(openEscrow, `${label}_open`, state);
  return escrow;
}

async function prepare(localDir) {
  const deployment = loadJson(path.join(localDir, "deployment.json"));
  const keys = loadJson(path.join(localDir, "keys.json"));
  checkDeployment(deployment);

  const admin = Keypair.fromSecret(keys.admin.secret);
  const issuer = Keypair.fromSecret(keys.issuer.secret);
  const borrower = Keypair.fromSecret(keys.borrower.secret);
  const buyer = Keypair.fromSecret(keys.buyer.secret);
  const liquidator = Keypair.fromSecret(keys.liquidator.secret);
  if (liquidator.publicKey() !== deployment.roles.liquidator) {
    fail("liquidator key does not match deployment role");
  }

  const server = serverFor(deployment);
  const latest = await server.getLatestLedger();
  const now = BigInt(latest.closeTime);
  const farMaturity = now + 30n * 24n * 60n * 60n;
  const state = {
    startedAt: new Date().toISOString(),
    hashes: {},
  };

  const ctx = { deployment, issuer, borrower, buyer, state };
  const loan1 = await openLoan(
    ctx,
    "loan1",
    1_000n * ONE,
    1_000n * ONE,
    850n * ONE,
    farMaturity,
  );
  state.loan1 = loan1;
  state.holder = liquidator.publicKey();

  const poolAsLiquidator = new PoolClient(
    clientOptions(deployment, deployment.contracts.pool, liquidator),
  );
  const supplyCollateral = {
    request_type: 2,
    address: deployment.contracts.usdc,
    amount: 2_000n * ONE,
  };
  await send(
    await poolAsLiquidator.submit({
      from: liquidator.publicKey(),
      spender: liquidator.publicKey(),
      to: liquidator.publicKey(),
      requests: [supplyCollateral],
    }),
    "liquidator_supply_collateral",
    state,
  );

  const oracle = await ContractClient.from(
    clientOptions(deployment, deployment.contracts.oracle, admin),
  );
  const oracleDecimals = Number((await oracle.decimals()).result);
  if (oracleDecimals !== 14) fail(`oracle decimals ${oracleDecimals}, expected 14`);
  const oracleOne = 10n ** BigInt(oracleDecimals);
  await send(
    await oracle.set_price_stable({
      prices: [oracleOne, (oracleOne * 9n) / 10n],
    }),
    "oracle_price_drop",
    state,
  );

  let auctionTx = null;
  for (let percent = 100; percent >= 1; percent -= 1) {
    try {
      auctionTx = await poolAsLiquidator.new_auction({
        auction_type: 0,
        user: loan1,
        bid: [deployment.contracts.usdc],
        lot: [deployment.contracts.note],
        percent,
      });
      console.log(`[long-redeem] liquidation auction accepted at percent=${percent}`);
      break;
    } catch {
      // Blend requires a percentage whose post-liquidation health is valid.
    }
  }
  if (!auctionTx) fail("no liquidation percentage was accepted");
  const auctionSent = await send(auctionTx, "new_auction", state);
  const auctionBlock = Number(auctionSent.result.block);

  const waitStart = Date.now();
  for (;;) {
    const head = await server.getLatestLedger();
    if (head.sequence >= auctionBlock + 5) break;
    if (Date.now() - waitStart > 120_000) {
      fail(`timed out waiting for auction block ${auctionBlock} + 5`);
    }
    await new Promise((resolve) => setTimeout(resolve, 700));
  }

  const fillHalf = {
    request_type: 6,
    address: loan1,
    amount: 50n,
  };
  await send(
    await poolAsLiquidator.submit({
      from: liquidator.publicKey(),
      spender: liquidator.publicKey(),
      to: liquidator.publicKey(),
      requests: [fillHalf],
    }),
    "fill_partial_auction",
    state,
  );

  const coverRead = new CoverClient(
    clientOptions(deployment, deployment.contracts.cover),
  );
  const poolRead = new PoolClient(clientOptions(deployment, deployment.contracts.pool));
  const escrowRead = new EscrowClient(clientOptions(deployment, loan1));
  const [loanBefore, positions, outstanding, noteReserve, liveAuction] = await Promise.all([
    escrowRead.loan().then((tx) => tx.result),
    poolRead.get_positions({ address: loan1 }).then((tx) => tx.result),
    coverRead.outstanding({ escrow: loan1 }).then((tx) => tx.result),
    poolRead.get_reserve({ asset: deployment.contracts.note }).then((tx) => tx.result),
    poolRead.get_auction({ auction_type: 0, user: loan1 }).then((tx) => tx.result),
  ]);
  const bTokens = positionAmount(positions.collateral, noteReserve.config.index);
  const ownNote = noteCollateralFromPosition(bTokens, noteReserve.data.b_rate);
  const orphansBefore = orphansFrom(outstanding, ownNote);
  if (loanBefore.status !== Status.Open) fail("loan1 is not Open after partial fill");
  if (Number(liveAuction.block) !== auctionBlock) {
    fail(`live auction block ${liveAuction.block} != ${auctionBlock}`);
  }
  if (outstanding !== 1_000n * ONE) {
    fail(`unexpected outstanding ${outstanding}`);
  }
  if (!(ownNote < outstanding)) fail("loan1 has no orphaned NOTE");
  if (!(orphansBefore > 0n && orphansBefore < 1_000n * ONE)) {
    fail(`unexpected orphan count ${orphansBefore}`);
  }

  state.auctionBlock = auctionBlock;
  state.outstanding = outstanding;
  state.ownNote = ownNote;
  state.orphansBefore = orphansBefore;
  saveState(localDir, state);
  console.log(
    `[long-redeem] prepared loan1=${loan1} holder=${state.holder} orphansBefore=${orphansBefore} auctionBlock=${auctionBlock}`,
  );
}

async function requestRedeem(localDir) {
  const { deployment, keys, state } = loadLocal(localDir);
  checkDeployment(deployment);

  const issuer = Keypair.fromSecret(keys.issuer.secret);
  const liquidator = Keypair.fromSecret(keys.liquidator.secret);
  const holder = liquidator.publicKey();
  if (holder !== state.holder) fail("liquidator key does not match prepared holder");

  const server = serverFor(deployment);
  const poolAsLiquidator = new PoolClient(
    clientOptions(deployment, deployment.contracts.pool, liquidator),
  );
  const poolRead = new PoolClient(clientOptions(deployment, deployment.contracts.pool));
  const coverRead = new CoverClient(
    clientOptions(deployment, deployment.contracts.cover),
  );

  const [usdcReserve, noteReserve, liquidatorPositions] = await Promise.all([
    poolRead.get_reserve({ asset: deployment.contracts.usdc }).then((tx) => tx.result),
    poolRead.get_reserve({ asset: deployment.contracts.note }).then((tx) => tx.result),
    poolRead.get_positions({ address: holder }).then((tx) => tx.result),
  ]);
  const liquidatorDebt = debtFromPosition(
    positionAmount(liquidatorPositions.liabilities, usdcReserve.config.index),
    usdcReserve.data.d_rate,
  );
  if (liquidatorDebt > 0n) {
    await send(
      await poolAsLiquidator.submit({
        from: holder,
        spender: holder,
        to: holder,
        requests: [
          {
            request_type: 5,
            address: deployment.contracts.usdc,
            amount: liquidatorDebt,
          },
        ],
      }),
      "liquidator_repay_debt",
      state,
    );
  }

  const gatedAsIssuer = await ContractClient.from(
    clientOptions(deployment, deployment.contracts.gated, issuer),
  );
  await send(
    await gatedAsIssuer.set_authorized({ id: holder, authorize: true }),
    "authorize_liquidator_gated",
    state,
  );

  const coverAsLiquidator = new CoverClient(
    clientOptions(deployment, deployment.contracts.cover, liquidator),
  );
  await send(
    await coverAsLiquidator.register_redeemer({ holder }),
    "register_redeemer",
    state,
  );

  const positionsAfterRepay = await poolRead
    .get_positions({ address: holder })
    .then((tx) => tx.result);
  const seizedBTokens = positionAmount(
    positionsAfterRepay.collateral,
    noteReserve.config.index,
  );
  const withdrawAmount =
    noteCollateralFromPosition(seizedBTokens, noteReserve.data.b_rate) * 2n;
  await send(
    await poolAsLiquidator.submit({
      from: holder,
      spender: holder,
      to: holder,
      requests: [
        {
          request_type: 3,
          address: deployment.contracts.note,
          amount: withdrawAmount,
        },
      ],
    }),
    "liquidator_withdraw_note",
    state,
  );

  const noteBalanceClient = await ContractClient.from(
    clientOptions(deployment, deployment.contracts.note),
  );
  const heldNote = (await noteBalanceClient.balance({ id: holder })).result;
  if (!(heldNote > 0n)) fail("liquidator holds no NOTE to redeem");

  const pooledNotes = (await coverRead.pooled_notes()).result;
  const pooledGated = (await coverRead.pooled_gated()).result;
  if (!(pooledNotes > 0n)) fail("shared redemption pool holds no NOTE");
  if (heldNote > pooledNotes) {
    fail(`held NOTE ${heldNote} exceeds pooled NOTE ${pooledNotes}`);
  }
  const expectedPayout = (heldNote * pooledGated) / pooledNotes;
  if (!(expectedPayout > 0n)) fail("expected pro-rata payout is zero");
  // Lock the payout floor at the exact expected pro-rata amount: the keeper
  // must not complete the request unless the holder receives that payout.
  const minPayout = expectedPayout;
  const gatedBalanceBefore = await readGatedBalance(deployment, holder);

  const requestSent = await send(
    await coverAsLiquidator.request_redeem({
      holder,
      amount: heldNote,
      min_payout: minPayout,
    }),
    "request_redeem",
    state,
  );
  if (requestSent.ledger === null) {
    fail("request_redeem transaction response did not include a ledger");
  }
  const requestLedger = requestSent.ledger;
  const readyLedger = requestLedger + DAY_IN_LEDGERS;

  const requests = await readRedeemRequests(server, deployment.contracts.cover, [holder]);
  if (requests.length !== 1) {
    fail(`expected one pending Redeem(holder) entry, found ${requests.length}`);
  }
  const stored = requests[0];
  if (
    stored.amount !== heldNote ||
    stored.minPayout !== minPayout ||
    stored.readyLedger !== readyLedger
  ) {
    fail(
      `stored request mismatch: amount=${stored.amount} min=${stored.minPayout} ready=${stored.readyLedger}`,
    );
  }
  const noteAfterRequest = (await noteBalanceClient.balance({ id: holder })).result;
  if (noteAfterRequest !== 0n) {
    fail(`holder NOTE balance after request_redeem is ${noteAfterRequest}, expected 0`);
  }

  state.heldNote = heldNote;
  state.pooledNotes = pooledNotes;
  state.pooledGated = pooledGated;
  state.expectedPayout = expectedPayout;
  state.minPayout = minPayout;
  state.gatedBalanceBefore = gatedBalanceBefore;
  state.requestLedger = requestLedger;
  state.readyLedger = readyLedger;
  state.requestStored = true;
  saveState(localDir, state);
  console.log(
    `[long-redeem] redeem request holder=${holder} amount=${heldNote} minPayout=${minPayout} expectedPayout=${expectedPayout} requestLedger=${requestLedger} readyLedger=${readyLedger} gatedBefore=${gatedBalanceBefore}`,
  );
}

async function recordOnce(localDir, logPath) {
  const state = loadJson(path.join(localDir, "scenario.json"));
  const log = readFileSync(logPath, "utf8");
  if (/result action=\w+ .*status=failed/.test(log)) {
    fail(`keeper once log contains a failed action; see ${logPath}`);
  }
  const found = {};
  const re =
    /result action=(\w+) (?:escrow|holder)=([A-Z0-9]+) tx=([0-9a-f]{64}) ledger=(\S+) status=SUCCESS/g;
  for (const match of log.matchAll(re)) {
    const [, action, subject, hash, ledger] = match;
    found[action] = {
      subject,
      hash,
      ledger: ledger === "unknown" ? null : Number(ledger),
    };
    state.hashes[`keeper_${action}`] = hash;
  }
  if (!found.sync_orphans || !found.settle) {
    fail(`keeper once log missing successful sync_orphans and settle; see ${logPath}`);
  }
  state.keeperOnce = found;
  saveState(localDir, state);
  console.log(
    `[long-redeem] keeper once sync_orphans=${found.sync_orphans.hash} settle=${found.settle.hash}`,
  );
}

async function status(localDir) {
  const { deployment, state } = loadLocal(localDir);
  const server = serverFor(deployment);
  const latest = await server.getLatestLedger();
  const [requests, gatedBalance] = await Promise.all([
    readRedeemRequests(server, deployment.contracts.cover, [state.holder]),
    readGatedBalance(deployment, state.holder),
  ]);
  const request = requests[0] ?? null;
  const readyLedger = Number(state.readyLedger);
  const out = {
    at: new Date().toISOString(),
    ledger: latest.sequence,
    readyLedger,
    remainingLedgers: Math.max(readyLedger - latest.sequence, 0),
    pending: request !== null,
    request: request
      ? {
          holder: request.holder,
          amount: request.amount,
          minPayout: request.minPayout,
          readyLedger: request.readyLedger,
        }
      : null,
    gatedBalance,
    gatedBalanceBefore: BigInt(state.gatedBalanceBefore),
    expectedPayout: BigInt(state.expectedPayout),
  };
  console.log(serializeLine(out));
}

async function verifyDelay(localDir, logPath) {
  const { deployment, state } = loadLocal(localDir);
  const readyLedger = Number(state.readyLedger);
  const log = readFileSync(logPath, "utf8");
  const line = log
    .split(/\r?\n/)
    .find(
      (candidate) =>
        candidate.includes("complete_redeem skipped") &&
        candidate.includes(`not ready until ledger ${readyLedger}`),
    );
  if (!line) {
    fail(`keeper log did not report complete_redeem skipped until ledger ${readyLedger}`);
  }
  if (/result action=complete_redeem .*status=success/i.test(log)) {
    fail("keeper unexpectedly sent complete_redeem during the delay check");
  }
  const server = serverFor(deployment);
  const latest = await server.getLatestLedger();
  const [requests, gatedBalance] = await Promise.all([
    readRedeemRequests(server, deployment.contracts.cover, [state.holder]),
    readGatedBalance(deployment, state.holder),
  ]);
  if (requests.length !== 1) fail("Redeem(holder) entry missing during delay check");
  if (latest.sequence >= readyLedger) {
    fail(`ledger ${latest.sequence} already reached ready ledger ${readyLedger}`);
  }
  const before = BigInt(state.gatedBalanceBefore);
  if (gatedBalance !== before) {
    fail(`holder GATED balance changed during delay check: ${before} -> ${gatedBalance}`);
  }
  state.delayCheck = {
    checkedAt: new Date().toISOString(),
    ledger: latest.sequence,
    readyLedger,
    remainingLedgers: readyLedger - latest.sequence,
    notReadyLine: line.trim(),
    pending: true,
    gatedBalance,
  };
  saveState(localDir, state);
  console.log(
    `[long-redeem] delay check PASS ledger=${latest.sequence} readyLedger=${readyLedger} remaining=${readyLedger - latest.sequence} gatedBalance=${gatedBalance}`,
  );
}

async function verifyComplete(localDir, txHash, logPath) {
  const { deployment, state } = loadLocal(localDir);
  const readyLedger = Number(state.readyLedger);
  const expectedPayout = BigInt(state.expectedPayout);
  const heldNote = BigInt(state.heldNote);
  const pooledNotes = BigInt(state.pooledNotes);
  const pooledGated = BigInt(state.pooledGated);
  const gatedBefore = BigInt(state.gatedBalanceBefore);

  const log = readFileSync(logPath, "utf8");
  const logLine = log
    .split(/\r?\n/)
    .find((candidate) =>
      candidate.includes(
        `result action=complete_redeem holder=${state.holder} tx=${txHash}`,
      ) && candidate.includes("status=SUCCESS"),
    );
  if (!logLine) {
    fail(`keeper watch log has no successful complete_redeem line for tx ${txHash}`);
  }

  const server = serverFor(deployment);
  const receipt = await server.getTransaction(txHash);
  if (receipt.status !== "SUCCESS") {
    fail(`complete_redeem receipt ${txHash} status is ${receipt.status}`);
  }
  const completionLedger = receipt.ledger;
  if (typeof completionLedger !== "number") {
    fail(`complete_redeem receipt ${txHash} has no ledger`);
  }
  const [requests, gatedAfter] = await Promise.all([
    readRedeemRequests(server, deployment.contracts.cover, [state.holder]),
    readGatedBalance(deployment, state.holder),
  ]);
  const paid = gatedAfter - gatedBefore;
  const proRata = (heldNote * pooledGated) / pooledNotes;
  const checks = {
    ok: false,
    txHash,
    completionLedger,
    requestLedger: Number(state.requestLedger),
    readyLedger,
    ledgerAtOrAfterReady: completionLedger >= readyLedger,
    redeemEntryRemoved: requests.length === 0,
    gatedBefore,
    gatedAfter,
    paid,
    expectedPayout,
    proRataFromRequestPool: proRata,
    payoutMatchesExpected: paid === expectedPayout && expectedPayout === proRata,
    receiptStatus: receipt.status,
    keeperLogLine: logLine.trim(),
  };
  checks.ok =
    checks.ledgerAtOrAfterReady &&
    checks.redeemEntryRemoved &&
    checks.payoutMatchesExpected &&
    checks.receiptStatus === "SUCCESS";

  state.hashes.complete_redeem = txHash;
  state.verification = checks;
  saveState(localDir, state);
  console.log(serialize(checks));
  if (!checks.ok) {
    console.error("[long-redeem] complete_redeem verification FAILED");
    process.exitCode = 1;
  }
}

function setupTxHashes(localDir) {
  const logPath = path.join(localDir, "setup.log");
  if (!existsSync(logPath)) return [];
  const hashes = [];
  const re = /Signing transaction:\s*([0-9a-f]{64})/g;
  for (const match of readFileSync(logPath, "utf8").matchAll(re)) {
    if (!hashes.includes(match[1])) hashes.push(match[1]);
  }
  return hashes;
}

function lastStatusLine(localDir) {
  const statusPath = path.join(localDir, "status.jsonl");
  if (!existsSync(statusPath)) return null;
  const lines = readFileSync(statusPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  return lines.length > 0 ? lines[lines.length - 1] : null;
}

function writeResult(localDir, resultPath, mode, reason) {
  const { deployment, state } = loadLocal(localDir);
  const hashes = state.hashes ?? {};
  const requestLine = [
    `- Holder (liquidator): \`${state.holder}\``,
    `- Request amount: \`${state.heldNote}\` NOTE stroops`,
    `- Request \`min_payout\`: \`${state.minPayout}\` GATED stroops`,
    `- Pool at request: \`pooled_notes=${state.pooledNotes}\`, \`pooled_gated=${state.pooledGated}\``,
    `- Expected pro-rata payout (\`floor(amount * pooled_gated / pooled_notes)\`): \`${state.expectedPayout}\` GATED stroops`,
    `- Request ledger: \`${state.requestLedger}\``,
    `- \`ready_ledger\`: \`${state.readyLedger}\``,
    `- Holder GATED balance before completion: \`${state.gatedBalanceBefore}\` stroops`,
  ];

  const lines = [];
  lines.push("# Perihelion long redemption result", "");
  lines.push(`- Mode: ${mode}${reason ? ` (${reason})` : ""}`);
  lines.push(`- Generated: ${new Date().toISOString()}`);
  lines.push("- Network container: `stellar-keeper-long` on port 8011 (protocol 30)");
  lines.push(`- Pool: \`${deployment.contracts.pool}\``);
  lines.push(`- Cover: \`${deployment.contracts.cover}\``);
  lines.push(`- NOTE: \`${deployment.contracts.note}\``);
  lines.push(`- GATED: \`${deployment.contracts.gated}\``);
  lines.push(`- USDC: \`${deployment.contracts.usdc}\``);
  lines.push(`- Loan escrow: \`${state.loan1}\``);
  lines.push(...requestLine);
  lines.push("");

  if (mode === "dry-run") {
    const check = state.delayCheck ?? {};
    lines.push("## Outcome: delay check PASS", "");
    lines.push(`- Keeper log: \`${check.notReadyLine ?? "missing"}\``);
    lines.push(
      `- Ledger at check: \`${check.ledger}\` (\`ready_ledger=${check.readyLedger}\`, remaining \`${check.remainingLedgers}\`)`,
    );
    lines.push(`- Cover \`Redeem(holder)\` entry still present: \`${check.pending === true}\``);
    lines.push(`- Holder GATED balance before/after check: \`${state.gatedBalanceBefore}\` / \`${check.gatedBalance}\``);
    lines.push("- `complete_redeem`: not sent (delay check mode stops before the ready ledger)");
    lines.push("");
  } else if (mode === "success") {
    const check = state.verification ?? {};
    lines.push("## Outcome: complete_redeem mined PASS", "");
    lines.push(`- \`complete_redeem\` tx hash: \`${check.txHash}\``);
    lines.push(`- Receipt status: \`${check.receiptStatus}\``);
    lines.push(
      `- Ledger at completion: \`${check.completionLedger}\` (\`ready_ledger=${check.readyLedger}\`, request ledger \`${check.requestLedger}\`)`,
    );
    lines.push(`- Cover \`Redeem(holder)\` entry removed: \`${check.redeemEntryRemoved}\``);
    lines.push(`- Holder GATED balance before: \`${check.gatedBefore}\` stroops`);
    lines.push(`- Holder GATED balance after: \`${check.gatedAfter}\` stroops`);
    lines.push(`- Payout received (after - before): \`${check.paid}\` stroops`);
    lines.push(`- Expected pro-rata payout: \`${check.expectedPayout}\` stroops`);
    lines.push(`- Payout matches expected pro-rata amount: \`${check.payoutMatchesExpected}\``);
    lines.push(`- Keeper log: \`${check.keeperLogLine}\``);
    lines.push("");
  } else {
    const last = lastStatusLine(localDir);
    lines.push(`## Outcome: ${mode === "timeout" ? "TIMEOUT" : "FAILED"}`, "");
    if (reason) lines.push(`- Reason: ${reason}`);
    if (state.verification) {
      lines.push(`- Verification: \`${serializeLine(state.verification)}\``);
    }
    if (last) lines.push(`- Last poll: \`${last}\``);
    lines.push("");
  }

  lines.push("## Scenario and keeper transaction hashes", "");
  lines.push("| Step | Tx hash |", "|---|---|");
  const labels = [
    ["loan1_open_loan", "loan1 open_loan"],
    ["loan1_authorize_escrow", "loan1 authorize escrow on GATED"],
    ["loan1_open", "loan1 open"],
    ["liquidator_supply_collateral", "liquidator supply collateral"],
    ["oracle_price_drop", "oracle price drop"],
    ["new_auction", "new_auction"],
    ["fill_partial_auction", "fill_partial_auction"],
    ["keeper_sync_orphans", "keeper sync_orphans"],
    ["keeper_settle", "keeper settle"],
    ["liquidator_repay_debt", "liquidator repay debt"],
    ["authorize_liquidator_gated", "authorize liquidator on GATED"],
    ["register_redeemer", "register_redeemer"],
    ["liquidator_withdraw_note", "liquidator withdraw NOTE"],
    ["request_redeem", "request_redeem"],
    ["complete_redeem", "complete_redeem (keeper watch)"],
  ];
  const listed = new Set();
  for (const [key, label] of labels) {
    if (hashes[key]) {
      lines.push(`| ${label} | \`${hashes[key]}\` |`);
      listed.add(key);
    }
  }
  for (const [key, hash] of Object.entries(hashes)) {
    if (!listed.has(key)) lines.push(`| ${key} | \`${hash}\` |`);
  }
  if (!hashes.complete_redeem && mode === "dry-run") {
    lines.push("| complete_redeem (keeper watch) | not sent: before ready_ledger |");
  }
  lines.push("");

  const deployHashes = setupTxHashes(localDir);
  if (deployHashes.length > 0) {
    lines.push("## Deployment transaction hashes (from setup.sh log)", "");
    lines.push("| # | Tx hash |", "|---|---|");
    deployHashes.forEach((hash, index) => {
      lines.push(`| ${index + 1} | \`${hash}\` |`);
    });
    lines.push("");
  }

  writeFileSync(resultPath, `${lines.join("\n").trimEnd()}\n`);
  console.log(`[long-redeem] wrote result ${resultPath}`);
}

async function main() {
  const [command, localDir, ...rest] = process.argv.slice(2);
  if (!command || !localDir) {
    fail("usage: long-redeem-scenario.mjs <prepare|request|record-once|status|verify-delay|verify|result> <localDir> [args]");
  }
  if (command === "prepare") return prepare(localDir);
  if (command === "request") return requestRedeem(localDir);
  if (command === "record-once") {
    const logPath = rest[0];
    if (!logPath) fail("record-once needs a log path");
    return recordOnce(localDir, logPath);
  }
  if (command === "status") return status(localDir);
  if (command === "verify-delay") {
    const logPath = rest[0];
    if (!logPath) fail("verify-delay needs a log path");
    return verifyDelay(localDir, logPath);
  }
  if (command === "verify") {
    const txHash = rest[0];
    const logPath = rest[1];
    if (!txHash || !logPath) fail("verify needs a tx hash and log path");
    return verifyComplete(localDir, txHash, logPath);
  }
  if (command === "result") {
    const resultPath = rest[0];
    const mode = rest[1] ?? "failure";
    const reason = rest.slice(2).join(" ");
    if (!resultPath) fail("result needs a result path");
    return writeResult(localDir, resultPath, mode, reason);
  }
  fail(`unknown command ${command}`);
}

main().catch((error) => {
  console.error(`[long-redeem] ERROR ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
