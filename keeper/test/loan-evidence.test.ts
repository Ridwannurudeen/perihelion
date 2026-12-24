import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  Address,
  Keypair,
  StrKey,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseLoanEvidence } from "../../web/src/lib/loan-evidence";
import paidFixture from "../../web/test-fixtures/loan-evidence-paid.json";
import { parseQuotePart, runExportCli, type ExportCliContext } from "../src/export-evidence";
import type {
  ArchivedReceipt,
  RunRecord,
  VerificationReport,
} from "../src/verify-demo";
import type { IssuerLoansRecord } from "../src/verify-issuer-loans";

const REV = "a".repeat(40);
const PASS = "Standalone Network ; February 2017";
const contract = (byte: number) => StrKey.encodeContract(Buffer.alloc(32, byte));
const POOL = contract(1);
const COVER = contract(2);
const GATED = contract(3);
const USDC = contract(4);
const NOTE = contract(5);
const GOVERNOR = contract(6);
const ORACLE = contract(7);
const BACKSTOP = contract(8);
const CONTROLLER = contract(9);
const ESCROW_A = contract(11);
const ESCROW_B = contract(12);
const ESCROW_C = contract(13);
const ESCROW_D = contract(14);
const ESCROW_I = contract(15);
const WASM = {
  note: "1".repeat(64),
  governor: "2".repeat(64),
  cover: "3".repeat(64),
  coveredEscrow: "4".repeat(64),
  issuerController: "5".repeat(64),
};

const demoBuyer = Keypair.random().publicKey();
const demoBorrower = Keypair.random().publicKey();
const demoBidder = Keypair.random().publicKey();
const demoStranger = Keypair.random().publicKey();
const holder = Keypair.random().publicKey();
const issuer = Keypair.random().publicKey();
const issuerBuyerC = Keypair.random().publicKey();
const issuerBuyerD = Keypair.random().publicKey();
const issuerBorrower = Keypair.random().publicKey();
const issuerStranger = Keypair.random().publicKey();
const admin = Keypair.random().publicKey();

interface EventSpec {
  contract: string;
  kind: "transfer" | "clawback";
  amount: bigint;
  from: string;
  to?: string;
}

function tokenEvent(spec: EventSpec): xdr.ContractEvent {
  const topics =
    spec.kind === "transfer"
      ? ["transfer", spec.from, spec.to ?? ""]
      : ["clawback", spec.from];
  return new xdr.ContractEvent({
    ext: new xdr.ExtensionPoint(0),
    contractId: StrKey.decodeContract(spec.contract),
    type: xdr.ContractEventType.contract(),
    body: new xdr.ContractEventBody(
      0,
      new xdr.ContractEventV0({
        topics: topics.map((topic, index) =>
          index === 0
            ? xdr.ScVal.scvSymbol(topic)
            : new Address(topic).toScVal(),
        ),
        data: nativeToScVal(spec.amount, { type: "i128" }),
      }),
    ),
  });
}

/** Blend's own events in one receipt, and the USDC debt rate the pool stored. */
interface PoolActivity {
  dRate: bigint;
  borrow?: { user: string; amount: bigint; dTokens: bigint };
  repay?: { user: string; amount: bigint; dTokens: bigint };
  badDebt?: { user: string; dTokens: bigint };
}

const RATE_ONE = 1_000_000_000_000n;
const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });

function poolEvent(name: string, addresses: string[], data: xdr.ScVal): xdr.ContractEvent {
  return new xdr.ContractEvent({
    ext: new xdr.ExtensionPoint(0),
    contractId: StrKey.decodeContract(POOL),
    type: xdr.ContractEventType.contract(),
    body: new xdr.ContractEventBody(
      0,
      new xdr.ContractEventV0({
        topics: [
          xdr.ScVal.scvSymbol(name),
          ...addresses.map((address) => new Address(address).toScVal()),
        ],
        data,
      }),
    ),
  });
}

function poolEvents(pool: PoolActivity): xdr.ContractEvent[] {
  const events: xdr.ContractEvent[] = [];
  const pair = (entry: { amount: bigint; dTokens: bigint }) =>
    xdr.ScVal.scvVec([i128(entry.amount), i128(entry.dTokens)]);
  if (pool.borrow) events.push(poolEvent("borrow", [USDC, pool.borrow.user], pair(pool.borrow)));
  if (pool.badDebt) {
    events.push(poolEvent("bad_debt", [pool.badDebt.user, USDC], i128(pool.badDebt.dTokens)));
  }
  if (pool.repay) events.push(poolEvent("repay", [USDC, pool.repay.user], pair(pool.repay)));
  return events;
}

function poolRateChange(dRate: bigint): xdr.LedgerEntryChange {
  return xdr.LedgerEntryChange.ledgerEntryUpdated(
    new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 1,
      data: xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: new xdr.ExtensionPoint(0),
          contract: new Address(POOL).toScAddress(),
          key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("ResData"), new Address(USDC).toScVal()]),
          durability: xdr.ContractDataDurability.persistent(),
          val: xdr.ScVal.scvMap([
            new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("d_rate"), val: i128(dRate) }),
          ]),
        }),
      ),
      ext: new xdr.LedgerEntryExt(0),
    }),
  );
}

function metaXdr(events: EventSpec[], pool?: PoolActivity): string {
  return new xdr.TransactionMeta(
    4,
    new xdr.TransactionMetaV4({
      ext: new xdr.ExtensionPoint(0),
      txChangesBefore: [],
      operations: [],
      txChangesAfter: pool ? [poolRateChange(pool.dRate)] : [],
      sorobanMeta: null,
      events: [...events.map(tokenEvent), ...(pool ? poolEvents(pool) : [])].map(
        (event) =>
          new xdr.TransactionEvent({
            stage: xdr.TransactionEventStage.transactionEventStageAfterTx(),
            event,
          }),
      ),
      diagnosticEvents: [],
    }),
  ).toXDR("base64");
}

function txHash(label: string): string {
  let hex = "";
  for (let i = 0; i < 64; i += 1) {
    const code = label.charCodeAt(i % label.length) + i;
    hex += (code % 16).toString(16);
  }
  return hex;
}

const HASHES = {
  aOpen: txHash("aOpen"),
  aAuth: txHash("aAuth"),
  aBorrow: txHash("aBorrow"),
  aRepay: txHash("aRepay"),
  bOpen: txHash("bOpen"),
  bAuth: txHash("bAuth"),
  bBorrow: txHash("bBorrow"),
  bFill: txHash("bFill"),
  bSettle: txHash("bSettle"),
  bClaim: txHash("bClaim"),
  cOpen: txHash("cOpen"),
  cAuth: txHash("cAuth"),
  cBorrow: txHash("cBorrow"),
  cFreeze: txHash("cFreeze"),
  cSettle: txHash("cSettle"),
  cClaimCash: txHash("cClaimCash"),
  cReauth: txHash("cReauth"),
  cClaimShares: txHash("cClaimShares"),
  dOpen: txHash("dOpen"),
  dAuth: txHash("dAuth"),
  dBorrow: txHash("dBorrow"),
  dClawback: txHash("dClawback"),
  dFund: txHash("dFund"),
  dSettle: txHash("dSettle"),
};

const RECEIPTS = new Map<string, ArchivedReceipt>();

function addReceipt(
  hash: string,
  ledger: number,
  createdAt: string,
  events: EventSpec[],
  pool?: PoolActivity,
): void {
  RECEIPTS.set(hash, {
    hash,
    status: "SUCCESS",
    ledger,
    createdAt,
    resultMetaXdr: metaXdr(events, pool),
  });
}

const USDC_ONE = 10_000_000n;
const B_PAID = 163_166_000n;
const B_MOVED = 6_834_000n;
const B_RETURNED = 20n * USDC_ONE - B_PAID;
const B_SETTLE_POOL: PoolActivity = {
  dRate: RATE_ONE,
  repay: { user: ESCROW_B, amount: B_PAID, dTokens: B_PAID },
  badDebt: { user: ESCROW_B, dTokens: B_MOVED },
};

addReceipt(HASHES.aOpen, 10, "2026-12-22T15:00:01Z", [
  { contract: USDC, kind: "transfer", amount: 20n * USDC_ONE, from: demoBuyer, to: ESCROW_A },
]);
addReceipt(HASHES.aAuth, 11, "2026-12-22T15:00:02Z", []);
addReceipt(HASHES.aBorrow, 12, "2026-12-22T15:00:03Z", [
  { contract: GATED, kind: "transfer", amount: 20n * USDC_ONE, from: demoBorrower, to: ESCROW_A },
  { contract: USDC, kind: "transfer", amount: 17n * USDC_ONE, from: POOL, to: demoBorrower },
]);
addReceipt(HASHES.aRepay, 13, "2026-12-22T15:00:04Z", [
  { contract: USDC, kind: "transfer", amount: 17n * USDC_ONE, from: demoBorrower, to: ESCROW_A },
  { contract: USDC, kind: "transfer", amount: 17n * USDC_ONE, from: ESCROW_A, to: POOL },
  { contract: USDC, kind: "transfer", amount: 20n * USDC_ONE, from: ESCROW_A, to: demoBuyer },
  { contract: GATED, kind: "transfer", amount: 20n * USDC_ONE, from: ESCROW_A, to: demoBorrower },
]);

addReceipt(HASHES.bOpen, 20, "2026-12-22T15:01:01Z", [
  { contract: USDC, kind: "transfer", amount: 20n * USDC_ONE, from: demoBuyer, to: ESCROW_B },
]);
addReceipt(HASHES.bAuth, 21, "2026-12-22T15:01:02Z", []);
addReceipt(HASHES.bBorrow, 22, "2026-12-22T15:01:03Z", [
  { contract: GATED, kind: "transfer", amount: 20n * USDC_ONE, from: demoBorrower, to: ESCROW_B },
  { contract: USDC, kind: "transfer", amount: 17n * USDC_ONE, from: POOL, to: demoBorrower },
], {
  dRate: RATE_ONE,
  borrow: { user: ESCROW_B, amount: 17n * USDC_ONE, dTokens: 17n * USDC_ONE },
});
addReceipt(HASHES.bFill, 23, "2026-12-22T15:01:04Z", []);
addReceipt(HASHES.bSettle, 24, "2026-12-22T15:01:05Z", [
  { contract: USDC, kind: "transfer", amount: B_PAID, from: ESCROW_B, to: POOL },
], B_SETTLE_POOL);
addReceipt(HASHES.bClaim, 25, "2026-12-22T15:01:06Z", [
  { contract: USDC, kind: "transfer", amount: B_RETURNED, from: ESCROW_B, to: demoBuyer },
  { contract: GATED, kind: "transfer", amount: 20n * USDC_ONE, from: ESCROW_B, to: demoBuyer },
]);

addReceipt(HASHES.cOpen, 30, "2026-12-22T15:02:01Z", [
  { contract: USDC, kind: "transfer", amount: 20n * USDC_ONE, from: issuerBuyerC, to: ESCROW_C },
]);
addReceipt(HASHES.cAuth, 31, "2026-12-22T15:02:02Z", []);
addReceipt(HASHES.cBorrow, 32, "2026-12-22T15:02:03Z", [
  { contract: GATED, kind: "transfer", amount: 20n * USDC_ONE, from: issuerBorrower, to: ESCROW_C },
  { contract: USDC, kind: "transfer", amount: 17n * USDC_ONE, from: POOL, to: issuerBorrower },
]);
addReceipt(HASHES.cFreeze, 33, "2026-12-22T15:02:04Z", []);
addReceipt(HASHES.cSettle, 34, "2026-12-22T15:02:05Z", [
  { contract: USDC, kind: "transfer", amount: 17n * USDC_ONE + 1n, from: ESCROW_C, to: POOL },
]);
addReceipt(HASHES.cClaimCash, 35, "2026-12-22T15:02:06Z", [
  { contract: USDC, kind: "transfer", amount: 3n * USDC_ONE - 1n, from: ESCROW_C, to: issuerBuyerC },
]);
addReceipt(HASHES.cReauth, 36, "2026-12-22T15:02:07Z", []);
addReceipt(HASHES.cClaimShares, 37, "2026-12-22T15:02:08Z", [
  { contract: GATED, kind: "transfer", amount: 20n * USDC_ONE, from: ESCROW_C, to: issuerBuyerC },
]);

addReceipt(HASHES.dOpen, 40, "2026-12-22T15:03:01Z", [
  { contract: USDC, kind: "transfer", amount: 17n * USDC_ONE, from: issuerBuyerD, to: ESCROW_D },
]);
addReceipt(HASHES.dAuth, 41, "2026-12-22T15:03:02Z", []);
addReceipt(HASHES.dBorrow, 42, "2026-12-22T15:03:03Z", [
  { contract: GATED, kind: "transfer", amount: 20n * USDC_ONE, from: issuerBorrower, to: ESCROW_D },
  { contract: USDC, kind: "transfer", amount: 17n * USDC_ONE, from: POOL, to: issuerBorrower },
]);
addReceipt(HASHES.dClawback, 43, "2026-12-22T15:03:04Z", [
  { contract: GATED, kind: "clawback", amount: 20n * USDC_ONE, from: ESCROW_D },
]);
addReceipt(HASHES.dFund, 44, "2026-12-22T15:03:05Z", [
  { contract: USDC, kind: "transfer", amount: 1n * USDC_ONE, from: holder, to: issuerStranger },
]);
addReceipt(HASHES.dSettle, 45, "2026-12-22T15:03:06Z", [
  { contract: USDC, kind: "transfer", amount: 1n * USDC_ONE, from: issuerStranger, to: ESCROW_D },
  { contract: USDC, kind: "transfer", amount: 17n * USDC_ONE + 1n, from: ESCROW_D, to: POOL },
  { contract: USDC, kind: "transfer", amount: 1n * USDC_ONE - 1n, from: ESCROW_D, to: issuerStranger },
]);

function allTxEntries(): Array<{ label: string; hash: string }> {
  return Object.entries(HASHES).map(([label, hash]) => ({ label, hash }));
}

function demoRecord(): RunRecord {
  return {
    schemaVersion: 1,
    run: "demo-local-test",
    network: "local",
    status: "completed",
    sourceRevision: REV,
    createdAt: "2026-12-22T15:00:00Z",
    updatedAt: "2026-12-22T15:10:00Z",
    networkPassphrase: PASS,
    contracts: {
      pool: POOL,
      cover: COVER,
      gated: GATED,
      usdc: USDC,
      note: NOTE,
      governor: GOVERNOR,
      oracle: ORACLE,
    },
    contractWasmHashes: {
      note: WASM.note,
      governor: WASM.governor,
      cover: WASM.cover,
      coveredEscrow: WASM.coveredEscrow,
    },
    accounts: {
      buyer: { address: demoBuyer },
      borrower: { address: demoBorrower },
      outsider: { address: demoBidder },
      stranger: { address: demoStranger },
    },
    roles: { holder },
    escrows: { loan1: ESCROW_A, loan2: ESCROW_B },
    txs: allTxEntries(),
    loanA: {
      escrow: ESCROW_A,
      reserve: String(20n * USDC_ONE),
      collateral: String(20n * USDC_ONE),
      borrow: String(17n * USDC_ONE),
      openTx: HASHES.aOpen,
      authorizeEscrowTx: HASHES.aAuth,
      openBorrowTx: HASHES.aBorrow,
      repayTx: HASHES.aRepay,
    },
    loanB: {
      escrow: ESCROW_B,
      reserve: String(20n * USDC_ONE),
      collateral: String(20n * USDC_ONE),
      borrow: String(17n * USDC_ONE),
      openTx: HASHES.bOpen,
      authorizeEscrowTx: HASHES.bAuth,
      openBorrowTx: HASHES.bBorrow,
      bidderFillTx: HASHES.bFill,
      settleTx: HASHES.bSettle,
      buyerClaimTx: HASHES.bClaim,
      backstopDebtBefore: "0",
      backstopDebtAfter: "6834000",
      backstopAbsorbed: "6834000",
    },
  };
}

function issuerRecord(): IssuerLoansRecord {
  return {
    schemaVersion: 1,
    kind: "issuer-loans",
    run: "issuer-local-test",
    network: "local",
    status: "completed",
    sourceRevision: REV,
    createdAt: "2026-12-22T15:02:00Z",
    updatedAt: "2026-12-22T15:20:00Z",
    networkPassphrase: PASS,
    contracts: {
      pool: POOL,
      cover: COVER,
      gated: GATED,
      usdc: USDC,
      note: NOTE,
      governor: GOVERNOR,
      oracle: ORACLE,
      backstop: BACKSTOP,
      issuerController: CONTROLLER,
    },
    contractWasmHashes: { ...WASM },
    roles: { issuer, holder, admin },
    accounts: {
      buyer: { address: issuerBuyerC },
      buyerD: { address: issuerBuyerD },
      borrower: { address: issuerBorrower },
      stranger: { address: issuerStranger },
    },
    escrows: { loanC: ESCROW_C, loanD: ESCROW_D, isolation: ESCROW_I },
    txs: allTxEntries(),
    loanC: {
      escrow: ESCROW_C,
      reserve: String(20n * USDC_ONE),
      borrow: String(17n * USDC_ONE),
      collateral: String(20n * USDC_ONE),
      maturity: 1_800_000_000,
      openTx: HASHES.cOpen,
      authorizeEscrowTx: HASHES.cAuth,
      openBorrowTx: HASHES.cBorrow,
      freezeTx: HASHES.cFreeze,
      settleTx: HASHES.cSettle,
      claimCashTx: HASHES.cClaimCash,
      reauthorizeTx: HASHES.cReauth,
      claimSharesTx: HASHES.cClaimShares,
    },
    loanD: {
      escrow: ESCROW_D,
      reserve: String(17n * USDC_ONE),
      borrow: String(17n * USDC_ONE),
      collateral: String(20n * USDC_ONE),
      maturity: 1_800_000_100,
      openTx: HASHES.dOpen,
      authorizeEscrowTx: HASHES.dAuth,
      openBorrowTx: HASHES.dBorrow,
      clawbackTx: HASHES.dClawback,
      strangerFundTx: HASHES.dFund,
      settleTx: HASHES.dSettle,
    },
    isolation: {
      escrow: ESCROW_I,
      reserve: String(20n * USDC_ONE),
      borrow: String(17n * USDC_ONE),
      collateral: String(20n * USDC_ONE),
      openTx: HASHES.cOpen,
      authorizeEscrowTx: HASHES.cAuth,
      openBorrowTx: HASHES.cBorrow,
    },
  };
}

function reportFor(
  record: RunRecord,
  overrides: Partial<VerificationReport> = {},
): VerificationReport {
  return {
    run: record.run,
    network: record.network,
    ok: true,
    result: "PASS",
    offline: false,
    expectedRevisionSource: null,
    checks: [{ id: "fixture", ok: true, source: "archived", detail: "ok" }],
    ...overrides,
  };
}

function writeRun(runsDir: string, dirName: string, record: RunRecord): void {
  mkdirSync(path.join(runsDir, dirName), { recursive: true });
  writeFileSync(
    path.join(runsDir, dirName, "run.json"),
    JSON.stringify(record),
    "utf8",
  );
}

function combinedContext(
  runsDir: string,
  out: string,
  verifyRun?: ExportCliContext["verifyRun"],
  receipts: Map<string, ArchivedReceipt> = RECEIPTS,
  extraDeps: Partial<import("../src/verify-demo").VerifyDeps> = {},
): ExportCliContext {
  return {
    defaultRunsDir: runsDir,
    defaultOut: out,
    verify: () => ({
      loadReceipt: async (hash: string) => receipts.get(hash) ?? null,
      ...extraDeps,
    }),
    verifyRun:
      verifyRun ??
      (async (record) => reportFor(record)),
  };
}

function receiptWith(
  hash: string,
  ledger: number,
  createdAt: string,
  events: EventSpec[],
  pool?: PoolActivity,
): ArchivedReceipt {
  return {
    hash,
    status: "SUCCESS",
    ledger,
    createdAt,
    resultMetaXdr: metaXdr(events, pool),
  };
}

function mapWith(...receipts: ArchivedReceipt[]): Map<string, ArchivedReceipt> {
  const map = new Map(RECEIPTS);
  for (const receipt of receipts) map.set(receipt.hash, receipt);
  return map;
}

describe("four-ending loan evidence export", () => {
  let tempDir: string | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  function setup(): { runsDir: string; out: string } {
    tempDir = mkdtempSync(path.join(tmpdir(), "loan-evidence-"));
    const runsDir = path.join(tempDir, "runs");
    const out = path.join(tempDir, "loan-evidence.json");
    writeRun(runsDir, "local-demo-test", demoRecord());
    writeRun(runsDir, "local-issuer-test", issuerRecord());
    return { runsDir, out };
  }

  const args = (runsDir: string, out: string, extra: string[] = []) => [
    "--demo",
    "local-demo-test",
    "--issuer",
    "local-issuer-test",
    "--runs-dir",
    runsDir,
    "--out",
    out,
    ...extra,
  ];

  it("writes one file for the four endings that the site parser accepts", async () => {
    const { runsDir, out } = setup();
    const result = await runExportCli(
      args(runsDir, out),
      combinedContext(runsDir, out),
    );
    expect(result.exitCode).toBe(0);
    expect(result.evidence).not.toBeNull();
    expect(existsSync(out)).toBe(true);
    const parsed = parseLoanEvidence(JSON.parse(readFileSync(out, "utf8")));
    expect(parsed.available).toBe(true);
    expect(parsed.error).toBeNull();
    expect(parsed.evidence?.network).toBe("local");
    expect(parsed.evidence?.sourceRevision).toBe(REV);
    expect(parsed.evidence?.loans.frozen.ending).toBe("frozen");
    expect(parsed.evidence?.loans.frozen.net.buyer?.amounts.USDC).toBe(
      "-17.0000001",
    );
    expect(parsed.evidence?.loans.frozen.net.lenders?.amounts.USDC).toBe(
      "0.0000001",
    );
    expect(parsed.evidence?.loans.clawback.net.issuer?.amounts.GATED).toBe("20");
    expect(parsed.evidence?.loans.clawback.net.stranger?.amounts.USDC).toBe(
      "-0.0000001",
    );
    expect(parsed.evidence?.loans.liquidated.net.lenders?.label).toBe(
      "Lending pool",
    );
    expect(
      parsed.evidence?.loans.liquidated.facts.find(
        (fact) => fact.id === "backstopAbsorbed",
      ),
    ).toMatchObject({ amount: "0.6834", unit: "USDC" });
    expect(
      parsed.evidence?.loans.repaid.facts.find(
        (fact) => fact.id === "backstopAbsorbed",
      ),
    ).toMatchObject({ amount: "0", unit: "USDC" });
    expect(parsed.evidence?.loans.liquidated.steps.map((step) => step.kind)).toEqual([
      "open",
      "authorize",
      "borrow",
      "liquidation",
      "settle",
      "claim",
    ]);
    expect(parsed.evidence?.quoteLoans).toBeNull();
    expect(parsed.evidence?.verifier.demo).toEqual({
      run: "demo-local-test",
      result: "PASS",
      offline: false,
      checks: { passed: 1, total: 1 },
    });
    expect(parsed.evidence?.verifier.issuer.run).toBe("issuer-local-test");
    expect(parsed.evidence?.wasmHashes.issuerController).toBe(WASM.issuerController);
    expect(parsed.evidence?.contracts.issuerController).toBe(CONTROLLER);
    expect(parsed.evidence?.generatedAt).toBe("2026-12-22T15:20:00Z");
  });

  it("prints the file to stdout with --dry-run and writes nothing", async () => {
    const { runsDir, out } = setup();
    const chunks: string[] = [];
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(((chunk: string | Uint8Array) => {
        chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }) as typeof process.stdout.write);
    const result = await runExportCli(
      args(runsDir, out, ["--dry-run"]),
      combinedContext(runsDir, out),
    );
    writeSpy.mockRestore();
    expect(result.exitCode).toBe(0);
    expect(existsSync(out)).toBe(false);
    const parsed = parseLoanEvidence(JSON.parse(chunks.join("")));
    expect(parsed.available).toBe(true);
  });

  it("writes nothing when either verifier fails or a check was not checked", async () => {
    for (const [label, override] of [
      [
        "failed check",
        (record: RunRecord): VerificationReport =>
          reportFor(record, {
            ok: false,
            result: "FAIL",
            checks: [{ id: "issuer_check", ok: false, source: "archived", detail: "bad" }],
          }),
      ],
      [
        "not checked offline",
        (record: RunRecord): VerificationReport =>
          reportFor(record, {
            checks: [
              {
                id: "isolation_live",
                ok: true,
                source: "unavailable",
                detail: "not checked offline",
                notCheckedOffline: true,
              },
            ],
          }),
      ],
      [
        "unavailable source",
        (record: RunRecord): VerificationReport =>
          reportFor(record, {
            checks: [{ id: "live_read", ok: true, source: "unavailable", detail: "missing" }],
          }),
      ],
      [
        "offline pass",
        (record: RunRecord): VerificationReport =>
          reportFor(record, { ok: false, result: "OFFLINE PASS", offline: true }),
      ],
    ] as const) {
      const { runsDir, out } = setup();
      const errors: string[] = [];
      vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => {
        errors.push(values.map(String).join(" "));
      });
      const result = await runExportCli(
        args(runsDir, out),
        combinedContext(runsDir, out, async (record) => {
          if (record.kind === "issuer-loans") return override(record);
          return reportFor(record);
        }),
      );
      expect(result.exitCode, label).toBe(1);
      expect(result.evidence, label).toBeNull();
      expect(existsSync(out), label).toBe(false);
      expect(errors.join("\n"), label).toContain("FAIL");
      expect(errors.join("\n"), label).toContain("no evidence written");
      rmSync(tempDir!, { recursive: true, force: true });
      tempDir = null;
    }
  });

  const QUOTE_DIR = "local-quote-test";

  /** A program in place of python3 and export_quote_loans.py. */
  function standIn(runsDir: string, code: string): readonly [string, ...string[]] {
    const file = path.join(path.dirname(runsDir), "stand-in.mjs");
    writeFileSync(file, code, "utf8");
    return [process.execPath, file];
  }

  function writeQuoteRun(runsDir: string, changes: Partial<RunRecord> = {}): void {
    const record = demoRecord();
    writeRun(runsDir, QUOTE_DIR, {
      ...record,
      kind: "quote-loans",
      run: "quote-local-test",
      updatedAt: "2026-12-24T10:36:19Z",
      contracts: { ...record.contracts, backstop: BACKSTOP, issuerController: CONTROLLER },
      ...changes,
    });
  }

  function quotePart() {
    const { verifier, quoteLoans } = structuredClone(paidFixture);
    return {
      verifier: { quote: { ...verifier.quote, run: "quote-local-test" } },
      quoteLoans,
    };
  }

  async function exportWithQuote(
    code: (runsDir: string) => string,
    changes?: Partial<RunRecord>,
  ) {
    const { runsDir, out } = setup();
    writeQuoteRun(runsDir, changes);
    writeFileSync(out, "the file from before", "utf8");
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => {
      errors.push(values.map(String).join(" "));
    });
    const result = await runExportCli(args(runsDir, out, ["--quote", QUOTE_DIR]), {
      ...combinedContext(runsDir, out),
      quoteExporter: standIn(runsDir, code(runsDir)),
    });
    return { result, runsDir, written: readFileSync(out, "utf8"), errors: errors.join("\n") };
  }

  const print = (text: string) => `process.stdout.write(${JSON.stringify(text)});`;

  it("puts a verified paid-buyer run into the file, unchanged, and the site accepts it", async () => {
    const { result, written, errors } = await exportWithQuote(
      (runsDir) => `
        const wanted = ${JSON.stringify([path.join(runsDir, QUOTE_DIR)])};
        if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(wanted)) process.exit(9);
        ${print(JSON.stringify(quotePart()))}`,
    );
    expect(errors).toBe("");
    expect(result.exitCode).toBe(0);
    const file = JSON.parse(written);
    expect(file.quoteLoans).toEqual(quotePart().quoteLoans);
    expect(file.verifier.quote).toEqual(quotePart().verifier.quote);
    expect(file.generatedAt).toBe("2026-12-24T10:36:19Z");
    const parsed = parseLoanEvidence(file);
    expect(parsed.error).toBeNull();
    expect(parsed.evidence?.quoteLoans?.loans.frozen.failedAttempts).toHaveLength(1);
  });

  it("writes nothing when the site would refuse the file", async () => {
    const bad = quotePart();
    bad.quoteLoans.loans.repaid.net.buyer.amounts.USDC = "500.0000000";
    const { result, written, errors } = await exportWithQuote(() => print(JSON.stringify(bad)));
    expect(result).toEqual({ exitCode: 1, evidence: null });
    expect(written).toBe("the file from before");
    expect(errors).toMatch(/the site refuses the file: quoteLoans\.repaid\.net does not fit its ending/);
  });

  it("does not replace a file that has paid loans unless --quote is given", async () => {
    const { runsDir, out } = setup();
    const before = JSON.stringify(paidFixture);
    writeFileSync(out, before, "utf8");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runExportCli(args(runsDir, out), combinedContext(runsDir, out));
    expect(result).toEqual({ exitCode: 1, evidence: null });
    expect(readFileSync(out, "utf8")).toBe(before);
    expect(error.mock.calls.join("\n")).toMatch(
      /has the paid loans of run 20261224093058-dbd540.*Add --quote.*move the file away/,
    );

    writeFileSync(out, "cut off", "utf8");
    const unreadable = await runExportCli(args(runsDir, out), combinedContext(runsDir, out));
    expect(unreadable.exitCode).toBe(1);
    expect(readFileSync(out, "utf8")).toBe("cut off");

    writeFileSync(out, JSON.stringify({ ...paidFixture, quoteLoans: null }), "utf8");
    const replaced = await runExportCli(args(runsDir, out), combinedContext(runsDir, out));
    expect(replaced.exitCode).toBe(0);
  });

  it("passes the run directory as one argument, not through a shell", async () => {
    const { runsDir, out } = setup();
    const odd = "local quote $(exit 3) & test";
    writeQuoteRun(runsDir);
    renameSync(path.join(runsDir, QUOTE_DIR), path.join(runsDir, odd));
    const result = await runExportCli(args(runsDir, out, ["--quote", odd]), {
      ...combinedContext(runsDir, out),
      quoteExporter: standIn(
        runsDir,
        `if (process.argv[2] !== ${JSON.stringify(path.join(runsDir, odd))}) process.exit(9);
        ${print(JSON.stringify(quotePart()))}`,
      ),
    });
    expect(result.exitCode).toBe(0);
  });

  it("writes nothing when the paid-buyer exporter refuses the run or its output is cut off", async () => {
    const good = JSON.stringify(quotePart());
    const cases: Array<[string, string, RegExp]> = [
      ["refused", 'console.error("REFUSED: fee"); process.exitCode = 1;', /exit code 1: REFUSED: fee/],
      ["not checked", 'console.error("NOT CHECKED"); process.exitCode = 75;', /exit code 75: NOT CHECKED/],
      ["good output, bad exit", `${print(good)} process.exitCode = 1;`, /exit code 1/],
      ["cut off", print(good.slice(0, -40)), /output is not usable/],
    ];
    for (const [label, code, message] of cases) {
      const { result, written, errors } = await exportWithQuote(() => code);
      expect(result, label).toEqual({ exitCode: 1, evidence: null });
      expect(written, label).toBe("the file from before");
      expect(errors, label).toMatch(message);
      rmSync(tempDir!, { recursive: true, force: true });
    }
  }, 30_000);

  it("refuses a paid-buyer part of another shape, run or result", () => {
    const run = "quote-local-test";
    const good = JSON.stringify(quotePart());
    expect(parseQuotePart(good, run)).toEqual(quotePart());
    const changed = (change: (part: ReturnType<typeof quotePart>) => void) => {
      const part = quotePart();
      change(part);
      return JSON.stringify(part);
    };
    const cases: Array<[string, string, RegExp]> = [
      ["no output", "", /JSON/],
      ["text after the JSON", `${good}\nPASS`, /JSON/],
      ["not an object", "[]", /two parts/],
      ["extra part", JSON.stringify({ ...quotePart(), loans: {} }), /two parts/],
      ["no terms", changed((part) => { delete (part.quoteLoans as { terms?: unknown }).terms; }), /two parts/],
      ["three loans", changed((part) => { delete (part.quoteLoans.loans as { frozen?: unknown }).frozen; }), /two parts/],
      [
        "basic export",
        changed((part) => { delete (part.quoteLoans.loans.repaid as { closed?: unknown }).closed; }),
        /the repaid loan does not have exactly the fields of the full export/,
      ],
      ["another run", changed((part) => { part.verifier.quote.run = "other"; }), /it is for run other/],
      ["offline", changed((part) => { part.verifier.quote.offline = true; }), /did not pass every check/],
      ["failed check", changed((part) => { part.verifier.quote.checks.passed -= 1; }), /did not pass every check/],
    ];
    for (const [label, text, message] of cases) {
      expect(() => parseQuotePart(text, run), label).toThrow(message);
    }
  });

  it("refuses a run that is no paid-buyer run of the same market and commit", async () => {
    const run = print(JSON.stringify(quotePart()));
    for (const [changes, message] of [
      [{ kind: "demo" }, /has kind "demo"; --quote expects kind quote-loans/],
      [{ network: "testnet" }, /quote run network testnet differs from demo run network local/],
      [
        { contracts: { ...issuerRecord().contracts, cover: contract(99) } },
        /disagree on contract cover/,
      ],
      [
        { sourceRevision: "f".repeat(40) },
        /demo revision a{40} differs from quote revision f{40}/,
      ],
    ] as Array<[Partial<RunRecord>, RegExp]>) {
      const { result, written, errors } = await exportWithQuote(() => run, changes);
      expect(result).toEqual({ exitCode: 1, evidence: null });
      expect(written).toBe("the file from before");
      expect(errors).toMatch(message);
      rmSync(tempDir!, { recursive: true, force: true });
    }
  });

  it("writes nothing when the paid-buyer exporter cannot be started", async () => {
    const { runsDir, out } = setup();
    writeQuoteRun(runsDir);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runExportCli(args(runsDir, out, ["--quote", QUOTE_DIR]), {
      ...combinedContext(runsDir, out),
      quoteExporter: [path.join(runsDir, "no-such-program")],
    });
    expect(result.exitCode).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect(error.mock.calls.join("\n")).toMatch(/cannot run .*no-such-program/);
  });

  it("refuses mismatched networks, revisions, contracts, wasm hashes or missing steps", async () => {
    const cases: Array<[string, (demo: RunRecord, issuer: IssuerLoansRecord) => void, RegExp]> = [
      [
        "network",
        (_demo, issuer) => {
          issuer.network = "testnet";
        },
        /network .* differs/,
      ],
      [
        "revision",
        (_demo, issuer) => {
          issuer.sourceRevision = "b".repeat(40);
        },
        /revision .* differs/,
      ],
      [
        "contract",
        (_demo, issuer) => {
          issuer.contracts.pool = contract(99);
        },
        /disagree on contract pool/,
      ],
      [
        "wasm",
        (_demo, issuer) => {
          issuer.contractWasmHashes = {
            ...issuer.contractWasmHashes,
            cover: "9".repeat(64),
          };
        },
        /disagree on wasm hash cover/,
      ],
      [
        "missing step",
        (demo) => {
          delete demo.loanA?.repayTx;
        },
        /missing required step repay/,
      ],
    ];
    for (const [label, mutate, pattern] of cases) {
      const { runsDir, out } = setup();
      const demo = demoRecord();
      const issuer = issuerRecord();
      mutate(demo, issuer);
      writeRun(runsDir, "local-demo-test", demo);
      writeRun(runsDir, "local-issuer-test", issuer);
      const errors: string[] = [];
      vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => {
        errors.push(values.map(String).join(" "));
      });
      const result = await runExportCli(
        args(runsDir, out),
        combinedContext(runsDir, out),
      );
      expect(result.exitCode, label).toBe(1);
      expect(result.evidence, label).toBeNull();
      expect(existsSync(out), label).toBe(false);
      expect(errors.join("\n"), label).toMatch(pattern);
      rmSync(tempDir!, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("refuses mismatched oracle and issuer controller contracts", async () => {
    const cases: Array<[string, (demo: RunRecord, issuer: IssuerLoansRecord) => void, RegExp]> = [
      [
        "oracle",
        (_demo, issuer) => {
          issuer.contracts.oracle = contract(98);
        },
        /disagree on contract oracle/,
      ],
      [
        "issuer controller",
        (demo, issuer) => {
          demo.contracts.issuerController = CONTROLLER;
          issuer.contracts.issuerController = contract(97);
        },
        /disagree on contract issuerController/,
      ],
    ];
    for (const [label, mutate, pattern] of cases) {
      const { runsDir, out } = setup();
      const demo = demoRecord();
      const issuer = issuerRecord();
      mutate(demo, issuer);
      writeRun(runsDir, "local-demo-test", demo);
      writeRun(runsDir, "local-issuer-test", issuer);
      const errors: string[] = [];
      vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => {
        errors.push(values.map(String).join(" "));
      });
      const result = await runExportCli(
        args(runsDir, out),
        combinedContext(runsDir, out),
      );
      expect(result.exitCode, label).toBe(1);
      expect(existsSync(out), label).toBe(false);
      expect(errors.join("\n"), label).toMatch(pattern);
      rmSync(tempDir!, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("requires both --demo and --issuer", async () => {
    const { runsDir, out } = setup();
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => {
      errors.push(values.map(String).join(" "));
    });
    const result = await runExportCli(
      ["--demo", "local-demo-test", "--runs-dir", runsDir, "--out", out],
      combinedContext(runsDir, out),
    );
    expect(result.exitCode).toBe(2);
    expect(existsSync(out)).toBe(false);
    expect(errors.join("\n")).toContain("--demo <run> and --issuer <run> are both required");
  });

  it("refuses a repaid, frozen or taken-back loan whose lenders end below zero", async () => {
    const cases: Array<[string, Map<string, ArchivedReceipt>, RegExp]> = [
      [
        "repaid",
        mapWith(
          receiptWith(HASHES.aRepay, 13, "2026-12-22T15:00:04Z", [
            { contract: USDC, kind: "transfer", amount: 16n * USDC_ONE, from: demoBorrower, to: ESCROW_A },
            { contract: USDC, kind: "transfer", amount: 16n * USDC_ONE, from: ESCROW_A, to: POOL },
            { contract: USDC, kind: "transfer", amount: 20n * USDC_ONE, from: ESCROW_A, to: demoBuyer },
            { contract: GATED, kind: "transfer", amount: 20n * USDC_ONE, from: ESCROW_A, to: demoBorrower },
          ]),
        ),
        /lenders net is negative in loan repaid/,
      ],
      [
        "frozen",
        mapWith(
          receiptWith(HASHES.cSettle, 34, "2026-12-22T15:02:05Z", [
            { contract: USDC, kind: "transfer", amount: 16_999_999_9n, from: ESCROW_C, to: POOL },
          ]),
          receiptWith(HASHES.cClaimCash, 35, "2026-12-22T15:02:06Z", [
            { contract: USDC, kind: "transfer", amount: 3_000_000_1n, from: ESCROW_C, to: issuerBuyerC },
          ]),
        ),
        /lenders net is negative in loan frozen/,
      ],
      [
        "clawback",
        mapWith(
          receiptWith(HASHES.dSettle, 45, "2026-12-22T15:03:06Z", [
            { contract: USDC, kind: "transfer", amount: 1n * USDC_ONE, from: issuerStranger, to: ESCROW_D },
            { contract: USDC, kind: "transfer", amount: 16_999_999_9n, from: ESCROW_D, to: POOL },
            { contract: USDC, kind: "transfer", amount: 1_000_000_1n, from: ESCROW_D, to: issuerStranger },
          ]),
        ),
        /lenders net is negative in loan clawback/,
      ],
    ];
    for (const [label, receipts, pattern] of cases) {
      const { runsDir, out } = setup();
      const errors: string[] = [];
      vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => {
        errors.push(values.map(String).join(" "));
      });
      const result = await runExportCli(
        args(runsDir, out),
        combinedContext(runsDir, out, undefined, receipts),
      );
      expect(result.exitCode, label).toBe(1);
      expect(existsSync(out), label).toBe(false);
      expect(errors.join("\n"), label).toMatch(pattern);
      rmSync(tempDir!, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("refuses an escrow or cover that does not balance", async () => {
    const cases: Array<[string, Map<string, ArchivedReceipt>, RegExp]> = [
      [
        "escrow",
        mapWith(
          receiptWith(HASHES.aRepay, 13, "2026-12-22T15:00:04Z", [
            { contract: USDC, kind: "transfer", amount: 18n * USDC_ONE, from: demoBorrower, to: ESCROW_A },
          ]),
        ),
        /escrow does not balance for USDC/,
      ],
      [
        "cover",
        mapWith(
          receiptWith(HASHES.bSettle, 24, "2026-12-22T15:01:05Z", [
            { contract: USDC, kind: "transfer", amount: B_PAID, from: ESCROW_B, to: POOL },
            { contract: USDC, kind: "transfer", amount: 1n * USDC_ONE, from: demoBuyer, to: COVER },
          ], B_SETTLE_POOL),
        ),
        /cover does not balance for USDC/,
      ],
    ];
    for (const [label, receipts, pattern] of cases) {
      const { runsDir, out } = setup();
      const errors: string[] = [];
      vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => {
        errors.push(values.map(String).join(" "));
      });
      const result = await runExportCli(
        args(runsDir, out),
        combinedContext(runsDir, out, undefined, receipts),
      );
      expect(result.exitCode, label).toBe(1);
      expect(existsSync(out), label).toBe(false);
      expect(errors.join("\n"), label).toMatch(pattern);
      rmSync(tempDir!, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("refuses a token movement from an unknown address", async () => {
    const { runsDir, out } = setup();
    const unknown = Keypair.random().publicKey();
    const receipts = mapWith(
      receiptWith(HASHES.aOpen, 10, "2026-12-22T15:00:01Z", [
        { contract: USDC, kind: "transfer", amount: 20n * USDC_ONE, from: demoBuyer, to: ESCROW_A },
        { contract: USDC, kind: "transfer", amount: 1n * USDC_ONE, from: unknown, to: demoBuyer },
      ]),
    );
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => {
      errors.push(values.map(String).join(" "));
    });
    const result = await runExportCli(
      args(runsDir, out),
      combinedContext(runsDir, out, undefined, receipts),
    );
    expect(result.exitCode).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect(errors.join("\n")).toContain(`unknown address ${unknown}`);
  });

  it("exports a pending redemption with the cover share balance and pending marker", async () => {
    const { runsDir, out } = setup();
    const requestHash = txHash("bRedeemRequest");
    const requestTime = "2026-12-22T15:01:07Z";
    const requestLedger = 26;
    const readyLedger = requestLedger + 17_280;
    const request = {
      holder: demoBidder,
      amount: String(198_000_000n),
      minPayout: String(198_000_000n),
      expectedPayout: String(198_000_000n),
      pooledNotesAtRequest: String(198_000_000n),
      pooledGatedAtRequest: String(198_000_000n),
      requestLedger,
      readyLedger,
      delayLedgers: 17_280,
      requestTx: requestHash,
      requestedAt: requestTime,
    };
    const demo = demoRecord();
    demo.txs = [...(demo.txs ?? []), { label: "bRedeemRequest", hash: requestHash }];
    demo.redeemRequest = request;
    demo.redeemCompletion = null;
    writeRun(runsDir, "local-demo-test", demo);
    const receipts = mapWith(
      receiptWith(HASHES.bSettle, 24, "2026-12-22T15:01:05Z", [
        { contract: USDC, kind: "transfer", amount: B_PAID, from: ESCROW_B, to: POOL },
        { contract: GATED, kind: "transfer", amount: 19_800_000_0n, from: ESCROW_B, to: COVER },
      ], B_SETTLE_POOL),
      receiptWith(HASHES.bClaim, 25, "2026-12-22T15:01:06Z", [
        { contract: USDC, kind: "transfer", amount: B_RETURNED, from: ESCROW_B, to: demoBuyer },
        { contract: GATED, kind: "transfer", amount: 200_000_0n, from: ESCROW_B, to: demoBuyer },
      ]),
      receiptWith(requestHash, requestLedger, requestTime, []),
    );
    const verifyRun: NonNullable<ExportCliContext["verifyRun"]> = async (record) => {
      if (record.kind === "issuer-loans") return reportFor(record);
      return reportFor(record, {
        ok: false,
        result: "FAIL",
        checks: [
          { id: "redemption_request", ok: true, source: "archived", detail: "ok" },
          {
            id: "redemption_completion",
            ok: false,
            source: "unavailable",
            detail: "run has no verified redemption completion",
          },
        ],
      });
    };
    const extraDeps = {
      readPendingRedeemRequest: async () => ({
        holder: demoBidder,
        amount: BigInt(request.amount),
        minPayout: BigInt(request.minPayout),
        readyLedger,
      }),
    };
    const printed: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => {
      printed.push(values.map(String).join(" "));
    });
    const before = Date.now();
    const result = await runExportCli(
      args(runsDir, out),
      combinedContext(runsDir, out, verifyRun, receipts, extraDeps),
    );
    expect(result.exitCode).toBe(0);
    expect(printed.join("\n")).toMatch(
      /demo run demo-local-test PENDING \(redemption_completion is waiting on chain, every other check passed\); issuer run issuer-local-test PASS/,
    );
    expect(printed.join("\n")).not.toContain("demo-local-test PASS");
    const parsed = parseLoanEvidence(JSON.parse(readFileSync(out, "utf8")));
    expect(parsed.available).toBe(true);
    expect(Date.parse(parsed.evidence!.exportedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(parsed.evidence!.exportedAt)).toBeLessThanOrEqual(Date.now());
    const liquidated = parsed.evidence!.loans.liquidated;
    expect(liquidated.redemption).toMatchObject({
      status: "pending",
      requestTx: requestHash,
      readyLedger,
    });
    expect(liquidated.redemption?.earliestCompletionTime).toBe(
      new Date(Date.parse(requestTime) + 17_280 * 1000).toISOString(),
    );
    expect(liquidated.net.cover).toMatchObject({
      label: "Redemption pool",
      amounts: { USDC: "0", GATED: "19.8" },
    });
    expect(parsed.evidence?.verifier.demo).toEqual({
      run: "demo-local-test",
      result: "PENDING",
      offline: false,
      checks: { passed: 1, total: 2 },
      pending: ["redemption_completion"],
    });

    const completionHash = txHash("bRedeemComplete");
    const completedDemo = demoRecord();
    completedDemo.txs = [
      ...(completedDemo.txs ?? []),
      { label: "bRedeemRequest", hash: requestHash },
      { label: "bRedeemComplete", hash: completionHash },
    ];
    completedDemo.updatedAt = "2026-12-22T19:57:00Z";
    completedDemo.redeemRequest = request;
    completedDemo.redeemCompletion = {
      holder: demoBidder,
      tx: completionHash,
      payout: String(198_000_000n),
      amountBurned: String(198_000_000n),
      minPayout: String(198_000_000n),
      readyLedger,
      completedLedger: readyLedger,
      completedAt: "2026-12-22T19:56:27Z",
      verified: true,
      pendingEntryRemoved: true,
    };
    writeRun(runsDir, "local-demo-test", completedDemo);
    const completedReceipts = new Map(receipts);
    completedReceipts.set(
      completionHash,
      receiptWith(completionHash, readyLedger, "2026-12-22T19:56:27Z", [
        {
          contract: GATED,
          kind: "transfer",
          amount: 198_000_000n,
          from: COVER,
          to: demoBidder,
        },
      ]),
    );
    const replaced = await runExportCli(
      args(runsDir, out),
      combinedContext(runsDir, out, undefined, completedReceipts),
    );
    expect(replaced.exitCode).toBe(0);
    const parsedReplaced = parseLoanEvidence(JSON.parse(readFileSync(out, "utf8")));
    expect(parsedReplaced.available).toBe(true);
    expect(parsedReplaced.evidence?.loans.liquidated.redemption).toBeUndefined();
    expect(parsedReplaced.evidence?.loans.liquidated.net.cover).toBeUndefined();
    expect(parsedReplaced.evidence?.loans.liquidated.net.bidder?.amounts.GATED).toBe(
      "19.8",
    );
    expect(parsedReplaced.evidence?.verifier.demo.pending).toBeUndefined();
  });

  it("blocks a pending redemption unless only redemption_completion is unfinished and the chain confirms it", async () => {
    const { runsDir, out } = setup();
    const requestTx = txHash("pendingRequest");
    const demo = demoRecord();
    demo.txs = [...(demo.txs ?? []), { label: "pendingRequest", hash: requestTx }];
    demo.redeemRequest = {
      holder: demoBidder,
      amount: String(198_000_000n),
      minPayout: String(198_000_000n),
      expectedPayout: String(198_000_000n),
      pooledNotesAtRequest: String(198_000_000n),
      pooledGatedAtRequest: String(198_000_000n),
      requestLedger: 26,
      readyLedger: 26 + 17_280,
      delayLedgers: 17_280,
      requestTx,
      requestedAt: "2026-12-22T15:01:07Z",
    };
    demo.redeemCompletion = null;
    writeRun(runsDir, "local-demo-test", demo);
    const onlyCompletionPending = (record: RunRecord): VerificationReport =>
      reportFor(record, {
        ok: false,
        result: "FAIL",
        checks: [
          { id: "redemption_request", ok: true, source: "archived", detail: "ok" },
          { id: "redemption_completion", ok: false, source: "unavailable", detail: "pending" },
        ],
      });
    const cases: Array<[string, (record: RunRecord) => VerificationReport, unknown]> = [
      [
        "another failed check",
        (record) =>
          reportFor(record, {
            ok: false,
            result: "FAIL",
            checks: [
              { id: "redemption_request", ok: false, source: "archived", detail: "bad" },
              { id: "redemption_completion", ok: false, source: "unavailable", detail: "pending" },
            ],
          }),
        { holder: demoBidder, amount: BigInt(198_000_000), minPayout: BigInt(198_000_000), readyLedger: 26 + 17_280 },
      ],
      [
        "not pending on chain",
        (record) =>
          reportFor(record, {
            ok: false,
            result: "FAIL",
            checks: [
              { id: "redemption_request", ok: true, source: "archived", detail: "ok" },
              { id: "redemption_completion", ok: false, source: "unavailable", detail: "pending" },
            ],
          }),
        null,
      ],
      [
        "chain request differs",
        (record) =>
          reportFor(record, {
            ok: false,
            result: "FAIL",
            checks: [
              { id: "redemption_request", ok: true, source: "archived", detail: "ok" },
              { id: "redemption_completion", ok: false, source: "unavailable", detail: "pending" },
            ],
          }),
        { holder: demoBidder, amount: BigInt(198_000_000), minPayout: BigInt(198_000_000), readyLedger: 99 },
      ],
      [
        "chain amount differs",
        onlyCompletionPending,
        { holder: demoBidder, amount: 197_999_999n, minPayout: 198_000_000n, readyLedger: 26 + 17_280 },
      ],
      [
        "chain minimum payout differs",
        onlyCompletionPending,
        { holder: demoBidder, amount: 198_000_000n, minPayout: 197_999_999n, readyLedger: 26 + 17_280 },
      ],
      [
        "chain holder differs",
        onlyCompletionPending,
        { holder: demoStranger, amount: 198_000_000n, minPayout: 198_000_000n, readyLedger: 26 + 17_280 },
      ],
    ];
    for (const [label, mutate, pending] of cases) {
      const errors: string[] = [];
      vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => {
        errors.push(values.map(String).join(" "));
      });
      const result = await runExportCli(
        args(runsDir, out),
        combinedContext(
          runsDir,
          out,
          async (record) => (record.kind === "issuer-loans" ? reportFor(record) : mutate(record)),
          RECEIPTS,
          { readPendingRedeemRequest: async () => pending as never },
        ),
      );
      expect(result.exitCode, label).toBe(1);
      expect(existsSync(out), label).toBe(false);
      expect(errors.join("\n"), label).toContain("no evidence written");
    }
  });

  it("reads the chain only when the one failing check is redemption_completion", async () => {
    const { runsDir, out } = setup();
    const requestTx = txHash("pendingRequest");
    const demo = demoRecord();
    demo.redeemRequest = {
      holder: demoBidder,
      amount: "198000000",
      minPayout: "198000000",
      expectedPayout: "198000000",
      pooledNotesAtRequest: "198000000",
      pooledGatedAtRequest: "198000000",
      requestLedger: 26,
      readyLedger: 26 + 17_280,
      delayLedgers: 17_280,
      requestTx,
      requestedAt: "2026-12-22T15:01:07Z",
    };
    demo.redeemCompletion = null;
    writeRun(runsDir, "local-demo-test", demo);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => {
      errors.push(values.map(String).join(" "));
    });
    const readPendingRedeemRequest = vi.fn(async () => ({
      holder: demoBidder,
      amount: 198_000_000n,
      minPayout: 198_000_000n,
      readyLedger: 26 + 17_280,
    }));
    const result = await runExportCli(
      args(runsDir, out),
      combinedContext(
        runsDir,
        out,
        async (record) =>
          record.kind === "issuer-loans"
            ? reportFor(record)
            : reportFor(record, {
                ok: false,
                result: "FAIL",
                checks: [
                  { id: "redemption_request", ok: false, source: "archived", detail: "bad" },
                  { id: "redemption_completion", ok: true, source: "archived", detail: "ok" },
                ],
              }),
        RECEIPTS,
        { readPendingRedeemRequest },
      ),
    );
    expect(result.exitCode).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect(readPendingRedeemRequest).not.toHaveBeenCalled();
    expect(errors.join("\n")).toContain("FAIL demo [archived] redemption_request");
  });

  it("refuses a backstop amount that contradicts the receipts", async () => {
    const settle = (pool: PoolActivity) =>
      mapWith(
        receiptWith(HASHES.bSettle, 24, "2026-12-22T15:01:05Z", [
          { contract: USDC, kind: "transfer", amount: B_PAID, from: ESCROW_B, to: POOL },
        ], pool),
      );
    const recorded = (value: string | undefined) => (demo: RunRecord) => {
      demo.loanB!.backstopAbsorbed = value;
    };
    const keep = () => undefined;
    const cases: Array<
      [string, (demo: RunRecord) => void, Map<string, ArchivedReceipt>, RegExp]
    > = [
      ["missing", recorded(undefined), RECEIPTS, /missing backstopAbsorbed/],
      ["zero", recorded("0"), RECEIPTS, /recorded backstop amount 0 .* receipts show 0\.6834/],
      ["999 USDC", recorded("9990000000"), RECEIPTS, /recorded backstop amount 999 .* receipts show 0\.6834/],
      ["two stroops low", recorded("6833998"), RECEIPTS, /recorded backstop amount/],
      ["two stroops high", recorded("6834002"), RECEIPTS, /recorded backstop amount/],
      [
        "no bad debt event",
        keep,
        settle({ ...B_SETTLE_POOL, badDebt: undefined }),
        /debt shares do not add up/,
      ],
      [
        "bad debt of another account",
        keep,
        settle({ ...B_SETTLE_POOL, badDebt: { user: ESCROW_A, dTokens: B_MOVED } }),
        /debt shares do not add up/,
      ],
      [
        "repaid more than the pool received",
        recorded("5834000"),
        settle({
          dRate: RATE_ONE,
          repay: { user: ESCROW_B, amount: B_PAID + 1_000_000n, dTokens: B_PAID + 1_000_000n },
          badDebt: { user: ESCROW_B, dTokens: B_MOVED - 1_000_000n },
        }),
        /pool's cash does not match/,
      ],
      [
        "a repay amount that does not fit the rate",
        keep,
        settle({ ...B_SETTLE_POOL, dRate: 2n * RATE_ONE }),
        /does not match its debt shares/,
      ],
    ];
    for (const [label, mutate, receipts, pattern] of cases) {
      const { runsDir, out } = setup();
      const demo = demoRecord();
      mutate(demo);
      writeRun(runsDir, "local-demo-test", demo);
      const errors: string[] = [];
      vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => {
        errors.push(values.map(String).join(" "));
      });
      const result = await runExportCli(
        args(runsDir, out),
        combinedContext(runsDir, out, undefined, receipts),
      );
      expect(result.exitCode, label).toBe(1);
      expect(existsSync(out), label).toBe(false);
      expect(errors.join("\n"), label).toMatch(pattern);
      rmSync(tempDir!, { recursive: true, force: true });
      tempDir = null;
    }
  }, 60_000);

  it("allows the recorded amount only the interest an older backstop debt could earn", async () => {
    const rate = 1_001_000_000_000n;
    const dTokens = 17n * USDC_ONE;
    const paidShares = 163_000_000n;
    const paid = (paidShares * rate + RATE_ONE - 1n) / RATE_ONE;
    const moved = ((dTokens - paidShares) * rate + RATE_ONE - 1n) / RATE_ONE;
    const receipts = mapWith(
      receiptWith(HASHES.bSettle, 24, "2026-12-22T15:01:05Z", [
        { contract: USDC, kind: "transfer", amount: paid, from: ESCROW_B, to: POOL },
      ], {
        dRate: rate,
        repay: { user: ESCROW_B, amount: paid, dTokens: paidShares },
        badDebt: { user: ESCROW_B, dTokens: dTokens - paidShares },
      }),
      receiptWith(HASHES.bClaim, 25, "2026-12-22T15:01:06Z", [
        { contract: USDC, kind: "transfer", amount: 20n * USDC_ONE - paid, from: ESCROW_B, to: demoBuyer },
        { contract: GATED, kind: "transfer", amount: 20n * USDC_ONE, from: ESCROW_B, to: demoBuyer },
      ]),
    );
    const older = 100n * USDC_ONE;
    for (const [extra, code] of [[0n, 0], [older / 1000n, 0], [older / 1000n + 10n, 1]] as const) {
      const { runsDir, out } = setup();
      const demo = demoRecord();
      demo.loanB!.backstopDebtBefore = String(older);
      demo.loanB!.backstopDebtAfter = String(older + moved + extra);
      demo.loanB!.backstopAbsorbed = String(moved + extra);
      writeRun(runsDir, "local-demo-test", demo);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const result = await runExportCli(
        args(runsDir, out),
        combinedContext(runsDir, out, undefined, receipts),
      );
      expect(result.exitCode, String(extra)).toBe(code);
      if (code === 0) {
        const parsed = parseLoanEvidence(JSON.parse(readFileSync(out, "utf8")));
        expect(parsed.error).toBeNull();
        expect(
          parsed.evidence?.loans.liquidated.facts.find((fact) => fact.id === "backstopAbsorbed")
            ?.amount,
        ).toBe("0.7007");
      }
      rmSync(tempDir!, { recursive: true, force: true });
      tempDir = null;
    }
  }, 60_000);

  it("converts receipt times read from RPC epoch seconds to ISO", async () => {
    const { runsDir, out } = setup();
    const seconds = String(Math.floor(Date.parse("2026-12-22T15:00:04Z") / 1000));
    const receipts = mapWith(receiptWith(HASHES.aRepay, 13, seconds, [
      { contract: USDC, kind: "transfer", amount: 17n * USDC_ONE, from: demoBorrower, to: ESCROW_A },
      { contract: USDC, kind: "transfer", amount: 17n * USDC_ONE, from: ESCROW_A, to: POOL },
      { contract: USDC, kind: "transfer", amount: 20n * USDC_ONE, from: ESCROW_A, to: demoBuyer },
      { contract: GATED, kind: "transfer", amount: 20n * USDC_ONE, from: ESCROW_A, to: demoBorrower },
    ]));
    const result = await runExportCli(
      args(runsDir, out),
      combinedContext(runsDir, out, undefined, receipts),
    );
    expect(result.exitCode).toBe(0);
    const parsed = parseLoanEvidence(JSON.parse(readFileSync(out, "utf8")));
    const repay = parsed.evidence!.loans.repaid.steps.find((step) => step.kind === "repay");
    expect(repay?.time).toBe("2026-12-22T15:00:04.000Z");
  });
});
