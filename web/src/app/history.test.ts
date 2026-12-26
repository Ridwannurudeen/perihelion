import { describe, expect, it } from "vitest";
import { Account, Operation, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { buildCallTx } from "../sandbox/tx";
import { Actions } from "./actions";
import type { HistoryEntry, Loan } from "./chain-types";
import { describeEnvelope, readHistory } from "./history";
import type { Step } from "./invoke";
import { accountId, appMarket, contractFrom, START } from "./test-support";

const market = appMarket();
const actions = new Actions(market);
const ME = accountId(5);
const loan = { escrow: contractFrom("escrow"), quote: contractFrom("quote") } as Loan;

type Call = Pick<Step<unknown>, "contractId" | "spec" | "method" | "args" | "label">;

function envelope(step: Call): string {
  const tx: Transaction = buildCallTx({
    account: new Account(ME, "1"),
    networkPassphrase: market.networkPassphrase,
    contractId: step.contractId,
    spec: step.spec,
    method: step.method,
    args: step.args(START),
    nowSeconds: START,
  });
  return tx.toXDR();
}

describe("naming a transaction from the chain alone", () => {
  it.each([
    [actions.faucet(ME), null],
    [actions.borrow(ME, 10n, 8n, 300), null],
    [actions.freeze(ME, loan), loan.escrow],
    [actions.repayProgramLoan(ME, loan), loan.escrow],
    [actions.repay(loan, 9n), loan.escrow],
    [actions.close(ME, loan), loan.escrow],
    [actions.collectBacking(loan), null],
    [actions.lend(ME, 5n), null],
    [actions.takeOut(ME, "all"), null],
  ] as [Call, string | null][])("gives the label the page saved: $0.label", (step, escrow) => {
    expect(describeEnvelope(envelope(step), market)).toEqual({ label: step.label, escrow });
  });

  it("names nothing it cannot read", () => {
    expect(describeEnvelope("not an envelope", market)).toEqual({ label: null, escrow: null });
  });
});

describe("the history", () => {
  const saved: HistoryEntry = { hash: "aa", at: 5, label: "Borrowed", escrow: loan.escrow };
  const horizon = (records: object[], status = 200) =>
    (async () => Response.json({ _embedded: { records } }, { status })) as typeof fetch;
  const read = (sent: HistoryEntry[], fetchImpl: typeof fetch) =>
    readHistory({ market, address: ME, sent, fetchImpl });

  it("joins what this browser saw with what the chain has, newest first", async () => {
    const entries = await read(
      [saved, { ...saved, hash: "cc", at: START + 60 }],
      horizon([
        { hash: "bb", created_at: new Date((START + 30) * 1000).toISOString(), envelope_xdr: envelope(actions.repay(loan, 9n)) },
        { hash: "aa", created_at: new Date(START * 1000).toISOString(), envelope_xdr: "" },
      ]),
    );
    expect(entries.map(({ hash, at }) => [hash, at])).toEqual([
      ["cc", START + 60], ["bb", START + 30], ["aa", START],
    ]);
    expect(entries[2]).toMatchObject({ label: "Borrowed", escrow: loan.escrow });
  });

  it("names the new account and the steps of the auction drill", async () => {
    const opened = new TransactionBuilder(new Account(ME, "1"), { fee: "100", networkPassphrase: market.networkPassphrase })
      .addOperation(Operation.createAccount({ destination: ME, startingBalance: "1" }))
      .setTimeout(0)
      .build()
      .toXDR();
    const at = new Date(START * 1000).toISOString();
    const entries = await readHistory({
      market,
      address: ME,
      sent: [],
      elsewhere: new Map([["dd", "Lowered the price"]]),
      fetchImpl: horizon([
        { hash: "dd", created_at: at, envelope_xdr: "" },
        { hash: "ee", created_at: at, envelope_xdr: opened },
      ]),
    });
    expect(entries.map(({ label }) => label)).toEqual([
      "Auction drill: Lowered the price",
      "The test network opened the account",
    ]);
  });

  it("still shows this browser's own list when Horizon is down", async () => {
    expect(await read([saved], horizon([], 503))).toEqual([saved]);
    await expect(read([], horizon([], 503))).rejects.toThrow("503");
  });

  it("is empty for an account the chain does not know", async () => {
    expect(await read([], horizon([], 404))).toEqual([]);
  });
});
