import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  Account,
  Address,
  Asset,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { demoCompletionFromEvidence, parseEvidence } from "../../web/src/lib/evidence";
import type { LoanSettlementState } from "../src/chain";
import {
  buildEvidence,
  failingRequiredChecks,
  readRunJournal,
  runExportCli,
  type EvidenceFile,
  type JournalEntry,
} from "../src/export-evidence";
import {
  expectedWasmIdentities,
  readArchivedReceipt,
  verifyRunRecord,
  type ArchivedReceipt,
  type RunRecord,
  type VerificationCheck,
  type VerificationSource,
  type VerifyDeps,
} from "../src/verify-demo";
import { demoStepEnvelopes } from "./demo-steps";

const CONTROLLER = StrKey.encodeContract(Buffer.alloc(32, 7));
const ORACLE = StrKey.encodeContract(Buffer.alloc(32, 8));
const PASS = "Standalone Network ; February 2017";
const COVER = "CBLWHIFZLL7ZCVN2BKLGCBFH6MSV5NKOL2X43B65OLEJ67YIVZC4IWXR";
const POOL = "CATFCKNXIRR7YRHXDT57BE2VXRJMK347VPC7BXVCASVBSGB67RUZEBLV";
const GATED = "CACHZFBFYY4JKSPNBGTTJALX67YJR4ZI5AFAL2G3T7CF6WVDOKRALUQZ";
const USDC = "CATT5ROWVIS62RRNLHS6GFVY6PQEM7T3VUMAC4WF5CUSHPPL3B7PC2FO";
const NOTE = "CDJUFVTFRWLD3QS6UQS6757UEEHEEBHATBSWRU2PAZDAOL7CPHVHU6Y3";
const GOVERNOR = "CCDNFH6D4LDO7K6F7NZGNTE4E5KB6QN2XDXJL4WKGNGBNVZAEDULFA3R";
const ESCROW_A = "CD37KIHQOIQLUMCCVVDLYS4UPZORXUC4DRMN2ZA2GXV2R2HCUQRQZHXM";
const ESCROW_B = "CC5P7JLO3U3UAXEI6CNL2PS44Y2CELB3CZR6HY6BOQFX336QVOOPEIXF";
const BUYER = "GDWBP56M47Y6OGP4ADVV2CEEWL6NI6HYCHODTFYLT7W5KDNB5RJR5UOM";
const BORROWER = "GCLTWEPR74E4MH7MVDITYRH3OCAQM544ZAPQFXY4OVQDC2PE6LJSWLPK";
const OUTSIDER = "GA4DWZMPAHA2CIXY5EXAGTGKF256MQX6EPXH7TDPZVYWAA4R2Y6RLSSO";
const STRANGER = "GAUKVLAG42DV2GUBSGJ3IKEB7QTNUR3ELKW54Q3UCJNHDIMT3LBKULFZ";
const ADMIN = Keypair.random().publicKey();
const REAL_SETTLE_RECEIPT = JSON.parse(
  readFileSync(new URL("./fixtures/settle-receipt.json", import.meta.url), "utf8"),
) as ArchivedReceipt;
const USDC_UNIT = 10_000_000n;

interface EventSpec {
  contract: string;
  topics: Array<string | number>;
  data: xdr.ScVal;
}

interface RemovalSpec {
  contract: string;
  key: xdr.ScVal;
}

function tokenEvent(
  contract: string,
  kind: "transfer" | "mint" | "burn",
  amount: bigint,
  from: string | null,
  to: string | null,
): EventSpec {
  const topics = [kind, ...(kind === "transfer" ? [from, to] : [kind === "mint" ? to : from])];
  return {
    contract,
    topics: topics.filter((item): item is string => item !== null),
    data: nativeToScVal(amount, { type: "i128" }),
  };
}

function structEvent(entries: Array<[string, xdr.ScVal]>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    entries.map(
      ([key, value]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: value }),
    ),
  );
}

function assetAmountMap(asset: string, amount: bigint): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: new Address(asset).toScVal(),
      val: nativeToScVal(amount, { type: "i128" }),
    }),
  ]);
}

function authorizedEvent(holder: string): EventSpec {
  return {
    contract: GATED,
    topics: ["set_authorized", holder],
    data: xdr.ScVal.scvBool(true),
  };
}

function contractEvent(spec: EventSpec): xdr.ContractEvent {
  const topics = spec.topics.map((topic, index) => {
    if (index === 0) return xdr.ScVal.scvSymbol(String(topic));
    if (typeof topic === "number") return nativeToScVal(topic, { type: "u32" });
    return new Address(topic).toScVal();
  });
  return new xdr.ContractEvent({
    ext: new xdr.ExtensionPoint(0),
    contractId: StrKey.decodeContract(spec.contract),
    type: xdr.ContractEventType.contract(),
    body: new xdr.ContractEventBody(
      0,
      new xdr.ContractEventV0({ topics, data: spec.data }),
    ),
  });
}

function metaXdr(events: EventSpec[], removals: RemovalSpec[] = [], returned?: string): string {
  const wrapped = events.map(
    (spec) =>
      new xdr.TransactionEvent({
        stage: xdr.TransactionEventStage.transactionEventStageAfterTx(),
        event: contractEvent(spec),
      }),
  );
  const changes = removals.map((removal) =>
    xdr.LedgerEntryChange.ledgerEntryRemoved(
      xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: new Address(removal.contract).toScAddress(),
          key: removal.key,
          durability: xdr.ContractDataDurability.persistent(),
        }),
      ),
    ),
  );
  return new xdr.TransactionMeta(
    4,
    new xdr.TransactionMetaV4({
      ext: new xdr.ExtensionPoint(0),
      txChangesBefore: [],
      operations: [],
      txChangesAfter: changes,
      sorobanMeta:
        returned === undefined
          ? null
          : new xdr.SorobanTransactionMetaV2({
              ext: new xdr.SorobanTransactionMetaExt(0),
              returnValue: new Address(returned).toScVal(),
            }),
      events: wrapped,
      diagnosticEvents: [],
    }),
  ).toXDR("base64");
}

function successResultXdr(): string {
  return new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("100"),
    result: xdr.TransactionResultResult.txSuccess([]),
    ext: new xdr.TransactionResultExt(0),
  }).toXDR("base64");
}

function sequenceFor(label: string): number {
  let seq = 1;
  for (const char of label) seq = (seq * 31 + char.charCodeAt(0)) % 1_000_000;
  return seq + 1;
}

function paymentEnvelope(source: string, label: string): string {
  const account = new Account(source, String(sequenceFor(label)));
  return new TransactionBuilder(account, { fee: "100", networkPassphrase: PASS })
    .addOperation(
      Operation.payment({
        destination: ADMIN,
        asset: Asset.native(),
        amount: "1",
      }),
    )
    .setTimeout(0)
    .build()
    .toEnvelope()
    .toXDR("base64");
}

function envelopeHash(envelopeXdr: string): string {
  return TransactionBuilder.fromXDR(envelopeXdr, PASS).hash().toString("hex");
}

const TX_LABELS = [
  "aOpen",
  "aAuthorize",
  "aBorrow",
  "aRepay",
  "bOpen",
  "bAuthorize",
  "bBorrow",
  "priceDrop",
  "auction",
  "bidderSupply",
  "bFill",
  "bSettle",
  "bClaim",
  "bidderAuthorize",
  "bidderRegister",
  "bidderWithdraw",
  "request",
  "complete",
] as const;

type TxLabel = (typeof TX_LABELS)[number];

const ENVELOPES: Record<TxLabel, string> = {
  ...demoStepEnvelopes(PASS, {
    buyer: BUYER,
    borrower: BORROWER,
    bidder: OUTSIDER,
    admin: ADMIN,
    cover: COVER,
    controller: CONTROLLER,
    oracle: ORACLE,
    pool: POOL,
    usdc: USDC,
    note: NOTE,
    escrowA: ESCROW_A,
    escrowB: ESCROW_B,
  }),
  bSettle: REAL_SETTLE_RECEIPT.envelopeXdr ?? "",
  request: paymentEnvelope(OUTSIDER, "request"),
  complete: paymentEnvelope(ADMIN, "complete"),
};

const HASHES: Record<TxLabel, string> = Object.fromEntries(
  TX_LABELS.map((label) => [label, envelopeHash(ENVELOPES[label])]),
) as Record<TxLabel, string>;

function hash(label: TxLabel): string {
  return HASHES[label];
}

function baseRecord(): RunRecord {
  return {
    schemaVersion: 1,
    run: "test-run",
    network: "local",
    status: "completed",
    sourceRevision: "0".repeat(40),
    createdAt: "2026-12-26T00:00:00Z",
    updatedAt: "2026-12-28T00:00:00Z",
    networkPassphrase: PASS,
    rpcUrl: "http://localhost:8020/soroban/rpc",
    horizonUrl: "http://localhost:8020",
    contracts: {
      pool: POOL,
      cover: COVER,
      governor: GOVERNOR,
      issuerController: CONTROLLER,
      oracle: ORACLE,
      gated: GATED,
      usdc: USDC,
      note: NOTE,
    },
    contractWasmHashes: {
      note: "a".repeat(64),
      governor: "b".repeat(64),
      cover: "c".repeat(64),
      coveredEscrow: "d".repeat(64),
      issuerController: "e".repeat(64),
    },
    accounts: {
      buyer: { address: BUYER },
      borrower: { address: BORROWER },
      outsider: { address: OUTSIDER },
      stranger: { address: STRANGER },
    },
    escrows: { loan1: ESCROW_A, loan2: ESCROW_B },
    txs: TX_LABELS.map((label) => ({ label, hash: hash(label) })),
    loanA: {
      escrow: ESCROW_A,
      reserve: String(20n * USDC_UNIT),
      collateral: String(20n * USDC_UNIT),
      borrow: String(17n * USDC_UNIT),
      openTx: hash("aOpen"),
      authorizeEscrowTx: hash("aAuthorize"),
      openBorrowTx: hash("aBorrow"),
      repayTx: hash("aRepay"),
      borrowerDebtBeforeRepay: String(17n * USDC_UNIT),
      borrowerRepayMax: String(18n * USDC_UNIT),
      borrowerUsdcBalanceBefore: String(18n * USDC_UNIT),
      borrowerUsdcBalanceAfter: String(1n * USDC_UNIT),
      borrowerUsdcSpent: String(17n * USDC_UNIT),
      borrowerGatedBalanceBefore: "0",
      borrowerGatedBalanceAfter: String(20n * USDC_UNIT),
      buyerUsdcBalanceBefore: "0",
      buyerUsdcBalanceAfter: String(20n * USDC_UNIT),
      buyerReserveReturned: String(20n * USDC_UNIT),
      buyerCost: "0",
      escrowPositionEmpty: true,
      escrowDebtAfter: "0",
      noteOutstandingAfter: "0",
      escrowNoteCollateralAfter: "0",
    },
    loanB: {
      escrow: ESCROW_B,
      reserve: String(20n * USDC_UNIT),
      collateral: String(20n * USDC_UNIT),
      borrow: String(17n * USDC_UNIT),
      openTx: hash("bOpen"),
      authorizeEscrowTx: hash("bAuthorize"),
      openBorrowTx: hash("bBorrow"),
      priceDropTx: hash("priceDrop"),
      newAuctionTx: hash("auction"),
      bidderSupplyTx: hash("bidderSupply"),
      bidderFillTx: hash("bFill"),
      escrowKept: String(10n * USDC_UNIT),
      escrowDebtBeforeSettle: String(17n * USDC_UNIT),
      buyerCap: String(10n * USDC_UNIT),
      settleCaller: { role: "stranger", address: STRANGER },
      settleContribution: "0",
      settleMaxTopup: "0",
      settleTx: hash("bSettle"),
      escrowPositionEmpty: true,
      escrowDebtAfter: "0",
      backstopDebtBefore: "100",
      backstopDebtAfter: "700",
      backstopAbsorbed: "600",
      buyerClaimTx: hash("bClaim"),
      buyerClaimedUsdc: String(12n * USDC_UNIT),
      buyerClaimedGated: String(12n * USDC_UNIT),
      buyerCost: String(8n * USDC_UNIT),
      bidder: {
        address: OUTSIDER,
        authorizeTx: hash("bidderAuthorize"),
        registerTx: hash("bidderRegister"),
        repayWithdrawTx: hash("bidderWithdraw"),
        noteCollateralSeized: String(10n * USDC_UNIT),
        noteWithdrawn: String(10n * USDC_UNIT),
        gatedAuthorizedWhileHolding: false,
        gatedBalanceWhileHolding: "0",
      },
    },
    redeemRequest: {
      holder: OUTSIDER,
      amount: String(10n * USDC_UNIT),
      minPayout: String(10n * USDC_UNIT),
      expectedPayout: String(10n * USDC_UNIT),
      pooledNotesAtRequest: String(10n * USDC_UNIT),
      pooledGatedAtRequest: String(10n * USDC_UNIT),
      requestLedger: 100,
      readyLedger: 17_380,
      delayLedgers: 17_280,
      requestTx: hash("request"),
      requestedAt: "2026-12-27T00:00:00Z",
      holderGatedBalanceAtRequest: "0",
    },
    redeemCompletion: {
      holder: OUTSIDER,
      tx: hash("complete"),
      payout: String(10n * USDC_UNIT),
      amountBurned: String(10n * USDC_UNIT),
      minPayout: String(10n * USDC_UNIT),
      readyLedger: 17_380,
      completedLedger: 17_400,
      completedAt: "2026-12-28T00:00:00Z",
      verified: true,
      pendingEntryRemoved: true,
      settledBy: "holder",
    },
  };
}

function receiptsFor(
  record: RunRecord,
  options: {
    omitRedeemRemoval?: boolean;
    events?: Partial<Record<TxLabel, EventSpec[]>>;
  } = {},
): Map<string, ArchivedReceipt> {
  const ledgers: Record<TxLabel, number> = {
    aOpen: 10,
    aAuthorize: 11,
    aBorrow: 12,
    aRepay: 20,
    bOpen: 30,
    bAuthorize: 31,
    bBorrow: 32,
    priceDrop: 33,
    auction: 34,
    bidderSupply: 35,
    bFill: 40,
    bSettle: 50,
    bClaim: 60,
    bidderAuthorize: 61,
    bidderRegister: 62,
    bidderWithdraw: 70,
    request: 100,
    complete: 17_400,
  };
  const events: Record<TxLabel, EventSpec[]> = {
    aOpen: [],
    aAuthorize: [authorizedEvent(ESCROW_A)],
    aBorrow: [
      tokenEvent(GATED, "transfer", 20n * USDC_UNIT, BORROWER, ESCROW_A),
      { contract: POOL, topics: ["supply_collateral", NOTE, ESCROW_A], data: nativeToScVal(1n, { type: "i128" }) },
      tokenEvent(USDC, "transfer", 17n * USDC_UNIT, POOL, BORROWER),
    ],
    aRepay: [
      tokenEvent(GATED, "transfer", 20n * USDC_UNIT, ESCROW_A, BORROWER),
      { contract: POOL, topics: ["withdraw_collateral", NOTE, ESCROW_A], data: nativeToScVal(1n, { type: "i128" }) },
      tokenEvent(USDC, "transfer", 18n * USDC_UNIT, BORROWER, ESCROW_A),
      {
        contract: POOL,
        topics: ["repay", USDC, ESCROW_A],
        data: xdr.ScVal.scvVec([
          nativeToScVal(17n * USDC_UNIT, { type: "i128" }),
          nativeToScVal(17n * USDC_UNIT, { type: "i128" }),
        ]),
      },
      tokenEvent(USDC, "transfer", 1n * USDC_UNIT, ESCROW_A, BORROWER),
      tokenEvent(USDC, "transfer", 20n * USDC_UNIT, ESCROW_A, BUYER),
    ],
    bOpen: [],
    bAuthorize: [authorizedEvent(ESCROW_B)],
    priceDrop: [],
    auction: [],
    bidderSupply: [],
    bidderAuthorize: [authorizedEvent(OUTSIDER)],
    bidderRegister: [],
    bBorrow: [
      tokenEvent(GATED, "transfer", 20n * USDC_UNIT, BORROWER, ESCROW_B),
      { contract: POOL, topics: ["supply_collateral", NOTE, ESCROW_B], data: nativeToScVal(1n, { type: "i128" }) },
      tokenEvent(USDC, "transfer", 17n * USDC_UNIT, POOL, BORROWER),
    ],
    bFill: [
      {
        contract: POOL,
        topics: ["fill_auction", 0, ESCROW_B],
        data: xdr.ScVal.scvVec([
          new Address(OUTSIDER).toScVal(),
          nativeToScVal(99n, { type: "i128" }),
          structEvent([
            ["bid", assetAmountMap(USDC, 17n * USDC_UNIT)],
            ["block", nativeToScVal(255, { type: "u32" })],
            ["lot", assetAmountMap(NOTE, 10n * USDC_UNIT)],
          ]),
        ]),
      },
    ],
    bSettle: [],
    bClaim: [
      tokenEvent(GATED, "transfer", 12n * USDC_UNIT, ESCROW_B, BUYER),
      tokenEvent(USDC, "transfer", 12n * USDC_UNIT, ESCROW_B, BUYER),
    ],
    bidderWithdraw: [
      {
        contract: POOL,
        topics: ["withdraw_collateral", NOTE, OUTSIDER],
        data: xdr.ScVal.scvVec([
          nativeToScVal(10n * USDC_UNIT, { type: "i128" }),
          nativeToScVal(10n * USDC_UNIT, { type: "i128" }),
        ]),
      },
    ],
    request: [
      {
        contract: COVER,
        topics: ["redeem_requested", OUTSIDER],
        data: xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("amount"), val: nativeToScVal(10n * USDC_UNIT, { type: "i128" }) }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("min_payout"), val: nativeToScVal(10n * USDC_UNIT, { type: "i128" }) }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("ready_ledger"), val: nativeToScVal(17_380, { type: "u32" }) }),
        ]),
      },
    ],
    complete: [
      tokenEvent(GATED, "transfer", 10n * USDC_UNIT, COVER, OUTSIDER),
      {
        contract: COVER,
        topics: ["redeem_completed", OUTSIDER],
        data: nativeToScVal(10n * USDC_UNIT, { type: "i128" }),
      },
    ],
  };
  const removals: Partial<Record<TxLabel, RemovalSpec[]>> = {
    complete: [
      {
        contract: COVER,
        key: xdr.ScVal.scvVec([
          xdr.ScVal.scvSymbol("Redeem"),
          new Address(OUTSIDER).toScVal(),
        ]),
      },
    ],
  };
  const returned: Partial<Record<TxLabel, string>> = { aOpen: ESCROW_A, bOpen: ESCROW_B };
  const receipts = new Map<string, ArchivedReceipt>();
  for (const tx of record.txs ?? []) {
    const name = TX_LABELS.find((label) => hash(label) === tx.hash);
    if (!name) continue;
    const receipt: ArchivedReceipt =
      name === "bSettle"
        ? { ...REAL_SETTLE_RECEIPT, hash: tx.hash, ledger: ledgers[name] }
        : {
            hash: tx.hash,
            status: "SUCCESS",
            ledger: ledgers[name],
            createdAt: "2026-12-20T00:00:00Z",
            envelopeXdr: ENVELOPES[name],
            resultXdr: successResultXdr(),
            resultMetaXdr: metaXdr(
              options.events?.[name] ?? events[name] ?? [],
              options.omitRedeemRemoval && name === "complete" ? [] : (removals[name] ?? []),
              returned[name],
            ),
          };
    receipts.set(tx.hash, receipt);
  }
  return receipts;
}

function liveHashesFor(record: RunRecord): Record<string, string> {
  const live: Record<string, string> = {};
  for (const target of expectedWasmIdentities(record)) {
    if (target.address && target.expected) live[target.address] = target.expected;
  }
  return live;
}

const FAKE_RELEASE_HASHES = {
  note: "a".repeat(64),
  governor: "b".repeat(64),
  cover: "c".repeat(64),
  coveredEscrow: "d".repeat(64),
  issuerController: "e".repeat(64),
};

function verifyOverrides(): Partial<VerifyDeps> {
  const receipts = receiptsFor(baseRecord());
  return {
    readLiveWasmHashes: async (runRecord: RunRecord) => liveHashesFor(runRecord),
    releaseWasmHashes: { templates: { ...FAKE_RELEASE_HASHES }, instances: {} },
    readHorizonTransaction: async (txHash: string) => {
      const receipt = receipts.get(txHash);
      return receipt
        ? { status: "found" as const, ledger: receipt.ledger, createdAt: receipt.createdAt }
        : { status: "not_found" as const };
    },
    readLiveSettlementState: async (): Promise<LoanSettlementState | null> => ({
      escrow: ESCROW_B,
      status: "Settled",
      debt: 0n,
      positionEmpty: true,
      outstanding: 100n,
    }),
  };
}

const RUN_DIR = "local-test-run";

interface FixtureOptions {
  receiptSource?: VerificationSource;
  requestConfirmation?: "confirmed" | "recorded-only" | "signed-only";
  completionConfirmation?: "confirmed" | "recorded-only";
  omitRedeemRemoval?: boolean;
  journalEntries?: JournalEntry[];
  events?: Partial<Record<TxLabel, EventSpec[]>>;
}

function realJournalEntries(record: RunRecord, options: FixtureOptions): JournalEntry[] {
  if (options.journalEntries) return options.journalEntries;
  const ts = "2026-12-20T00:00:00Z";
  const entries: JournalEntry[] = [];
  for (const tx of record.txs ?? []) {
    if (tx.label === "request" || tx.label === "complete") continue;
    entries.push({
      ts,
      network: record.network,
      action: "tx_confirmed",
      label: tx.label,
      hash: tx.hash,
      ledger: "1",
    });
  }
  const request = record.redeemRequest;
  if (request?.requestTx) {
    entries.push({
      ts,
      network: record.network,
      action: "tx_signed",
      label: "request_redeem",
      hash: request.requestTx,
    });
    if (options.requestConfirmation !== "signed-only") {
      if (options.requestConfirmation !== "recorded-only") {
        entries.push({
          ts,
          network: record.network,
          action: "request_confirmed",
          run: record.run,
          holder: request.holder,
          hash: request.requestTx,
          requestLedger: String(request.requestLedger),
          readyLedger: String(request.readyLedger),
          amount: request.amount,
          minPayout: request.minPayout,
        });
      }
      entries.push({
        ts,
        network: record.network,
        action: "request_recorded",
        run: record.run,
        hash: request.requestTx,
        requestLedger: String(request.requestLedger),
        readyLedger: String(request.readyLedger),
        amount: request.amount,
        minPayout: request.minPayout,
      });
    }
  }
  const completion = record.redeemCompletion;
  if (completion?.tx) {
    if (options.completionConfirmation !== "recorded-only") {
      entries.push({
        ts,
        network: record.network,
        action: "tx_confirmed",
        label: "complete_redeem",
        hash: completion.tx,
        ledger: String(completion.completedLedger),
        at: completion.completedAt,
      });
    }
    entries.push({
      ts,
      network: record.network,
      action: "completion_recorded",
      run: record.run,
      hash: completion.tx,
      ledger: String(completion.completedLedger),
      payout: completion.payout,
    });
  }
  return entries;
}

function writeRunFixture(
  runsDir: string,
  record: RunRecord,
  options: FixtureOptions = {},
): void {
  const runDir = path.join(runsDir, RUN_DIR);
  const receiptDir = path.join(runDir, "receipts");
  mkdirSync(receiptDir, { recursive: true });
  writeFileSync(path.join(runDir, "run.json"), JSON.stringify(record), "utf8");
  const journal = realJournalEntries(record, options)
    .map((entry) => JSON.stringify(entry))
    .join("\n");
  writeFileSync(path.join(runDir, "journal.jsonl"), `${journal}\n`, "utf8");
  for (const [txHash, receipt] of receiptsFor(record, options)) {
    if (options.receiptSource === "live") continue;
    writeFileSync(path.join(receiptDir, `${txHash}.json`), JSON.stringify(receipt), "utf8");
  }
}

function exportArgs(runsDir: string, out: string, extra: readonly string[] = []): string[] {
  return [
    "--network",
    "local",
    "--run",
    "test-run",
    "--runs-dir",
    runsDir,
    "--expected-revision",
    "0".repeat(40),
    "--out",
    out,
    ...extra,
  ];
}

function collectStrings(value: unknown, at: string, output: string[]): void {
  if (typeof value === "string") {
    output.push(value);
    return;
  }
  if (typeof value === "number") {
    expect(at).toBe("$.schemaVersion");
    expect(value).toBe(1);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectStrings(item, `${at}[${index}]`, output));
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      collectStrings(entry, `${at}.${key}`, output);
    }
  }
}

describe("verify-demo evidence export", () => {
  let tempDir: string | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  function context(runsDir: string, out: string) {
    return {
      defaultRunsDir: runsDir,
      defaultOut: out,
      verify: verifyOverrides(),
    };
  }

  it("exports a complete verified run into a file the web parser accepts", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    writeRunFixture(runsDir, baseRecord());

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(0);
    expect(result.evidence).not.toBeNull();
    expect(existsSync(out)).toBe(true);
    const written = readFileSync(out, "utf8");
    expect(written.endsWith("\n")).toBe(true);

    const parsedJson: unknown = JSON.parse(written);
    const view = parseEvidence(parsedJson);
    expect(view.error).toBeNull();
    expect(view.loaded).toBe(true);
    expect(view.network).toBe("local");
    expect(view.loans.A.status).toBe("recorded");
    expect(view.loans.B.status).toBe("recorded");
    expect(view.loans.A.cells.startingCollateral).toBe("20 GATED");
    expect(view.loans.A.cells.reservedCash).toBe("20 USDC");
    expect(view.loans.A.cells.borrowed).toBe("17 USDC");
    expect(view.loans.A.cells.exit).toBe("Repayment");
    expect(view.loans.A.cells.borrowerPosition).toBe(
      "Borrower spent 17 USDC and repaid 17 USDC; 20 GATED was returned to the borrower, and the escrow's debt after repayment was 0 USDC.",
    );
    expect(view.loans.A.cells.buyerExpenditure).toContain("0 USDC");
    expect(view.loans.B.cells.startingCollateral).toBe("20 GATED");
    expect(view.loans.B.cells.borrowerPosition).toBe(
      "The loan against 20 GATED was liquidated and settled; the escrow's Blend position is empty and its debt is 0 USDC.",
    );
    expect(view.loans.B.cells.bidderPosition).toBeDefined();
    expect(view.loans.B.cells.backstopLiabilityChange).toBe(
      "+0.00006 USDC absorbed, moving the backstop debt from 0.00001 USDC to 0.00007 USDC, as read by the script.",
    );
    expect(view.loans.B.cells.redemption).toContain("Redemption completed: 10 GATED");
    expect(view.loans.A.cells.bidderPosition).toBeUndefined();
    expect(view.loans.A.cells.redemption).toBeUndefined();
    expect(view.states.reserve).toMatch(/^Applied\./);
    expect(view.states.deployment).toMatch(/^Deployed/);
    expect(view.states.authorization).toMatch(/^Authorized/);
    expect(view.states.origination).toMatch(/^Originated/);
    for (const state of Object.values(view.states)) {
      expect(state).not.toMatch(/queued|deploy after|waits on/i);
    }

    expect(view.loans.A.outcomes.repayment).toEqual({
      status: "completed",
      txHash: hash("aRepay"),
    });
    expect(view.loans.A.outcomes.liquidation?.status).toBe("pending");
    expect(view.loans.A.outcomes.settlement?.status).toBe("pending");
    expect(view.loans.A.outcomes.redemption?.status).toBe("pending");
    expect(view.loans.B.outcomes.repayment?.status).toBe("pending");
    expect(view.loans.B.outcomes.liquidation).toEqual({
      status: "completed",
      txHash: hash("bFill"),
    });
    expect(view.loans.B.outcomes.settlement).toEqual({
      status: "completed",
      txHash: hash("bSettle"),
    });
    expect(view.loans.B.outcomes.redemption).toEqual({
      status: "completed",
      txHash: hash("complete"),
    });

    const evidence = JSON.parse(written) as EvidenceFile;
    expect(evidence.generatedAt).toBe(baseRecord().updatedAt);
    for (const loan of ["A", "B"] as const) {
      for (const outcome of ["repayment", "liquidation", "settlement", "redemption"] as const) {
        expect(evidence.loans[loan].outcomes[outcome]).toBeDefined();
        expect(["live", "archived", "observed"]).toContain(
          evidence.loans[loan].outcomes[outcome].verification,
        );
      }
      for (const cell of Object.values(evidence.loans[loan].cells)) {
        expect(["live", "archived", "observed"]).toContain(cell?.verification);
        expect(cell?.display ?? "").not.toMatch(/=\s*(true|false)/i);
      }
      for (const tx of evidence.loans[loan].transactions) {
        expect(["live", "archived", "observed"]).toContain(tx.verification);
        expect(tx.network).toBe("local");
      }
    }

    const strings: string[] = [];
    collectStrings(parsedJson, "$", strings);
    expect(strings.some((value) => /https?:\/\//i.test(value))).toBe(false);
    expect(strings.some((value) => value.includes("stellar.expert"))).toBe(false);

    expect(demoCompletionFromEvidence(view, "local").status).toBe("recorded");
    const publicStatus = demoCompletionFromEvidence(view, "testnet");
    expect(publicStatus.status).toBe("pending");
    expect(publicStatus.detail).toContain("evidence is for local, not testnet");
  });

  it("writes nothing and exits non-zero when a required check fails", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-fail-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    const record = baseRecord();
    record.loanA = { ...record.loanA!, reserve: String(21n * USDC_UNIT) };
    writeRunFixture(runsDir, record);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(1);
    expect(result.evidence).toBeNull();
    expect(existsSync(out)).toBe(false);
    const output = errors.join("\n");
    expect(output).toContain("FAIL");
    expect(output).toContain("loan_a_repayment_flows");
  });

  it("exports a request-only run with a pending redemption", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-pending-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    const record = baseRecord();
    record.status = "awaiting-completion";
    record.redeemCompletion = null;
    record.txs = (record.txs ?? []).filter((tx) => tx.label !== "complete");
    writeRunFixture(runsDir, record);

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(0);
    const view = parseEvidence(JSON.parse(readFileSync(out, "utf8")));
    expect(view.loaded).toBe(true);
    expect(view.error).toBeNull();
    expect(view.loans.B.outcomes.redemption).toEqual({
      status: "pending",
      txHash: null,
    });
    expect(view.loans.B.cells.redemption).toContain("Pending");
    expect(view.states.origination).toContain("pending");
    expect(view.loans.B.transactions.some((tx) => tx.kind === "redemption" && tx.txHash === hash("request"))).toBe(true);
    expect(view.loans.B.transactions.some((tx) => tx.txHash === hash("complete"))).toBe(false);
    expect(demoCompletionFromEvidence(view, "local").status).toBe("pending");
  });

  it("prints evidence to stdout with --dry-run without writing a file", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-dry-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    writeRunFixture(runsDir, baseRecord());
    const chunks: string[] = [];
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(((chunk: string | Uint8Array) => {
        chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }) as typeof process.stdout.write);

    const result = await runExportCli(
      exportArgs(runsDir, out, ["--dry-run"]),
      context(runsDir, out),
    );
    writeSpy.mockRestore();
    expect(result.exitCode).toBe(0);
    expect(existsSync(out)).toBe(false);
    const view = parseEvidence(JSON.parse(chunks.join("")));
    expect(view.loaded).toBe(true);
    expect(view.error).toBeNull();
  });

  it("refuses a run whose journal is missing or does not confirm an emitted transaction", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-journal-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    const record = baseRecord();
    writeRunFixture(runsDir, record);
    writeFileSync(
      path.join(runsDir, RUN_DIR, "journal.jsonl"),
      [{ ts: "2026-12-20T00:00:00Z", network: "local", action: "tx_confirmed", label: "aOpen", hash: hash("aOpen") }]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
      "utf8",
    );
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    const unconfirmed = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(unconfirmed.exitCode).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect(errors.join("\n")).toContain("not confirmed in journal.jsonl");

    rmSync(path.join(runsDir, RUN_DIR, "journal.jsonl"));
    const missing = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(missing.exitCode).toBe(1);
    expect(existsSync(out)).toBe(false);
  });

  it("exports a third-party completion journaled only with completion_recorded", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-thirdparty-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    writeRunFixture(runsDir, baseRecord(), { completionConfirmation: "recorded-only" });

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(0);
    const view = parseEvidence(JSON.parse(readFileSync(out, "utf8")));
    expect(view.loaded).toBe(true);
    expect(view.error).toBeNull();
    expect(view.loans.B.outcomes.redemption).toEqual({
      status: "completed",
      txHash: hash("complete"),
    });
  });

  it("accepts a byte-for-byte copy of the real local journal", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-realjournal-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    const raw = readFileSync(
      new URL("./fixtures/journal-local-20261220145120-fe5a6b.jsonl", import.meta.url),
      "utf8",
    );
    expect(raw).not.toMatch(/\bS[A-Z2-7]{55}\b/);
    const realEntries = raw
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as JournalEntry);
    const realConfirmed = realEntries.find((entry) => entry.action === "tx_confirmed");
    const realRequestSigned = realEntries.find(
      (entry) => entry.action === "tx_signed" && entry.label === "request_redeem",
    );
    const realRequestRecorded = realEntries.find((entry) => entry.action === "request_recorded");
    const realCompletionRecorded = realEntries.find(
      (entry) => entry.action === "completion_recorded",
    );
    expect(realConfirmed).toBeDefined();
    expect(realRequestSigned).toBeDefined();
    expect(realRequestRecorded).toBeDefined();
    expect(realCompletionRecorded).toBeDefined();

    const record = baseRecord();
    const entries: JournalEntry[] = [];
    for (const tx of record.txs ?? []) {
      if (tx.label === "request" || tx.label === "complete") continue;
      entries.push({ ...realConfirmed!, label: tx.label, hash: tx.hash });
    }
    entries.push({ ...realRequestSigned!, hash: hash("request") });
    entries.push({ ...realRequestRecorded!, hash: hash("request") });
    entries.push({ ...realCompletionRecorded!, hash: hash("complete") });
    writeRunFixture(runsDir, record, { journalEntries: entries });

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(0);
    const view = parseEvidence(JSON.parse(readFileSync(out, "utf8")));
    expect(view.loaded).toBe(true);
    expect(view.error).toBeNull();
    expect(view.loans.B.transactions.some((tx) => tx.txHash === hash("request"))).toBe(true);
    expect(view.loans.B.outcomes.redemption).toEqual({
      status: "completed",
      txHash: hash("complete"),
    });
  });

  it("refuses a request transaction journaled only as tx_signed", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-signedonly-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    writeRunFixture(runsDir, baseRecord(), { requestConfirmation: "signed-only" });
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(1);
    expect(result.evidence).toBeNull();
    expect(existsSync(out)).toBe(false);
    expect(errors.join("\n")).toContain("Request redemption transaction");
    expect(errors.join("\n")).toContain("not confirmed in journal.jsonl");
  });

  it("refuses an edited borrowerUsdcSpent that disagrees with the checked balance delta", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-spent-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    const record = baseRecord();
    record.loanA = { ...record.loanA!, borrowerUsdcSpent: String(16n * USDC_UNIT) };
    writeRunFixture(runsDir, record);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(1);
    expect(result.evidence).toBeNull();
    expect(existsSync(out)).toBe(false);
    expect(errors.join("\n")).toContain("borrowerUsdcSpent");
  });

  it("takes the repaid amount and the returned shares from the repay receipt", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-repaid-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    const record = baseRecord();
    record.loanA = {
      ...record.loanA!,
      borrowerDebtBeforeRepay: String(7n * USDC_UNIT),
      borrowerGatedBalanceBefore: String(5n * USDC_UNIT),
      borrowerGatedBalanceAfter: String(25n * USDC_UNIT),
    };
    writeRunFixture(runsDir, record);

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(0);
    expect(result.evidence?.loans.A.cells.borrowerPosition?.display).toContain(
      "repaid 17 USDC; 20 GATED was returned",
    );
  });

  it("refuses an edited buyerReserveReturned that disagrees with the checked reserve", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-reserve-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    const record = baseRecord();
    record.loanA = {
      ...record.loanA!,
      buyerReserveReturned: String(19n * USDC_UNIT),
    };
    writeRunFixture(runsDir, record);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(1);
    expect(result.evidence).toBeNull();
    expect(existsSync(out)).toBe(false);
    expect(errors.join("\n")).toContain("buyerReserveReturned");
  });

  it("says who approved the cover and who authorized the escrows", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-authorization-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    writeRunFixture(runsDir, baseRecord());

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(0);
    expect(result.evidence?.states.authorization).toBe(
      "Authorized. The issuer approved the cover through its controller. The buyer then authorized both loan escrows on GATED through that controller, with no issuer signature per loan.",
    );
  });

  it("exports the bidder NOTE amounts when they match the archived receipt events", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-bidder-match-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    writeRunFixture(runsDir, baseRecord());

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(0);
    expect(result.evidence?.loans.B.cells.bidderPosition).toEqual({
      display:
        "The bidder seized 10 NOTE of collateral while not authorized for GATED and holding 0 GATED. The issuer then authorized it, and it withdrew 10 NOTE.",
      verification: "archived",
    });
  });

  it("refuses an edited noteCollateralSeized that disagrees with the archived fill_auction lot", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-seized-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    const record = baseRecord();
    record.loanB = {
      ...record.loanB!,
      bidder: {
        ...record.loanB!.bidder!,
        noteCollateralSeized: String(11n * USDC_UNIT),
      },
    };
    writeRunFixture(runsDir, record);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(1);
    expect(result.evidence).toBeNull();
    expect(existsSync(out)).toBe(false);
    expect(errors.join("\n")).toContain("noteCollateralSeized");
  });

  it("refuses an edited noteWithdrawn that disagrees with the archived withdraw_collateral amount", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-withdrawn-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    const record = baseRecord();
    record.loanB = {
      ...record.loanB!,
      bidder: {
        ...record.loanB!.bidder!,
        noteWithdrawn: String(11n * USDC_UNIT),
      },
    };
    writeRunFixture(runsDir, record);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(1);
    expect(result.evidence).toBeNull();
    expect(existsSync(out)).toBe(false);
    expect(errors.join("\n")).toContain("noteWithdrawn");
  });

  it("refuses when the archived fill_auction NOTE lot event is missing", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-nofill-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    writeRunFixture(runsDir, baseRecord(), { events: { bFill: [] } });
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(1);
    expect(result.evidence).toBeNull();
    expect(existsSync(out)).toBe(false);
    expect(errors.join("\n")).toContain("loan_b_bidder_fill_unauthorized");
  });

  it("refuses when the archived withdraw_collateral NOTE event is missing", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-nowithdraw-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    writeRunFixture(runsDir, baseRecord(), { events: { bidderWithdraw: [] } });
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(1);
    expect(result.evidence).toBeNull();
    expect(existsSync(out)).toBe(false);
    expect(errors.join("\n")).toContain("loan_b_bidder_note_position");
  });

  it("omits the B borrowerPosition cell when the recorded escrow state is not the checked zero state", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-bdebt-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    const record = baseRecord();
    record.loanB = { ...record.loanB!, escrowDebtAfter: "5" };
    writeRunFixture(runsDir, record);

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(0);
    const view = parseEvidence(JSON.parse(readFileSync(out, "utf8")));
    expect(view.error).toBeNull();
    expect(view.loans.B.cells.borrowerPosition).toBeUndefined();
  });

  it("refuses to build evidence from a report with a missing or unsupported check", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-build-"));
    const runsDir = path.join(tempDir, "runs");
    const record = baseRecord();
    writeRunFixture(runsDir, record);
    const report = await verifyRunRecord(
      record,
      {
        runsDir,
        loadReceipt: async (hash) => readArchivedReceipt(runsDir, RUN_DIR, hash),
        receiptSource: async () => "archived",
        ...verifyOverrides(),
      },
      {
        network: "local",
        workspaceRevision: "0".repeat(40),
        expectedRevision: "0".repeat(40),
        expectedRevisionSource: "cli",
      },
    );
    expect(report.ok).toBe(true);
    const journal = readRunJournal(runsDir, RUN_DIR);
    expect(journal).not.toBeNull();
    const missing = {
      ...report,
      checks: report.checks.filter((check) => check.id !== "loan_a_repayment_flows"),
    };
    expect(() =>
      buildEvidence(record, missing, {
        journal: journal!,
        transactionSource: () => "archived",
        receiptEvents: () => null,
      }),
    ).toThrow("check loan_a_repayment_flows missing");
    const unsupported = {
      ...report,
      checks: report.checks.map((check) =>
        check.id === "loan_a_covered_open"
          ? { ...check, source: "unavailable" as VerificationSource }
          : check,
      ),
    };
    expect(() =>
      buildEvidence(record, unsupported, {
        journal: journal!,
        transactionSource: () => "archived",
        receiptEvents: () => null,
      }),
    ).toThrow("unsupported source unavailable");
    expect(() =>
      buildEvidence(record, report, {
        journal: journal!,
        transactionSource: () => "archived",
        receiptEvents: () => null,
      }),
    ).toThrow("archived Blend repay event for loan A missing");
    const repayEvents = [
      {
        contract: record.contracts.pool,
        name: "repay",
        topics: ["repay", USDC, ESCROW_A],
        data: [17n * USDC_UNIT, 17n * USDC_UNIT],
      },
    ];
    expect(() =>
      buildEvidence(record, report, {
        journal: journal!,
        transactionSource: () => "archived",
        receiptEvents: (txHash) => (txHash === hash("aRepay") ? repayEvents : null),
      }),
    ).toThrow("archived receipt for bidder fill transaction");
    expect(() =>
      buildEvidence(record, report, {
        journal: journal!,
        transactionSource: () => "archived",
        receiptEvents: (txHash) => (txHash === hash("aRepay") ? repayEvents : []),
      }),
    ).toThrow("fill_auction NOTE lot event missing");
    const fillEvents = [
      {
        contract: record.contracts.pool,
        name: "fill_auction",
        topics: ["fill_auction", 0, ESCROW_B],
        data: [
          OUTSIDER,
          99n,
          { bid: { [USDC]: 17n * USDC_UNIT }, block: 255, lot: { [NOTE]: 10n * USDC_UNIT } },
        ],
      },
    ];
    expect(() =>
      buildEvidence(record, report, {
        journal: journal!,
        transactionSource: () => "archived",
        receiptEvents: (txHash) =>
          txHash === hash("aRepay") ? repayEvents : txHash === hash("bFill") ? fillEvents : [],
      }),
    ).toThrow("withdraw_collateral NOTE event missing");
  });

  it("refuses a run with an invalid updatedAt timestamp", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-updated-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    const record = baseRecord();
    record.updatedAt = "not-a-date";
    writeRunFixture(runsDir, record);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(1);
    expect(result.evidence).toBeNull();
    expect(existsSync(out)).toBe(false);
    expect(errors.join("\n")).toContain("updatedAt");
  });

  it("blocks passing checks whose source is simulated or unavailable", () => {
    const checks: VerificationCheck[] = [
      { id: "live_ok", ok: true, source: "live", detail: "" },
      { id: "archived_ok", ok: true, source: "archived", detail: "" },
      { id: "observed_ok", ok: true, source: "observed", detail: "" },
      { id: "passing_unavailable", ok: true, source: "unavailable", detail: "" },
      { id: "passing_simulated", ok: true, source: "simulated", detail: "" },
      { id: "failed_live", ok: false, source: "live", detail: "" },
    ];
    expect(failingRequiredChecks(checks).map((check) => check.id)).toEqual([
      "passing_unavailable",
      "passing_simulated",
      "failed_live",
    ]);
  });

  it("writes nothing when the live settlement check is unavailable", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-settlement-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    writeRunFixture(runsDir, baseRecord());
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    const result = await runExportCli(exportArgs(runsDir, out), {
      defaultRunsDir: runsDir,
      defaultOut: out,
      verify: { ...verifyOverrides(), readLiveSettlementState: async () => null },
    });
    expect(result.exitCode).toBe(1);
    expect(result.evidence).toBeNull();
    expect(existsSync(out)).toBe(false);
    expect(errors.join("\n")).toContain("[unavailable] loan_b_stranger_settlement");
  });

  it("writes nothing when the live wasm identity check is unavailable", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-wasm-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    writeRunFixture(runsDir, baseRecord());
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    const result = await runExportCli(exportArgs(runsDir, out), {
      defaultRunsDir: runsDir,
      defaultOut: out,
      verify: { ...verifyOverrides(), readLiveWasmHashes: async () => null },
    });
    expect(result.exitCode).toBe(1);
    expect(result.evidence).toBeNull();
    expect(existsSync(out)).toBe(false);
    expect(errors.join("\n")).toContain("contract_wasm_live");
  });

  it("blocks export when a recorded completion receipt lacks the Redeem removal", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-removal-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "evidence.json");
    writeRunFixture(runsDir, baseRecord(), { omitRedeemRemoval: true });
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(1);
    expect(result.evidence).toBeNull();
    expect(existsSync(out)).toBe(false);
    expect(errors.join("\n")).toContain("redemption_pending_entry_removed");
  });

  it("creates missing parent directories for --out", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "export-evidence-outdir-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "new", "dir", "evidence.json");
    writeRunFixture(runsDir, baseRecord());

    const result = await runExportCli(exportArgs(runsDir, out), context(runsDir, out));
    expect(result.exitCode).toBe(0);
    expect(existsSync(out)).toBe(true);
  });
});
