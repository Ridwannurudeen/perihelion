import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  Operation,
  StrKey,
  type Transaction,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkPublicRecords,
  exitCodeFor,
  formatLine,
  type ClaimLine,
  type PublicCheckOptions,
} from "../src/check-public";
import type { ArchivedReceipt, RunRecord, VerificationCheck } from "../src/verify-demo";
import { loadPlainRun } from "../src/verify-plain-take-back";

const contract = (seed: number) => StrKey.encodeContract(Buffer.alloc(32, seed));
const POOL = contract(1);
const COVER = contract(2);
const USDC = contract(3);
const NOTE = contract(4);
const ESCROW = contract(5);
const CONTRACTS = { pool: POOL, cover: COVER, usdc: USDC, note: NOTE, gated: contract(6) };
const SENDER = Keypair.random();
const POOL_CODE = "a".repeat(64);
const AT = "2026-12-24T15:00:00Z";

let root: string;
/** What the stand-in Horizon knows, by hash. */
let chain: Map<string, ArchivedReceipt>;
let sequence = 0;
/** What the stand-in RPC answers, or an error it throws. */
let live: NonNullable<PublicCheckOptions["live"]>;
let horizonDown: boolean | ((hash: string) => boolean);
let history: { history_elder_ledger: number; history_latest_ledger: number };
let checks: VerificationCheck[];
/** The first ledger that the stand-in RPC still keeps, once it has forgotten the transactions. */
let rpcKeepsFrom: number | null;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "check-public-"));
  chain = new Map();
  horizonDown = false;
  rpcKeepsFrom = null;
  history = { history_elder_ledger: 2, history_latest_ledger: 5_000 };
  checks = [];
  live = {
    poolCodeHash: async () => POOL_CODE,
    reserveList: async () => [NOTE, USDC],
    settlement: async (_contracts, escrow) => ({
      escrow, status: "Settled", debt: 0n, positionEmpty: true, outstanding: 0n,
    }),
    pendingRedeem: async () => null,
    instances: async () => new Map(),
    riskFactors: async () => ({ collateral: 9_000_000, liability: 9_500_000 }),
  };
  put("deployments/fresh.json", { contracts: CONTRACTS });
  put("blend-wasm/SHA256SUMS", `${POOL_CODE} *pool.wasm\n`);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(file: string, content: unknown): void {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
}

/** A contract event, as a transaction's metadata holds it. */
function contractEvent(from: string, topics: xdr.ScVal[], data: xdr.ScVal): xdr.ContractEvent {
  return new xdr.ContractEvent({
    ext: new xdr.ExtensionPoint(0),
    contractId: new Address(from).toScAddress().contractId(),
    type: xdr.ContractEventType.contract(),
    body: new xdr.ContractEventBody(0, new xdr.ContractEventV0({ topics, data })),
  });
}

/** A transaction that the stand-in network has, with its saved receipt. */
function transaction(call?: { contract: string; name: string }, events: xdr.ContractEvent[] = []): ArchivedReceipt {
  sequence += 1;
  const operation = call
    ? new Contract(call.contract).call(call.name, nativeToScVal(5n, { type: "i128" }))
    : Operation.bumpSequence({ bumpTo: "1" });
  const tx = new TransactionBuilder(new Account(SENDER.publicKey(), String(sequence)), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(operation)
    .setTimeout(0)
    .build();
  tx.sign(SENDER);
  const returnValue = xdr.ScVal.scvVoid();
  const preimage = new xdr.InvokeHostFunctionSuccessPreImage({ returnValue, events });
  const outcome = call
    ? xdr.OperationResultTr.invokeHostFunction(
        xdr.InvokeHostFunctionResult.invokeHostFunctionSuccess(
          createHash("sha256").update(preimage.toXDR()).digest(),
        ),
      )
    : xdr.OperationResultTr.bumpSequence(xdr.BumpSequenceResult.bumpSequenceSuccess());
  const result = new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("100"),
    result: xdr.TransactionResultResult.txSuccess([xdr.OperationResult.opInner(outcome)]),
    ext: xdr.TransactionResultExt.fromXDR(Buffer.alloc(4)),
  });
  const meta = xdr.TransactionMeta.fromXDR(
    Buffer.concat([
      Buffer.from([0, 0, 0, 4]),
      new xdr.TransactionMetaV4({
        ext: xdr.ExtensionPoint.fromXDR(Buffer.alloc(4)),
        txChangesBefore: [],
        operations: [
          new xdr.OperationMetaV2({
            ext: xdr.ExtensionPoint.fromXDR(Buffer.alloc(4)),
            changes: [],
            events,
          }),
        ],
        txChangesAfter: [],
        sorobanMeta: new xdr.SorobanTransactionMetaV2({
          ext: xdr.SorobanTransactionMetaExt.fromXDR(Buffer.alloc(4)),
          returnValue,
        }),
        events: [],
        diagnosticEvents: [],
      }).toXDR(),
    ]),
  );
  const receipt: ArchivedReceipt = {
    hash: tx.hash().toString("hex"),
    status: "SUCCESS",
    ledger: 1_000 + sequence,
    createdAt: AT,
    envelopeXdr: tx.toXDR(),
    resultXdr: result.toXDR("base64"),
    resultMetaXdr: meta.toXDR("base64"),
  };
  chain.set(receipt.hash, { ...receipt });
  return receipt;
}

function save(folder: string, file: string, record: unknown, receipts: ArchivedReceipt[]): void {
  put(`deployments/runs-fresh/${folder}/${file}`, record);
  for (const receipt of receipts) {
    put(`deployments/runs-fresh/${folder}/receipts/${receipt.hash}.json`, receipt);
  }
}

function demoRun(change: Partial<RunRecord> = {}) {
  const [repay, settle] = [transaction(), transaction()];
  const request = transaction({ contract: COVER, name: "request_redeem" }, [
    contractEvent(
      COVER,
      [nativeToScVal("redeem_requested", { type: "symbol" }), new Address(SENDER.publicKey()).toScVal()],
      nativeToScVal(
        { amount: 7n, min_payout: 6n, ready_ledger: 5_720 },
        { type: { amount: ["symbol", "i128"], min_payout: ["symbol", "i128"], ready_ledger: ["symbol", "u32"] } },
      ),
    ),
  ]);
  const record = {
    run: "one",
    network: "testnet",
    networkPassphrase: Networks.TESTNET,
    status: "awaiting-completion",
    contracts: CONTRACTS,
    txs: [repay, settle, request].map(({ hash }, index) => ({ label: `step${index}`, hash })),
    loanA: { escrow: ESCROW, repayTx: repay.hash },
    loanB: { escrow: contract(7), settleTx: settle.hash },
    redeemRequest: {
      holder: SENDER.publicKey(), amount: "7", minPayout: "6", readyLedger: 5_720,
      requestTx: request.hash,
    },
    ...change,
  };
  save("testnet-one", "run.json", record, [repay, settle, request]);
  checks = [
    check("contract_wasm_live"),
    check("transaction_receipts"),
    check("loan_a_repayment_flows"),
    check("loan_b_stranger_settlement"),
    check("loan_steps"),
    check("redemption_request"),
    check("redemption_completion", false, "awaiting-completion"),
  ];
  live.pendingRedeem = async () => ({
    holder: SENDER.publicKey(), amount: 7n, minPayout: 6n, readyLedger: 5_720,
  });
  return { repay, settle, request };
}

function check(id: string, ok = true, detail = ""): VerificationCheck {
  return { id, ok, source: "live", detail };
}

const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const hash = /transactions\/([0-9a-f]{64})$/.exec(url)?.[1];
  const down = typeof horizonDown === "function" ? hash !== undefined && horizonDown(hash) : horizonDown;
  if (down) throw new TypeError("fetch failed");
  if (init?.method === "POST") {
    const { params } = JSON.parse(String(init.body)) as { params?: { hash?: string } };
    if (params?.hash && rpcKeepsFrom !== null) return Response.json({ result: { status: "NOT_FOUND", oldestLedger: rpcKeepsFrom } });
    const saved = chain.get(params?.hash ?? "");
    return Response.json({ result: saved ? { status: "SUCCESS", resultMetaXdr: saved.resultMetaXdr } : { entries: [] } });
  }
  if (!hash) return Response.json(history);
  const known = chain.get(hash);
  if (!known) return Response.json({}, { status: 404 });
  return Response.json({
    successful: known.status === "SUCCESS",
    ledger: known.ledger,
    created_at: known.createdAt,
    envelope_xdr: known.envelopeXdr,
    result_xdr: known.resultXdr,
  });
}) as typeof fetch;

function run(): Promise<ClaimLine[]> {
  return checkPublicRecords({
    root,
    fetchImpl,
    live,
    retryDelayMs: 0,
    verify: async (record, deps) => {
      // The real verifier asks for every listed transaction and the live code.
      await deps.readLiveWasmHashes?.(record).catch(() => null);
      for (const { hash } of record.txs ?? []) {
        const found = await deps.readHorizonTransaction?.(hash);
        if (found?.status !== "found") {
          checks = checks.map((item) =>
            item.id === "transaction_receipts" ? { ...item, ok: false, detail: `${hash} missing` } : item,
          );
        }
      }
      return {
        run: record.run, network: record.network, ok: true, result: "PASS", offline: false,
        expectedRevisionSource: null, checks,
      };
    },
  });
}

function find(lines: ClaimLine[], start: string): ClaimLine {
  const line = lines.find((item) => item.text.startsWith(start));
  if (!line) throw new Error(`no line "${start}" in\n${lines.map(formatLine).join("\n")}`);
  return line;
}

/** The recorded local run of the plain half, given testnet's passphrase and so new hashes. */
function plainRun() {
  const loaded = loadPlainRun(fileURLToPath(new URL("fixtures/plain-take-back", import.meta.url)));
  const receipts = [...loaded.receipts.values()].map((receipt) => ({
    ...receipt,
    hash: TransactionBuilder.fromXDR(receipt.envelopeXdr ?? "", Networks.TESTNET).hash().toString("hex"),
    was: receipt.hash,
  }));
  const record = {
    ...loaded.record,
    network: "testnet",
    networkPassphrase: Networks.TESTNET,
    txs: loaded.record.txs.map((tx) => ({ ...tx, hash: receipts.find(({ was }) => was === tx.hash)?.hash ?? "" })),
  };
  const { issuer, admin } = record.accounts;
  put("deployments/testnet.json", { contracts: record.contracts, issuer, admin });
  put("deployments/runs-plain/testnet-pair/run.json", record);
  for (const { was: _, ...receipt } of receipts) {
    put(`deployments/runs-plain/testnet-pair/receipts/${receipt.hash}.json`, receipt);
    chain.set(receipt.hash, { ...receipt });
  }
  const hash = (label: string) => record.txs.find((tx) => tx.label === label)?.hash ?? "";
  let rpcDown = false;
  const answers = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "POST") {
      if (rpcDown) throw new TypeError("fetch failed");
      const { params } = JSON.parse(String(init.body)) as { params?: { hash: string } };
      const known = chain.get(params?.hash ?? "");
      return Response.json({ result: known ? { status: "SUCCESS", resultMetaXdr: known.resultMetaXdr } : {} });
    }
    if (/\/accounts\//.test(String(input)) && horizonDown !== true) {
      return Response.json({ _embedded: { records: [] } });
    }
    return fetchImpl(input, init);
  }) as typeof fetch;
  return {
    hash,
    receipt: (label: string) => chain.get(hash(label)) as ArchivedReceipt,
    rpcFails: () => void (rpcDown = true),
    line: async () =>
      find(await checkPublicRecords({ root, fetchImpl: answers, live, retryDelayMs: 0 }), "Same take-back on plain Blend"),
  };
}

const statuses = (lines: ClaimLine[]) => new Set(lines.map((line) => line.status));

describe("the public claims check", () => {
  it("gives each claim one plain line with its transaction, and shows a waiting redemption as open", async () => {
    const { repay, settle, request } = demoRun();
    const lines = await run();
    expect(find(lines, "Repaid loan")).toMatchObject({
      status: "PASS",
      link: `https://stellar.expert/explorer/testnet/tx/${repay.hash}`,
    });
    expect(find(lines, "Liquidated loan")).toMatchObject({
      status: "PASS",
      link: `https://stellar.expert/explorer/testnet/tx/${settle.hash}`,
    });
    const redemption = find(lines, "Redemption");
    expect(redemption).toMatchObject({
      status: "OPEN",
      link: `https://stellar.expert/explorer/testnet/tx/${request.hash}`,
    });
    expect(redemption.reason).toBe("the wait ends at ledger 5720, in about 1 hour");
    expect(find(lines, "Pool code").status).toBe("PASS");
    expect(find(lines, "Pool assets").status).toBe("PASS");
    for (const line of lines) {
      expect(formatLine(line)).not.toMatch(/\n|[\u2013\u2014]/);
    }
    expect(exitCodeFor(lines)).toBe(0);
  });

  it("never turns a dropped connection into a pass or a failure", async () => {
    demoRun();
    put("scripts/testnet/fresh.txs", `pool_deploy ${transaction().hash}\n`);
    horizonDown = true;
    const down = async (): Promise<never> => {
      throw new TypeError("fetch failed: ECONNRESET");
    };
    live = { poolCodeHash: down, reserveList: down, settlement: down, pendingRedeem: down, instances: down, riskFactors: down };
    const lines = await run();
    expect(lines.length).toBeGreaterThan(5);
    expect(statuses(lines)).toEqual(new Set(["COULD NOT CHECK"]));
    expect(exitCodeFor(lines)).toBe(75);
  });

  it("marks only the claim whose own transaction got no answer", async () => {
    const { repay } = demoRun();
    horizonDown = (hash) => hash === repay.hash;
    const lines = await run();
    expect(find(lines, "Repaid loan").status).toBe("COULD NOT CHECK");
    expect(find(lines, "Liquidated loan").status).toBe("PASS");
  });

  it("still reports a real mismatch while other answers are missing", async () => {
    const { repay, settle } = demoRun();
    horizonDown = (hash) => hash === repay.hash;
    chain.delete(settle.hash);
    const lines = await run();
    expect(find(lines, "Liquidated loan")).toMatchObject({
      status: "FAIL",
      reason: `Stellar has no transaction ${settle.hash}`,
    });
    expect(find(lines, "Repaid loan").status).toBe("COULD NOT CHECK");
    expect(exitCodeFor(lines)).toBe(1);
  });

  it("fails a claim whose saved receipt differs from the network", async () => {
    const { repay } = demoRun();
    chain.set(repay.hash, { ...repay, envelopeXdr: transaction().envelopeXdr });
    expect(find(await run(), "Repaid loan").status).toBe("FAIL");
  });

  it("compares the balances of a saved receipt with the RPC for as long as it keeps them", async () => {
    const { repay } = demoRun();
    const meta = xdr.TransactionMeta.fromXDR(repay.resultMetaXdr ?? "", "base64");
    meta.v4().operations([]);
    chain.set(repay.hash, { ...repay, resultMetaXdr: meta.toXDR("base64") });
    expect(find(await run(), "Repaid loan")).toMatchObject({
      status: "FAIL",
      reason: `saved receipt of ${repay.hash}: its changes differ from Stellar's`,
    });
    rpcKeepsFrom = 4_000;
    expect(find(await run(), "Repaid loan").status).toBe("PASS");
    rpcKeepsFrom = 1;
    expect(find(await run(), "Repaid loan").status).toBe("COULD NOT CHECK");
  });

  it("fails a claim when one of its verifier checks fails, and leaves the others alone", async () => {
    demoRun();
    checks = checks.map((item) =>
      item.id === "loan_b_stranger_settlement" ? check(item.id, false, "debt is not zero") : item,
    );
    const lines = await run();
    expect(find(lines, "Liquidated loan")).toMatchObject({
      status: "FAIL",
      reason: "loan_b_stranger_settlement: debt is not zero",
    });
    expect(find(lines, "Repaid loan").status).toBe("PASS");
  });

  it("follows the redemption on chain", async () => {
    demoRun();
    live.pendingRedeem = async () => null;
    expect(find(await run(), "Redemption")).toMatchObject({
      status: "OPEN",
      reason: "the request has left the contract, and this copy has no record of the payout yet",
    });
    live.pendingRedeem = async () => ({
      holder: SENDER.publicKey(), amount: 9n, minPayout: 6n, readyLedger: 5_720,
    });
    expect(find(await run(), "Redemption").status).toBe("FAIL");
    live.pendingRedeem = async () => {
      throw new TypeError("fetch failed");
    };
    expect(find(await run(), "Redemption").status).toBe("COULD NOT CHECK");
  });

  it("holds a finished redemption to the transaction that paid it", async () => {
    const { request } = demoRun();
    const file = path.join(root, "deployments/runs-fresh/testnet-one/run.json");
    const record = JSON.parse(readFileSync(file, "utf8")) as RunRecord;
    const holder = new Address(SENDER.publicKey()).toScVal();
    const symbol = (name: string) => nativeToScVal(name, { type: "symbol" });
    const paid = transaction({ contract: COVER, name: "complete_redeem" }, [
      contractEvent(
        CONTRACTS.gated,
        [symbol("transfer"), new Address(COVER).toScVal(), holder, nativeToScVal(`GATED:${SENDER.publicKey()}`, { type: "string" })],
        nativeToScVal(6n, { type: "i128" }),
      ),
      contractEvent(COVER, [symbol("redeem_completed"), holder], nativeToScVal(6n, { type: "i128" })),
    ]);
    const completion = {
      holder: SENDER.publicKey(), tx: paid.hash, payout: "6", amountBurned: "7", minPayout: "6", readyLedger: 5_720,
      completedLedger: paid.ledger, completedAt: AT, completedBy: SENDER.publicKey(), eventTx: paid.hash, eventLedger: paid.ledger,
    };
    const finish = (change: Record<string, unknown> = {}) =>
      save("testnet-one", "run.json", {
        ...record, status: "completed", txs: [...(record.txs ?? []), { label: "redeem_complete", hash: paid.hash }],
        redeemCompletion: { ...completion, ...change },
      }, [paid]);
    checks = checks.map((item) => ({ ...item, ok: true }));
    finish();
    expect(find(await run(), "Redemption")).toEqual({
      status: "PASS",
      text: "Redemption: the bidder's NOTE exchanged for shares after the wait of about a day",
      link: `https://stellar.expert/explorer/testnet/tx/${paid.hash}`,
    });
    const other = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9));
    const altered = {
      holder: other, payout: "7", amountBurned: "8", minPayout: "7", readyLedger: 5_721, completedLedger: 1,
      completedAt: "2026-12-24T15:00:01Z", completedBy: other, eventTx: request.hash, eventLedger: 1,
    };
    for (const [name, value] of Object.entries(altered)) {
      finish({ [name]: value });
      expect(find(await run(), "Redemption")).toMatchObject({
        status: "FAIL",
        reason: expect.stringContaining(`redeemCompletion.${name} is recorded as`) as string,
      });
    }
  });

  it("shows an unfinished run as open", async () => {
    demoRun({ loanB: { escrow: contract(7) } as RunRecord["loanB"], redeemRequest: null });
    checks.push(check("status", false, "run is still running"));
    const lines = await run();
    expect(find(lines, "Repaid loan").status).toBe("PASS");
    expect(find(lines, "Liquidated loan").status).toBe("OPEN");
    expect(find(lines, "Redemption").status).toBe("OPEN");
    expect(exitCodeFor(lines)).toBe(0);
  });

  it("does not blame the records when the test network was reset", async () => {
    demoRun();
    chain.clear();
    history = { history_elder_ledger: 2, history_latest_ledger: 400 };
    const lines = await run();
    expect(find(lines, "Repaid loan")).toMatchObject({
      status: "COULD NOT CHECK",
      reason: "the test network no longer keeps ledger " + (1_000 + sequence - 2),
    });
  });

  it("checks the isolation repayment against its own transaction and the live loan", async () => {
    const settled = contractEvent(ESCROW, [nativeToScVal("loan_settled", { type: "symbol" })], xdr.ScVal.scvVoid());
    const repay = transaction({ contract: ESCROW, name: "repay" }, [settled]);
    const record = {
      kind: "isolation-repay", network: "testnet", escrow: ESCROW, status: "Settled",
      repaidBy: SENDER.publicKey(), repayTx: repay.hash, ledger: repay.ledger, repaidAt: AT,
    };
    save("isolation-testnet-one", "repay.json", record, [repay]);
    const name = "Third loan repaid";
    expect(find(await run(), name).status).toBe("PASS");
    live.settlement = async (_contracts, escrow) => ({
      escrow, status: "Open", debt: 5n, positionEmpty: false, outstanding: 5n,
    });
    expect(find(await run(), name).status).toBe("FAIL");
    save("isolation-testnet-one", "repay.json", { ...record, escrow: contract(9) }, []);
    expect(find(await run(), name).status).toBe("FAIL");
  });

  it("catches a saved receipt whose metadata was edited", async () => {
    const repay = transaction({ contract: ESCROW, name: "repay" });
    const meta = xdr.TransactionMeta.fromXDR(repay.resultMetaXdr ?? "", "base64");
    meta.v4().sorobanMeta()?.returnValue(xdr.ScVal.scvBool(true));
    save(
      "isolation-testnet-one",
      "repay.json",
      {
        kind: "isolation-repay", network: "testnet", escrow: ESCROW, status: "Settled",
        repaidBy: SENDER.publicKey(), repayTx: repay.hash, ledger: repay.ledger, repaidAt: AT,
      },
      [{ ...repay, resultMetaXdr: meta.toXDR("base64") }],
    );
    expect(find(await run(), "Third loan repaid")).toMatchObject({
      status: "FAIL",
      reason: expect.stringContaining("do not match the transaction result") as string,
    });
  });

  it("checks recorded transaction lists, pool code and pool assets", async () => {
    const [first, second] = [transaction(), transaction()];
    put("scripts/testnet/fresh.txs", `pool_deploy ${first.hash}\ncover_deploy ${second.hash}\n`);
    expect(find(await run(), "Live market setup")).toMatchObject({
      status: "PASS",
      text: "Live market setup: all 2 recorded transactions succeeded",
    });
    chain.set(second.hash, { ...second, status: "FAILED" });
    live.poolCodeHash = async () => "b".repeat(64);
    live.reserveList = async () => [NOTE, USDC, CONTRACTS.gated];
    const lines = await run();
    expect(find(lines, "Live market setup").status).toBe("FAIL");
    expect(find(lines, "Pool code").status).toBe("FAIL");
    expect(find(lines, "Pool assets").status).toBe("FAIL");
  });

  it("goes on when one saved receipt is damaged", async () => {
    const { repay } = demoRun();
    put(`deployments/runs-fresh/testnet-one/receipts/${repay.hash}.json`, "{");
    const lines = await run();
    expect(find(lines, "Record testnet-one")).toMatchObject({
      status: "FAIL",
      reason: expect.stringContaining(`saved receipt of ${repay.hash}: `) as string,
    });
    expect(find(lines, "Pool code").status).toBe("PASS");
  });

  it("reads a transaction whose fee somebody else paid", async () => {
    const settled = contractEvent(ESCROW, [nativeToScVal("loan_settled", { type: "symbol" })], xdr.ScVal.scvVoid());
    const inner = transaction({ contract: ESCROW, name: "repay" }, [settled]);
    chain.clear();
    const signed = TransactionBuilder.fromXDR(inner.envelopeXdr ?? "", Networks.TESTNET) as Transaction;
    const bumped = TransactionBuilder.buildFeeBumpTransaction(Keypair.random(), "200", signed, Networks.TESTNET);
    const result = xdr.TransactionResult.fromXDR(inner.resultXdr ?? "", "base64");
    const paid = new xdr.TransactionResult({
      feeCharged: result.feeCharged(),
      result: xdr.TransactionResultResult.txFeeBumpInnerSuccess(new xdr.InnerTransactionResultPair({
        transactionHash: signed.hash(),
        result: xdr.InnerTransactionResult.fromXDR(result.toXDR()),
      })),
      ext: result.ext(),
    });
    const repay = { ...inner, hash: bumped.hash().toString("hex"), envelopeXdr: bumped.toXDR(), resultXdr: paid.toXDR("base64") };
    chain.set(repay.hash, repay);
    save("isolation-testnet-one", "repay.json", {
      kind: "isolation-repay", network: "testnet", escrow: ESCROW, status: "Settled",
      repaidBy: SENDER.publicKey(), repayTx: repay.hash, ledger: repay.ledger, repaidAt: AT,
    }, [repay]);
    expect(find(await run(), "Third loan repaid")).toMatchObject({ status: "PASS" });
  });

  it("does not skip a record it cannot read or does not know", async () => {
    put("deployments/runs-fresh/testnet-broken/run.json", "{");
    save("testnet-new", "run.json", { run: "new", kind: "new-kind", network: "testnet", txs: [] }, []);
    const lines = await run();
    expect(find(lines, "Record testnet-broken").status).toBe("FAIL");
    expect(find(lines, "Record testnet-new").status).toBe("COULD NOT CHECK");
  });

  it("checks the plain Blend half of the take-back, whose closing call failed on purpose", async () => {
    const plain = plainRun();
    expect(await plain.line()).toEqual({
      status: "PASS",
      text: "Same take-back on plain Blend: the closing call failed, and the debt went to Blend's backstop",
      link: `https://stellar.expert/explorer/testnet/tx/${plain.hash("close")}`,
    });
  });

  it("fails the plain half when its refused call went through, or another step is not on Stellar", async () => {
    const plain = plainRun();
    plain.receipt("close").status = "SUCCESS";
    expect((await plain.line()).status).toBe("FAIL");
    plain.receipt("close").status = "FAILED";
    expect((await plain.line()).status).toBe("PASS");
    chain.delete(plain.hash("take_back"));
    expect((await plain.line()).status).toBe("FAIL");
  });

  it("never turns a dropped connection into a pass or a failure of the plain half", async () => {
    const plain = plainRun();
    horizonDown = (hash) => hash === plain.hash("close");
    expect((await plain.line()).status).toBe("COULD NOT CHECK");
    horizonDown = true;
    expect((await plain.line()).status).toBe("COULD NOT CHECK");
    horizonDown = false;
    plain.rpcFails();
    expect((await plain.line()).status).toBe("COULD NOT CHECK");
    history = { history_elder_ledger: 2, history_latest_ledger: 5 };
    chain.clear();
    expect((await plain.line()).status).toBe("COULD NOT CHECK");
  });
});

describe("npm run check:public", () => {
  it("says that it could not check, not that a claim failed, when the packages cannot be downloaded", () => {
    for (const name of ["package.json", "package-lock.json"]) {
      copyFileSync(new URL(`../${name}`, import.meta.url), path.join(root, name));
    }
    put(".npmrc", "registry=http://127.0.0.1:9\ncache=cache\nfetch-retries=0\n");
    const { status, stdout } = spawnSync("npm run check:public", {
      cwd: root,
      shell: true,
      encoding: "utf8",
      env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name))),
    });
    expect(stdout).toContain("COULD NOT CHECK: npm could not install the packages.");
    expect(status).toBe(75);
  }, 60_000);
});
