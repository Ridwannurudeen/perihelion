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
  hash,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  expectedWasmIdentities,
  fetchHorizonTransaction,
  verifyRunRecord,
  type ArchivedReceipt,
  type RunRecord,
  type VerifyDeps,
} from "../src/verify-demo";
import type { KeeperLoansRecord } from "../src/verify-keeper-loan";
import {
  fetchAccountTransactions,
  fetchChainMeta,
  runKeeperVerifyCli,
} from "../src/verify-keeper-loan";

const PASS = "Standalone Network ; February 2017";
const ISSUER = Keypair.random().publicKey();
const HOLDER = Keypair.random().publicKey();
const ADMIN = Keypair.random().publicKey();
const BUYER = Keypair.random().publicKey();
const BORROWER = Keypair.random().publicKey();
const KEEPER_PAIR = Keypair.random();
const KEEPER = KEEPER_PAIR.publicKey();
const GATED = new Asset("TGATE", ISSUER).contractId(PASS);
const GATED_ASSET = `TGATE:${ISSUER}`;
const USDC_ASSET = `USDC:${ISSUER}`;
const POOL = StrKey.encodeContract(Buffer.alloc(32, 1));
const COVER = StrKey.encodeContract(Buffer.alloc(32, 2));
const USDC = StrKey.encodeContract(Buffer.alloc(32, 3));
const NOTE = StrKey.encodeContract(Buffer.alloc(32, 4));
const GOVERNOR = StrKey.encodeContract(Buffer.alloc(32, 5));
const BACKSTOP = StrKey.encodeContract(Buffer.alloc(32, 6));
const CONTROLLER = StrKey.encodeContract(Buffer.alloc(32, 8));
const ORACLE = StrKey.encodeContract(Buffer.alloc(32, 7));
const ESCROW_K = StrKey.encodeContract(Buffer.alloc(32, 21));
const WASM_HASHES = {
  note: "1".repeat(64),
  governor: "2".repeat(64),
  cover: "3".repeat(64),
  coveredEscrow: "4".repeat(64),
  issuerController: "5".repeat(64),
};

const COLLATERAL = 20_000_000n;
const BORROW = 17_000_000n;
const RESERVE = 20_000_000n;
const REPAID = 17_000_100n;
const UNUSED = RESERVE - REPAID;
const DT = 16_999_969n;
const MATURITY = 1_800_000_000;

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
    entries.map(([index, amount]) =>
      mapEntry(nativeToScVal(index, { type: "u32" }), i128(amount)),
    ),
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
    mapEntry(symbolKey("last_time"), u64(MATURITY)),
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
    body: new xdr.ContractEventBody(0, new xdr.ContractEventV0({ topics, data })),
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

function setAuthorizedEvent(account: string, authorize: boolean): xdr.ContractEvent {
  return contractEvent(
    GATED,
    [symbolKey("set_authorized"), addressVal(account), nativeToScVal(GATED_ASSET, { type: "string" })],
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

function metaXdr(
  events: readonly xdr.ContractEvent[],
  changes: readonly xdr.LedgerEntryChange[],
  returnValue?: xdr.ScVal,
): string {
  const meta = new xdr.TransactionMeta(
    4,
    new xdr.TransactionMetaV4({
      ext: new xdr.ExtensionPoint(0),
      txChangesBefore: [],
      operations: [
        new xdr.OperationMetaV2({
          ext: new xdr.ExtensionPoint(0),
          changes: [...changes],
          events: [...events],
        }),
      ],
      txChangesAfter: [],
      sorobanMeta: new xdr.SorobanTransactionMetaV2({
        ext: new xdr.SorobanTransactionMetaExt(0),
        returnValue: returnValue ?? xdr.ScVal.scvVoid(),
      }),
      events: [],
      diagnosticEvents: [],
    }),
  );
  return meta.toXDR("base64");
}

/** The network's result commits to the return value and events of the call. */
function successResultXdr(events: readonly xdr.ContractEvent[], returnValue?: xdr.ScVal): string {
  const preimage = new xdr.InvokeHostFunctionSuccessPreImage({
    returnValue: returnValue ?? xdr.ScVal.scvVoid(),
    events: [...events],
  });
  return new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("100"),
    result: xdr.TransactionResultResult.txSuccess([
      xdr.OperationResult.opInner(
        xdr.OperationResultTr.invokeHostFunction(
          xdr.InvokeHostFunctionResult.invokeHostFunctionSuccess(hash(preimage.toXDR())),
        ),
      ),
    ]),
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
  signer?: Keypair,
): string {
  const account = new Account(source, String(sequenceFor(label)));
  const tx = new TransactionBuilder(account, { fee: "100", networkPassphrase: PASS })
    .addOperation(Operation.invokeContractFunction({ contract, function: fnName, args }))
    .setTimeout(0)
    .build();
  if (signer) tx.sign(signer);
  return tx.toEnvelope().toXDR("base64");
}

function paymentEnvelope(source: string, destination: string, label: string): string {
  const account = new Account(source, String(sequenceFor(label)));
  return new TransactionBuilder(account, { fee: "100", networkPassphrase: PASS })
    .addOperation(
      Operation.payment({ destination, asset: Asset.native(), amount: "1" }),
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
  record: KeeperLoansRecord;
  receipts: Map<string, ArchivedReceipt>;
  envelopes: Record<string, string>;
  deps: VerifyDeps;
  specs: Record<string, MetaSpec>;
}

function buildFixture(options: {
  configureEnvelopes?: (envelopes: Record<string, string>) => void;
  configureSpecs?: (specs: Record<string, MetaSpec>) => void;
  configureRecord?: (record: KeeperLoansRecord) => void;
} = {}): Fixture {
  const labels = [
    "buyer_funding",
    "loanK_open",
    "loanK_authorize_escrow",
    "loanK_open_borrow",
    "loanK_settle",
    "loanK_claim",
  ];
  const envelopes: Record<string, string> = {
    buyer_funding: paymentEnvelope(HOLDER, ADMIN, "buyer_funding"),
    loanK_open: invokeEnvelope(
      BUYER,
      COVER,
      "open_loan",
      [addressVal(BORROWER), addressVal(BUYER), i128(RESERVE), u64(MATURITY)],
      "loanK_open",
    ),
    loanK_authorize_escrow: invokeEnvelope(
      BUYER,
      CONTROLLER,
      "authorize_escrow",
      [addressVal(COVER), addressVal(ESCROW_K)],
      "loanK_authorize_escrow",
    ),
    loanK_open_borrow: invokeEnvelope(
      BORROWER,
      ESCROW_K,
      "open",
      [i128(COLLATERAL), i128(BORROW)],
      "loanK_open_borrow",
    ),
    loanK_settle: invokeEnvelope(
      KEEPER,
      ESCROW_K,
      "settle",
      [addressVal(KEEPER), i128(0n)],
      "loanK_settle",
      KEEPER_PAIR,
    ),
    loanK_claim: invokeEnvelope(BUYER, ESCROW_K, "claim", [], "loanK_claim"),
  };
  options.configureEnvelopes?.(envelopes);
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
  addSpec("buyer_funding", 90, MATURITY - 1000);
  addSpec(
    "loanK_open",
    100,
    MATURITY - 900,
    [
      tokenTransfer(USDC, RESERVE, BUYER, ESCROW_K, USDC_ASSET),
      tokenTransfer(GATED, 0n, BUYER, ESCROW_K),
    ],
    [
      {
        kind: "created",
        contract: USDC,
        key: balanceKey(ESCROW_K),
        value: balanceValue(RESERVE),
        ledger: 100,
      },
    ],
    addressVal(ESCROW_K),
  );
  addSpec("loanK_authorize_escrow", 105, MATURITY - 895, [setAuthorizedEvent(ESCROW_K, true)]);
  addSpec("loanK_open_borrow", 110, MATURITY - 890, [
    tokenTransfer(GATED, COLLATERAL, BORROWER, ESCROW_K),
    supplyCollateralEvent(NOTE, ESCROW_K, COLLATERAL),
    tokenTransfer(USDC, BORROW, POOL, BORROWER, USDC_ASSET),
  ]);
  addSpec(
    "loanK_settle",
    300,
    MATURITY + 4,
    [
      repayEvent(USDC, ESCROW_K, REPAID, DT),
      tokenTransfer(USDC, REPAID, ESCROW_K, POOL, USDC_ASSET),
    ],
    [
      {
        kind: "state",
        contract: POOL,
        key: positionsKey(ESCROW_K),
        value: positionsValue([[0, DT]], [[2, COLLATERAL]]),
        ledger: 110,
      },
      { kind: "updated", contract: POOL, key: positionsKey(ESCROW_K), value: positionsValue([], []), ledger: 300 },
      {
        kind: "state",
        contract: POOL,
        key: resDataKey(USDC),
        value: resDataValue(1_000_000_000_000n, 500_000_000n, 20_000_000n, 40n),
        ledger: 110,
      },
      {
        kind: "updated",
        contract: POOL,
        key: resDataKey(USDC),
        value: resDataValue(1_000_000_000_100n, 500_000_000n, 20_000_000n - DT, 50n),
        ledger: 300,
      },
      { kind: "state", contract: COVER, key: outstandingKey(ESCROW_K), value: i128(COLLATERAL), ledger: 110 },
      { kind: "removed", contract: COVER, key: outstandingKey(ESCROW_K) },
    ],
  );
  addSpec("loanK_claim", 310, MATURITY + 10, [
    tokenTransfer(GATED, COLLATERAL, ESCROW_K, BUYER),
    tokenTransfer(USDC, UNUSED, ESCROW_K, BUYER, USDC_ASSET),
  ]);
  options.configureSpecs?.(specs);

  const receipts = new Map<string, ArchivedReceipt>();
  for (const spec of Object.values(specs)) {
    receipts.set(spec.hash, {
      hash: spec.hash,
      source: "test",
      fetchedAt: "2026-12-23T00:00:00Z",
      status: "SUCCESS",
      ledger: spec.ledger,
      createdAt: spec.at,
      envelopeXdr: spec.envelope,
      resultXdr: successResultXdr(spec.events, spec.returnValue),
      resultMetaXdr: metaXdr(spec.events, spec.changes, spec.returnValue),
    });
  }

  const txLabels = labels.map((label) => ({ label, hash: hashes[label] }));
  const record: KeeperLoansRecord = {
    schemaVersion: 1,
    kind: "keeper-loan",
    run: "keeper-test",
    network: "local",
    status: "completed",
    sourceRevision: "a".repeat(40),
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T01:00:00Z",
    networkPassphrase: PASS,
    stateFile: "deployments/local-demo.json",
    chainNetwork: "perihelion-keeper-loan",
    rpcUrl: "http://localhost:8020/soroban/rpc",
    horizonUrl: "http://localhost:8020",
    contracts: {
      pool: POOL,
      oracle: ORACLE,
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
      buyer: { key: "tdemo-k-buyer", address: BUYER },
      borrower: { key: "tdemo-k-borrower", address: BORROWER },
      keeper: { key: "perihelion-fresh-keeper", address: KEEPER },
    },
    escrows: { loanK: ESCROW_K },
    txs: txLabels,
    loanK: {
      escrow: ESCROW_K,
      reserve: String(RESERVE),
      borrow: String(BORROW),
      collateral: String(COLLATERAL),
      maturity: MATURITY,
      openTx: hashes.loanK_open,
      authorizeEscrowTx: hashes.loanK_authorize_escrow,
      openBorrowTx: hashes.loanK_open_borrow,
      keeper: { key: "perihelion-fresh-keeper", address: KEEPER },
      keeperMaxTopup: "0",
      settleCaller: { role: "keeper", key: "perihelion-fresh-keeper", address: KEEPER },
      settleSource: KEEPER,
      settleTx: hashes.loanK_settle,
      settleLedger: 300,
      settleAt: timeStr(MATURITY + 4),
      secondsAfterDue: 4,
      settledByOther: null,
      debtRepaid: String(REPAID),
      unusedCash: String(UNUSED),
      claimTx: hashes.loanK_claim,
      claimedUsdc: String(UNUSED),
      claimedGated: String(COLLATERAL),
    },
  };
  const keeperLog = [
    `2027-01-15T08:00:03.000Z INFO decision action=settle escrow=${ESCROW_K} simulation=ok sending=true reason="matured"`,
    `2027-01-15T08:00:05.000Z INFO result action=settle escrow=${ESCROW_K} tx=${hashes.loanK_settle} ledger=300 status=SUCCESS`,
    "2027-01-15T08:00:09.000Z INFO watch stopped",
    "",
  ].join("\n");
  record.keeper = {
    log: "keeper/keeper.log",
    logSha256: hash(Buffer.from(keeperLog)).toString("hex"),
  };
  options.configureRecord?.(record);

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
        ? {
            status: "found" as const,
            ledger: receipt.ledger,
            createdAt: receipt.createdAt,
            envelopeXdr: receipt.envelopeXdr,
            resultXdr: receipt.resultXdr,
          }
        : { status: "not_found" as const };
    },
    readChainMeta: async (txHash: string) => {
      const meta = receipts.get(txHash)?.resultMetaXdr;
      return meta === undefined
        ? { status: "not_found" as const, oldestLedger: 1 }
        : { status: "found" as const, resultMetaXdr: meta };
    },
    readAccountTransactions: async () => [
      { hash: "f".repeat(64), source: HOLDER, ledger: 80 },
      { hash: hashes.loanK_settle, source: KEEPER, ledger: 300 },
    ],
    readKeeperLog: () => keeperLog,
    publishedMarket: {
      contracts: {
        pool: POOL,
        oracle: ORACLE,
        gated: GATED,
        usdc: USDC,
        note: NOTE,
        cover: COVER,
        governor: GOVERNOR,
        backstop: BACKSTOP,
        issuerController: CONTROLLER,
      },
    },
  };
  return { record, receipts, envelopes, deps, specs };
}

async function verify(fixture: Fixture, offline = false) {
  return verifyRunRecord(fixture.record, fixture.deps, {
    network: "local",
    expectedRevision: fixture.record.sourceRevision,
    offline,
  });
}

function checkOf(report: Awaited<ReturnType<typeof verify>>, id: string) {
  return report.checks.find((check) => check.id === id);
}

const KEEPER_CHECK_IDS = [
  "kind",
  "status",
  "source_revision",
  "network",
  "contract_identities",
  "contract_wasm_live",
  "transaction_receipts",
  "roles_distinct",
  "escrow_authorization",
  "open_terms",
  "covered_open",
  "order_due_time",
  "keeper_settle_source",
  "debt_cleared",
  "pool_effect",
  "backstop_effect",
  "note_burned",
  "reserve_covers_debt",
  "buyer_claim",
  "keeper_did_nothing_else",
  "receipt_contents",
  "receipts_match_chain",
  "published_market",
  "keeper_history",
  "keeper_log",
];

describe("verify keeper-loan", () => {
  let tempDir: string | null = null;
  afterEach(() => {
    vi.restoreAllMocks();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("passes every keeper-loan check from archived receipts", async () => {
    const fixture = buildFixture();
    const report = await verify(fixture);
    expect(report.checks.filter((check) => !check.ok)).toEqual([]);
    for (const id of KEEPER_CHECK_IDS) {
      expect(report.checks.some((check) => check.id === id), id).toBe(true);
    }
    expect(report.ok).toBe(true);
    expect(report.result).toBe("PASS");
    const offline = await verify(fixture, true);
    expect(offline.ok).toBe(false);
    expect(offline.result).toBe("OFFLINE PASS");
    for (const id of ["contract_wasm_live", "receipts_match_chain", "keeper_history"]) {
      expect(checkOf(offline, id), id).toMatchObject({ notCheckedOffline: true });
    }
    expect(checkOf(offline, "receipts_match_chain")?.detail).toContain(
      "receipts not checked against the chain",
    );
    expect(checkOf(report, "order_due_time")?.detail).toContain("4 seconds after the due time");
  });

  it("fails when the keeper closed more than 120 seconds late, or the recorded delay is wrong", async () => {
    const closedAfter = (seconds: number, recorded = seconds) =>
      buildFixture({
        configureSpecs: (specs) => {
          specs.loanK_settle.at = timeStr(MATURITY + seconds);
          specs.loanK_claim.at = timeStr(MATURITY + seconds + 10);
        },
        configureRecord: (record) => {
          record.loanK!.settleAt = timeStr(MATURITY + seconds);
          record.loanK!.secondsAfterDue = recorded;
        },
      });
    expect(checkOf(await verify(closedAfter(120)), "order_due_time")?.ok).toBe(true);
    const late = checkOf(await verify(closedAfter(121)), "order_due_time");
    expect(late?.ok).toBe(false);
    expect(late?.detail).toContain("121 seconds after the due time, limit 120");
    expect(checkOf(await verify(closedAfter(50, 2)), "order_due_time")?.ok).toBe(false);
  });

  it("fails without the keeper's own log line for the closing transaction", async () => {
    const withLog = (log: string | null, change?: (record: KeeperLoansRecord) => void) => {
      const fixture = buildFixture({ configureRecord: change });
      fixture.deps.readKeeperLog = () => log;
      if (log !== null && !change) {
        fixture.record.keeper = { logSha256: hash(Buffer.from(log)).toString("hex") };
      }
      return fixture;
    };
    expect(checkOf(await verify(withLog(null)), "keeper_log")?.ok).toBe(false);
    expect(checkOf(await verify(withLog("INFO watch stopped\n")), "keeper_log")?.ok).toBe(false);
    const settle = buildFixture().record.loanK!.settleTx!;
    const line = (escrow: string, tx: string) =>
      `INFO result action=settle escrow=${escrow} tx=${tx} ledger=300 status=SUCCESS\n`;
    expect(checkOf(await verify(withLog(line(ESCROW_K, settle))), "keeper_log")?.ok).toBe(true);
    expect(
      checkOf(await verify(withLog(line(ESCROW_K, settle) + line(COVER, "e".repeat(64)))), "keeper_log")?.ok,
    ).toBe(false);
    const edited = withLog(line(ESCROW_K, settle), () => undefined);
    expect(checkOf(await verify(edited), "keeper_log")?.detail).toContain("logSha256");
    const status = buildFixture({
      configureRecord: (record) => {
        record.status = "completed-without-keeper-log";
      },
    });
    expect(checkOf(await verify(status), "status")?.ok).toBe(false);
  });

  it("fails when any address differs from the published market", async () => {
    const other = StrKey.encodeContract(Buffer.alloc(32, 99));
    for (const name of ["oracle", "backstop", "governor"]) {
      const fixture = buildFixture({
        configureRecord: (record) => {
          record.contracts[name] = other;
        },
      });
      const check = checkOf(await verify(fixture, true), "published_market");
      expect(check?.ok, name).toBe(false);
      expect(check?.detail).toContain(name);
    }
    const missing = buildFixture();
    missing.deps.publishedMarket = null;
    expect(checkOf(await verify(missing), "published_market")?.ok).toBe(false);
    const local = buildFixture();
    local.deps.publishedMarket = undefined;
    expect(checkOf(await verify(local), "published_market")).toMatchObject({ ok: true });
  });

  it("fails offline when a repaid amount is raised in both the receipt and the record", async () => {
    const extra = 5n;
    const fixture = buildFixture({
      configureRecord: (record) => {
        record.loanK!.debtRepaid = String(REPAID + extra);
        record.loanK!.unusedCash = String(UNUSED - extra);
      },
    });
    const receipt = fixture.receipts.get(fixture.record.loanK!.settleTx!)!;
    receipt.resultMetaXdr = metaXdr(
      [
        repayEvent(USDC, ESCROW_K, REPAID + extra, DT),
        tokenTransfer(USDC, REPAID + extra, ESCROW_K, POOL, USDC_ASSET),
      ],
      fixture.specs.loanK_settle.changes,
    );
    const report = await verify(fixture, true);
    expect(checkOf(report, "debt_cleared")?.ok).toBe(true);
    expect(checkOf(report, "receipt_contents")?.ok).toBe(false);
    expect(report.result).toBe("OFFLINE FAIL");
  });

  it("fails when the keeper's signature is removed or another key signed", async () => {
    for (const signer of [undefined, Keypair.random()]) {
      const fixture = buildFixture({
        configureEnvelopes: (envelopes) => {
          envelopes.loanK_settle = invokeEnvelope(
            KEEPER, ESCROW_K, "settle", [addressVal(KEEPER), i128(0n)], "loanK_settle", signer,
          );
        },
      });
      const check = checkOf(await verify(fixture, true), "keeper_settle_source");
      expect(check?.ok).toBe(false);
      expect(check?.detail).toContain("signature");
    }
  });

  it("fails online when a saved receipt differs from the chain", async () => {
    const horizon = buildFixture();
    const lookup = horizon.deps.readHorizonTransaction!;
    horizon.deps.readHorizonTransaction = async (txHash) => {
      const found = await lookup(txHash);
      return found.status === "found" && txHash === horizon.record.loanK!.settleTx
        ? { ...found, resultXdr: successResultXdr([]) }
        : found;
    };
    expect(checkOf(await verify(horizon), "receipts_match_chain")?.ok).toBe(false);

    const storage = buildFixture();
    storage.deps.readChainMeta = async () => ({
      status: "found",
      resultMetaXdr: metaXdr(storage.specs.loanK_settle.events, []),
    });
    expect(checkOf(await verify(storage), "receipts_match_chain")?.ok).toBe(false);

    const outage = buildFixture();
    outage.deps.readChainMeta = async () => ({ status: "unreachable", error: "fetch failed" });
    expect(checkOf(await verify(outage), "receipts_match_chain")?.ok).toBe(false);
    outage.deps.readChainMeta = async () => ({ status: "not_found", oldestLedger: 1 });
    expect(checkOf(await verify(outage), "receipts_match_chain")?.ok).toBe(false);

    const expired = buildFixture();
    expired.deps.readChainMeta = async () => ({ status: "not_found", oldestLedger: 9_000 });
    const check = checkOf(await verify(expired), "receipts_match_chain");
    expect(check?.ok).toBe(true);
    expect(check?.detail).toContain("storage changes of 5");
  });

  it("accepts the same storage changes in another order, but not a missing or repeated one", async () => {
    const withChanges = async (edit: (changes: xdr.LedgerEntryChange[]) => xdr.LedgerEntryChange[]) => {
      const fixture = buildFixture();
      const settleTx = fixture.record.loanK!.settleTx!;
      const lookup = fixture.deps.readChainMeta!;
      fixture.deps.readChainMeta = async (txHash) => {
        const found = await lookup(txHash);
        if (found.status !== "found" || txHash !== settleTx) return found;
        const meta = xdr.TransactionMeta.fromXDR(found.resultMetaXdr, "base64");
        const operation = (meta.switch() === 4 ? meta.v4() : meta.v3()).operations()[0]!;
        const changes = operation.changes();
        expect(changes.length).toBeGreaterThan(1);
        operation.changes(edit([...changes]));
        return { status: "found", resultMetaXdr: meta.toXDR("base64") };
      };
      return checkOf(await verify(fixture), "receipts_match_chain")?.ok;
    };
    expect(await withChanges((changes) => changes.reverse())).toBe(true);
    expect(await withChanges((changes) => changes.slice(1))).toBe(false);
    expect(await withChanges((changes) => [changes[0]!, ...changes])).toBe(false);
    expect(await withChanges((changes) => [changes[0]!, changes[0]!, ...changes.slice(2)])).toBe(false);
  });

  it("fails when the keeper's account sent anything else during the loan", async () => {
    const withHistory = (extra: { hash: string; source: string; ledger: number }) => {
      const fixture = buildFixture();
      const settle = { hash: fixture.record.loanK!.settleTx!, source: KEEPER, ledger: 300 };
      fixture.deps.readAccountTransactions = async () => [settle, extra];
      return fixture;
    };
    const other = { hash: "d".repeat(64), source: KEEPER, ledger: 200 };
    expect(checkOf(await verify(withHistory(other)), "keeper_history")?.ok).toBe(false);
    expect(checkOf(await verify(withHistory({ ...other, source: HOLDER })), "keeper_history")?.ok).toBe(true);
    const before = checkOf(await verify(withHistory({ ...other, ledger: 99 })), "keeper_history");
    expect(before?.ok).toBe(true);
    expect(before?.detail).toContain("1 before");
    expect(checkOf(await verify(withHistory({ ...other, ledger: 311 })), "keeper_history")?.ok).toBe(true);
    const missing = buildFixture();
    missing.deps.readAccountTransactions = async () => [];
    expect(checkOf(await verify(missing), "keeper_history")?.ok).toBe(false);
    missing.deps.readAccountTransactions = async () => {
      throw new Error("HTTP 503");
    };
    expect(checkOf(await verify(missing), "keeper_history")?.detail).toContain("HTTP 503");
  });

  it("accepts a second opening attempt after a cancelled one", async () => {
    const fixture = buildFixture({
      configureRecord: (record) => {
        for (const tx of record.txs ?? []) {
          if (/^loanK_(open|authorize_escrow|open_borrow)$/.test(tx.label)) tx.label += "_r2";
        }
      },
    });
    expect(checkOf(await verify(fixture), "status")?.ok).toBe(true);
  });

  it("reads every page of the account history and the receipt parts it compares", async () => {
    const full = Array.from({ length: 200 }, (_, i) => ({
      hash: String(i), source_account: HOLDER, ledger: 5, paging_token: String(i),
    }));
    const pages = [full, [{ hash: "x", source_account: KEEPER, ledger: 6, paging_token: "200" }]];
    const urls: string[] = [];
    const history = await fetchAccountTransactions("http://h/", KEEPER, (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ _embedded: { records: pages[urls.length - 1] } }));
    }) as typeof fetch);
    expect(history).toHaveLength(201);
    expect(urls[1]).toContain("cursor=199");

    const rpc = (result: unknown) =>
      (async () => new Response(JSON.stringify({ result }))) as unknown as typeof fetch;
    expect(await fetchChainMeta("http://r", "a", rpc({ status: "SUCCESS", resultMetaXdr: "m" }), 0)).toEqual({
      status: "found", resultMetaXdr: "m",
    });
    expect(await fetchChainMeta("http://r", "a", rpc({ status: "NOT_FOUND", oldestLedger: 7 }), 0)).toEqual({
      status: "not_found", oldestLedger: 7,
    });
    const down = (async () => { throw new Error("fetch failed"); }) as unknown as typeof fetch;
    expect(await fetchChainMeta("http://r", "a", down, 0)).toMatchObject({ status: "unreachable" });

    const found = await fetchHorizonTransaction("http://h", "a", (async () =>
      new Response(JSON.stringify({
        ledger: 5, created_at: "2026-12-23T00:00:00Z", successful: true, envelope_xdr: "e", result_xdr: "r",
      }))) as unknown as typeof fetch);
    expect(found).toMatchObject({ status: "found", envelopeXdr: "e", resultXdr: "r" });
  });

  it("fails an altered status and wrong transaction labels", async () => {
    const running = buildFixture({
      configureRecord: (record) => {
        record.status = "running";
      },
    });
    expect(checkOf(await verify(running), "status")?.ok).toBe(false);

    const external = buildFixture({
      configureRecord: (record) => {
        record.status = "external-settlement";
      },
    });
    expect(checkOf(await verify(external), "status")?.ok).toBe(false);

    const wrongLabel = buildFixture({
      configureRecord: (record) => {
        const tx = record.txs?.find((entry) => entry.hash === record.loanK?.settleTx);
        if (tx) tx.label = "loanK_claim";
      },
    });
    expect(checkOf(await verify(wrongLabel), "status")?.ok).toBe(false);
  });

  it("fails when the keeper shares another role", async () => {
    const fixture = buildFixture({
      configureRecord: (record) => {
        record.roles!.admin = KEEPER;
      },
    });
    const report = await verify(fixture);
    expect(checkOf(report, "roles_distinct")?.ok).toBe(false);
    expect(report.ok).toBe(false);
  });

  it("fails when the closing transaction source is not the keeper", async () => {
    const fixture = buildFixture({
      configureEnvelopes: (envelopes) => {
        envelopes.loanK_settle = invokeEnvelope(
          HOLDER,
          ESCROW_K,
          "settle",
          [addressVal(KEEPER), i128(0n)],
          "loanK_settle",
        );
      },
    });
    const report = await verify(fixture);
    expect(checkOf(report, "keeper_settle_source")?.ok).toBe(false);
    expect(checkOf(report, "keeper_did_nothing_else")?.ok).toBe(false);
  });

  it("fails when the settle caller argument is not the keeper", async () => {
    const fixture = buildFixture({
      configureEnvelopes: (envelopes) => {
        envelopes.loanK_settle = invokeEnvelope(
          KEEPER,
          ESCROW_K,
          "settle",
          [addressVal(HOLDER), i128(0n)],
          "loanK_settle",
        );
      },
    });
    expect(checkOf(await verify(fixture), "keeper_settle_source")?.ok).toBe(false);
  });

  it("fails when closing is before the due time", async () => {
    const fixture = buildFixture({
      configureSpecs: (specs) => {
        specs.loanK_settle.ledger = 299;
        specs.loanK_settle.at = timeStr(MATURITY - 1);
        specs.loanK_claim.ledger = 309;
        specs.loanK_claim.at = timeStr(MATURITY + 9);
      },
      configureRecord: (record) => {
        record.loanK!.settleLedger = 299;
        record.loanK!.settleAt = timeStr(MATURITY - 1);
      },
    });
    const report = await verify(fixture);
    expect(checkOf(report, "order_due_time")?.ok).toBe(false);
  });

  it("fails when the due time record differs from the opening", async () => {
    const fixture = buildFixture({
      configureRecord: (record) => {
        record.loanK!.maturity = MATURITY + 1;
      },
    });
    expect(checkOf(await verify(fixture), "open_terms")?.ok).toBe(false);
    expect(checkOf(await verify(fixture), "order_due_time")?.ok).toBe(false);
  });

  it("fails when the keeper appears in any other receipt", async () => {
    const source = buildFixture({
      configureEnvelopes: (envelopes) => {
        envelopes.buyer_funding = paymentEnvelope(KEEPER, ADMIN, "buyer_funding");
      },
    });
    expect(checkOf(await verify(source), "keeper_did_nothing_else")?.ok).toBe(false);

    const transfer = buildFixture({
      configureSpecs: (specs) => {
        specs.buyer_funding.events.push(tokenTransfer(USDC, 1n, HOLDER, KEEPER, USDC_ASSET));
      },
    });
    expect(checkOf(await verify(transfer), "keeper_did_nothing_else")?.ok).toBe(false);

    const arg = buildFixture({
      configureEnvelopes: (envelopes) => {
        envelopes.loanK_open = invokeEnvelope(
          BUYER,
          COVER,
          "open_loan",
          [addressVal(KEEPER), addressVal(BUYER), i128(RESERVE), u64(MATURITY)],
          "loanK_open",
        );
      },
    });
    expect(checkOf(await verify(arg), "keeper_did_nothing_else")?.ok).toBe(false);
  });

  it("fails when the opening terms or covered draw are altered", async () => {
    const terms = buildFixture({
      configureRecord: (record) => {
        record.loanK!.reserve = "1";
      },
    });
    expect(checkOf(await verify(terms), "open_terms")?.ok).toBe(false);

    const draw = buildFixture({
      configureRecord: (record) => {
        record.loanK!.collateral = "1";
      },
    });
    expect(checkOf(await verify(draw), "covered_open")?.ok).toBe(false);
  });

  it("fails when escrow authorization is missing or bypasses the controller", async () => {
    const fixture = buildFixture({
      configureRecord: (record) => {
        record.contracts.issuerController = GOVERNOR;
      },
    });
    expect(checkOf(await verify(fixture), "escrow_authorization")?.ok).toBe(false);
  });

  it("fails when lenders are not made whole", async () => {
    const debt = buildFixture({
      configureSpecs: (specs) => {
        specs.loanK_settle.events = specs.loanK_settle.events.map((event) => {
          if (event.body().v0().topics()[0].sym().toString() === "repay") {
            return repayEvent(USDC, ESCROW_K, REPAID, DT - 1n);
          }
          return event;
        });
      },
    });
    expect(checkOf(await verify(debt), "debt_cleared")?.ok).toBe(false);

    const pool = buildFixture({
      configureSpecs: (specs) => {
        specs.loanK_settle.changes = specs.loanK_settle.changes.map((change, index) =>
          index === 3
            ? contractChange({
                kind: "updated",
                contract: POOL,
                key: resDataKey(USDC),
                value: resDataValue(1_000_000_000_100n, 500_000_001n, 20_000_000n - DT, 50n),
                ledger: 300,
              })
            : change,
        );
      },
    });
    expect(checkOf(await verify(pool), "pool_effect")?.ok).toBe(false);

    const backstop = buildFixture({
      configureSpecs: (specs) => {
        specs.loanK_settle.changes.push(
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
    expect(checkOf(await verify(backstop), "backstop_effect")?.ok).toBe(false);

    const note = buildFixture({
      configureSpecs: (specs) => {
        specs.loanK_settle.changes = specs.loanK_settle.changes.filter(
          (change) => change.switch().name !== "ledgerEntryRemoved",
        );
      },
    });
    expect(checkOf(await verify(note), "note_burned")?.ok).toBe(false);
  });

  it("fails when the reserve does not cover the recorded repayment or the record differs", async () => {
    const fixture = buildFixture({
      configureRecord: (record) => {
        record.loanK!.unusedCash = "1";
      },
    });
    const report = await verify(fixture);
    expect(checkOf(report, "reserve_covers_debt")?.ok).toBe(false);
    expect(checkOf(report, "buyer_claim")?.ok).toBe(false);
  });

  it("fails when the buyer claim omits shares or change", async () => {
    const shares = buildFixture({
      configureSpecs: (specs) => {
        specs.loanK_claim.events = [
          tokenTransfer(GATED, COLLATERAL - 1n, ESCROW_K, BUYER),
          tokenTransfer(USDC, UNUSED, ESCROW_K, BUYER, USDC_ASSET),
        ];
      },
    });
    expect(checkOf(await verify(shares), "buyer_claim")?.ok).toBe(false);

    const change = buildFixture({
      configureSpecs: (specs) => {
        specs.loanK_claim.events = [
          tokenTransfer(GATED, COLLATERAL, ESCROW_K, BUYER),
          tokenTransfer(USDC, UNUSED - 1n, ESCROW_K, BUYER, USDC_ASSET),
        ];
      },
    });
    expect(checkOf(await verify(change), "buyer_claim")?.ok).toBe(false);

    const held = buildFixture({
      configureSpecs: (specs) => {
        specs.loanK_claim.events.push(
          contractEvent(ESCROW_K, [symbolKey("gated_held"), addressVal(BUYER)], i128(COLLATERAL)),
        );
      },
    });
    expect(checkOf(await verify(held), "buyer_claim")?.ok).toBe(false);
  });

  it("fails when the record is an external settlement rather than the keeper", async () => {
    const fixture = buildFixture({
      configureRecord: (record) => {
        record.status = "external-settlement";
        record.loanK!.settleCaller = { role: "other", address: HOLDER };
        record.loanK!.settleSource = HOLDER;
        record.loanK!.settledByOther = {
          tx: record.loanK!.settleTx,
          caller: HOLDER,
          source: HOLDER,
          ledger: 300,
          at: timeStr(MATURITY),
        };
      },
    });
    const report = await verify(fixture);
    expect(report.ok).toBe(false);
    expect(checkOf(report, "keeper_settle_source")?.ok).toBe(false);
  });

  it("selects the newest keeper-loan record and verifies it offline through its CLI", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "keeper-verify-cli-"));
    const runsDir = path.join(tempDir, "runs");
    const fixture = buildFixture();
    const runDir = path.join(runsDir, "local-keeper-test");
    mkdirSync(path.join(runDir, "receipts"), { recursive: true });
    mkdirSync(path.join(runDir, "keeper"));
    writeFileSync(path.join(runDir, "keeper", "keeper.log"), fixture.deps.readKeeperLog!() ?? "");
    writeFileSync(
      path.join(runDir, "run.json"),
      JSON.stringify(fixture.record, null, 2),
      "utf8",
    );
    for (const [hash, receipt] of fixture.receipts) {
      writeFileSync(
        path.join(runDir, "receipts", `${hash}.json`),
        JSON.stringify(receipt, null, 2),
        "utf8",
      );
    }
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const result = await runKeeperVerifyCli(
      ["--network", "local", "--runs-dir", runsDir, "--offline", "--expected-revision", fixture.record.sourceRevision],
      runsDir,
    );
    expect(result.exitCode).toBe(0);
    expect(result.report?.result).toBe("OFFLINE PASS");
    expect(logs.join("\n")).toContain("keeper_settle_source");

    const wrongKind = await runKeeperVerifyCli(
      ["--network", "testnet", "--runs-dir", runsDir, "--offline"],
      runsDir,
    );
    expect(wrongKind.exitCode).toBe(1);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    const demo = buildFixture({
      configureRecord: (record) => {
        record.kind = "demo";
        record.run = "demo-test";
        record.updatedAt = "2026-12-23T02:00:00Z";
      },
    });
    const demoDir = path.join(runsDir, "local-demo-test");
    mkdirSync(demoDir, { recursive: true });
    writeFileSync(path.join(demoDir, "run.json"), JSON.stringify(demo.record), "utf8");
    expect((await runKeeperVerifyCli(["--run", "demo-test", "--runs-dir", runsDir], runsDir)).exitCode).toBe(1);
    expect(errors.join("\n")).toContain("no keeper-loan run record");
    const report = await verifyRunRecord(demo.record, demo.deps, {
      network: "local",
      expectedRevision: demo.record.sourceRevision,
    });
    expect(report.checks.some((check) => check.id === "kind" && !check.ok)).toBe(false);
  });
});
