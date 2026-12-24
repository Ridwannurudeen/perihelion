import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import {
  Client as ContractClient,
  type AssembledTransaction,
  type ClientOptions,
  type MethodOptions,
} from "@stellar/stellar-sdk/contract";
import { Server } from "@stellar/stellar-sdk/rpc";
import { describe, expect, it } from "vitest";
import { positionAmount, readLoansAndClock, readRedemptions } from "../../src/chain.js";
import { runCli } from "../../src/cli.js";
import { Client as CoverClient } from "../../src/contracts/cover.js";
import { Client as EscrowClient, Status } from "../../src/contracts/covered-escrow.js";
import { Client as PoolClient, type AuctionData, type Request } from "../../src/contracts/pool.js";
import {
  debtFromPosition,
  noteCollateralFromPosition,
  orphansFrom,
} from "../../src/domain.js";
import { executeAction } from "../../src/executor.js";
import type { Logger } from "../../src/logger.js";

const ONE = 10_000_000n;
const PASS = "Standalone Network ; February 2017";
const DAY_IN_LEDGERS = 17_280;

interface KeyEntry {
  name: string;
  address: string;
  secret: string;
}

interface Deployment {
  network: string;
  rpcUrl: string;
  networkPassphrase: string;
  contracts: Record<string, string>;
  roles: Record<string, string>;
  loans: unknown[];
}

interface SacMethods {
  set_authorized: (
    args: { id: string; authorize: boolean },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;
}

interface BalanceMethods {
  balance: (
    args: { id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<bigint>>;
}

interface OracleMethods {
  decimals: () => Promise<AssembledTransaction<number>>;
  set_price_stable: (
    args: { prices: bigint[] },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;
}

const localDir = process.env.KEEPER_LOCAL_DIR
  ? path.resolve(process.env.KEEPER_LOCAL_DIR)
  : fileURLToPath(new URL("../.local", import.meta.url));
const deploymentPath = path.join(localDir, "deployment.json");
const keysPath = path.join(localDir, "keys.json");

function loadLocalState(): { deployment: Deployment; keys: Record<string, KeyEntry> } {
  let deploymentText: string;
  let keysText: string;
  try {
    deploymentText = readFileSync(deploymentPath, "utf8");
    keysText = readFileSync(keysPath, "utf8");
  } catch (error) {
    throw new Error(
      `local integration state missing at ${localDir}; run keeper/test/local/setup.sh in WSL first (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  return {
    deployment: JSON.parse(deploymentText) as Deployment,
    keys: JSON.parse(keysText) as Record<string, KeyEntry>,
  };
}

function clientOptions(
  deployment: Deployment,
  contractId: string,
  signer?: Keypair,
): ClientOptions {
  const base: ClientOptions = {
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

function collectorLogger(lines: string[]): Logger {
  return {
    info: (message) => lines.push(`INFO ${message}`),
    warn: (message) => lines.push(`WARN ${message}`),
    error: (message) => lines.push(`ERROR ${message}`),
  };
}

describe("keeper on a local Stellar network", () => {
  it("discovers loans, syncs orphans, settles on auction and after maturity, and skips pending redeem before delay", async () => {
    const { deployment, keys } = loadLocalState();
    expect(deployment.network).toBe("local");
    expect(deployment.networkPassphrase).toBe(PASS);
    expect(deployment.loans).toEqual([]);

    const admin = Keypair.fromSecret(keys.admin.secret);
    const issuer = Keypair.fromSecret(keys.issuer.secret);
    const borrower = Keypair.fromSecret(keys.borrower.secret);
    const buyer = Keypair.fromSecret(keys.buyer.secret);
    const liquidator = Keypair.fromSecret(keys.liquidator.secret);
    const keeper = Keypair.fromSecret(keys.keeper.secret);
    expect(admin.publicKey()).toBe(deployment.roles.admin);
    expect(keeper.publicKey()).toBe(deployment.roles.keeper);

    const server = new Server(deployment.rpcUrl, { allowHttp: true });
    const latest = await server.getLatestLedger();
    const now = BigInt(latest.closeTime);
    const farMaturity = now + 30n * 24n * 60n * 60n;

    const send = async <T>(
      tx: AssembledTransaction<T>,
      label: string,
    ): Promise<{ hash: string; result: T; ledger: number | null }> => {
      // Soroban simulation can under-report writable bytes for a Blend
      // position update (the chain enforces the declared footprint). Add
      // headroom to the declared resources before signing.
      const simulationData = tx.simulationData;
      const resources = simulationData.transactionData.resources();
      resources.writeBytes(resources.writeBytes() + 512);
      resources.instructions(resources.instructions() + 50_000);
      const sent = await tx.signAndSend();
      const status = sent.getTransactionResponse?.status;
      const hash = sent.sendTransactionResponse?.hash;
      if (status !== "SUCCESS" || !hash) {
        throw new Error(`${label} failed: status=${status ?? "unknown"} hash=${hash ?? "none"}`);
      }
      if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`${label} returned a bad hash ${hash}`);
      console.log(`[local-setup] ${label} tx=${hash}`);
      return { hash, result: sent.result, ledger: sent.getTransactionResponse?.ledger ?? null };
    };

    const coverAsBuyer = new CoverClient(
      clientOptions(deployment, deployment.contracts.cover, buyer),
    );
    const coverRead = new CoverClient(clientOptions(deployment, deployment.contracts.cover));
    const poolRead = new PoolClient(clientOptions(deployment, deployment.contracts.pool));

    const openLoan = async (
      label: string,
      reserve: bigint,
      collateral: bigint,
      borrow: bigint,
      maturity: bigint,
    ): Promise<string> => {
      const tx = await coverAsBuyer.open_loan({
        borrower: borrower.publicKey(),
        buyer: buyer.publicKey(),
        reserve,
        maturity,
      });
      const needed = tx.needsNonInvokerSigningBy();
      console.log(`[local-setup] ${label} extra auth signers: ${needed.join(",") || "none"}`);
      const signers = new Map<string, Keypair>([
        [borrower.publicKey(), borrower],
        [buyer.publicKey(), buyer],
      ]);
      for (const address of needed) {
        const signer = signers.get(address);
        if (!signer) throw new Error(`${label}: unexpected auth signer ${address}`);
        await tx.signAuthEntries({ address, signAuthEntry: signer });
      }
      const opened = await send(tx, `${label}_open_loan`);
      const escrow = opened.result;
      const gatedAsIssuer = await ContractClient.from<SacMethods>(
        clientOptions(deployment, deployment.contracts.gated, issuer),
      );
      await send(
        await gatedAsIssuer.set_authorized({ id: escrow, authorize: true }),
        `${label}_authorize_escrow`,
      );
      const escrowAsBorrower = new EscrowClient(
        clientOptions(deployment, escrow, borrower),
      );
      const openEscrow = await escrowAsBorrower.open({
        collateral_amount: collateral,
        borrow_amount: borrow,
      });
      const openSigners = new Map<string, Keypair>([
        [borrower.publicKey(), borrower],
        [buyer.publicKey(), buyer],
      ]);
      for (const address of openEscrow.needsNonInvokerSigningBy()) {
        const signer = openSigners.get(address);
        if (!signer) throw new Error(`${label}_open: unexpected auth signer ${address}`);
        await openEscrow.signAuthEntries({ address, signAuthEntry: signer });
      }
      await send(openEscrow, `${label}_open`);
      return escrow;
    };

    // Loan 1 will be liquidated partway (creating orphaned NOTE) and is settled
    // by the keeper while its liquidation auction is live.
    const loan1 = await openLoan(
      "loan1",
      1_000n * ONE,
      1_000n * ONE,
      850n * ONE,
      farMaturity,
    );

    const poolAsLiquidator = new PoolClient(
      clientOptions(deployment, deployment.contracts.pool, liquidator),
    );
    const supplyCollateral: Request = {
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
    );

    const oracle = await ContractClient.from<OracleMethods>(
      clientOptions(deployment, deployment.contracts.oracle, admin),
    );
    const oracleDecimals = (await oracle.decimals()).result;
    expect(oracleDecimals).toBe(14);
    const oracleOne = 10n ** BigInt(oracleDecimals);
    await send(
      await oracle.set_price_stable({
        prices: [oracleOne, (oracleOne * 9n) / 10n],
      }),
      "oracle_price_drop",
    );

    let auctionTx: AssembledTransaction<AuctionData> | null = null;
    for (let percent = 100; percent >= 1; percent -= 1) {
      try {
        auctionTx = await poolAsLiquidator.new_auction({
          auction_type: 0,
          user: loan1,
          bid: [deployment.contracts.usdc],
          lot: [deployment.contracts.note],
          percent,
        });
        console.log(`[local-setup] liquidation auction accepted at percent=${percent}`);
        break;
      } catch {
        // Simulation rejected this percentage; Blend requires a percentage
        // whose post-liquidation health is valid.
      }
    }
    if (!auctionTx) throw new Error("no liquidation percentage was accepted");
    const auctionSent = await send(auctionTx, "new_auction");
    const auctionBlock = (auctionSent.result as AuctionData).block;

    // Blend scales the lot from 0 at the auction block by 0.5% per block.
    // Waiting a few blocks gives a small positive lot to fill.
    for (;;) {
      const head = await server.getLatestLedger();
      if (head.sequence >= auctionBlock + 5) break;
      await new Promise((resolve) => setTimeout(resolve, 700));
    }

    const fillHalf: Request = {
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
    );

    const escrow1Read = new EscrowClient(clientOptions(deployment, loan1));
    const [loanBefore, positions, outstanding, noteReserve, liveAuction] = await Promise.all([
      escrow1Read.loan().then((tx) => tx.result),
      poolRead.get_positions({ address: loan1 }).then((tx) => tx.result),
      coverRead.outstanding({ escrow: loan1 }).then((tx) => tx.result),
      poolRead.get_reserve({ asset: deployment.contracts.note }).then((tx) => tx.result),
      poolRead.get_auction({ auction_type: 0, user: loan1 }).then((tx) => tx.result),
    ]);
    const bTokens = positionAmount(
      positions.collateral as unknown as ReadonlyArray<readonly [number, bigint]>,
      noteReserve.config.index,
    );
    const ownNote = noteCollateralFromPosition(bTokens, noteReserve.data.b_rate);
    const orphansBefore = orphansFrom(outstanding, ownNote);
    expect(loanBefore.status).toBe(Status.Open);
    expect(liveAuction.block).toBe(auctionBlock);
    expect(outstanding).toBe(1_000n * ONE);
    expect(ownNote).toBeLessThan(outstanding);
    expect(orphansBefore).toBeGreaterThan(0n);
    expect(orphansBefore).toBeLessThan(1_000n * ONE);

    // Cycle 1: the keeper pools the orphans and settles the auctioned loan.
    const keeperLogs: string[] = [];
    const keeperEnv: NodeJS.ProcessEnv = {
      ...process.env,
      KEEPER_DEPLOYMENT: deploymentPath,
      KEEPER_SECRET: keys.keeper.secret,
      KEEPER_NETWORK: "local",
      KEEPER_MAX_TOPUP: "0",
    };
    delete keeperEnv.KEEPER_IDENTITY;
    const report = await runCli(["once"], keeperEnv, collectorLogger(keeperLogs));
    if (!report) throw new Error("once mode returned no report");
    console.log(
      keeperLogs
        .filter((line) => /discovery|decision loan=|action=|result |cycle done/.test(line))
        .join("\n"),
    );

    expect(report.errors).toEqual([]);
    expect(report.discovery.indexedEscrows).toEqual([loan1]);
    expect(report.discovery.listedEscrows).toEqual([]);
    expect(report.outcomes.map((outcome) => outcome.action.kind)).toEqual([
      "sync_orphans",
      "settle",
    ]);
    const syncOutcome = report.outcomes[0];
    const settleOutcome = report.outcomes[1];
    if (
      syncOutcome.action.kind !== "sync_orphans" ||
      settleOutcome.action.kind !== "settle"
    ) {
      throw new Error("unexpected keeper action kinds for loan1");
    }
    expect(syncOutcome.action.escrow).toBe(loan1);
    expect(settleOutcome.action.escrow).toBe(loan1);
    expect(syncOutcome.status).toBe("sent");
    expect(settleOutcome.status).toBe("sent");
    if (syncOutcome.status !== "sent" || settleOutcome.status !== "sent") {
      throw new Error("keeper did not send both actions");
    }
    expect(syncOutcome.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(settleOutcome.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(syncOutcome.hash).not.toBe(settleOutcome.hash);
    expect(settleOutcome.ledger).not.toBeNull();
    expect(Number(settleOutcome.ledger)).toBeLessThanOrEqual(auctionBlock + 200);
    console.log(
      `[keeper-txs] sync_orphans=${syncOutcome.hash} settle_live_auction=${settleOutcome.hash}`,
    );

    const [syncReceipt, settleReceipt] = await Promise.all([
      server.getTransaction(syncOutcome.hash),
      server.getTransaction(settleOutcome.hash),
    ]);
    expect(syncReceipt.status).toBe("SUCCESS");
    expect(settleReceipt.status).toBe("SUCCESS");

    const [loanAfter, outstandingAfter, pooledNotes, pooledGated] = await Promise.all([
      escrow1Read.loan().then((tx) => tx.result),
      coverRead.outstanding({ escrow: loan1 }).then((tx) => tx.result),
      coverRead.pooled_notes().then((tx) => tx.result),
      coverRead.pooled_gated().then((tx) => tx.result),
    ]);
    expect(loanAfter.status).toBe(Status.Settled);
    expect(outstandingAfter).toBe(0n);
    expect(pooledNotes).toBeGreaterThanOrEqual(orphansBefore);
    expect(pooledGated).toBeGreaterThanOrEqual(orphansBefore);
    const postState = await readLoansAndClock(
      {
        rpcUrl: deployment.rpcUrl,
        networkPassphrase: deployment.networkPassphrase,
        cover: deployment.contracts.cover,
        pool: deployment.contracts.pool,
        keeperAddress: keeper.publicKey(),
        maxTopup: 0n,
        redeemers: [],
      },
      [loan1],
    );
    expect(postState.loans[0].auction).toBeNull();

    // The liquidator now owns the orphaned NOTE inside Blend. Repay any USDC
    // debt, register as a redeemer, withdraw the NOTE, and start the two-step
    // redemption request. Keeper discovers it from cover storage next cycle.
    const usdcReserve = await poolRead
      .get_reserve({ asset: deployment.contracts.usdc })
      .then((tx) => tx.result);
    const liquidatorPositions = await poolRead
      .get_positions({ address: liquidator.publicKey() })
      .then((tx) => tx.result);
    const liquidatorDebt = debtFromPosition(
      positionAmount(
        liquidatorPositions.liabilities as unknown as ReadonlyArray<readonly [number, bigint]>,
        usdcReserve.config.index,
      ),
      usdcReserve.data.d_rate,
    );
    if (liquidatorDebt > 0n) {
      await send(
        await poolAsLiquidator.submit({
          from: liquidator.publicKey(),
          spender: liquidator.publicKey(),
          to: liquidator.publicKey(),
          requests: [
            {
              request_type: 5,
              address: deployment.contracts.usdc,
              amount: liquidatorDebt,
            },
          ],
        }),
        "liquidator_repay_debt",
      );
    }
    const gatedAsIssuer = await ContractClient.from<SacMethods>(
      clientOptions(deployment, deployment.contracts.gated, issuer),
    );
    await send(
      await gatedAsIssuer.set_authorized({
        id: liquidator.publicKey(),
        authorize: true,
      }),
      "authorize_liquidator_gated",
    );
    const coverAsLiquidator = new CoverClient(
      clientOptions(deployment, deployment.contracts.cover, liquidator),
    );
    await send(
      await coverAsLiquidator.register_redeemer({ holder: liquidator.publicKey() }),
      "register_redeemer",
    );
    const positionsAfterRepay = await poolRead
      .get_positions({ address: liquidator.publicKey() })
      .then((tx) => tx.result);
    const seizedBTokens = positionAmount(
      positionsAfterRepay.collateral as unknown as ReadonlyArray<readonly [number, bigint]>,
      noteReserve.config.index,
    );
    const withdrawAmount =
      noteCollateralFromPosition(seizedBTokens, noteReserve.data.b_rate) * 2n;
    await send(
      await poolAsLiquidator.submit({
        from: liquidator.publicKey(),
        spender: liquidator.publicKey(),
        to: liquidator.publicKey(),
        requests: [
          {
            request_type: 3,
            address: deployment.contracts.note,
            amount: withdrawAmount,
          },
        ],
      }),
      "liquidator_withdraw_note",
    );
    const noteBalance = await ContractClient.from<BalanceMethods>(
      clientOptions(deployment, deployment.contracts.note),
    );
    const heldNote = (await noteBalance.balance({ id: liquidator.publicKey() })).result;
    expect(heldNote).toBeGreaterThan(0n);
    const pooledNotesBeforeRedeem = await coverRead.pooled_notes().then((tx) => tx.result);
    expect(heldNote).toBeLessThanOrEqual(pooledNotesBeforeRedeem);
    const redeemRequestSent = await send(
      await coverAsLiquidator.request_redeem({
        holder: liquidator.publicKey(),
        amount: heldNote,
        min_payout: 0n,
      }),
      "request_redeem",
    );
    if (redeemRequestSent.ledger === null) {
      throw new Error("request_redeem tx response did not include a ledger");
    }
    const expectedReadyLedger = redeemRequestSent.ledger + DAY_IN_LEDGERS;
    console.log(
      `[local-redeem] holder=${liquidator.publicKey()} amount=${heldNote.toString()} minPayout=0 requestLedger=${redeemRequestSent.ledger} readyLedger=${expectedReadyLedger}`,
    );
    expect((await noteBalance.balance({ id: liquidator.publicKey() })).result).toBe(0n);

    // The redeem_requested event alone supplies the holder candidate when no
    // configured redeemer list is given; cover storage confirms it is pending.
    const eventDiscovered = await readRedemptions({
      rpcUrl: deployment.rpcUrl,
      networkPassphrase: deployment.networkPassphrase,
      cover: deployment.contracts.cover,
      pool: deployment.contracts.pool,
      keeperAddress: keeper.publicKey(),
      maxTopup: 0n,
      redeemers: [],
    });
    expect(eventDiscovered.redeemRequests).toEqual([
      {
        holder: liquidator.publicKey(),
        amount: heldNote,
        minPayout: 0n,
        readyLedger: expectedReadyLedger,
      },
    ]);

    // Loan 2 is healthy and only matures shortly after it opens.
    const latestForLoan2 = await server.getLatestLedger();
    const loan2Maturity = BigInt(latestForLoan2.closeTime) + 15n;
    const loan2 = await openLoan(
      "loan2",
      1_000n * ONE,
      1_000n * ONE,
      500n * ONE,
      loan2Maturity,
    );

    // Cycle 2: before loan2 maturity and well before the redemption delay.
    // The pending request is discovered from storage but skipped, and neither
    // the settled loan1 nor the not-yet-matured loan2 is touched.
    const skipLogs: string[] = [];
    const report2 = await runCli(["once"], keeperEnv, collectorLogger(skipLogs));
    if (!report2) throw new Error("second once mode returned no report");
    console.log(
      skipLogs
        .filter((line) => /discovery|redeem |decision |action=|cycle done/.test(line))
        .join("\n"),
    );
    expect(report2.errors).toEqual([]);
    expect(report2.discovery.indexedEscrows).toEqual([loan1, loan2]);
    expect(report2.state.redeemRequests).toEqual([
      {
        holder: liquidator.publicKey(),
        amount: heldNote,
        minPayout: 0n,
        readyLedger: expectedReadyLedger,
      },
    ]);
    expect(report2.outcomes).toEqual([]);
    expect(report2.txHashes).toEqual([]);
    expect(report2.decision.marketActions).toEqual([]);
    const skipText = skipLogs.join("\n");
    expect(skipText).toContain("complete_redeem skipped");
    expect(skipText).toContain(
      `holder ${liquidator.publicKey()} not ready until ledger ${expectedReadyLedger}`,
    );
    expect(skipText).toContain("settle skipped: no live auction and ledger time");
    expect(report2.clock.ledgerSequence).toBeLessThan(expectedReadyLedger);
    console.log(
      `[local-redeem-skip] holder=${liquidator.publicKey()} currentLedger=${report2.clock.ledgerSequence} readyLedger=${expectedReadyLedger} remainingLedgers=${expectedReadyLedger - report2.clock.ledgerSequence} action=complete_redeem skipped=not-ready`,
    );
    const loan2Open = await new EscrowClient(clientOptions(deployment, loan2))
      .loan()
      .then((tx) => tx.result);
    expect(loan2Open.status).toBe(Status.Open);

    // Wait until loan2's maturity has passed in ledger time.
    for (;;) {
      const head = await server.getLatestLedger();
      if (BigInt(head.closeTime) >= loan2Maturity) break;
      await new Promise((resolve) => setTimeout(resolve, 700));
    }

    // Cycle 3: loan2 has matured and is settled by the keeper with no auction.
    const matureLogs: string[] = [];
    const report3 = await runCli(["once"], keeperEnv, collectorLogger(matureLogs));
    if (!report3) throw new Error("third once mode returned no report");
    console.log(
      matureLogs
        .filter((line) => /decision loan=|action=|result |cycle done/.test(line))
        .join("\n"),
    );
    expect(report3.errors).toEqual([]);
    expect(report3.clock.ledgerTimestamp).toBeGreaterThanOrEqual(loan2Maturity);
    expect(report3.outcomes).toHaveLength(1);
    const matureSettle = report3.outcomes[0];
    expect(matureSettle.action.kind).toBe("settle");
    if (matureSettle.action.kind !== "settle") {
      throw new Error("keeper matured action was not settle");
    }
    expect(matureSettle.action.escrow).toBe(loan2);
    expect(matureSettle.action.reason).toContain("matured");
    expect(matureSettle.action.reason).not.toContain("live liquidation auction");
    expect(matureSettle.status).toBe("sent");
    if (matureSettle.status !== "sent") throw new Error("keeper did not settle matured loan2");
    expect(matureSettle.hash).toMatch(/^[0-9a-f]{64}$/);
    console.log(
      `[keeper-txs] settle_after_maturity=${matureSettle.hash} reason="${matureSettle.action.reason}"`,
    );
    const matureReceipt = await server.getTransaction(matureSettle.hash);
    expect(matureReceipt.status).toBe("SUCCESS");
    const loan2After = await new EscrowClient(clientOptions(deployment, loan2))
      .loan()
      .then((tx) => tx.result);
    expect(loan2After.status).toBe(Status.Settled);
    expect(matureLogs.join("\n")).toContain("complete_redeem skipped");

    // The executor must refuse to send when simulation rejects, even if a
    // stale decision asks to settle the already-settled escrow.
    const rejectionLogs: string[] = [];
    const rejected = await executeAction(
      {
        kind: "settle",
        escrow: loan1,
        maxTopup: 0n,
        auctionBlock: null,
        reason: "negative test: loan is already settled",
      },
      {
        rpcUrl: deployment.rpcUrl,
        networkPassphrase: deployment.networkPassphrase,
        cover: deployment.contracts.cover,
        keeper: { keypair: keeper, address: keeper.publicKey() },
        timeoutInSeconds: 60,
        unconfirmed: new Map(),
        notAccepted: { before: new Set(), now: new Set() },
      },
      collectorLogger(rejectionLogs),
    );
    expect(rejected.status).toBe("simulation_rejected");
    expect(rejectionLogs.join("\n")).toContain("simulation=rejected");
    console.log(`[keeper-rejection] action=settle status=${rejected.status} no tx sent`);

    // A final pass must have nothing left to do: both loans are settled and
    // the pending redeem request is still before its ready ledger.
    const finalLogs: string[] = [];
    const report4 = await runCli(["once"], keeperEnv, collectorLogger(finalLogs));
    if (!report4) throw new Error("final once mode returned no report");
    expect(report4.errors).toEqual([]);
    expect(report4.outcomes).toEqual([]);
    expect(report4.txHashes).toEqual([]);
    expect(report4.discovery.indexedEscrows).toEqual([loan1, loan2]);
    expect(report4.decision.marketNotes.join(" ")).toContain("complete_redeem skipped");
  });
});
