import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
import type { LoanSettlementState } from "../src/chain";
import { runExportCli } from "../src/export-evidence";
import {
  expectedWasmIdentities,
  listRuns,
  runVerifyCli,
  selectRun,
  verifyRunRecord,
  type ArchivedReceipt,
  type DecodedEvent,
  type RunRecord,
  type VerifyDeps,
} from "../src/verify-demo";
import type { IssuerLoansRecord } from "../src/verify-issuer-loans";

const PASS = "Standalone Network ; February 2017";
const ISSUER = Keypair.random().publicKey();
const HOLDER = Keypair.random().publicKey();
const ADMIN = Keypair.random().publicKey();
const BUYER = Keypair.random().publicKey();
const BUYER_D = Keypair.random().publicKey();
const BORROWER = Keypair.random().publicKey();
const STRANGER = Keypair.random().publicKey();
const GATED = new Asset("TGATE", ISSUER).contractId(PASS);
const GATED_ASSET = `TGATE:${ISSUER}`;
const POOL = StrKey.encodeContract(Buffer.alloc(32, 1));
const COVER = StrKey.encodeContract(Buffer.alloc(32, 2));
const USDC = StrKey.encodeContract(Buffer.alloc(32, 3));
const NOTE = StrKey.encodeContract(Buffer.alloc(32, 4));
const GOVERNOR = StrKey.encodeContract(Buffer.alloc(32, 5));
const BACKSTOP = StrKey.encodeContract(Buffer.alloc(32, 6));
const CONTROLLER = StrKey.encodeContract(Buffer.alloc(32, 8));
const ESCROW_C = StrKey.encodeContract(Buffer.alloc(32, 11));
const ESCROW_D = StrKey.encodeContract(Buffer.alloc(32, 12));
const ESCROW_I = StrKey.encodeContract(Buffer.alloc(32, 13));
const WASM_HASHES = {
  note: "1".repeat(64),
  governor: "2".repeat(64),
  cover: "3".repeat(64),
  coveredEscrow: "4".repeat(64),
  issuerController: "5".repeat(64),
};

const COLLATERAL = 20_000_000n;
const BORROW = 17_000_000n;
const RESERVE_C = 20_000_000n;
const RESERVE_D = 17_000_000n;
const RESERVE_I = 20_000_000n;
const MAX_TOPUP = 10_000_000n;
const REPAID_C = 17_000_000n;
const UNUSED_C = RESERVE_C - REPAID_C;
const DT_C = 16_999_937n;
const DT_D = 16_999_934n;
const REPAID_D = RESERVE_D + 21n;
const SHORTFALL_D = 21n;
const REFUND_D = MAX_TOPUP - SHORTFALL_D;
const MATURITY_C = 1_800_000_000;
const MATURITY_D = MATURITY_C + 60;
const MATURITY_I = MATURITY_C + 3 * 24 * 3600;

function timeStr(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(/\.000Z$/, "Z");
}

function i128(value: bigint): xdr.ScVal {
  return nativeToScVal(value, { type: "i128" });
}

function u64(value: number): xdr.ScVal {
  return nativeToScVal(BigInt(value), { type: "u64" });
}

function bool(value: boolean): xdr.ScVal {
  return nativeToScVal(value, { type: "bool" });
}

function addressVal(address: string): xdr.ScVal {
  return new Address(address).toScVal();
}

function mapEntry(key: xdr.ScVal, val: xdr.ScVal): xdr.ScMapEntry {
  return new xdr.ScMapEntry({ key, val });
}

function symbolKey(name: string): xdr.ScVal {
  return xdr.ScVal.scvSymbol(name);
}

function pairKey(kind: string, address: string): xdr.ScVal {
  return xdr.ScVal.scvVec([symbolKey(kind), addressVal(address)]);
}

function balanceKey(holder: string): xdr.ScVal {
  return pairKey("Balance", holder);
}

function balanceValue(amount: bigint, authorized = true): xdr.ScVal {
  return xdr.ScVal.scvMap([
    mapEntry(symbolKey("amount"), i128(amount)),
    mapEntry(symbolKey("authorized"), bool(authorized)),
    mapEntry(symbolKey("clawback"), bool(false)),
  ]);
}

function positionsMap(entries: Array<[number, bigint]>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    entries.map(([index, amount]) => mapEntry(nativeToScVal(index, { type: "u32" }), i128(amount))),
  );
}

function positionsValue(
  liabilities: Array<[number, bigint]>,
  collateral: Array<[number, bigint]>,
  supply: Array<[number, bigint]> = [],
): xdr.ScVal {
  return xdr.ScVal.scvMap([
    mapEntry(symbolKey("collateral"), positionsMap(collateral)),
    mapEntry(symbolKey("liabilities"), positionsMap(liabilities)),
    mapEntry(symbolKey("supply"), positionsMap(supply)),
  ]);
}

function positionsKey(holder: string): xdr.ScVal {
  return pairKey("Positions", holder);
}

function resDataKey(asset: string): xdr.ScVal {
  return pairKey("ResData", asset);
}

function resDataValue(
  bRate: bigint,
  bSupply: bigint,
  dSupply: bigint,
  backstopCredit = 0n,
): xdr.ScVal {
  return xdr.ScVal.scvMap([
    mapEntry(symbolKey("b_rate"), i128(bRate)),
    mapEntry(symbolKey("b_supply"), i128(bSupply)),
    mapEntry(symbolKey("backstop_credit"), i128(backstopCredit)),
    mapEntry(symbolKey("d_rate"), i128(1_000_000_000_000n)),
    mapEntry(symbolKey("d_supply"), i128(dSupply)),
    mapEntry(symbolKey("ir_mod"), i128(1_000_000n)),
    mapEntry(symbolKey("last_time"), u64(MATURITY_C)),
  ]);
}

function outstandingKey(escrow: string): xdr.ScVal {
  return pairKey("Outstanding", escrow);
}

interface ChangeSpec {
  kind: "state" | "updated" | "created" | "removed";
  contract: string;
  key: xdr.ScVal;
  value?: xdr.ScVal;
  ledger?: number;
}

function contractChange(spec: ChangeSpec): xdr.LedgerEntryChange {
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(spec.contract).toScAddress(),
      key: spec.key,
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
  if (spec.kind === "removed") return xdr.LedgerEntryChange.ledgerEntryRemoved(key);
  const data = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: new xdr.ExtensionPoint(0),
      contract: new Address(spec.contract).toScAddress(),
      key: spec.key,
      durability: xdr.ContractDataDurability.persistent(),
      val: spec.value ?? xdr.ScVal.scvVoid(),
    }),
  );
  const entry = new xdr.LedgerEntry({
    lastModifiedLedgerSeq: spec.ledger ?? 1,
    data,
    ext: new xdr.LedgerEntryExt(0),
  });
  if (spec.kind === "state") return xdr.LedgerEntryChange.ledgerEntryState(entry);
  if (spec.kind === "updated") return xdr.LedgerEntryChange.ledgerEntryUpdated(entry);
  return xdr.LedgerEntryChange.ledgerEntryCreated(entry);
}

function contractEvent(
  contract: string,
  topics: xdr.ScVal[],
  data: xdr.ScVal,
): xdr.ContractEvent {
  return new xdr.ContractEvent({
    ext: new xdr.ExtensionPoint(0),
    contractId: StrKey.decodeContract(contract),
    type: xdr.ContractEventType.contract(),
    body: new xdr.ContractEventBody(
      0,
      new xdr.ContractEventV0({ topics, data }),
    ),
  });
}

function tokenTransfer(
  contract: string,
  amount: bigint,
  from: string,
  to: string,
  assetLabel = GATED_ASSET,
): xdr.ContractEvent {
  return contractEvent(
    contract,
    [symbolKey("transfer"), addressVal(from), addressVal(to), nativeToScVal(assetLabel, { type: "string" })],
    i128(amount),
  );
}

function tokenClawback(contract: string, amount: bigint, from: string): xdr.ContractEvent {
  return contractEvent(
    contract,
    [symbolKey("clawback"), addressVal(from), nativeToScVal(GATED_ASSET, { type: "string" })],
    i128(amount),
  );
}

function setAuthorizedEvent(account: string, authorize: boolean): xdr.ContractEvent {
  return contractEvent(
    GATED,
    [
      symbolKey("set_authorized"),
      addressVal(account),
      nativeToScVal(GATED_ASSET, { type: "string" }),
    ],
    bool(authorize),
  );
}

function supplyCollateralEvent(note: string, escrow: string, amount: bigint): xdr.ContractEvent {
  return contractEvent(
    POOL,
    [symbolKey("supply_collateral"), addressVal(note), addressVal(escrow)],
    xdr.ScVal.scvVec([i128(amount), i128(amount)]),
  );
}

function repayEvent(asset: string, escrow: string, repaid: bigint, burned: bigint): xdr.ContractEvent {
  return contractEvent(
    POOL,
    [symbolKey("repay"), addressVal(asset), addressVal(escrow)],
    xdr.ScVal.scvVec([i128(repaid), i128(burned)]),
  );
}

function gatedHeldEvent(escrow: string, buyer: string, amount: bigint): xdr.ContractEvent {
  return contractEvent(
    escrow,
    [symbolKey("gated_held"), addressVal(buyer)],
    i128(amount),
  );
}

function metaXdr(
  events: readonly xdr.ContractEvent[],
  changes: readonly xdr.LedgerEntryChange[],
  returnValue?: xdr.ScVal,
): string {
  const wrapped = events.map(
    (event) =>
      new xdr.TransactionEvent({
        stage: xdr.TransactionEventStage.transactionEventStageAfterTx(),
        event,
      }),
  );
  const meta = new xdr.TransactionMeta(
    4,
    new xdr.TransactionMetaV4({
      ext: new xdr.ExtensionPoint(0),
      txChangesBefore: [],
      operations: [],
      txChangesAfter: [...changes],
      sorobanMeta:
        returnValue === undefined
          ? null
          : new xdr.SorobanTransactionMetaV2({
              ext: new xdr.SorobanTransactionMetaExt(0),
              returnValue,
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

function sequenceFor(label: string): number {
  let seq = 1;
  for (const char of label) seq = (seq * 31 + char.charCodeAt(0)) % 1_000_000;
  return seq + 1;
}

function invokeEnvelope(
  source: string,
  contract: string,
  fnName: string,
  args: xdr.ScVal[],
  label: string,
): string {
  const account = new Account(source, String(sequenceFor(label)));
  return new TransactionBuilder(account, { fee: "100", networkPassphrase: PASS })
    .addOperation(
      Operation.invokeContractFunction({
        contract,
        function: fnName,
        args,
      }),
    )
    .setTimeout(0)
    .build()
    .toEnvelope()
    .toXDR("base64");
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

interface MetaSpec {
  label: string;
  hash: string;
  envelope: string;
  ledger: number;
  at: string;
  events: xdr.ContractEvent[];
  changes: xdr.LedgerEntryChange[];
  returnValue?: xdr.ScVal;
}

interface Fixture {
  record: IssuerLoansRecord;
  receipts: Map<string, ArchivedReceipt>;
  envelopes: Record<string, string>;
  deps: VerifyDeps;
  specs: Record<string, MetaSpec>;
}

function buildFixture(options: {
  configureSpecs?: (specs: Record<string, MetaSpec>) => void;
  configureRecord?: (record: IssuerLoansRecord) => void;
  isolationState?: LoanSettlementState | null;
} = {}): Fixture {
  const labels = [
    "buyer_gated_auth",
    "loanC_open",
    "loanC_authorize_escrow",
    "loanC_open_borrow",
    "loanC_deauthorize",
    "loanC_settle",
    "loanC_claim_cash",
    "loanC_reauthorize",
    "loanC_claim_shares",
    "loanD_open",
    "loanD_authorize_escrow",
    "loanD_open_borrow",
    "loanD_clawback",
    "loanD_stranger_fund",
    "loanD_settle",
    "isolation_open",
    "isolation_authorize_escrow",
    "isolation_open_borrow",
  ];
  const envelopes: Record<string, string> = {
    buyer_gated_auth: paymentEnvelope(ISSUER, "buyer_gated_auth"),
    loanC_open: invokeEnvelope(
      BUYER,
      COVER,
      "open_loan",
      [addressVal(BORROWER), addressVal(BUYER), i128(RESERVE_C), u64(MATURITY_C)],
      "loanC_open",
    ),
    loanC_authorize_escrow: invokeEnvelope(
      BUYER,
      CONTROLLER,
      "authorize_escrow",
      [addressVal(COVER), addressVal(ESCROW_C)],
      "loanC_authorize_escrow",
    ),
    loanC_open_borrow: invokeEnvelope(
      BORROWER,
      ESCROW_C,
      "open",
      [i128(COLLATERAL), i128(BORROW)],
      "loanC_open_borrow",
    ),
    loanC_deauthorize: invokeEnvelope(
      ISSUER,
      CONTROLLER,
      "set_authorized",
      [addressVal(ESCROW_C), bool(false)],
      "loanC_deauthorize",
    ),
    loanC_settle: invokeEnvelope(
      STRANGER,
      ESCROW_C,
      "settle",
      [addressVal(STRANGER), i128(0n)],
      "loanC_settle",
    ),
    loanC_claim_cash: invokeEnvelope(BUYER, ESCROW_C, "claim", [], "loanC_claim_cash"),
    loanC_reauthorize: invokeEnvelope(
      ISSUER,
      CONTROLLER,
      "set_authorized",
      [addressVal(ESCROW_C), bool(true)],
      "loanC_reauthorize",
    ),
    loanC_claim_shares: invokeEnvelope(BUYER, ESCROW_C, "claim", [], "loanC_claim_shares"),
    loanD_open: invokeEnvelope(
      BUYER_D,
      COVER,
      "open_loan",
      [addressVal(BORROWER), addressVal(BUYER_D), i128(RESERVE_D), u64(MATURITY_D)],
      "loanD_open",
    ),
    loanD_authorize_escrow: invokeEnvelope(
      BUYER_D,
      CONTROLLER,
      "authorize_escrow",
      [addressVal(COVER), addressVal(ESCROW_D)],
      "loanD_authorize_escrow",
    ),
    loanD_open_borrow: invokeEnvelope(
      BORROWER,
      ESCROW_D,
      "open",
      [i128(COLLATERAL), i128(BORROW)],
      "loanD_open_borrow",
    ),
    loanD_clawback: invokeEnvelope(
      ISSUER,
      CONTROLLER,
      "clawback",
      [addressVal(ESCROW_D), i128(COLLATERAL)],
      "loanD_clawback",
    ),
    loanD_stranger_fund: paymentEnvelope(HOLDER, "loanD_stranger_fund"),
    loanD_settle: invokeEnvelope(
      STRANGER,
      ESCROW_D,
      "settle",
      [addressVal(STRANGER), i128(MAX_TOPUP)],
      "loanD_settle",
    ),
    isolation_open: invokeEnvelope(
      BUYER,
      COVER,
      "open_loan",
      [addressVal(BORROWER), addressVal(BUYER), i128(RESERVE_I), u64(MATURITY_I)],
      "isolation_open",
    ),
    isolation_authorize_escrow: invokeEnvelope(
      BUYER,
      CONTROLLER,
      "authorize_escrow",
      [addressVal(COVER), addressVal(ESCROW_I)],
      "isolation_authorize_escrow",
    ),
    isolation_open_borrow: invokeEnvelope(
      BORROWER,
      ESCROW_I,
      "open",
      [i128(COLLATERAL), i128(BORROW)],
      "isolation_open_borrow",
    ),
  };
  const hashes = Object.fromEntries(
    labels.map((label) => [label, envelopeHash(envelopes[label])]),
  ) as Record<string, string>;

  const specs: Record<string, MetaSpec> = {};
  const addSpec = (
    label: string,
    ledger: number,
    at: number,
    events: xdr.ContractEvent[] = [],
    changes: ChangeSpec[] = [],
    returnValue?: xdr.ScVal,
  ): void => {
    specs[label] = {
      label,
      hash: hashes[label],
      envelope: envelopes[label],
      ledger,
      at: timeStr(at),
      events,
      changes: changes.map(contractChange),
      returnValue,
    };
  };
  addSpec("buyer_gated_auth", 50, MATURITY_C - 1000, [setAuthorizedEvent(BUYER, true)]);
  addSpec(
    "loanC_open",
    100,
    MATURITY_C - 900,
    [
      tokenTransfer(USDC, RESERVE_C, BUYER, ESCROW_C, `USDC:${ISSUER}`),
      tokenTransfer(GATED, 0n, BUYER, ESCROW_C),
    ],
    [
      { kind: "created", contract: USDC, key: balanceKey(ESCROW_C), value: balanceValue(RESERVE_C), ledger: 100 },
    ],
    addressVal(ESCROW_C),
  );
  addSpec("loanC_authorize_escrow", 105, MATURITY_C - 895, [setAuthorizedEvent(ESCROW_C, true)]);
  addSpec(
    "loanC_open_borrow",
    110,
    MATURITY_C - 890,
    [
      tokenTransfer(GATED, COLLATERAL, BORROWER, ESCROW_C),
      supplyCollateralEvent(NOTE, ESCROW_C, COLLATERAL),
      tokenTransfer(USDC, BORROW, POOL, BORROWER, `USDC:${ISSUER}`),
    ],
  );
  addSpec(
    "loanC_deauthorize",
    200,
    MATURITY_C - 100,
    [setAuthorizedEvent(ESCROW_C, false)],
    [
      { kind: "state", contract: GATED, key: balanceKey(ESCROW_C), value: balanceValue(COLLATERAL, true), ledger: 110 },
      { kind: "updated", contract: GATED, key: balanceKey(ESCROW_C), value: balanceValue(COLLATERAL, false), ledger: 200 },
    ],
  );
  addSpec(
    "loanC_settle",
    300,
    MATURITY_C,
    [
      repayEvent(USDC, ESCROW_C, REPAID_C, DT_C),
      tokenTransfer(USDC, REPAID_C, ESCROW_C, POOL, `USDC:${ISSUER}`),
    ],
    [
      { kind: "state", contract: POOL, key: positionsKey(ESCROW_C), value: positionsValue([[0, DT_C]], [[2, COLLATERAL]]), ledger: 110 },
      { kind: "updated", contract: POOL, key: positionsKey(ESCROW_C), value: positionsValue([], []), ledger: 300 },
      { kind: "state", contract: POOL, key: resDataKey(USDC), value: resDataValue(1_000_000_000_000n, 500_000_000n, 20_000_000n, 40n), ledger: 110 },
      { kind: "updated", contract: POOL, key: resDataKey(USDC), value: resDataValue(1_000_000_000_100n, 500_000_000n, 20_000_000n - DT_C, 50n), ledger: 300 },
      { kind: "state", contract: COVER, key: outstandingKey(ESCROW_C), value: i128(COLLATERAL), ledger: 110 },
      { kind: "removed", contract: COVER, key: outstandingKey(ESCROW_C) },
    ],
  );
  addSpec(
    "loanC_claim_cash",
    310,
    MATURITY_C + 10,
    [
      gatedHeldEvent(ESCROW_C, BUYER, COLLATERAL),
      tokenTransfer(USDC, UNUSED_C, ESCROW_C, BUYER, `USDC:${ISSUER}`),
    ],
  );
  addSpec(
    "loanC_reauthorize",
    320,
    MATURITY_C + 20,
    [setAuthorizedEvent(ESCROW_C, true)],
    [
      { kind: "state", contract: GATED, key: balanceKey(ESCROW_C), value: balanceValue(COLLATERAL, false), ledger: 200 },
      { kind: "updated", contract: GATED, key: balanceKey(ESCROW_C), value: balanceValue(COLLATERAL, true), ledger: 320 },
    ],
  );
  addSpec(
    "loanC_claim_shares",
    330,
    MATURITY_C + 30,
    [tokenTransfer(GATED, COLLATERAL, ESCROW_C, BUYER)],
  );
  addSpec(
    "loanD_open",
    120,
    MATURITY_C - 880,
    [tokenTransfer(USDC, RESERVE_D, BUYER_D, ESCROW_D, `USDC:${ISSUER}`)],
    [
      { kind: "created", contract: USDC, key: balanceKey(ESCROW_D), value: balanceValue(RESERVE_D), ledger: 120 },
    ],
    addressVal(ESCROW_D),
  );
  addSpec("loanD_authorize_escrow", 125, MATURITY_C - 875, [setAuthorizedEvent(ESCROW_D, true)]);
  addSpec(
    "loanD_open_borrow",
    130,
    MATURITY_C - 870,
    [
      tokenTransfer(GATED, COLLATERAL, BORROWER, ESCROW_D),
      supplyCollateralEvent(NOTE, ESCROW_D, COLLATERAL),
      tokenTransfer(USDC, BORROW, POOL, BORROWER, `USDC:${ISSUER}`),
    ],
  );
  addSpec(
    "loanD_clawback",
    210,
    MATURITY_C - 90,
    [tokenClawback(GATED, COLLATERAL, ESCROW_D)],
    [
      { kind: "state", contract: GATED, key: balanceKey(ESCROW_D), value: balanceValue(COLLATERAL, true), ledger: 130 },
      { kind: "updated", contract: GATED, key: balanceKey(ESCROW_D), value: balanceValue(0n, true), ledger: 210 },
    ],
  );
  addSpec(
    "loanD_stranger_fund",
    160,
    MATURITY_C - 800,
    [tokenTransfer(USDC, MAX_TOPUP, HOLDER, STRANGER, `USDC:${ISSUER}`)],
  );
  addSpec(
    "loanD_settle",
    400,
    MATURITY_D,
    [
      repayEvent(USDC, ESCROW_D, REPAID_D, DT_D),
      tokenTransfer(USDC, MAX_TOPUP, STRANGER, ESCROW_D, `USDC:${ISSUER}`),
      tokenTransfer(USDC, REPAID_D, ESCROW_D, POOL, `USDC:${ISSUER}`),
      tokenTransfer(USDC, REFUND_D, ESCROW_D, STRANGER, `USDC:${ISSUER}`),
    ],
    [
      { kind: "state", contract: POOL, key: positionsKey(ESCROW_D), value: positionsValue([[0, DT_D]], [[2, COLLATERAL]]), ledger: 130 },
      { kind: "updated", contract: POOL, key: positionsKey(ESCROW_D), value: positionsValue([], []), ledger: 400 },
      { kind: "state", contract: POOL, key: resDataKey(USDC), value: resDataValue(1_000_000_000_100n, 500_000_000n, 20_000_000n - DT_C, 50n), ledger: 300 },
      { kind: "updated", contract: POOL, key: resDataKey(USDC), value: resDataValue(1_000_000_000_200n, 500_000_000n, 20_000_000n - DT_C - DT_D, 55n), ledger: 400 },
      { kind: "state", contract: COVER, key: outstandingKey(ESCROW_D), value: i128(COLLATERAL), ledger: 130 },
      { kind: "removed", contract: COVER, key: outstandingKey(ESCROW_D) },
      { kind: "state", contract: USDC, key: balanceKey(ESCROW_D), value: balanceValue(RESERVE_D), ledger: 130 },
      { kind: "updated", contract: USDC, key: balanceKey(ESCROW_D), value: balanceValue(0n), ledger: 400 },
    ],
  );
  addSpec(
    "isolation_open",
    140,
    MATURITY_C - 860,
    [tokenTransfer(USDC, RESERVE_I, BUYER, ESCROW_I, `USDC:${ISSUER}`)],
    [
      { kind: "created", contract: USDC, key: balanceKey(ESCROW_I), value: balanceValue(RESERVE_I), ledger: 140 },
    ],
    addressVal(ESCROW_I),
  );
  addSpec("isolation_authorize_escrow", 145, MATURITY_C - 855, [setAuthorizedEvent(ESCROW_I, true)]);
  addSpec(
    "isolation_open_borrow",
    150,
    MATURITY_C - 850,
    [
      tokenTransfer(GATED, COLLATERAL, BORROWER, ESCROW_I),
      supplyCollateralEvent(NOTE, ESCROW_I, COLLATERAL),
      tokenTransfer(USDC, BORROW, POOL, BORROWER, `USDC:${ISSUER}`),
    ],
  );

  options.configureSpecs?.(specs);

  const receipts = new Map<string, ArchivedReceipt>();
  for (const spec of Object.values(specs)) {
    receipts.set(spec.hash, {
      hash: spec.hash,
      source: "test",
      fetchedAt: "2026-12-22T00:00:00Z",
      status: "SUCCESS",
      ledger: spec.ledger,
      createdAt: spec.at,
      envelopeXdr: spec.envelope,
      resultXdr: successResultXdr(),
      resultMetaXdr: metaXdr(spec.events, spec.changes, spec.returnValue),
    });
  }

  const txLabels = labels.map((label) => ({ label, hash: hashes[label] }));
  const record: IssuerLoansRecord = {
    schemaVersion: 1,
    kind: "issuer-loans",
    run: "issuer-test",
    network: "local",
    status: "completed",
    sourceRevision: "a".repeat(40),
    createdAt: "2026-12-22T00:00:00Z",
    updatedAt: "2026-12-22T01:00:00Z",
    networkPassphrase: PASS,
    stateFile: "deployments/local-demo.json",
    chainNetwork: "issuer-test",
    rpcUrl: "http://localhost:8020/soroban/rpc",
    horizonUrl: "http://localhost:8020",
    contracts: {
      pool: POOL,
      oracle: StrKey.encodeContract(Buffer.alloc(32, 7)),
      gated: GATED,
      usdc: USDC,
      note: NOTE,
      cover: COVER,
      governor: GOVERNOR,
      backstop: BACKSTOP,
      issuerController: CONTROLLER,
    },
    contractWasmHashes: { ...WASM_HASHES },
    roles: { issuer: ISSUER, holder: HOLDER, admin: ADMIN },
    accounts: {
      buyer: { address: BUYER },
      buyerD: { address: BUYER_D },
      borrower: { address: BORROWER },
      stranger: { address: STRANGER },
    },
    escrows: { loanC: ESCROW_C, loanD: ESCROW_D, isolation: ESCROW_I },
    txs: txLabels,
    loanC: {
      escrow: ESCROW_C,
      reserve: String(RESERVE_C),
      borrow: String(BORROW),
      collateral: String(COLLATERAL),
      maturity: MATURITY_C,
      openTx: hashes.loanC_open,
      authorizeEscrowTx: hashes.loanC_authorize_escrow,
      openBorrowTx: hashes.loanC_open_borrow,
      freezeTx: hashes.loanC_deauthorize,
      strangerAuthorizeRefused: true,
      settleCaller: { address: STRANGER },
      settleMaxTopup: "0",
      settleTx: hashes.loanC_settle,
      settleLedger: specs.loanC_settle.ledger,
      debtRepaidFromReceipt: String(REPAID_C),
      strangerCost: "0",
      claimCashUsdc: String(UNUSED_C),
      claimedGated: String(COLLATERAL),
      claimCashTx: hashes.loanC_claim_cash,
      reauthorizeTx: hashes.loanC_reauthorize,
      claimSharesTx: hashes.loanC_claim_shares,
      settledByOther: null,
    },
    loanD: {
      escrow: ESCROW_D,
      reserve: String(RESERVE_D),
      borrow: String(BORROW),
      collateral: String(COLLATERAL),
      maturity: MATURITY_D,
      openTx: hashes.loanD_open,
      authorizeEscrowTx: hashes.loanD_authorize_escrow,
      openBorrowTx: hashes.loanD_open_borrow,
      clawbackTx: hashes.loanD_clawback,
      maxTopup: String(MAX_TOPUP),
      strangerFundTx: hashes.loanD_stranger_fund,
      strangerFundingPayer: HOLDER,
      settleCaller: { address: STRANGER },
      settleMaxTopup: String(MAX_TOPUP),
      settleTx: hashes.loanD_settle,
      settleLedger: specs.loanD_settle.ledger,
      clawedBackGated: String(COLLATERAL),
      debtRepaidFromReceipt: String(REPAID_D),
      shortfall: String(SHORTFALL_D),
      strangerCost: String(SHORTFALL_D),
      loanDebtRepaidInFull: true,
      settledByOther: null,
    },
    isolation: {
      escrow: ESCROW_I,
      reserve: String(RESERVE_I),
      borrow: String(BORROW),
      collateral: String(COLLATERAL),
      maturity: MATURITY_I,
      openTx: hashes.isolation_open,
      authorizeEscrowTx: hashes.isolation_authorize_escrow,
      openBorrowTx: hashes.isolation_open_borrow,
      untouched: true,
    },
  };
  options.configureRecord?.(record);

  const isolationState = options.isolationState === undefined
    ? {
        escrow: ESCROW_I,
        status: "Open" as const,
        debt: 17_000_000n,
        positionEmpty: false,
        outstanding: COLLATERAL,
      }
    : options.isolationState;

  const deps: VerifyDeps = {
    runsDir: "/unused",
    loadReceipt: async (hash: string) => receipts.get(hash) ?? null,
    receiptSource: async () => "archived",
    readLiveWasmHashes: async (runRecord: RunRecord) => {
      const live: Record<string, string> = {};
      for (const target of expectedWasmIdentities(runRecord)) {
        if (target.address && target.expected) live[target.address] = target.expected;
      }
      return live;
    },
    releaseWasmHashes: { templates: { ...WASM_HASHES }, instances: {} },
    readHorizonTransaction: async (hash: string) => {
      const receipt = receipts.get(hash);
      return receipt
        ? { status: "found" as const, ledger: receipt.ledger, createdAt: receipt.createdAt }
        : { status: "not_found" as const };
    },
    readLiveSettlementState: async () => isolationState,
  };
  return { record, receipts, envelopes, deps, specs };
}

async function verify(fixture: Fixture, expectedRevision = fixture.record.sourceRevision) {
  return verifyRunRecord(fixture.record, fixture.deps, {
    network: "local",
    expectedRevision,
  });
}

function checkOf(report: Awaited<ReturnType<typeof verify>>, id: string) {
  return report.checks.find((check) => check.id === id);
}

const ISSUER_CHECK_IDS = [
  "kind",
  "status",
  "source_revision",
  "network",
  "contract_identities",
  "contract_wasm_live",
  "transaction_receipts",
  "roles_distinct",
  "issuer_identity",
  "open_terms",
  "covered_open",
  "order",
  "escrow_authorization",
  "freeze",
  "freeze_kept",
  "frozen_at_settlement",
  "stranger_settle",
  "debt_cleared",
  "pool_effect",
  "backstop_effect",
  "stranger_cost",
  "note_burned",
  "claim_cash",
  "buyer_authorized",
  "claim_shares",
  "clawback",
  "reserve_equals_borrow",
  "loan_d_settlement",
  "stranger_exact_cost",
  "stranger_funding_disclosed",
  "buyer_loss",
  "recorded_results",
  "isolation_receipts",
  "isolation_live",
];

describe("verify issuer-loans", () => {
  let tempDir: string | null = null;
  afterEach(() => {
    vi.restoreAllMocks();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("passes every issuer-loans check on the base fixture", async () => {
    const fixture = buildFixture();
    const report = await verify(fixture);
    const failing = report.checks.filter((check) => !check.ok);
    expect(failing).toEqual([]);
    for (const id of ISSUER_CHECK_IDS) {
      expect(report.checks.some((check) => check.id === id), id).toBe(true);
    }
    expect(report.ok).toBe(true);
    expect(report.result).toBe("PASS");
    expect(checkOf(report, "isolation_live")?.source).toBe("live");
  });

  it("passes isolation_live when the isolation loan is later settled", async () => {
    const fixture = buildFixture({
      isolationState: {
        escrow: ESCROW_I,
        status: "Settled",
        debt: 0n,
        positionEmpty: true,
        outstanding: 0n,
      },
    });
    const report = await verify(fixture);
    expect(checkOf(report, "isolation_live")).toMatchObject({ ok: true, source: "live" });
    expect(report.ok).toBe(true);
  });

  it("rejects an unknown kind", async () => {
    const fixture = buildFixture({ configureRecord: (record) => { record.kind = "something-else"; } });
    const report = await verify(fixture);
    expect(checkOf(report, "kind")).toMatchObject({ ok: false });
    expect(report.ok).toBe(false);
  });

  it("tampers status and transaction labels", async () => {
    const running = buildFixture({ configureRecord: (record) => { record.status = "running"; } });
    expect(checkOf(await verify(running), "status")?.ok).toBe(false);
    const wrongLabel = buildFixture({
      configureRecord: (record) => {
        const tx = record.txs?.find((entry) => entry.hash === record.loanC?.settleTx);
        if (tx) tx.label = "loanC_claim_cash";
      },
    });
    expect(checkOf(await verify(wrongLabel), "status")?.ok).toBe(false);
  });

  it("tampers shared revision, network, contract identity and receipt checks", async () => {
    const revision = buildFixture({ configureRecord: (record) => { record.sourceRevision = "b".repeat(40); } });
    expect(checkOf(await verify(revision, "a".repeat(40)), "source_revision")?.ok).toBe(false);
    const network = buildFixture({ configureRecord: (record) => { record.networkPassphrase = "wrong"; } });
    expect(checkOf(await verify(network), "network")?.ok).toBe(false);
    const contract = buildFixture({ configureRecord: (record) => { record.contracts.note = "bad"; } });
    expect(checkOf(await verify(contract), "contract_identities")?.ok).toBe(false);
    const receipt = buildFixture({
      configureSpecs: (specs) => {
        specs.loanC_open.resultValue = undefined;
      },
    });
    receipt.receipts.delete(receipt.record.loanC!.openTx!);
    expect(checkOf(await verify(receipt), "transaction_receipts")?.ok).toBe(false);
  });

  it("tampers wasm_live for one escrow", async () => {
    const fixture = buildFixture();
    fixture.deps.readLiveWasmHashes = async (runRecord) => {
      const live: Record<string, string> = {};
      for (const target of expectedWasmIdentities(runRecord)) {
        if (target.address && target.expected) live[target.address] = target.expected;
      }
      live[ESCROW_I] = "f".repeat(64);
      return live;
    };
    expect(checkOf(await verify(fixture), "contract_wasm_live")?.ok).toBe(false);
  });

  it("tampers roles_distinct", async () => {
    const fixture = buildFixture({ configureRecord: (record) => { record.roles!.admin = BUYER; } });
    expect(checkOf(await verify(fixture), "roles_distinct")?.ok).toBe(false);
  });

  it("tampers issuer_identity", async () => {
    const fixture = buildFixture({ configureRecord: (record) => { record.roles!.issuer = ADMIN; } });
    expect(checkOf(await verify(fixture), "issuer_identity")?.ok).toBe(false);
  });

  it("tampers open_terms", async () => {
    const fixture = buildFixture({ configureRecord: (record) => { record.loanC!.reserve = "1"; } });
    expect(checkOf(await verify(fixture), "open_terms")?.ok).toBe(false);
  });

  it("tampers covered_open", async () => {
    const fixture = buildFixture({ configureRecord: (record) => { record.loanD!.borrow = "1"; } });
    expect(checkOf(await verify(fixture), "covered_open")?.ok).toBe(false);
  });

  it("tampers order by moving Loan D settle before maturity", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.loanD_settle.ledger = 399;
        specs.loanD_settle.at = timeStr(MATURITY_D - 1);
      },
    });
    expect(checkOf(await verify(fixture), "order")?.ok).toBe(false);
  });

  it("tampers freeze", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.loanC_deauthorize.changes = specs.loanC_deauthorize.changes.filter((_, index) => index !== 1);
        specs.loanC_deauthorize.changes.push(
          contractChange({
            kind: "updated",
            contract: GATED,
            key: balanceKey(ESCROW_C),
            value: balanceValue(COLLATERAL, true),
            ledger: 200,
          }),
        );
      },
    });
    expect(checkOf(await verify(fixture), "freeze")?.ok).toBe(false);
  });

  it("tampers freeze_kept", async () => {
    const fixture = buildFixture({ configureRecord: (record) => { record.loanC!.strangerAuthorizeRefused = null; } });
    expect(checkOf(await verify(fixture), "freeze_kept")).toMatchObject({ ok: false, source: "simulated" });
  });

  it("tampers escrow_authorization", async () => {
    const fixture = buildFixture({ configureRecord: (record) => { record.loanD!.authorizeEscrowTx = record.loanC!.authorizeEscrowTx; } });
    expect(checkOf(await verify(fixture), "escrow_authorization")?.ok).toBe(false);
  });

  it("rejects recorded results that differ from the receipts", async () => {
    const edits: Array<[string, (record: IssuerLoansRecord) => void]> = [
      ["loanC.claimedGated", (record) => { record.loanC!.claimedGated = "999999999"; }],
      ["loanC.claimCashUsdc", (record) => { record.loanC!.claimCashUsdc = "999999999"; }],
      ["loanC.debtRepaidFromReceipt", (record) => { record.loanC!.debtRepaidFromReceipt = "1"; }],
      ["loanC.strangerCost", (record) => { record.loanC!.strangerCost = "1"; }],
      ["loanC.settleCaller", (record) => { record.loanC!.settleCaller = { address: BUYER }; }],
      ["loanC.settleLedger", (record) => { record.loanC!.settleLedger = 1; }],
      ["loanD.clawedBackGated", (record) => { record.loanD!.clawedBackGated = "1"; }],
      ["loanD.debtRepaidFromReceipt", (record) => { record.loanD!.debtRepaidFromReceipt = "1"; }],
      ["loanD.strangerCost", (record) => { record.loanD!.strangerCost = "0"; }],
      ["loanD.shortfall", (record) => { record.loanD!.shortfall = "0"; }],
      ["loanD.settleCaller", (record) => { record.loanD!.settleCaller = { address: BUYER }; }],
      ["loanD.settleLedger", (record) => { delete record.loanD!.settleLedger; }],
      ["loanD.loanDebtRepaidInFull", (record) => { record.loanD!.loanDebtRepaidInFull = false; }],
      ["isolation.untouched", (record) => { record.isolation!.untouched = false; }],
    ];
    for (const [name, configureRecord] of edits) {
      const check = checkOf(await verify(buildFixture({ configureRecord })), "recorded_results");
      expect(check?.ok, name).toBe(false);
      expect(check?.detail).toContain(name);
    }
  });

  it("rejects issuer actions that bypass the recorded controller", async () => {
    const fixture = buildFixture({ configureRecord: (record) => { record.contracts.issuerController = GOVERNOR; } });
    const report = await verify(fixture);
    for (const id of ["issuer_identity", "escrow_authorization", "freeze", "clawback", "claim_shares"]) {
      expect(checkOf(report, id)?.ok, id).toBe(false);
    }
  });

  it("tampers frozen_at_settlement prior authorization ledger", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.loanC_reauthorize.changes = [
          contractChange({
            kind: "state",
            contract: GATED,
            key: balanceKey(ESCROW_C),
            value: balanceValue(COLLATERAL, false),
            ledger: 199,
          }),
          contractChange({
            kind: "updated",
            contract: GATED,
            key: balanceKey(ESCROW_C),
            value: balanceValue(COLLATERAL, true),
            ledger: 320,
          }),
        ];
      },
    });
    expect(checkOf(await verify(fixture), "frozen_at_settlement")?.ok).toBe(false);
  });

  it("tampers stranger_settle", async () => {
    const fixture = buildFixture({
      configureRecord: (record) => {
        record.accounts!.stranger = { address: ADMIN };
        record.loanC!.settleCaller = { address: ADMIN };
      },
    });
    expect(checkOf(await verify(fixture), "stranger_settle")?.ok).toBe(false);
  });

  it("tampers debt_cleared", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.loanC_settle.events = specs.loanC_settle.events.map((event) => {
          if (event.body().v0().topics()[0].sym().toString() === "repay") {
            return repayEvent(USDC, ESCROW_C, REPAID_C, DT_C - 1n);
          }
          return event;
        });
      },
    });
    expect(checkOf(await verify(fixture), "debt_cleared")?.ok).toBe(false);
  });

  it("tampers pool_effect", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.loanC_settle.changes = specs.loanC_settle.changes.map((change, index) =>
          index === 3
            ? contractChange({
                kind: "updated",
                contract: POOL,
                key: resDataKey(USDC),
                value: resDataValue(1_000_000_000_100n, 500_000_001n, 20_000_000n - DT_C, 50n),
                ledger: 300,
              })
            : change,
        );
      },
    });
    expect(checkOf(await verify(fixture), "pool_effect")?.ok).toBe(false);
  });

  it("tampers backstop_effect", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.loanC_settle.changes.push(
          contractChange({
            kind: "updated",
            contract: POOL,
            key: positionsKey(BACKSTOP),
            value: positionsMap([[0, 5n]]),
            ledger: 300,
          }),
        );
      },
    });
    expect(checkOf(await verify(fixture), "backstop_effect")?.ok).toBe(false);
  });

  it("tampers stranger_cost", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.loanC_settle.events.push(tokenTransfer(USDC, 5n, STRANGER, ESCROW_C, `USDC:${ISSUER}`));
      },
    });
    expect(checkOf(await verify(fixture), "stranger_cost")?.ok).toBe(false);
  });

  it("tampers note_burned", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.loanC_settle.changes = specs.loanC_settle.changes.filter(
          (change) => change.switch().name !== "ledgerEntryRemoved",
        );
      },
    });
    expect(checkOf(await verify(fixture), "note_burned")?.ok).toBe(false);
  });

  it("tampers claim_cash", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.loanC_claim_cash.events.push(gatedHeldEvent(ESCROW_C, BUYER, COLLATERAL + 1n));
      },
    });
    expect(checkOf(await verify(fixture), "claim_cash")?.ok).toBe(false);
  });

  it("tampers buyer_authorized", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.buyer_gated_auth.events = [];
      },
    });
    expect(checkOf(await verify(fixture), "buyer_authorized")?.ok).toBe(false);
  });

  it("tampers claim_shares", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.loanC_claim_shares.events = [];
      },
    });
    expect(checkOf(await verify(fixture), "claim_shares")?.ok).toBe(false);
  });

  it("tampers clawback", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.loanD_clawback.changes = [
          contractChange({
            kind: "state",
            contract: GATED,
            key: balanceKey(ESCROW_D),
            value: balanceValue(COLLATERAL, true),
            ledger: 130,
          }),
          contractChange({
            kind: "updated",
            contract: GATED,
            key: balanceKey(ESCROW_D),
            value: balanceValue(COLLATERAL, true),
            ledger: 210,
          }),
        ];
      },
    });
    expect(checkOf(await verify(fixture), "clawback")?.ok).toBe(false);
  });

  it("tampers reserve_equals_borrow", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.loanD_open_borrow.events = specs.loanD_open_borrow.events.map((event) => {
          const topics = event.body().v0().topics();
          if (
            topics[0].sym().toString() === "transfer" &&
            topics[1].address().toString &&
            event.body().v0().data().i128 !== undefined
          ) {
            // Replace the pool -> borrower borrow transfer amount.
            const data = event.body().v0().data();
            if (data.switch().name === "scvI128") {
              return tokenTransfer(USDC, BORROW + 1n, POOL, BORROWER, `USDC:${ISSUER}`);
            }
          }
          return event;
        });
      },
    });
    expect(checkOf(await verify(fixture), "reserve_equals_borrow")?.ok).toBe(false);
  });

  it("tampers loan_d_settlement max_topup", async () => {
    const fixture = buildFixture({
      configureRecord: (record) => {
        record.loanD!.maxTopup = String(MAX_TOPUP - 1n);
      },
    });
    expect(checkOf(await verify(fixture), "loan_d_settlement")?.ok).toBe(false);
  });

  it("tampers stranger_exact_cost", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.loanD_settle.events.push(tokenTransfer(USDC, 1n, STRANGER, ESCROW_D, `USDC:${ISSUER}`));
      },
    });
    expect(checkOf(await verify(fixture), "stranger_exact_cost")?.ok).toBe(false);
  });

  it("tampers stranger_funding_disclosed", async () => {
    const fixture = buildFixture({
      configureRecord: (record) => {
        record.loanD!.strangerFundingPayer = ADMIN;
      },
    });
    expect(checkOf(await verify(fixture), "stranger_funding_disclosed")?.ok).toBe(false);
  });

  it("tampers buyer_loss", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.loanD_settle.changes = specs.loanD_settle.changes.map((change) => {
          const name = change.switch().name;
          if (name !== "ledgerEntryUpdated" && name !== "ledgerEntryCreated") return change;
          const entry = name === "ledgerEntryUpdated" ? change.updated() : change.created();
          const data = entry.data().contractData();
          if (data.contract().contractId().toString("hex") !== StrKey.decodeContract(USDC).toString("hex")) return change;
          return contractChange({
            kind: "updated",
            contract: USDC,
            key: balanceKey(ESCROW_D),
            value: balanceValue(RESERVE_D),
            ledger: 400,
          });
        });
      },
    });
    expect(checkOf(await verify(fixture), "buyer_loss")?.ok).toBe(false);
  });

  it("tampers isolation_receipts", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.loanC_settle.changes.push(
          contractChange({
            kind: "updated",
            contract: USDC,
            key: balanceKey(ESCROW_I),
            value: balanceValue(0n),
            ledger: 300,
          }),
        );
      },
    });
    expect(checkOf(await verify(fixture), "isolation_receipts")?.ok).toBe(false);
  });

  it("tampers isolation_live", async () => {
    const fixture = buildFixture({ isolationState: null });
    const report = await verify(fixture);
    expect(checkOf(report, "isolation_live")).toMatchObject({ ok: false, source: "unavailable" });
    expect(report.ok).toBe(false);
  });

  it("marks isolation_live as not checked offline and never plain PASS", async () => {
    const fixture = buildFixture();
    const report = await verifyRunRecord(fixture.record, fixture.deps, {
      network: "local",
      expectedRevision: fixture.record.sourceRevision,
      offline: true,
    });
    expect(checkOf(report, "isolation_live")).toMatchObject({
      ok: false,
      notCheckedOffline: true,
    });
    expect(report.result).toBe("OFFLINE PASS");
    expect(report.ok).toBe(false);
  });

  it("selects newest two-loan demo without RUN and accepts issuer-loans with RUN", () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "issuer-select-"));
    const runsDir = path.join(tempDir, "runs");
    mkdirSync(path.join(runsDir, "local-demo"), { recursive: true });
    writeFileSync(
      path.join(runsDir, "local-demo", "run.json"),
      JSON.stringify({
        run: "demo",
        network: "local",
        createdAt: "2026-12-22T00:00:00Z",
        updatedAt: "2026-12-22T00:00:00Z",
        contracts: {},
      }),
      "utf8",
    );
    const fixture = buildFixture();
    mkdirSync(path.join(runsDir, "local-issuer"), { recursive: true });
    writeFileSync(
      path.join(runsDir, "local-issuer", "run.json"),
      JSON.stringify({ ...fixture.record, run: "issuer-test", updatedAt: "2026-12-22T02:00:00Z" }),
      "utf8",
    );
    const runs = listRuns(runsDir);
    expect(selectRun(runs, undefined, "local")?.record.run).toBe("demo");
    expect(selectRun(runs, "issuer-test", "local")?.record.run).toBe("issuer-test");
  });

  it("fails clearly on an unknown kind in the CLI and refuses export for issuer-loans", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "issuer-cli-"));
    const runsDir = path.join(tempDir, "runs");
    mkdirSync(path.join(runsDir, "local-unknown"), { recursive: true });
    writeFileSync(
      path.join(runsDir, "local-unknown", "run.json"),
      JSON.stringify({ run: "unknown", network: "local", kind: "mystery", contracts: {} }),
      "utf8",
    );
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    const cli = await runVerifyCli(["--run", "unknown"], runsDir);
    expect(cli.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("unknown kind");
    errors.length = 0;
    const fixture = buildFixture();
    const issuerDir = path.join(runsDir, "local-issuer");
    mkdirSync(issuerDir, { recursive: true });
    writeFileSync(
      path.join(issuerDir, "run.json"),
      JSON.stringify({ ...fixture.record, run: "issuer-test" }),
      "utf8",
    );
    const out = path.join(tempDir, "evidence.json");
    const exported = await runExportCli(
      ["--run", "issuer-test", "--runs-dir", runsDir, "--out", out],
      { defaultRunsDir: runsDir, defaultOut: out },
    );
    expect(exported.exitCode).toBe(1);
    expect(exported.evidence).toBeNull();
    expect(errors.join("\n")).toContain("does not support kind issuer-loans");
  });
});
