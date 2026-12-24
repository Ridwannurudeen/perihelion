import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ArchivedReceipt } from "../src/verify-demo";
import {
  loadPlainRun,
  verifyPlainTakeBack,
  type ChainReader,
  type CoveredRecord,
  type PlainTakeBackInput,
  type PlainTakeBackRecord,
} from "../src/verify-plain-take-back";

/** A real run of scripts/plain-take-back.sh on a local network. */
const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "plain-take-back");

const covered: CoveredRecord = {
  kind: "issuer-loans",
  network: "local",
  status: "completed",
  run: "example",
  loanD: { borrow: "170000000", collateral: "200000000", clawedBackGated: "200000000", debtRepaidFromReceipt: "170000066" },
};

type Input = PlainTakeBackInput & { receipts: Map<string, ArchivedReceipt> };

function load(): Input {
  const { record, receipts } = loadPlainRun(FIXTURE);
  return { record, receipts: new Map(receipts) };
}

async function failed(change: (input: Input) => void): Promise<string[]> {
  const input = load();
  change(input);
  return (await verifyPlainTakeBack(input)).filter((check) => !check.ok).map((check) => check.id);
}

const step = (record: PlainTakeBackRecord, label: string) => {
  const tx = record.txs.find((entry) => entry.label === label);
  if (!tx) throw new Error(`the fixture has no step ${label}`);
  return tx;
};

const receiptOf = (input: Input, label: string): ArchivedReceipt => {
  const receipt = input.receipts.get(step(input.record, label).hash);
  if (!receipt) throw new Error(`the fixture has no receipt for ${label}`);
  return receipt;
};

function chainOf(input: Input): ChainReader {
  return {
    transaction: async (hash) => {
      const receipt = input.receipts.get(hash);
      if (!receipt) throw new Error("HTTP 404");
      return {
        successful: receipt.status === "SUCCESS",
        envelopeXdr: receipt.envelopeXdr ?? "",
        resultXdr: receipt.resultXdr ?? "",
        ledger: receipt.ledger,
      };
    },
    meta: async (hash) => ({ status: "found", resultMetaXdr: input.receipts.get(hash)?.resultMetaXdr ?? "" }),
    sentBy: async () => input.record.txs.map((tx) => tx.hash),
  };
}

describe("verifyPlainTakeBack", () => {
  it("accepts the recorded run, its covered half and its chain copy", async () => {
    const input = load();
    const checks = await verifyPlainTakeBack({ ...input, covered, chain: chainOf(input) });
    expect(checks.filter((check) => !check.ok)).toEqual([]);
    expect(checks.filter((check) => check.skipped).map((check) => check.id)).toEqual(["pool"]);
  });

  it.each<[string, string, (input: Input) => void]>([
    ["another passphrase", "record", ({ record }) => void (record.networkPassphrase = "Test SDF Network ; September 2015")],
    ["other terms", "record", ({ record }) => void (record.terms.borrow = "160000000")],
    ["two roles on one account", "record", ({ record }) => void (record.accounts.lender = record.accounts.closer)],
    ["a later end time", "record", ({ record }) => void (record.finishedAt = "2026-12-29T00:00:00Z")],
    ["another transaction hash", "receipts", ({ record }) => void (step(record, "open").hash = "a".repeat(64))],
    ["a moved ledger", "receipts", ({ record }) => void (step(record, "take_back").ledger += 1)],
    ["a missing receipt", "receipts", (input) => void input.receipts.delete(step(input.record, "take_back").hash)],
    ["a receipt of a step left out", "receipts", ({ record }) => void (record.txs = record.txs.filter((tx) => tx.label !== "price_back"))],
    ["swapped steps", "receipts", ({ record }) => void record.txs.reverse()],
    [
      "the events of another call",
      "receipts",
      (input) => void (receiptOf(input, "take_back").resultMetaXdr = receiptOf(input, "mint_shares").resultMetaXdr),
    ],
    [
      "one call under the name of another",
      "calls",
      ({ record }) => {
        const [first, second] = [step(record, "cash_closer"), step(record, "cash_neighbour")];
        [first.label, second.label] = [second.label, first.label];
      },
    ],
    ["another pool", "calls", ({ record }) => void (record.contracts.pool = record.contracts.factory)],
    ["another issuer", "calls", ({ record }) => void (record.accounts.issuer = record.accounts.admin.replace(/.$/, "A"))],
    ["an unknown step", "calls", ({ record }) => void (step(record, "price_down").label = "price_fall")],
    [
      "a closing call that worked",
      "closing_call",
      (input) => {
        step(input.record, "close").status = "SUCCESS";
        receiptOf(input, "close").status = "SUCCESS";
      },
    ],
    [
      "a closing call with the result of a call that worked",
      "closing_call",
      (input) => void (receiptOf(input, "close").resultXdr = receiptOf(input, "open").resultXdr),
    ],
    [
      "no working simulation",
      "closing_call",
      ({ record }) => void (record.simulations = record.simulations.filter((item) => item.name !== "before_take_back")),
    ],
    [
      "a refusal for another reason",
      "closing_call",
      ({ record }) => {
        for (const item of record.simulations) if (item.name === "after_neighbour_left") item.outcome = "Error(Contract, #11)";
      },
    ],
    ["a claim taken before it was free", "debt_moves", ({ record }) => void (record.closeAuctionLedger += 300)],
    ["fewer LP tokens", "backstop_pays", ({ record }) => void (record.readings.done.backstopLp = record.readings.on_backstop.backstopLp)],
    ["a smaller debt", "readings", ({ record }) => void (record.readings.refused.borrower.debt = "1")],
    ["a lender's loss", "readings", ({ record }) => void (record.readings.done.lender.lent = "1")],
    ["too little cash for the lender", "readings", ({ record }) => void (record.readings.done.poolCash = "1")],
    ["a smaller gap after the take-back", "readings", ({ record }) => void (record.readings.taken_back.poolSharesHeld = "10100000000")],
    ["shares left in the pool", "readings", ({ record }) => void (record.readings.refused.poolSharesHeld = "200000000")],
    ["a missing reading", "readings", ({ record }) => void delete (record.readings as Partial<PlainTakeBackRecord["readings"]>).taken_back],
    ["a neighbour that lost shares", "neighbour", ({ record }) => void (record.readings.opened.neighbour.shares = "9999999999")],
    ["a covered loan on other terms", "covered_half", (input) => void (input.covered = { ...covered, loanD: { ...covered.loanD, borrow: "1" } })],
    ["a covered loan on another network", "covered_half", (input) => void (input.covered = { ...covered, network: "testnet" })],
    [
      "a covered loan that was not repaid",
      "covered_half",
      (input) => void (input.covered = { ...covered, loanD: { ...covered.loanD, debtRepaidFromReceipt: "169999999" } }),
    ],
  ])("refuses %s", async (_name, check, change) => {
    expect(await failed(change)).toContain(check);
  });

  it("accepts a pool where an earlier run left a claim on shares that are gone", async () => {
    const input = load();
    for (const reading of Object.values(input.record.readings)) reading.poolSharesOnBooks = `${BigInt(reading.poolSharesOnBooks) + 200_000_000n}`;
    expect((await verifyPlainTakeBack(input)).filter((check) => !check.ok)).toEqual([]);
  });

  it("refuses a testnet record of another pool", async () => {
    const input = load();
    input.record.network = "testnet";
    input.published = { contracts: { ...input.record.contracts, pool: "C".repeat(56) }, issuer: input.record.accounts.issuer, admin: input.record.accounts.admin };
    const pool = (await verifyPlainTakeBack(input)).find((check) => check.id === "pool");
    expect(pool).toMatchObject({ ok: false, detail: "not the older public pool: pool" });
  });

  it.each<[string, (chain: ChainReader, input: Input) => Partial<ChainReader>]>([
    ["a transaction the network does not know", () => ({ transaction: () => Promise.reject(new Error("HTTP 404")) })],
    [
      "a closing call that worked on the network",
      (chain) => ({ transaction: async (hash) => ({ ...(await chain.transaction(hash)), successful: true }) }),
    ],
    ["a transaction outside the record", () => ({ sentBy: async () => ["f".repeat(64)] })],
    [
      "changes that differ from the network's",
      (_chain, input) => ({ meta: async () => ({ status: "found", resultMetaXdr: receiptOf(input, "open").resultMetaXdr ?? "" }) }),
    ],
  ])("refuses %s", async (_name, change) => {
    const input = load();
    const chain = chainOf(input);
    const checks = await verifyPlainTakeBack({ ...input, chain: { ...chain, ...change(chain, input) } });
    expect(checks.filter((check) => !check.ok).map((check) => check.id)).toEqual(["chain"]);
  });
});
