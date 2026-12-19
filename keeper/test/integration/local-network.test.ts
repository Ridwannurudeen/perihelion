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
import { positionAmount, readKeeperState } from "../../src/chain.js";
import { runCli } from "../../src/cli.js";
import { Client as CoverClient } from "../../src/contracts/cover.js";
import { Client as EscrowClient, Status } from "../../src/contracts/covered-escrow.js";
import { Client as PoolClient, type AuctionData, type Request } from "../../src/contracts/pool.js";
import { noteCollateralFromPosition, orphansFrom } from "../../src/domain.js";
import { executeAction } from "../../src/executor.js";
import type { Logger } from "../../src/logger.js";

const ONE = 10_000_000n;
const PASS = "Standalone Network ; February 2017";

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

interface OracleMethods {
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
  it("discovers loans by counter, then syncs orphans and settles end to end", async () => {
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
    const maturity = now + 30n * 24n * 60n * 60n;

    const send = async <T>(
      tx: AssembledTransaction<T>,
      label: string,
    ): Promise<{ hash: string; result: T; ledger: number | null }> => {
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

    const openLoan = async (
      label: string,
      reserve: bigint,
      collateral: bigint,
      borrow: bigint,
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
      await send(
        await escrowAsBorrower.open({
          collateral_amount: collateral,
          borrow_amount: borrow,
        }),
        `${label}_open`,
      );
      return escrow;
    };

    // Loan 1 will be liquidated partway (creating orphaned NOTE) and is the
    // loan the keeper settles. Loan 2 stays healthy and must be left alone.
    const loan1 = await openLoan("loan1", 1_000n * ONE, 1_000n * ONE, 850n * ONE);
    const loan2 = await openLoan("loan2", 1_000n * ONE, 1_000n * ONE, 500n * ONE);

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
    await send(
      await oracle.set_price_stable({ prices: [ONE, 9_000_000n] }),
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

    const coverRead = new CoverClient(clientOptions(deployment, deployment.contracts.cover));
    const poolRead = new PoolClient(clientOptions(deployment, deployment.contracts.pool));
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
    expect(report.discovery.counterEscrows).toEqual([loan1, loan2]);
    expect(report.discovery.listedEscrows).toEqual([]);
    expect(report.outcomes.map((outcome) => outcome.action.kind)).toEqual([
      "sync_orphans",
      "settle",
    ]);
    const syncOutcome = report.outcomes[0];
    const settleOutcome = report.outcomes[1];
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
    console.log(
      `[keeper-txs] sync_orphans=${syncOutcome.hash} settle=${settleOutcome.hash}`,
    );

    const [syncReceipt, settleReceipt] = await Promise.all([
      server.getTransaction(syncOutcome.hash),
      server.getTransaction(settleOutcome.hash),
    ]);
    expect(syncReceipt.status).toBe("SUCCESS");
    expect(settleReceipt.status).toBe("SUCCESS");

    const [loanAfter, loan2After, outstandingAfter, pooledNotes, pooledGated] =
      await Promise.all([
        escrow1Read.loan().then((tx) => tx.result),
        new EscrowClient(clientOptions(deployment, loan2)).loan().then((tx) => tx.result),
        coverRead.outstanding({ escrow: loan1 }).then((tx) => tx.result),
        coverRead.pooled_notes().then((tx) => tx.result),
        coverRead.pooled_gated().then((tx) => tx.result),
      ]);
    expect(loanAfter.status).toBe(Status.Settled);
    expect(loan2After.status).toBe(Status.Open);
    expect(outstandingAfter).toBe(0n);
    expect(pooledNotes).toBeGreaterThanOrEqual(orphansBefore);
    expect(pooledGated).toBeGreaterThanOrEqual(orphansBefore);
    const postState = await readKeeperState(
      {
        rpcUrl: deployment.rpcUrl,
        networkPassphrase: deployment.networkPassphrase,
        cover: deployment.contracts.cover,
        pool: deployment.contracts.pool,
        keeperAddress: keeper.publicKey(),
        maxTopup: 0n,
      },
      [loan1],
    );
    expect(postState.loans[0].auction).toBeNull();

    // The executor must refuse to send when simulation rejects, even if a
    // stale decision asks to settle the already-settled escrow.
    const rejectionLogs: string[] = [];
    const rejected = await executeAction(
      {
        kind: "settle",
        escrow: loan1,
        maxTopup: 0n,
        reason: "negative test: loan is already settled",
      },
      {
        rpcUrl: deployment.rpcUrl,
        networkPassphrase: deployment.networkPassphrase,
        keeper: { keypair: keeper, address: keeper.publicKey() },
        timeoutInSeconds: 60,
      },
      collectorLogger(rejectionLogs),
    );
    expect(rejected.status).toBe("simulation_rejected");
    expect(rejectionLogs.join("\n")).toContain("simulation=rejected");
    console.log(`[keeper-rejection] action=settle status=${rejected.status} no tx sent`);

    // A second pass must find nothing left to do on either loan.
    const secondLogs: string[] = [];
    const report2 = await runCli(["once"], keeperEnv, collectorLogger(secondLogs));
    if (!report2) throw new Error("second once mode returned no report");
    expect(report2.errors).toEqual([]);
    expect(report2.outcomes).toEqual([]);
    expect(report2.txHashes).toEqual([]);
    expect(report2.discovery.counterEscrows).toEqual([loan1, loan2]);
  });
});
