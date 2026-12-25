import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Keypair, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { beforeEach, describe, expect, it } from "vitest";
import { ReceiptBook } from "../src/receipt-book";
import { demoFields } from "../src/recorded-fields";
import { verifyRunRecord, type ArchivedReceipt, type RunRecord } from "../src/verify-demo";
import { PAID_LOAN_NAMES, PaidRun, firstDifference, quotePageParts, type QuoteLoansRecord } from "../src/verify-quote-loans";

/**
 * Two finished rehearsals on a private chain. In the paid run the freeze of the
 * third loan came too late, so that loan was made again, and the operator put
 * the price back by hand. The other run waited its day and paid the bidder out.
 */
const { paidPart, ...fixture } = JSON.parse(
  gunzipSync(readFileSync(new URL("fixtures/finished-records.json.gz", import.meta.url))).toString("utf8"),
) as Record<"paid" | "redemption", { record: any; receipts: Record<string, ArchivedReceipt> }> & {
  /** What scripts/export_quote_loans.py writes for the paid run. */
  paidPart: ReturnType<typeof quotePageParts>;
};

let record: any;
let receipts: Map<string, ArchivedReceipt>;

function load(name: "paid" | "redemption"): void {
  record = structuredClone(fixture[name].record);
  receipts = new Map(Object.entries(fixture[name].receipts).map(([hash, receipt]) => [hash, { ...receipt, hash }]));
}

const book = (): ReceiptBook =>
  new ReceiptBook(record.txs.map(({ hash }: { hash: string }) => hash), receipts, record.contracts, record.networkPassphrase);

/** Gives a transaction another sender, with the hash that it then has. The old one can stay a party to it. */
function sentBySomebodyElse(hash: string, oldSenderStays = false): string {
  const receipt = receipts.get(hash) as ArchivedReceipt;
  const sender = Keypair.random().publicKey();
  const source = TransactionBuilder.fromXDR(receipt.envelopeXdr ?? "", record.networkPassphrase);
  if ("innerTransaction" in source) throw new Error("the rehearsals pay their own fees");
  const [from, to] = [source.source, sender].map((key) => StrKey.decodeEd25519PublicKey(key).toString("hex"));
  const swap = (text: string | undefined): string => {
    const bytes = Buffer.from(text ?? "", "base64").toString("hex");
    return Buffer.from(oldSenderStays ? bytes.replace(from, to) : bytes.replaceAll(from, to), "hex").toString("base64");
  };
  const envelopeXdr = swap(receipt.envelopeXdr);
  const next = TransactionBuilder.fromXDR(envelopeXdr, record.networkPassphrase).hash().toString("hex");
  receipts.set(next, { ...receipt, hash: next, envelopeXdr, resultMetaXdr: oldSenderStays ? receipt.resultMetaXdr : swap(receipt.resultMetaXdr) });
  record = JSON.parse(JSON.stringify(record).replaceAll(hash, next));
  return sender;
}

describe("a finished paid run with a second try and a price set by hand", () => {
  const paid = (): PaidRun => {
    const { deploy } = record.loans.q1.steps;
    return new PaidRun(record as QuoteLoansRecord, book(), book().tx(deploy).deployment?.wasm ?? "");
  };
  beforeEach(() => load("paid"));

  it("reads the same figures as scripts/verify_quote_loans.py", () => {
    for (const name of PAID_LOAN_NAMES) expect(firstDifference(record.figures[name], paid().readLoan(name)), name).toBeNull();
    expect(paid().listProblems()).toEqual([]);
    expect(paid().readLoan("q3").failedAttempts).toMatchObject([{ attempt: 1, reason: "freeze_window_missed" }]);
    expect(record.txs.some(({ label }: { label: string }) => label.startsWith("price_by_hand_"))).toBe(true);
    expect(paid().readLoan("q2").priceChanges).toHaveLength(7);
  });

  it("gives the site the same loans as scripts/export_quote_loans.py", () => {
    const run = paid();
    const read = () => Object.fromEntries(PAID_LOAN_NAMES.map((name) => [name, run.readLoan(name)])) as Parameters<typeof quotePageParts>[1];
    expect(quotePageParts(record, read(), "0.99415")).toEqual(paidPart);
    expect(paidPart.quoteLoans.loans.frozen.failedAttempts).toHaveLength(1);
  });

  it("fails a first try with another reason, number or missing step", () => {
    const [first] = record.loans.q3.failedAttempts;
    first.reason = "quote_expired";
    expect(() => paid().readLoan("q3")).toThrow(/Q3 attempt 1: reason/);
    first.reason = "freeze_window_missed";
    first.attempt = 2;
    expect(() => paid().readLoan("q3")).toThrow(/numbers of the failed attempts/);
    first.attempt = 1;
    delete first.steps.release;
    expect(() => paid().readLoan("q3")).toThrow(/was not closed and released/);
  });

  it("names a first try or a price change that the record leaves out", () => {
    const byHand = record.priceChanges.pop();
    expect(paid().listProblems()).toEqual([`set_price_stable in ${byHand} is no step of a loan`]);
    record.priceChanges.push(byHand);
    record.loans.q3.failedAttempts = [];
    expect(() => paid().readLoan("q3")).toThrow(/numbers of the failed attempts/);
    expect(paid().listProblems().length).toBeGreaterThan(0);
  });

  it.each(["q2", "q3", "q4"] as const)("accepts that somebody outside the run closed %s, and says so", (name) => {
    const other = sentBySomebodyElse(record.loans[name].steps.close);
    expect(paid().readLoan(name)).toMatchObject({ closedBy: other, closedByOther: true });
    expect(firstDifference(record.figures[name], paid().readLoan(name), name)).toMatch(/closedBy/);
    expect(paid().listProblems()).toEqual([]);
  });

  it("tells a loan that somebody else repaid from one that was repaid too late", () => {
    const read = (reason: string) => {
      const { steps } = record.loans.q1;
      return paid()["readFailedAttempt"]("q1", { attempt: 1, reason, steps });
    };
    expect(() => read("closed_by_somebody_else")).toThrow();
    record.windows.repayUntil = 100_000;
    expect(read("repay_window_missed")).toMatchObject({ reason: "repay_window_missed" });
    load("paid");
    sentBySomebodyElse(record.loans.q1.steps.close);
    expect(read("closed_by_somebody_else")).toMatchObject({ reason: "closed_by_somebody_else" });
    expect(() => read("repay_window_missed")).toThrow(/reason/);
    expect(() => paid().readLoan("q1")).toThrow(/Q1: repayment/);
  });
});

describe("a finished redemption", () => {
  const problems = (): string[] => {
    const { wrong, missing } = demoFields(record as RunRecord, book(), undefined);
    return [...wrong.values(), ...missing.values()].flat();
  };
  const failed = async (): Promise<string[]> => {
    const report = await verifyRunRecord(record as RunRecord, { runsDir: "", loadReceipt: async (hash) => receipts.get(hash) ?? null }, { offline: true });
    return report.checks.filter(({ id, ok }) => id.startsWith("redemption_") && !ok).map(({ id, detail }) => `${id} ${detail}`);
  };
  beforeEach(() => load("redemption"));

  it("agrees with its transactions", async () => {
    expect(problems()).toEqual([]);
    expect(await failed()).toEqual([]);
  });

  it("agrees when somebody else completed it, whether or not the script saw who", async () => {
    const completedBy = sentBySomebodyElse(record.redeemCompletion.tx, true);
    expect(problems()).toEqual([expect.stringMatching(/^redeemCompletion\.completedBy is recorded as/)]);
    Object.assign(record.redeemCompletion, { completedBy, settledBy: "caller" });
    expect(problems()).toEqual([]);
    expect(await failed()).toEqual([]);
    Object.assign(record.redeemCompletion, { completedBy: "", completedByKey: "", settledBy: "third-party" });
    expect(problems()).toEqual([]);
    expect(await failed()).toEqual([]);
  });

  it.each([
    "holder", "payout", "completedLedger", "completedAt", "eventLedger", "amountBurned", "minPayout", "readyLedger", "completedBy",
  ])("names an altered %s", (name) => {
    const value = record.redeemCompletion[name];
    record.redeemCompletion[name] = /^\d+$/.test(String(value)) ? String(Number(value) + 1) : name === "completedAt" ? "2026-12-21T11:42:59Z" : Keypair.random().publicKey();
    expect(problems()).toEqual([expect.stringMatching(new RegExp(`^redeemCompletion\\.${name} is recorded as`))]);
  });
});
