import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Account,
  Address,
  Asset,
  Keypair,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { Server } from "@stellar/stellar-sdk/rpc";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoanSettlementState } from "../src/chain";
import { Client as EscrowClient, Status, type Loan } from "../src/contracts/covered-escrow";
import { Client as PoolClient, type Reserve } from "../src/contracts/pool";
import {
  createVerifyDeps,
  decodeContractInvocations,
  decodeEnvelopeSource,
  decodeTransactionMeta,
  expectedWasmIdentities,
  fetchHorizonTransaction,
  fetchLiveWasmHashes,
  listRuns,
  mapWindowsDrivePath,
  parseVerifyArgs,
  readArchivedReceipt,
  readReleaseWasmHashes,
  resolveExpectedRevision,
  runVerifyCli,
  selectRun,
  validateReceiptEnvelope,
  verifyRunRecord,
  workspaceRevision,
  type ArchivedReceipt,
  type RunRecord,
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
const RELEASE_MANIFEST = JSON.parse(
  readFileSync(new URL("../../deployments/release.json", import.meta.url), "utf8"),
) as { templates: Record<string, { sha256: string }> };
const RELEASE_HASHES = {
  note: RELEASE_MANIFEST.templates.note.sha256,
  governor: RELEASE_MANIFEST.templates.poolGovernor.sha256,
  cover: RELEASE_MANIFEST.templates.cover.sha256,
  coveredEscrow: RELEASE_MANIFEST.templates.coveredEscrow.sha256,
  issuerController: RELEASE_MANIFEST.templates.issuerController.sha256,
};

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
  const meta = new xdr.TransactionMeta(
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
  );
  return meta.toXDR("base64");
}

function successResultXdr(): string {
  return new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("100"),
    result: xdr.TransactionResultResult.txSuccess([]),
    ext: new xdr.TransactionResultExt(0),
  }).toXDR("base64");
}

function failedResultXdr(): string {
  return new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("100"),
    result: xdr.TransactionResultResult.txFailed([]),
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

function hash(label: string): string {
  if (!(label in HASHES)) throw new Error(`unknown fixture tx ${label}`);
  return HASHES[label as TxLabel];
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
      ...RELEASE_HASHES,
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

function receiptsFor(record: RunRecord): Map<string, ArchivedReceipt> {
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
      { contract: POOL, topics: ["fill_auction", 0, ESCROW_B], data: nativeToScVal(1n, { type: "i128" }) },
    ],
    bSettle: [],
    bClaim: [
      tokenEvent(GATED, "transfer", 12n * USDC_UNIT, ESCROW_B, BUYER),
      tokenEvent(USDC, "transfer", 12n * USDC_UNIT, ESCROW_B, BUYER),
    ],
    bidderWithdraw: [
      { contract: POOL, topics: ["withdraw_collateral", NOTE, OUTSIDER], data: nativeToScVal(1n, { type: "i128" }) },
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
            resultMetaXdr: metaXdr(events[name] ?? [], removals[name] ?? [], returned[name]),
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

function wasmInstanceEntries(record: RunRecord) {
  return expectedWasmIdentities(record).map((target) => {
    if (!target.address || !target.expected) throw new Error("missing wasm target");
    const val = xdr.ScVal.scvContractInstance(
      new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(target.expected, "hex")),
        storage: null,
      }),
    );
    const data = xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: new xdr.ExtensionPoint(0),
        contract: new Address(target.address).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent(),
        val,
      }),
    );
    return { xdr: data.toXDR("base64") };
  });
}

function depsFor(record: RunRecord) {
  const receipts = receiptsFor(record);
  return {
    runsDir: "/unused",
    loadReceipt: async (txHash: string) => receipts.get(txHash) ?? null,
    receiptSource: async () => "archived" as const,
    readLiveWasmHashes: async (runRecord: RunRecord) => liveHashesFor(runRecord),
    releaseWasmHashes: { templates: { ...RELEASE_HASHES }, instances: {} },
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

describe("transaction meta and envelope decoding", () => {
  it("decodes transfer, mint, burn events and pending-entry removals", () => {
    const redeemKey = xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("Redeem"),
      new Address(OUTSIDER).toScVal(),
    ]);
    const decoded = decodeTransactionMeta(
      metaXdr(
        [
          tokenEvent(USDC, "transfer", 123n, POOL, BORROWER),
          tokenEvent(GATED, "mint", 456n, null, BUYER),
          tokenEvent(NOTE, "burn", 789n, OUTSIDER, null),
          tokenEvent(ESCROW_B, "transfer", 1n, ESCROW_A, ESCROW_B),
        ],
        [{ contract: COVER, key: redeemKey }],
      ),
      [USDC, GATED, NOTE],
    );
    expect(decoded.movements).toEqual([
      { contract: USDC, kind: "transfer", from: POOL, to: BORROWER, amount: 123n },
      { contract: GATED, kind: "mint", from: null, to: BUYER, amount: 456n },
      { contract: NOTE, kind: "burn", from: OUTSIDER, to: null, amount: 789n },
    ]);
    expect(decoded.events.some((event) => event.name === "transfer")).toBe(true);
    expect(decoded.storageRemovals).toEqual([
      { contract: COVER, key: ["Redeem", OUTSIDER] },
    ]);
  });

  it("decodes the transaction envelope source account", () => {
    expect(decodeEnvelopeSource(paymentEnvelope(STRANGER, "source-check"), PASS)).toBe(STRANGER);
    expect(decodeEnvelopeSource("not-xdr", PASS)).toBeNull();
  });

  it("validates the envelope hash and transaction result XDR", () => {
    const envelope = paymentEnvelope(STRANGER, "envelope-check");
    const txHash = envelopeHash(envelope);
    const base: ArchivedReceipt = {
      hash: txHash,
      status: "SUCCESS",
      ledger: 10,
      createdAt: "2026-12-20T00:00:00Z",
      envelopeXdr: envelope,
      resultXdr: successResultXdr(),
    };
    expect(validateReceiptEnvelope(base, PASS, txHash)).toBeNull();
    expect(validateReceiptEnvelope({ ...base, resultXdr: failedResultXdr() }, PASS, txHash)).toContain(
      "successful",
    );
    expect(
      validateReceiptEnvelope(
        { ...base, envelopeXdr: paymentEnvelope(ADMIN, "different-envelope") },
        PASS,
        txHash,
      ),
    ).toContain("does not match");
  });

  it("decodes contract invocations and rejects a plain payment envelope", () => {
    const invocations = decodeContractInvocations(ENVELOPES.bSettle);
    expect(invocations).not.toBeNull();
    expect(invocations).toHaveLength(1);
    expect(invocations?.[0].contractId).toBe(ESCROW_B);
    expect(invocations?.[0].functionName).toBe("settle");
    expect(invocations?.[0].args[0]).toBe(STRANGER);
    expect(invocations?.[0].args[1]).toBe(0n);
    expect(decodeContractInvocations(paymentEnvelope(STRANGER, "payment-settle"))).toEqual([]);
  });

  it("reads live contract instance wasm hashes for both loan escrows through RPC", async () => {
    const record = baseRecord();
    const targets = expectedWasmIdentities(record);
    expect(targets.map((target) => target.name)).toEqual([
      "note",
      "governor",
      "cover",
      "coveredEscrow",
      "coveredEscrow",
      "issuerController",
    ]);
    const entries = wasmInstanceEntries(record);
    const result = JSON.stringify({ result: { entries } });
    const fetchImpl = (async () =>
      new Response(result, { status: 200 })) as unknown as typeof fetch;
    const live = await fetchLiveWasmHashes(record, fetchImpl);
    expect(live).toEqual(liveHashesFor(record));

    const failing = (async () => {
      throw new Error("rpc unavailable");
    }) as unknown as typeof fetch;
    expect(await fetchLiveWasmHashes(record, failing)).toBeNull();
  });
});

describe("verifyRunRecord", () => {
  let tempDir: string | null = null;
  afterEach(() => {
    vi.restoreAllMocks();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("verifies a complete two-loan paused-and-completed record", async () => {
    const record = baseRecord();
    record.loanB!.escrowPositionEmpty = false;
    record.loanB!.escrowDebtAfter = "100";
    const report = await verifyRunRecord(record, depsFor(record), {
      network: "local",
      workspaceRevision: record.sourceRevision,
    });
    expect(report.checks.filter((check) => !check.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.checks.map((check) => check.id)).toEqual(
      expect.arrayContaining([
        "source_revision",
        "network",
        "contract_identities",
        "contract_wasm_live",
        "transaction_receipts",
        "loan_a_covered_open",
        "loan_a_note_position",
        "loan_a_borrower_collateral_return",
        "loan_a_repayment_flows",
        "loan_a_borrower_usdc",
        "loan_b_buyer_cap",
        "loan_b_covered_open",
        "loan_b_stranger_settlement",
        "loan_b_backstop",
        "loan_b_buyer_claim",
        "loan_b_bidder_note_position",
        "loan_b_bidder_fill_unauthorized",
        "loan_steps",
        "redemption_request",
        "redemption_completion",
        "redemption_completion_transfer",
        "redemption_pending_entry_removed",
        "redemption_recorded_observations",
      ]),
    );
    expect(report.checks.every((check) => check.ok)).toBe(true);
    expect(report.checks.find((check) => check.id === "loan_b_stranger_settlement")?.source).toBe("live");
  });

  it("uses read-only RPC simulations for escrow, cover and Blend even with archived receipts", async () => {
    const record = baseRecord();
    tempDir = mkdtempSync(path.join(tmpdir(), "verify-live-"));
    const runDir = path.join(tempDir, record.run);
    const receiptDir = path.join(runDir, "receipts");
    mkdirSync(receiptDir, { recursive: true });
    writeFileSync(path.join(runDir, "run.json"), JSON.stringify(record), "utf8");
    for (const [hash, receipt] of receiptsFor(record)) {
      writeFileSync(path.join(receiptDir, `${hash}.json`), JSON.stringify(receipt), "utf8");
    }

    const opts = { rpcUrl: record.rpcUrl!, networkPassphrase: PASS, allowHttp: true };
    const escrow = new EscrowClient({ ...opts, contractId: ESCROW_B });
    const pool = new PoolClient({ ...opts, contractId: POOL });
    const loan: Loan = {
      borrower: BORROWER, buyer: BUYER, cash: USDC, cover: COVER, gated: GATED,
      note: NOTE, pool: POOL, borrowed: 17n * USDC_UNIT, collateral_amount: 20n * USDC_UNIT,
      reserve: 20n * USDC_UNIT, maturity: 100n, status: Status.Settled,
    };
    const reserve: Reserve = {
      asset: USDC,
      config: {
        c_factor: 0, decimals: 7, enabled: true, index: 0, l_factor: 0, max_util: 0,
        r_base: 0, r_one: 0, r_three: 0, r_two: 0, reactivity: 0, supply_cap: 0n, util: 0,
      },
      data: {
        b_rate: 1_000_000_000_000n, b_supply: 0n, backstop_credit: 0n,
        d_rate: 1_000_000_000_000n, d_supply: 0n, ir_mod: 0n, last_time: 0n,
      },
      scalar: USDC_UNIT,
    };
    const returndata = {
      loan: escrow.spec.nativeToScVal(loan, escrow.spec.getFunc("loan").outputs()[0]),
      get_positions: pool.spec.nativeToScVal(
        { liabilities: new Map(), collateral: new Map(), supply: new Map() },
        pool.spec.getFunc("get_positions").outputs()[0],
      ),
      outstanding: nativeToScVal(100n, { type: "i128" }),
      get_reserve: pool.spec.nativeToScVal(reserve, pool.spec.getFunc("get_reserve").outputs()[0]),
    };
    const invocations: ReturnType<typeof decodeContractInvocations>[] = [];
    const simulate = vi.spyOn(Server.prototype, "simulateTransaction").mockImplementation(async (tx) => {
      const calls = decodeContractInvocations(tx.toXDR());
      invocations.push(calls);
      const fn = calls?.[0]?.functionName;
      if (!fn || !Object.hasOwn(returndata, fn)) throw new Error(`unexpected simulation: ${fn}`);
      return {
        _parsed: true, id: "1", latestLedger: 20_000, events: [],
        transactionData: new SorobanDataBuilder(), minResourceFee: "0",
        result: { auth: [], retval: returndata[fn as keyof typeof returndata] },
      };
    });
    const send = vi.spyOn(Server.prototype, "sendTransaction").mockRejectedValue(new Error("unexpected send"));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const transactionMarker = "/transactions/";
      if (url.includes(transactionMarker)) {
        const txHash = url.slice(url.lastIndexOf(transactionMarker) + transactionMarker.length);
        const receipt = receiptsFor(record).get(txHash);
        if (!receipt) return new Response("not found", { status: 404 });
        return new Response(
          JSON.stringify({
            ledger: receipt.ledger,
            created_at: receipt.createdAt,
            successful: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ result: { entries: wasmInstanceEntries(record) } }));
    };
    const args = ["--run", record.run, "--expected-revision", record.sourceRevision!];
    const result = await runVerifyCli(args, tempDir, fetchImpl);
    expect(result.exitCode).toBe(0);
    expect(result.report?.checks.find((check) => check.id === "loan_b_stranger_settlement")).toMatchObject({
      ok: true, source: "live",
    });
    expect(invocations.flat()).toEqual([
      { contractId: ESCROW_B, functionName: "loan", args: [] },
      { contractId: POOL, functionName: "get_positions", args: [ESCROW_B] },
      { contractId: COVER, functionName: "outstanding", args: [ESCROW_B] },
      { contractId: POOL, functionName: "get_reserve", args: [USDC] },
    ]);

    returndata.outstanding = xdr.ScVal.scvVoid();
    const invalidCover = await runVerifyCli(args, tempDir, fetchImpl);
    expect(invalidCover.report?.checks.find((check) => check.id === "loan_b_stranger_settlement")).toMatchObject({
      ok: false, source: "unavailable",
    });

    simulate.mockClear();
    const offline = await runVerifyCli([...args, "--offline"], tempDir, fetchImpl);
    expect(offline.exitCode).toBe(0);
    expect(offline.report?.checks.find((check) => check.id === "loan_b_stranger_settlement")).toMatchObject({
      ok: false,
      source: "unavailable",
      notCheckedOffline: true,
    });
    expect(
      offline.report?.checks.find((check) => check.id === "loan_b_stranger_settlement")?.detail,
    ).toContain("not checked offline");
    expect(simulate).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["open escrow", { status: "Open" }],
    ["nonempty Blend position", { positionEmpty: false }],
    ["nonzero USDC debt", { debt: 1n }],
    ["different escrow", { escrow: ESCROW_A }],
    ["unavailable RPC state", null],
  ] as const)("rejects an otherwise valid settlement receipt with %s", async (_label, change) => {
    const record = baseRecord();
    const deps = depsFor(record);
    const live = await deps.readLiveSettlementState();
    if (!live) throw new Error("missing settlement state fixture");
    deps.readLiveSettlementState = async () => change === null ? null : { ...live, ...change };
    const report = await verifyRunRecord(record, deps, { expectedRevision: record.sourceRevision });
    expect(report.checks.find((check) => check.id === "transaction_receipts")?.ok).toBe(true);
    expect(report.checks.find((check) => check.id === "loan_b_stranger_settlement")).toMatchObject({
      ok: false,
      source: change === null ? "unavailable" : "live",
    });
    expect(report.ok).toBe(false);
  });

  it.each(["loan1", "loan2"] as const)("rejects an inconsistent %s escrow identity", async (key) => {
    const record = baseRecord();
    const otherEscrow = StrKey.encodeContract(Buffer.alloc(32, 77));
    record.escrows = { ...record.escrows, [key]: otherEscrow };
    const deps = depsFor(record);
    deps.readLiveWasmHashes = async () => ({
      ...liveHashesFor(baseRecord()),
      [otherEscrow]: record.contractWasmHashes!.coveredEscrow,
    });
    const report = await verifyRunRecord(record, deps, { expectedRevision: record.sourceRevision });
    expect(report.checks.find((check) => check.id === "contract_wasm_live")?.ok).toBe(false);
    expect(report.ok).toBe(false);
  });

  it("fails when a recorded loan step is another transaction, sender or order", async () => {
    const steps = async (record: RunRecord, deps = depsFor(record)) =>
      (await verifyRunRecord(record, deps)).checks.find((check) => check.id === "loan_steps");
    expect(await steps(baseRecord())).toMatchObject({ ok: true, source: "archived" });

    const fields: Array<[string, (record: RunRecord, value: string) => void]> = [
      ["aOpen", (record, value) => { record.loanA!.openTx = value; }],
      ["aAuthorize", (record, value) => { record.loanA!.authorizeEscrowTx = value; }],
      ["bOpen", (record, value) => { record.loanB!.openTx = value; }],
      ["bAuthorize", (record, value) => { record.loanB!.authorizeEscrowTx = value; }],
      ["priceDrop", (record, value) => { record.loanB!.priceDropTx = value; }],
      ["auction", (record, value) => { record.loanB!.newAuctionTx = value; }],
      ["bidderSupply", (record, value) => { record.loanB!.bidderSupplyTx = value; }],
      ["bidderAuthorize", (record, value) => { record.loanB!.bidder!.authorizeTx = value; }],
      ["bidderRegister", (record, value) => { record.loanB!.bidder!.registerTx = value; }],
    ];
    for (const [step, set] of fields) {
      for (const [other] of [...fields, ["bClaim"] as const]) {
        if (other === step) continue;
        const record = baseRecord();
        set(record, hash(other));
        expect((await steps(record))?.ok, `${step} replaced by ${other}`).toBe(false);
      }
    }

    const wrongBuyer = baseRecord();
    wrongBuyer.accounts!.buyer = { address: STRANGER };
    expect((await steps(wrongBuyer))?.detail).toContain("loan A authorize escrow: sent by");

    const wrongController = baseRecord();
    wrongController.contracts.issuerController = COVER;
    expect((await steps(wrongController))?.ok).toBe(false);

    const early = baseRecord();
    const deps = depsFor(early);
    const original = deps.loadReceipt;
    deps.loadReceipt = async (txHash: string) => {
      const receipt = await original(txHash);
      return receipt && txHash === hash("bidderAuthorize") ? { ...receipt, ledger: 39 } : receipt;
    };
    deps.readHorizonTransaction = async (txHash: string) => {
      const receipt = await deps.loadReceipt(txHash);
      return receipt
        ? { status: "found" as const, ledger: receipt.ledger, createdAt: receipt.createdAt }
        : { status: "not_found" as const };
    };
    expect((await steps(early, deps))?.detail).toContain("authorize bidder at ledger 39 is not after claim");
  });

  it("fails when recorded loan terms differ from the archived calls", async () => {
    for (const loan of ["loanA", "loanB"] as const) {
      for (const field of ["reserve", "collateral", "borrow"] as const) {
        const record = baseRecord();
        record[loan]![field] = String(BigInt(record[loan]![field]) + 100_000n);
        const report = await verifyRunRecord(record, depsFor(record));
        const steps = report.checks.find((check) => check.id === "loan_steps");
        expect(steps?.ok, `${loan}.${field}`).toBe(false);
        expect(steps?.detail).toContain(
          `loan ${loan === "loanA" ? "A" : "B"} ${field === "reserve" ? "open" : "borrow"}:`,
        );
      }
    }
  });

  it("fails when the recorded loan A repayment differs from the repay receipt", async () => {
    const check = async (edit: (loan: NonNullable<RunRecord["loanA"]>) => void) => {
      const record = baseRecord();
      edit(record.loanA!);
      const report = await verifyRunRecord(record, depsFor(record));
      return report.checks.find((entry) => entry.id === "loan_a_borrower_usdc");
    };
    expect((await check(() => undefined))?.ok).toBe(true);
    // Interest between the script's read and the repayment is not an error.
    expect(
      (await check((loan) => { loan.borrowerDebtBeforeRepay = String(17n * USDC_UNIT - 1n); }))?.ok,
    ).toBe(true);
    expect(
      (await check((loan) => { loan.borrowerDebtBeforeRepay = String(17n * USDC_UNIT + 1n); }))?.ok,
    ).toBe(false);
    expect(
      (await check((loan) => {
        loan.borrowerUsdcBalanceAfter = "5000000";
        loan.borrowerUsdcSpent = "175000000";
      }))?.ok,
    ).toBe(false);
  });

  it("fails when the issuer controller runs other code than the release or has no recorded hash", async () => {
    const live = async (record: RunRecord, deps = depsFor(record)) =>
      (await verifyRunRecord(record, deps)).checks.find((check) => check.id === "contract_wasm_live");
    expect(await live(baseRecord())).toMatchObject({ ok: true });

    const record = baseRecord();
    const deps = depsFor(record);
    deps.readLiveWasmHashes = async (runRecord: RunRecord) => ({
      ...liveHashesFor(runRecord),
      [CONTROLLER]: "e".repeat(64),
    });
    expect((await live(record, deps))?.detail).toContain("issuerController");

    const missing = baseRecord();
    delete missing.contractWasmHashes!.issuerController;
    expect((await live(missing))?.ok).toBe(false);
  });

  it("requires distinct loan escrow identities even when both record fields agree", async () => {
    const record = baseRecord();
    record.loanA!.escrow = ESCROW_B;
    record.escrows!.loan1 = ESCROW_B;
    const report = await verifyRunRecord(record, depsFor(record), {
      expectedRevision: record.sourceRevision,
    });
    expect(report.checks.find((check) => check.id === "contract_wasm_live")?.ok).toBe(false);
  });

  it("rejects live wasm hashes that match the run record but differ from release.json", async () => {
    const record = baseRecord();
    const deps = depsFor(record);
    deps.releaseWasmHashes = {
      templates: {
        ...RELEASE_HASHES,
        cover: "f".repeat(64),
      },
      instances: {},
    };
    const report = await verifyRunRecord(record, deps, {
      expectedRevision: record.sourceRevision,
    });
    const check = report.checks.find((entry) => entry.id === "contract_wasm_live");
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain("release");
    expect(report.ok).toBe(false);
  });

  it("rejects a receipt whose ledger or time differs from Horizon when online", async () => {
    const record = baseRecord();
    const deps = depsFor(record);
    const original = deps.readHorizonTransaction;
    deps.readHorizonTransaction = async (txHash: string) => {
      const horizon = await original(txHash);
      if (txHash === hash("aOpen") && horizon.status === "found") {
        return { ...horizon, ledger: horizon.ledger + 1 };
      }
      if (txHash === hash("aRepay") && horizon.status === "found") {
        return { ...horizon, createdAt: "2026-12-21T00:00:00Z" };
      }
      return horizon;
    };
    const report = await verifyRunRecord(record, deps, {
      expectedRevision: record.sourceRevision,
    });
    const receiptsCheck = report.checks.find((entry) => entry.id === "transaction_receipts");
    expect(receiptsCheck?.ok).toBe(false);
    expect(receiptsCheck?.detail).toContain("Horizon");
    const offline = await verifyRunRecord(record, deps, {
      expectedRevision: record.sourceRevision,
      offline: true,
    });
    expect(offline.checks.find((entry) => entry.id === "transaction_receipts")?.ok).toBe(true);
  });

  it("takes RPC and Horizon URLs from network settings or the CLI, never the record", async () => {
    const record = baseRecord();
    record.network = "testnet";
    record.networkPassphrase = "Test SDF Network ; September 2015";
    record.rpcUrl = "https://evil.example/rpc";
    record.horizonUrl = "https://evil.example";
    const requested: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requested.push(url);
      if (url.includes("/transactions/")) {
        return new Response(
          JSON.stringify({
            ledger: 1,
            created_at: "2026-12-20T00:00:00Z",
            successful: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { entries: [] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const deps = createVerifyDeps({
      run: record.run,
      runsDir: path.join(tmpdir(), "missing-verify-runs"),
      record,
      offline: false,
      fetchImpl,
    });
    await deps.readHorizonTransaction?.("a".repeat(64));
    await deps.loadReceipt?.("b".repeat(64));
    await deps.readLiveWasmHashes?.(record);
    const urls = requested.join("\n");
    expect(urls).toContain("https://horizon-testnet.stellar.org/transactions/");
    expect(urls).toContain("https://soroban-testnet.stellar.org");
    expect(urls).not.toContain("evil.example");

    const localRecord = baseRecord();
    localRecord.rpcUrl = "https://evil.example/local-rpc";
    localRecord.horizonUrl = "https://evil.example/local-horizon";
    requested.length = 0;
    const localDeps = createVerifyDeps({
      run: localRecord.run,
      runsDir: path.join(tmpdir(), "missing-verify-runs"),
      record: localRecord,
      offline: false,
      fetchImpl,
    });
    await localDeps.readHorizonTransaction?.("c".repeat(64));
    await localDeps.loadReceipt?.("d".repeat(64));
    const localUrls = requested.join("\n");
    expect(localUrls).toContain("http://localhost:8020/transactions/");
    expect(localUrls).toContain("http://localhost:8020/soroban/rpc");
    expect(localUrls).not.toContain("evil.example");

    requested.length = 0;
    const overridden = createVerifyDeps({
      run: record.run,
      runsDir: path.join(tmpdir(), "missing-verify-runs"),
      record,
      offline: false,
      fetchImpl,
      rpcUrl: "https://rpc.example/rpc",
      horizonUrl: "https://horizon.example",
    });
    await overridden.readHorizonTransaction?.("e".repeat(64));
    await overridden.loadReceipt?.("f".repeat(64));
    const overriddenUrls = requested.join("\n");
    expect(overriddenUrls).toContain("https://horizon.example/transactions/");
    expect(overriddenUrls).toContain("https://rpc.example/rpc");

    const parsed = parseVerifyArgs(
      [
        "--network",
        "testnet",
        "--rpc-url",
        "https://rpc.example/rpc",
        "--horizon-url",
        "https://horizon.example",
      ],
      "/unused",
    );
    expect(parsed.rpcUrl).toBe("https://rpc.example/rpc");
    expect(parsed.horizonUrl).toBe("https://horizon.example");
  });

  it("reads fresh testnet market runs from their own folder", () => {
    const runsDir = (...argv: string[]) => parseVerifyArgs(argv, "/repo/deployments/runs").runsDir;
    expect(runsDir("--network", "testnet", "--market", "fresh")).toBe("/repo/deployments/runs-fresh");
    expect(runsDir("--market", "fresh", "--run", "r1")).toBe("/repo/deployments/runs-fresh");
    expect(runsDir("--network", "testnet")).toBe("/repo/deployments/runs");
    expect(runsDir("--network", "local", "--market", "fresh")).toBe("/repo/deployments/runs");
    expect(runsDir("--market", "fresh", "--network", "testnet", "--runs-dir", "/other")).toBe("/other");
    expect(() => runsDir("--network", "testnet", "--market", "old")).toThrow("--market must be fresh");
  });

  it("returns distinct Horizon outcomes and retries transient failures", async () => {
    const hash = "a".repeat(64);
    let calls = 0;
    const transient = (async () => {
      calls += 1;
      if (calls === 1) throw new Error("network down");
      if (calls === 2) return new Response("busy", { status: 503 });
      return new Response(
        JSON.stringify({
          ledger: 123,
          created_at: "2026-12-20T00:00:00Z",
          successful: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    expect(
      await fetchHorizonTransaction("https://horizon.example", hash, transient, 1000, 1),
    ).toEqual({ status: "found", ledger: 123, createdAt: "2026-12-20T00:00:00Z" });
    expect(calls).toBe(3);

    let notFoundCalls = 0;
    const notFound = (async () => {
      notFoundCalls += 1;
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    expect(
      await fetchHorizonTransaction("https://horizon.example", hash, notFound, 1000, 1),
    ).toEqual({ status: "not_found" });
    expect(notFoundCalls).toBe(1);

    let failedCalls = 0;
    const failed = (async () => {
      failedCalls += 1;
      return new Response(
        JSON.stringify({
          ledger: 123,
          created_at: "2026-12-20T00:00:00Z",
          successful: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    expect(
      await fetchHorizonTransaction("https://horizon.example", hash, failed, 1000, 1),
    ).toEqual({ status: "failed" });
    expect(failedCalls).toBe(1);

    let unreachableCalls = 0;
    const unavailable = (async () => {
      unreachableCalls += 1;
      return new Response("unavailable", { status: 429 });
    }) as unknown as typeof fetch;
    expect(
      await fetchHorizonTransaction("https://horizon.example", hash, unavailable, 1000, 1),
    ).toEqual({ status: "unreachable", error: expect.stringContaining("429") });
    expect(unreachableCalls).toBe(3);
  });

  it("records Horizon outages without dropping receipts or accusing dependent checks", async () => {
    const record = baseRecord();
    const deps = depsFor(record);
    let calls = 0;
    deps.readHorizonTransaction = async () => {
      calls += 1;
      return { status: "unreachable", error: "timed out" };
    };
    const report = await verifyRunRecord(record, deps, {
      expectedRevision: record.sourceRevision,
    });
    const receiptsCheck = report.checks.find((check) => check.id === "transaction_receipts");
    expect(receiptsCheck).toMatchObject({ ok: false, source: "unavailable" });
    expect(receiptsCheck?.detail).toContain("Horizon unreachable");
    expect(receiptsCheck?.detail).not.toContain("differs");
    expect(calls).toBe(3);
    expect(report.ok).toBe(false);
    for (const id of [
      "loan_a_covered_open",
      "loan_b_bidder_fill_unauthorized",
      "redemption_pending_entry_removed",
      "redemption_completion_transfer",
      "redemption_completion",
    ]) {
      expect(report.checks.find((check) => check.id === id)?.ok).toBe(true);
    }
    expect(
      report.checks.find((check) => check.id === "loan_b_bidder_fill_unauthorized")?.detail,
    ).toContain("event=true");
  });

  it("reports not found, failed and unreachable Horizon lookups distinctly", async () => {
    const record = baseRecord();
    const deps = depsFor(record);
    const receipts = receiptsFor(record);
    deps.readHorizonTransaction = async (txHash) => {
      if (txHash === hash("aOpen")) return { status: "not_found" };
      if (txHash === hash("aRepay")) return { status: "failed" };
      if (txHash === hash("bOpen")) {
        return { status: "unreachable", error: "503 Service Unavailable" };
      }
      const receipt = receipts.get(txHash);
      return receipt
        ? { status: "found", ledger: receipt.ledger, createdAt: receipt.createdAt }
        : { status: "unreachable", error: "missing fixture" };
    };
    const report = await verifyRunRecord(record, deps, {
      expectedRevision: record.sourceRevision,
    });
    const receiptsCheck = report.checks.find((check) => check.id === "transaction_receipts");
    expect(receiptsCheck).toMatchObject({ ok: false, source: "unavailable" });
    const detail = receiptsCheck?.detail ?? "";
    expect(detail).toContain("not found on Horizon");
    expect(detail).toContain("Horizon says the transaction failed");
    expect(detail).toContain("Horizon unreachable");
  });

  it("lists receipt mismatches before outages when reporting more than six problems", async () => {
    const record = baseRecord();
    const deps = depsFor(record);
    const receipts = receiptsFor(record);
    const hashes = (record.txs ?? []).map((tx) => tx.hash);
    const missing = new Set(hashes.slice(0, 7));
    deps.loadReceipt = async (txHash) =>
      missing.has(txHash) ? null : (receipts.get(txHash) ?? null);
    const mismatchHash = hashes[7]!;
    const mismatchReceipt = receipts.get(mismatchHash)!;
    deps.readHorizonTransaction = async (txHash) => {
      if (txHash === mismatchHash) {
        return {
          status: "found" as const,
          ledger: mismatchReceipt.ledger + 1,
          createdAt: mismatchReceipt.createdAt,
        };
      }
      const receipt = receipts.get(txHash);
      return receipt
        ? { status: "found" as const, ledger: receipt.ledger, createdAt: receipt.createdAt }
        : { status: "not_found" as const };
    };
    const report = await verifyRunRecord(record, deps, {
      expectedRevision: record.sourceRevision,
    });
    const check = report.checks.find((entry) => entry.id === "transaction_receipts");
    expect(check?.ok).toBe(false);
    const detail = check?.detail ?? "";
    expect(detail).toContain("differs from receipt ledger");
    expect(detail.indexOf("differs from receipt ledger")).toBeLessThan(
      detail.indexOf("receipt unavailable"),
    );
  });

  it("reads release template hashes and a Horizon transaction ledger and time", async () => {
    const release = JSON.parse(
      readFileSync(new URL("../../deployments/release.json", import.meta.url), "utf8"),
    ) as { templates: Record<string, { sha256: string }> };
    const manifestPath = path.join(
      mkdtempSync(path.join(tmpdir(), "release-hashes-")),
      "release.json",
    );
    writeFileSync(manifestPath, JSON.stringify(release), "utf8");
    expect(readReleaseWasmHashes(manifestPath)).toEqual({
      templates: RELEASE_HASHES,
      instances: {
        "testnet:CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD":
          "7ced86fcf8dbbd1140d4e4a99d63266ab738addeac058582571ce4cdd3d5a26d",
      },
    });
    const fetchImpl = (async (url: string) =>
      new Response(
        JSON.stringify({ ledger: 123, created_at: "2026-12-20T00:00:00Z", successful: true }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;
    expect(await fetchHorizonTransaction("https://horizon.example", "a".repeat(64), fetchImpl)).toEqual({
      status: "found",
      ledger: 123,
      createdAt: "2026-12-20T00:00:00Z",
    });
  });

  it("tells the operator how to record or override a git-based revision mismatch without copying the record commit", async () => {
    const record = baseRecord();
    const deps = depsFor(record);
    const report = await verifyRunRecord(record, deps, {
      network: "local",
      expectedRevision: "1".repeat(40),
      expectedRevisionSource: "git-rev-parse",
    });
    const check = report.checks.find((entry) => entry.id === "source_revision");
    expect(check?.ok).toBe(false);
    const localDetail = check?.detail ?? "";
    expect(localDetail.endsWith(
      "pass EXPECTED_REVISION=<the commit you ran the demo from, as recorded in the release or tag you trust>",
    )).toBe(true);
    expect(localDetail).not.toContain(`EXPECTED_REVISION=${record.sourceRevision}`);
    expect(localDetail).not.toContain("demoSourceRevision");

    const testnetRecord = {
      ...record,
      network: "testnet" as const,
      networkPassphrase: "Test SDF Network ; September 2015",
    };
    const testnetReport = await verifyRunRecord(testnetRecord, depsFor(testnetRecord), {
      network: "testnet",
      expectedRevision: "1".repeat(40),
      expectedRevisionSource: "git-rev-parse",
    });
    const testnetDetail =
      testnetReport.checks.find((entry) => entry.id === "source_revision")?.detail ?? "";
    expect(testnetDetail.endsWith(
      "set demoSourceRevision in deployments/release.json to the run's commit, or pass EXPECTED_REVISION=<the commit you ran the demo from, as recorded in the release or tag you trust>",
    )).toBe(true);
    expect(testnetDetail).not.toContain(`EXPECTED_REVISION=${record.sourceRevision}`);

    const cliReport = await verifyRunRecord(record, deps, {
      network: "local",
      expectedRevision: "1".repeat(40),
      expectedRevisionSource: "cli",
    });
    expect(
      cliReport.checks.find((entry) => entry.id === "source_revision")?.detail,
    ).not.toContain("demoSourceRevision");
  });

  it("requires an independent release revision match and reports live identity coverage", async () => {
    const record = baseRecord();
    const mismatched = await verifyRunRecord(record, depsFor(record), {
      network: "local",
      workspaceRevision: "1".repeat(40),
    });
    expect(mismatched.ok).toBe(false);
    expect(mismatched.checks.find((check) => check.id === "source_revision")?.ok).toBe(false);

    const noExpected = await verifyRunRecord(record, depsFor(record), { network: "local" });
    expect(noExpected.ok).toBe(false);
    expect(noExpected.checks.find((check) => check.id === "source_revision")?.ok).toBe(false);

    const unavailableDeps = depsFor(record);
    unavailableDeps.readLiveWasmHashes = async () => null;
    const unavailable = await verifyRunRecord(record, unavailableDeps, {
      network: "local",
      expectedRevision: record.sourceRevision,
    });
    expect(unavailable.ok).toBe(false);
    expect(unavailable.checks.find((check) => check.id === "contract_wasm_live")).toMatchObject({
      ok: false,
      source: "unavailable",
    });

    const partialDeps = depsFor(record);
    partialDeps.readLiveWasmHashes = async (runRecord: RunRecord) => {
      const live = liveHashesFor(runRecord);
      delete live[ESCROW_B];
      return live;
    };
    const partial = await verifyRunRecord(record, partialDeps, {
      network: "local",
      expectedRevision: record.sourceRevision,
    });
    const liveCheck = partial.checks.find((check) => check.id === "contract_wasm_live");
    expect(liveCheck?.ok).toBe(false);
    expect(liveCheck?.detail).toContain("5 checked");
  });

  it("fails when a receipt is missing, unsuccessful, mismatched, or a covered open sends GATED to Blend", async () => {
    const record = baseRecord();
    const deps = depsFor(record);
    const settleHash = hash("bSettle");
    const original = deps.loadReceipt;
    deps.loadReceipt = async (txHash: string) =>
      txHash === settleHash ? null : original(txHash);
    const missing = await verifyRunRecord(record, deps);
    expect(missing.ok).toBe(false);
    expect(missing.checks.find((check) => check.id === "transaction_receipts")?.ok).toBe(false);

    const forgedRecord = baseRecord();
    const forgedDeps = depsFor(forgedRecord);
    const openReceipt = await forgedDeps.loadReceipt(hash("aOpen"));
    if (!openReceipt) throw new Error("missing fixture receipt");
    forgedDeps.loadReceipt = async (txHash: string) =>
      txHash === hash("aOpen")
        ? {
            ...openReceipt,
            envelopeXdr: paymentEnvelope(ADMIN, "forged-aOpen"),
          }
        : receiptsFor(forgedRecord).get(txHash) ?? null;
    const forged = await verifyRunRecord(forgedRecord, forgedDeps);
    expect(forged.ok).toBe(false);
    expect(forged.checks.find((check) => check.id === "transaction_receipts")?.ok).toBe(false);

    const badResultRecord = baseRecord();
    const badResultDeps = depsFor(badResultRecord);
    badResultDeps.loadReceipt = async (txHash: string) => {
      const receipt = receiptsFor(badResultRecord).get(txHash) ?? null;
      if (txHash === hash("aOpen") && receipt) {
        return { ...receipt, resultXdr: failedResultXdr() };
      }
      return receipt;
    };
    const badResult = await verifyRunRecord(badResultRecord, badResultDeps);
    expect(badResult.ok).toBe(false);
    expect(badResult.checks.find((check) => check.id === "transaction_receipts")?.ok).toBe(false);

    const badRecord = baseRecord();
    const badDeps = depsFor(badRecord);
    const borrowReceipt = await badDeps.loadReceipt(hash("aBorrow"));
    if (!borrowReceipt) throw new Error("missing fixture receipt");
    const withGatedToPool = metaXdr([
      tokenEvent(GATED, "transfer", 20n * USDC_UNIT, BORROWER, ESCROW_A),
      tokenEvent(GATED, "transfer", 1n, ESCROW_A, POOL),
      { contract: POOL, topics: ["supply_collateral", NOTE, ESCROW_A], data: nativeToScVal(1n, { type: "i128" }) },
      tokenEvent(USDC, "transfer", 17n * USDC_UNIT, POOL, BORROWER),
    ]);
    badDeps.loadReceipt = async (txHash: string) =>
      txHash === hash("aBorrow")
        ? { ...borrowReceipt, resultMetaXdr: withGatedToPool }
        : receiptsFor(badRecord).get(txHash) ?? null;
    const bad = await verifyRunRecord(badRecord, badDeps);
    expect(bad.ok).toBe(false);
    expect(bad.checks.find((check) => check.id === "loan_a_covered_open")?.ok).toBe(false);
  });

  it("rejects a settle caller that is not the distinct stranger, a wrong cap, and a plain payment settlement", async () => {
    const record = baseRecord();
    record.loanB = { ...record.loanB!, buyerCap: String(9n * USDC_UNIT) };
    const deps = depsFor(record);
    const settleReceipt = await deps.loadReceipt(hash("bSettle"));
    if (!settleReceipt) throw new Error("missing settle receipt");
    deps.loadReceipt = async (txHash: string) =>
      txHash === hash("bSettle")
        ? { ...settleReceipt, envelopeXdr: paymentEnvelope(BORROWER, "wrong-source") }
        : receiptsFor(record).get(txHash) ?? null;
    const report = await verifyRunRecord(record, deps);
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.id === "loan_b_buyer_cap")?.ok).toBe(false);
    expect(report.checks.find((check) => check.id === "loan_b_stranger_settlement")?.ok).toBe(false);

    const paymentRecord = baseRecord();
    const paymentEnvelopeXdr = paymentEnvelope(STRANGER, "payment-settlement");
    const paymentHash = envelopeHash(paymentEnvelopeXdr);
    const settleFixture = receiptsFor(paymentRecord).get(hash("bSettle"));
    if (!settleFixture) throw new Error("missing settle fixture receipt");
    const replacement = JSON.parse(
      JSON.stringify(paymentRecord).replaceAll(hash("bSettle"), paymentHash),
    ) as RunRecord;
    const paymentDeps = depsFor(replacement);
    const replacementReceipts = receiptsFor(replacement);
    paymentDeps.loadReceipt = async (txHash: string) => {
      if (txHash === paymentHash) {
        return { ...settleFixture, hash: paymentHash, envelopeXdr: paymentEnvelopeXdr };
      }
      return replacementReceipts.get(txHash) ?? null;
    };
    paymentDeps.readHorizonTransaction = async (txHash: string) => {
      if (txHash === paymentHash) {
        return {
          status: "found" as const,
          ledger: settleFixture.ledger,
          createdAt: settleFixture.createdAt,
        };
      }
      const receipt = replacementReceipts.get(txHash);
      return receipt
        ? { status: "found" as const, ledger: receipt.ledger, createdAt: receipt.createdAt }
        : { status: "not_found" as const };
    };
    const paymentReport = await verifyRunRecord(replacement, paymentDeps);
    expect(paymentReport.checks.find((check) => check.id === "transaction_receipts")?.ok).toBe(true);
    expect(paymentReport.checks.find((check) => check.id === "loan_b_stranger_settlement")?.ok).toBe(
      false,
    );
  });

  it("rejects a request ready ledger mismatch and a payout below the minimum", async () => {
    const record = baseRecord();
    record.redeemRequest = { ...record.redeemRequest!, readyLedger: 17_381 };
    record.redeemCompletion = {
      ...record.redeemCompletion!,
      payout: String(9n * USDC_UNIT),
      minPayout: String(10n * USDC_UNIT),
    };
    const report = await verifyRunRecord(record, depsFor(record));
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.id === "redemption_request")?.ok).toBe(false);
    expect(report.checks.find((check) => check.id === "redemption_completion")?.ok).toBe(false);
  });

  it("requires cover events, a GATED transfer and pending-entry removal for completion", async () => {
    const missingTransfer = baseRecord();
    const missingTransferDeps = depsFor(missingTransfer);
    missingTransferDeps.loadReceipt = async (txHash: string) => {
      const receipt = receiptsFor(missingTransfer).get(txHash) ?? null;
      if (txHash === hash("complete") && receipt) {
        return {
          ...receipt,
          resultMetaXdr: metaXdr([
            {
              contract: COVER,
              topics: ["redeem_completed", OUTSIDER],
              data: nativeToScVal(10n * USDC_UNIT, { type: "i128" }),
            },
          ], [
            {
              contract: COVER,
              key: xdr.ScVal.scvVec([
                xdr.ScVal.scvSymbol("Redeem"),
                new Address(OUTSIDER).toScVal(),
              ]),
            },
          ]),
        };
      }
      return receipt;
    };
    const noTransfer = await verifyRunRecord(missingTransfer, missingTransferDeps, {
      expectedRevision: missingTransfer.sourceRevision,
    });
    expect(noTransfer.checks.find((check) => check.id === "redemption_completion_transfer")?.ok).toBe(
      false,
    );
    expect(noTransfer.ok).toBe(false);

    const missingRemoval = baseRecord();
    const missingRemovalDeps = depsFor(missingRemoval);
    missingRemovalDeps.loadReceipt = async (txHash: string) => {
      const receipt = receiptsFor(missingRemoval).get(txHash) ?? null;
      if (txHash === hash("complete") && receipt) {
        return {
          ...receipt,
          resultMetaXdr: metaXdr([
            tokenEvent(GATED, "transfer", 10n * USDC_UNIT, COVER, OUTSIDER),
            {
              contract: COVER,
              topics: ["redeem_completed", OUTSIDER],
              data: nativeToScVal(10n * USDC_UNIT, { type: "i128" }),
            },
          ]),
        };
      }
      return receipt;
    };
    const noRemoval = await verifyRunRecord(missingRemoval, missingRemovalDeps, {
      expectedRevision: missingRemoval.sourceRevision,
    });
    expect(noRemoval.checks.find((check) => check.id === "redemption_pending_entry_removed")?.ok).toBe(
      false,
    );
    expect(noRemoval.ok).toBe(false);

    const wrongEmitter = baseRecord();
    const wrongEmitterDeps = depsFor(wrongEmitter);
    const completionReceipt = await wrongEmitterDeps.loadReceipt(hash("complete"));
    if (!completionReceipt) throw new Error("missing completion receipt");
    wrongEmitterDeps.loadReceipt = async (txHash: string) => {
      if (txHash !== hash("complete")) return receiptsFor(wrongEmitter).get(txHash) ?? null;
      return {
        ...completionReceipt,
        resultMetaXdr: metaXdr(
          [
            tokenEvent(GATED, "transfer", 10n * USDC_UNIT, COVER, OUTSIDER),
            {
              contract: POOL,
              topics: ["redeem_completed", OUTSIDER],
              data: nativeToScVal(10n * USDC_UNIT, { type: "i128" }),
            },
          ],
          [
            {
              contract: COVER,
              key: xdr.ScVal.scvVec([
                xdr.ScVal.scvSymbol("Redeem"),
                new Address(OUTSIDER).toScVal(),
              ]),
            },
          ],
        ),
      };
    };
    const fromWrongCover = await verifyRunRecord(wrongEmitter, wrongEmitterDeps, {
      expectedRevision: wrongEmitter.sourceRevision,
    });
    expect(fromWrongCover.checks.find((check) => check.id === "redemption_completion")?.ok).toBe(
      false,
    );
    expect(fromWrongCover.ok).toBe(false);
  });

  it("binds completion minimum and ready ledger to the request rather than completion copies", async () => {
    const record = baseRecord();
    record.redeemRequest = {
      ...record.redeemRequest!,
      minPayout: String(11n * USDC_UNIT),
      readyLedger: 17_500,
    };
    record.redeemCompletion = {
      ...record.redeemCompletion!,
      minPayout: String(10n * USDC_UNIT),
      readyLedger: 17_380,
    };
    const report = await verifyRunRecord(record, depsFor(record), {
      expectedRevision: record.sourceRevision,
    });
    expect(report.checks.find((check) => check.id === "redemption_completion")?.ok).toBe(false);
  });

  it("marks live-only checks as not checked offline and never reports a plain pass", async () => {
    const record = baseRecord();
    const deps = depsFor(record);
    let liveCalls = 0;
    deps.readLiveWasmHashes = async () => {
      liveCalls += 1;
      return liveHashesFor(record);
    };
    deps.readLiveSettlementState = async () => {
      liveCalls += 1;
      return {
        escrow: ESCROW_B,
        status: "Settled",
        debt: 0n,
        positionEmpty: true,
        outstanding: 100n,
      };
    };
    const report = await verifyRunRecord(record, deps, {
      network: "local",
      expectedRevision: record.sourceRevision,
      offline: true,
    });
    expect(liveCalls).toBe(0);
    expect(report.ok).toBe(false);
    expect(report.result).toBe("OFFLINE PASS");
    expect(report.offline).toBe(true);
    for (const id of ["contract_wasm_live", "loan_b_stranger_settlement"]) {
      const check = report.checks.find((entry) => entry.id === id);
      expect(check?.ok).toBe(false);
      expect(check?.notCheckedOffline).toBe(true);
      expect(check?.detail).toContain("not checked offline");
    }
  });

  it("marks completion missing when the run is only paused", async () => {
    const record = baseRecord();
    record.status = "awaiting-request";
    record.redeemRequest = null;
    record.redeemCompletion = null;
    record.txs = (record.txs ?? []).filter((tx) => tx.label !== "request" && tx.label !== "complete");
    const report = await verifyRunRecord(record, depsFor(record), {
      expectedRevision: record.sourceRevision,
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.id === "redemption_request")?.ok).toBe(false);
    expect(report.checks.find((check) => check.id === "redemption_completion")?.ok).toBe(false);
  });
});

describe("workspace revision resolution", () => {
  let tempDir: string | null = null;
  const originalPath = process.env.PATH;

  afterEach(() => {
    process.env.PATH = originalPath;
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  function makeTempDir(): string {
    tempDir = mkdtempSync(path.join(tmpdir(), "verify-revision-"));
    // Hide git so the git-metadata file parser is exercised deterministically.
    process.env.PATH = path.join(tempDir, "empty-bin");
    mkdirSync(process.env.PATH, { recursive: true });
    return tempDir;
  }

  it("resolves a loose ref in a normal checkout", () => {
    const root = path.join(makeTempDir(), "repo");
    const gitDir = path.join(root, ".git");
    mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true });
    const revision = "1".repeat(40);
    writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
    writeFileSync(path.join(gitDir, "refs", "heads", "main"), `${revision}\n`, "utf8");
    expect(workspaceRevision(root)).toEqual({ revision, source: "loose-ref" });
  });

  it("resolves a ref from packed-refs", () => {
    const root = path.join(makeTempDir(), "repo");
    const gitDir = path.join(root, ".git");
    mkdirSync(gitDir, { recursive: true });
    const revision = "2".repeat(40);
    writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/packed\n", "utf8");
    writeFileSync(
      path.join(gitDir, "packed-refs"),
      `# pack-refs with: peeled fully-peeled sorted\n${revision} refs/heads/packed\n`,
      "utf8",
    );
    expect(workspaceRevision(root)).toEqual({ revision, source: "packed-refs" });
  });

  it("resolves HEAD through a linked worktree gitdir and commondir", () => {
    const base = makeTempDir();
    const commonGitDir = path.join(base, "main", ".git");
    const worktreeRoot = path.join(base, "lane");
    const worktreeGitDir = path.join(commonGitDir, "worktrees", "lane");
    mkdirSync(path.join(commonGitDir, "refs", "heads", "audit"), { recursive: true });
    mkdirSync(worktreeGitDir, { recursive: true });
    mkdirSync(worktreeRoot, { recursive: true });
    const revision = "3".repeat(40);
    writeFileSync(
      path.join(worktreeRoot, ".git"),
      `gitdir: ${worktreeGitDir.replace(/\\/g, "/")}\n`,
      "utf8",
    );
    writeFileSync(path.join(worktreeGitDir, "commondir"), "../..\n", "utf8");
    writeFileSync(path.join(worktreeGitDir, "HEAD"), "ref: refs/heads/audit/lane\n", "utf8");
    writeFileSync(path.join(commonGitDir, "refs", "heads", "audit", "lane"), `${revision}\n`, "utf8");
    expect(workspaceRevision(worktreeRoot)).toEqual({ revision, source: "loose-ref" });
  });

  it("falls back to the release manifest when no repository exists", () => {
    const root = path.join(makeTempDir(), "plain");
    mkdirSync(root, { recursive: true });
    const manifestPath = path.join(tempDir as string, "release.json");
    const revision = "4".repeat(40);
    writeFileSync(manifestPath, JSON.stringify({ sourceRevision: revision }), "utf8");
    expect(resolveExpectedRevision(root, manifestPath, "testnet")).toEqual({
      workspace: null,
      expected: { revision, source: "release-manifest" },
    });
  });

  it("resolves a detached HEAD commit from the HEAD file", () => {
    const root = path.join(makeTempDir(), "repo");
    const gitDir = path.join(root, ".git");
    mkdirSync(gitDir, { recursive: true });
    const revision = "5".repeat(40);
    writeFileSync(path.join(gitDir, "HEAD"), `${revision}\n`, "utf8");
    expect(workspaceRevision(root)).toEqual({ revision, source: "head-file" });
  });

  it("skips peeled lines in packed-refs", () => {
    const root = path.join(makeTempDir(), "repo");
    const gitDir = path.join(root, ".git");
    mkdirSync(gitDir, { recursive: true });
    const revision = "6".repeat(40);
    writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/packed\n", "utf8");
    writeFileSync(
      path.join(gitDir, "packed-refs"),
      [
        "# pack-refs with: peeled fully-peeled sorted",
        `${"7".repeat(40)} refs/tags/v1`,
        `^${"8".repeat(40)}`,
        `${revision} refs/heads/packed`,
        "",
      ].join("\n"),
      "utf8",
    );
    expect(workspaceRevision(root)).toEqual({ revision, source: "packed-refs" });
  });

  it("resolves packed-refs in the common dir of a linked worktree", () => {
    const base = makeTempDir();
    const commonGitDir = path.join(base, "main", ".git");
    const worktreeRoot = path.join(base, "lane");
    const worktreeGitDir = path.join(commonGitDir, "worktrees", "lane");
    mkdirSync(worktreeGitDir, { recursive: true });
    mkdirSync(worktreeRoot, { recursive: true });
    const revision = "9".repeat(40);
    writeFileSync(
      path.join(worktreeRoot, ".git"),
      `gitdir: ${worktreeGitDir.replace(/\\/g, "/")}\n`,
      "utf8",
    );
    writeFileSync(path.join(worktreeGitDir, "commondir"), "../..\n", "utf8");
    writeFileSync(path.join(worktreeGitDir, "HEAD"), "ref: refs/heads/audit/packed\n", "utf8");
    writeFileSync(
      path.join(commonGitDir, "packed-refs"),
      [
        "# pack-refs with: peeled fully-peeled sorted",
        `${"a".repeat(40)} refs/tags/v1`,
        `^${"b".repeat(40)}`,
        `${revision} refs/heads/audit/packed`,
        "",
      ].join("\n"),
      "utf8",
    );
    expect(workspaceRevision(worktreeRoot)).toEqual({ revision, source: "packed-refs" });
  });

  it("resolves a relative gitdir pointer", () => {
    const base = makeTempDir();
    const mainGitDir = path.join(base, "main", ".git");
    const worktreeRoot = path.join(base, "lane");
    mkdirSync(path.join(mainGitDir, "refs", "heads"), { recursive: true });
    mkdirSync(worktreeRoot, { recursive: true });
    const revision = "c".repeat(40);
    writeFileSync(path.join(worktreeRoot, ".git"), "gitdir: ../main/.git\n", "utf8");
    writeFileSync(path.join(mainGitDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
    writeFileSync(path.join(mainGitDir, "refs", "heads", "main"), `${revision}\n`, "utf8");
    expect(workspaceRevision(worktreeRoot)).toEqual({ revision, source: "loose-ref" });
  });

  it("maps Windows drive gitdir paths to /mnt for any drive letter", () => {
    expect(mapWindowsDrivePath("C:/Users/x/repo/.git")).toBe("/mnt/c/Users/x/repo/.git");
    expect(mapWindowsDrivePath("D:\\work\\lane\\.git")).toBe("/mnt/d/work/lane/.git");
    expect(mapWindowsDrivePath("e:/tmp/repo/.git")).toBe("/mnt/e/tmp/repo/.git");
  });

  it("prefers the workspace revision over a release manifest", () => {
    const base = makeTempDir();
    const root = path.join(base, "repo");
    const gitDir = path.join(root, ".git");
    mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true });
    const revision = "d".repeat(40);
    writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
    writeFileSync(path.join(gitDir, "refs", "heads", "main"), `${revision}\n`, "utf8");
    const manifestPath = path.join(base, "release.json");
    writeFileSync(manifestPath, JSON.stringify({ sourceRevision: "e".repeat(40) }), "utf8");
    expect(resolveExpectedRevision(root, manifestPath, "local")).toEqual({
      workspace: { revision, source: "loose-ref" },
      expected: { revision, source: "loose-ref" },
    });
  });

  it("resolves release hashes per target network and address, with recorded instances winning", async () => {
    const releasePath = fileURLToPath(
      new URL("../../deployments/release.json", import.meta.url),
    );
    const release = readReleaseWasmHashes(releasePath);
    expect(release).not.toBeNull();
    const testnetNote = "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD";
    const historicalNote = "7ced86fcf8dbbd1140d4e4a99d63266ab738addeac058582571ce4cdd3d5a26d";
    const templateNote = RELEASE_HASHES.note;
    const withNote = (
      network: "local" | "testnet",
      noteHash: string,
    ): RunRecord => {
      const record = baseRecord();
      record.network = network;
      record.networkPassphrase =
        network === "testnet" ? "Test SDF Network ; September 2015" : PASS;
      record.contracts = { ...record.contracts, note: testnetNote };
      record.contractWasmHashes = { ...record.contractWasmHashes!, note: noteHash };
      return record;
    };
    const checkFor = async (
      record: RunRecord,
      manifest: ReturnType<typeof readReleaseWasmHashes>,
    ) =>
      verifyRunRecord(
        record,
        { ...depsFor(record), releaseWasmHashes: manifest },
        { network: record.network, expectedRevision: record.sourceRevision },
      );
    const historical = await checkFor(withNote("testnet", historicalNote), release);
    expect(
      historical.checks.find((check) => check.id === "contract_wasm_live")?.ok,
    ).toBe(true);
    const wrongAtNoteAddress = await checkFor(withNote("testnet", templateNote), release);
    expect(
      wrongAtNoteAddress.checks.find((check) => check.id === "contract_wasm_live")?.ok,
    ).toBe(false);
    const localTemplate = await checkFor(withNote("local", templateNote), release);
    expect(
      localTemplate.checks.find((check) => check.id === "contract_wasm_live")?.ok,
    ).toBe(true);
  });

  it("prefers the recorded demo source revision over the workspace and manifest sourceRevision", () => {
    const base = makeTempDir();
    const root = path.join(base, "repo");
    const gitDir = path.join(root, ".git");
    mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true });
    const workspace = "d".repeat(40);
    const demo = "e".repeat(40);
    writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
    writeFileSync(path.join(gitDir, "refs", "heads", "main"), `${workspace}\n`, "utf8");
    const manifestPath = path.join(base, "release.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({ sourceRevision: "f".repeat(40), demoSourceRevision: demo }),
      "utf8",
    );
    expect(resolveExpectedRevision(root, manifestPath, "testnet")).toEqual({
      workspace: { revision: workspace, source: "loose-ref" },
      expected: { revision: demo, source: "release-manifest-demo" },
    });
  });

  it("applies demoSourceRevision only to testnet runs and keeps local on the workspace commit", async () => {
    const base = makeTempDir();
    const root = path.join(base, "repo");
    const gitDir = path.join(root, ".git");
    mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true });
    const workspace = "d".repeat(40);
    const demo = "e".repeat(40);
    writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
    writeFileSync(path.join(gitDir, "refs", "heads", "main"), `${workspace}\n`, "utf8");
    const manifestPath = path.join(base, "release.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({ sourceRevision: "f".repeat(40), demoSourceRevision: demo }),
      "utf8",
    );
    const local = resolveExpectedRevision(root, manifestPath, "local");
    expect(local.expected).toEqual({ revision: workspace, source: "loose-ref" });
    const localRecord = baseRecord();
    localRecord.sourceRevision = workspace;
    const localReport = await verifyRunRecord(localRecord, depsFor(localRecord), {
      network: "local",
      expectedRevision: local.expected?.revision ?? null,
      expectedRevisionSource: local.expected?.source ?? null,
    });
    expect(
      localReport.checks.find((check) => check.id === "source_revision")?.ok,
    ).toBe(true);

    const testnet = resolveExpectedRevision(root, manifestPath, "testnet");
    expect(testnet.expected).toEqual({ revision: demo, source: "release-manifest-demo" });
    const testnetRecord = baseRecord();
    testnetRecord.sourceRevision = workspace;
    const testnetReport = await verifyRunRecord(testnetRecord, depsFor(testnetRecord), {
      network: "testnet",
      expectedRevision: testnet.expected?.revision ?? null,
      expectedRevisionSource: testnet.expected?.source ?? null,
    });
    expect(
      testnetReport.checks.find((check) => check.id === "source_revision")?.ok,
    ).toBe(false);
  });

  it("falls back to the workspace when the demo source revision is null or absent", () => {
    const base = makeTempDir();
    const root = path.join(base, "repo");
    const gitDir = path.join(root, ".git");
    mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true });
    const workspace = "d".repeat(40);
    writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
    writeFileSync(path.join(gitDir, "refs", "heads", "main"), `${workspace}\n`, "utf8");
    const manifestPath = path.join(base, "release.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({ sourceRevision: "e".repeat(40), demoSourceRevision: null }),
      "utf8",
    );
    expect(resolveExpectedRevision(root, manifestPath, "testnet")).toEqual({
      workspace: { revision: workspace, source: "loose-ref" },
      expected: { revision: workspace, source: "loose-ref" },
    });
    writeFileSync(manifestPath, JSON.stringify({ sourceRevision: "e".repeat(40) }), "utf8");
    expect(resolveExpectedRevision(root, manifestPath, "testnet").expected).toEqual({
      revision: workspace,
      source: "loose-ref",
    });
  });

  it("uses the CLI override as the expected revision", () => {
    const root = path.join(makeTempDir(), "plain");
    mkdirSync(root, { recursive: true });
    const manifestPath = path.join(tempDir as string, "release.json");
    writeFileSync(manifestPath, JSON.stringify({ sourceRevision: "1".repeat(40) }), "utf8");
    const override = "f".repeat(40);
    expect(resolveExpectedRevision(root, manifestPath, "local", override)).toEqual({
      workspace: null,
      expected: { revision: override, source: "cli" },
    });
  });

  it("resolves the git path with git on PATH", () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "verify-revision-git-"));
    process.env.PATH = originalPath;
    const root = path.join(tempDir, "repo");
    mkdirSync(root, { recursive: true });
    execFileSync("git", ["init", "-q", root], { stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-C",
        root,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.com",
        "commit",
        "--allow-empty",
        "-q",
        "-m",
        "fixture",
      ],
      { stdio: "ignore" },
    );
    const revision = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    expect(workspaceRevision(root)).toEqual({ revision, source: "git-rev-parse" });
  });
});

describe("verify-demo CLI revision source", () => {
  let tempDir: string | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  function setupRun(): { override: string } {
    tempDir = mkdtempSync(path.join(tmpdir(), "verify-cli-"));
    const record = baseRecord();
    mkdirSync(path.join(tempDir, record.run), { recursive: true });
    writeFileSync(
      path.join(tempDir, record.run, "run.json"),
      JSON.stringify(record),
      "utf8",
    );
    return { override: "a".repeat(40) };
  }

  it("prints the expected revision source in human output", async () => {
    const { override } = setupRun();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    await runVerifyCli(
      ["--run", "test-run", "--expected-revision", override, "--offline"],
      tempDir as string,
    );
    expect(logs).toContain(`expected revision ${override} (source: cli)`);
  });

  it("includes the expected revision source in --json output", async () => {
    const { override } = setupRun();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    await runVerifyCli(
      ["--run", "test-run", "--expected-revision", override, "--offline", "--json"],
      tempDir as string,
    );
    const payload = logs.find((line) => line.startsWith("{"));
    expect(payload).toBeDefined();
    const report = JSON.parse(payload ?? "{}") as { expectedRevisionSource?: unknown };
    expect(report.expectedRevisionSource).toBe("cli");
  });

  it("labels an offline result and never prints a plain PASS", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "verify-cli-offline-"));
    const record = baseRecord();
    const runDir = path.join(tempDir, "offline-run");
    const receiptDir = path.join(runDir, "receipts");
    mkdirSync(receiptDir, { recursive: true });
    writeFileSync(path.join(runDir, "run.json"), JSON.stringify(record), "utf8");
    for (const [txHash, receipt] of receiptsFor(record)) {
      writeFileSync(path.join(receiptDir, `${txHash}.json`), JSON.stringify(receipt), "utf8");
    }
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const result = await runVerifyCli(
      ["--run", "test-run", "--expected-revision", record.sourceRevision!, "--offline"],
      tempDir,
    );
    expect(result.exitCode).toBe(0);
    expect(result.report?.offline).toBe(true);
    const header = logs.find((line) => line.startsWith("run test-run"));
    expect(header).toContain("OFFLINE PASS");
    expect(header).not.toMatch(/\sPASS$/);
    expect(logs.join("\n")).toContain("not checked offline");
    expect(logs.join("\n")).toContain("NOT CHECKED OFFLINE");
  });

  it("labels offline JSON with an OFFLINE PASS result and a false top-level ok", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "verify-cli-offline-json-"));
    const record = baseRecord();
    const runDir = path.join(tempDir, "offline-run");
    const receiptDir = path.join(runDir, "receipts");
    mkdirSync(receiptDir, { recursive: true });
    writeFileSync(path.join(runDir, "run.json"), JSON.stringify(record), "utf8");
    for (const [txHash, receipt] of receiptsFor(record)) {
      writeFileSync(path.join(receiptDir, `${txHash}.json`), JSON.stringify(receipt), "utf8");
    }
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const result = await runVerifyCli(
      [
        "--run",
        "test-run",
        "--expected-revision",
        record.sourceRevision!,
        "--offline",
        "--json",
      ],
      tempDir,
    );
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(logs.find((line) => line.startsWith("{")) ?? "{}") as {
      ok?: unknown;
      result?: unknown;
      offline?: unknown;
      checks?: Array<{ id?: unknown; ok?: unknown; notCheckedOffline?: unknown }>;
    };
    expect(payload.result).toBe("OFFLINE PASS");
    expect(payload.ok).toBe(false);
    expect(payload.offline).toBe(true);
    for (const id of ["contract_wasm_live", "loan_b_stranger_settlement"]) {
      const check = payload.checks?.find((entry) => entry.id === id);
      expect(check?.ok).toBe(false);
      expect(check?.notCheckedOffline).toBe(true);
    }
  });
});

describe("run record discovery", () => {
  let tempDir: string | null = null;
  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("lists run records, selects by run/network id, and reads archived receipts", () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "verify-demo-"));
    const runsDir = path.join(tempDir, "runs");
    const record = baseRecord();
    const runDir = path.join(runsDir, "local-test-run");
    mkdirSync(path.join(runDir, "receipts"), { recursive: true });
    writeFileSync(path.join(runDir, "run.json"), JSON.stringify(record), "utf8");
    const receipt = receiptsFor(record).get(hash("aOpen"));
    if (!receipt) throw new Error("missing fixture receipt");
    writeFileSync(
      path.join(runDir, "receipts", `${hash("aOpen")}.json`),
      JSON.stringify(receipt),
      "utf8",
    );
    const runs = listRuns(runsDir);
    expect(runs).toHaveLength(1);
    expect(selectRun(runs, undefined, "local")?.record.run).toBe("test-run");
    expect(selectRun(runs, undefined, "testnet")).toBeNull();
    expect(selectRun(runs, "test-run", "local")?.run).toBe("local-test-run");
    expect(readArchivedReceipt(runsDir, "local-test-run", hash("aOpen"))?.status).toBe("SUCCESS");
    expect(readArchivedReceipt(runsDir, "local-test-run", hash("bSettle"))).toBeNull();
  });
});
