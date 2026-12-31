import { describe, expect, it, vi } from "vitest";
import { Address as ScAddress, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { Api } from "@stellar/stellar-sdk/rpc";
import { memoryStorage } from "../sandbox/test-support";
import { Closings, closingFrom, type ClosingLoan, type ClosingServer } from "./closings";
import { APP_STORAGE_PREFIX } from "./signer";
import { accountId, appMarket, contractFrom, START } from "./test-support";
import recorded from "../../test-fixtures/working-closings.testnet.json";

const { cash, pool, cover } = appMarket().contracts;
const loan: ClosingLoan = {
  escrow: contractFrom("escrow"),
  borrower: accountId(5),
  buyer: contractFrom("quote"),
  reserve: 1000n,
  notBefore: START - 300,
};

function event(contract: string, topics: xdr.ScVal[], data: xdr.ScVal): xdr.ContractEvent {
  return new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.fromXDR("AAAAAA==", "base64"),
    contractId: new ScAddress(contract).toScAddress().contractId(),
    type: xdr.ContractEventType.contract(),
    body: new (xdr.ContractEventBody as unknown as new (
      version: number,
      value: xdr.ContractEventV0,
    ) => xdr.ContractEventBody)(0, new xdr.ContractEventV0({ topics, data })),
  });
}

const sent = (from: string, to: string, amount: bigint, asset = cash) =>
  event(
    asset,
    [xdr.ScVal.scvSymbol("transfer"), new ScAddress(from).toScVal(), new ScAddress(to).toScVal()],
    nativeToScVal(amount, { type: "i128" }),
  );

const REPAID = [
  sent(accountId(5), loan.escrow, 900n),
  sent(loan.escrow, pool, 801n),
  sent(loan.escrow, accountId(5), 99n),
  sent(loan.escrow, loan.buyer, 1000n),
];

describe("how a loan ended", () => {
  it("is repaid when the whole locked cash went back", () => {
    expect(closingFrom(REPAID, loan, cash, pool, cover)).toEqual({ ending: "repaid", paid: 801n, closerFee: 0n });
  });

  it("is repaid when the buyer's cash could only be set aside", () => {
    const held = event(loan.escrow, [xdr.ScVal.scvSymbol("cash_held")], nativeToScVal(1000n, { type: "i128" }));
    expect(closingFrom([sent(loan.escrow, pool, 801n), held], loan, cash, pool, cover).ending).toBe("repaid");
  });

  it("is paid by the locked cash otherwise, less what the pool gave back", () => {
    const events = [
      sent(loan.escrow, pool, 850n),
      sent(pool, loan.escrow, 49n),
      sent(loan.escrow, pool, 1000n, contractFrom("another asset")),
    ];
    expect(closingFrom(events, loan, cash, pool, cover)).toEqual({ ending: "paid-by-cash", paid: 801n, closerFee: 0n });
  });

  /** Blend's `repay` event: the asset and who repaid, then the cash and the debt tokens. */
  const repay = (from: string, amount: bigint) =>
    event(
      pool,
      [xdr.ScVal.scvSymbol("repay"), new ScAddress(cash).toScVal(), new ScAddress(from).toScVal()],
      xdr.ScVal.scvVec([nativeToScVal(amount, { type: "i128" }), nativeToScVal(amount - 1n, { type: "i128" })]),
    );

  it("counts what the cover repaid when it filled the loan's live auction", () => {
    // A frozen pool: the borrower's cash goes to the cover, which fills the auction and repays the
    // debt; the deposit, with its interest, then comes out of the pool and back to the buyer.
    const events = [
      sent(loan.borrower, loan.escrow, 900n),
      sent(loan.escrow, cover, 900n),
      sent(cover, pool, 850n),
      repay(cover, 850n),
      sent(cover, loan.escrow, 50n),
      sent(pool, loan.escrow, 1003n),
      sent(loan.escrow, loan.borrower, 50n),
      sent(loan.escrow, loan.buyer, 1003n),
    ];
    expect(closingFrom(events, loan, cash, pool, cover)).toEqual({ ending: "repaid", paid: 850n, closerFee: 0n });
    // A closer's closing the same way is paid by the locked cash, with the whole bid counted.
    const closed = [sent(accountId(9), loan.escrow, 900n), ...events.slice(1, 6), sent(loan.escrow, accountId(9), 50n)];
    expect(closingFrom(closed, loan, cash, pool, cover)).toEqual({ ending: "paid-by-cash", paid: 850n, closerFee: 0n });
  });

  it("is repaid when the borrower closes a loan that outside bidders cleared, and the deposit comes back with its interest", () => {
    const events = [sent(pool, loan.escrow, 1003n), sent(loan.escrow, loan.buyer, 1003n)];
    expect(closingFrom(events, loan, cash, pool, cover)).toEqual({ ending: "repaid", paid: 0n, closerFee: 0n });
  });
});

/** A loan of the working-cash market, with its closing as the testnet recorded it. */
function recordedLoan(name: "a" | "b") {
  const found = recorded.loans[name];
  return {
    loan: {
      escrow: found.escrow,
      borrower: found.borrower,
      buyer: found.buyer,
      reserve: BigInt(found.reserve.replace(".", "")),
      notBefore: 0,
    },
    events: found.events.map((data) => xdr.ContractEvent.fromXDR(data, "base64")),
  };
}

describe("the two recorded loans whose locked cash was in the pool", () => {
  it("reads loan A, closed from the deposit after a take-back, as paid by the cash with its whole debt", () => {
    const { loan: a, events } = recordedLoan("a");
    expect(closingFrom(events, a, recorded.cash, recorded.pool, cover)).toEqual({
      ending: "paid-by-cash",
      paid: 80_000_003_179n,
      closerFee: 80_000_003n,
    });
  });

  it("reads loan B, repaid by the borrower with its interest, as repaid", () => {
    const { loan: b, events } = recordedLoan("b");
    expect(closingFrom(events, b, recorded.cash, recorded.pool, cover)).toEqual({
      ending: "repaid",
      paid: 80_000_092_033n,
      closerFee: 0n,
    });
  });
});

function setup(storage = memoryStorage()) {
  const server = {
    getHealth: vi.fn(async () => ({ status: "healthy", latestLedger: 1000, oldestLedger: 1 })),
    getEvents: vi.fn(async () => ({
      events: [{ contractId: { contractId: () => loan.escrow }, txHash: "ab", ledger: 990 }],
      cursor: "",
      latestLedger: 1000,
    })),
    getTransaction: vi.fn(async () => ({
      status: Api.GetTransactionStatus.SUCCESS,
      events: { contractEventsXdr: [REPAID] },
    })),
  };
  const make = () =>
    new Closings({
      server: server as unknown as ClosingServer,
      storage,
      scope: "testnet.desk",
      cashId: cash,
      poolId: pool,
      coverId: cover,
      deployedLedger: 10,
    });
  return { server, make };
}

describe("finding the closing transactions", () => {
  it("reads each closing once and remembers it across a reload", async () => {
    const { server, make } = setup();
    const first = make();
    await first.learn([loan], START);
    await first.learn([loan], START);
    expect(first.get(loan.escrow)).toEqual({ ending: "repaid", paid: 801n, closerFee: 0n });
    const second = make();
    expect(second.get(loan.escrow)).toEqual({ ending: "repaid", paid: 801n, closerFee: 0n });
    await second.learn([loan], START);
    expect(server.getTransaction).toHaveBeenCalledTimes(1);
    expect(server.getEvents).toHaveBeenCalledTimes(1);
  });

  it("starts the search no earlier than the loan or the market", async () => {
    const { server, make } = setup();
    await make().learn([loan], START);
    expect(server.getEvents).toHaveBeenCalledWith(expect.objectContaining({ startLedger: 925 }));
    const old = setup();
    await old.make().learn([{ ...loan, notBefore: 0 }], START);
    expect(old.server.getEvents).toHaveBeenCalledWith(expect.objectContaining({ startLedger: 10 }));
  });

  it("reads again a closing that an earlier reader saved as a negative payment", () => {
    const storage = memoryStorage();
    const other = contractFrom("other escrow");
    const saved = [
      [loan.escrow, "paid-by-cash", "-20000000000"],
      [other, "repaid", "801"],
    ];
    storage.setItem(`${APP_STORAGE_PREFIX}testnet.desk.closings`, JSON.stringify(saved));
    const closings = setup(storage).make();
    expect(closings.get(loan.escrow)).toBeNull();
    expect(closings.get(other)).toEqual({ ending: "repaid", paid: 801n, closerFee: 0n });
  });

  it("reads again a closing that an earlier reader saved as paying nothing, before it knew closers' fees", () => {
    const storage = memoryStorage();
    const decayed = contractFrom("decayed escrow");
    const saved = [
      [loan.escrow, "paid-by-cash", "0"],
      [decayed, "paid-by-cash", "0", "0"],
    ];
    storage.setItem(`${APP_STORAGE_PREFIX}testnet.desk.closings`, JSON.stringify(saved));
    const closings = setup(storage).make();
    expect(closings.get(loan.escrow)).toBeNull();
    // Read by this reader: a closing that really repaid nothing stays known.
    expect(closings.get(decayed)).toEqual({ ending: "paid-by-cash", paid: 0n, closerFee: 0n });
  });

  it("knows nothing when the transaction is gone", async () => {
    const { server, make } = setup();
    server.getTransaction.mockResolvedValue({ status: Api.GetTransactionStatus.NOT_FOUND } as never);
    const closings = make();
    await closings.learn([loan], START);
    expect(closings.get(loan.escrow)).toBeNull();
  });

  it("says the closing is gone when the network dropped its transaction after showing its event", async () => {
    const { server, make } = setup();
    server.getTransaction.mockResolvedValue({ status: Api.GetTransactionStatus.NOT_FOUND, oldestLedger: 995 } as never);
    const closings = make();
    await closings.learn([loan], START);
    expect(closings.get(loan.escrow)).toBeNull();
    expect(closings.isGone(loan.escrow)).toBe(true);
  });

  it("does not call a closing gone while the network still keeps its ledger", async () => {
    const { server, make } = setup();
    server.getTransaction.mockResolvedValue({ status: Api.GetTransactionStatus.NOT_FOUND, oldestLedger: 1 } as never);
    const closings = make();
    await closings.learn([loan], START);
    expect(closings.isGone(loan.escrow)).toBe(false);
  });

  it("says the closing is gone when the loan could have closed before the oldest ledger the network keeps", async () => {
    const { server, make } = setup();
    // The network keeps ledgers 950 to 1000; the loan could have closed from about ledger 925.
    server.getHealth.mockResolvedValue({ status: "healthy", latestLedger: 1000, oldestLedger: 950 });
    server.getEvents.mockResolvedValue({ events: [], cursor: "", latestLedger: 1000 } as never);
    const closings = make();
    await closings.learn([loan], START);
    expect(server.getEvents).toHaveBeenCalledWith(expect.objectContaining({ startLedger: 970 }));
    expect(server.getTransaction).not.toHaveBeenCalled();
    expect(closings.get(loan.escrow)).toBeNull();
    expect(closings.isGone(loan.escrow)).toBe(true);
  });

  it("keeps looking, and calls nothing gone, when the whole time the loan could have closed is still kept", async () => {
    const { server, make } = setup();
    server.getEvents.mockResolvedValue({ events: [], cursor: "", latestLedger: 1000 } as never);
    const closings = make();
    await closings.learn([loan], START);
    expect(closings.isGone(loan.escrow)).toBe(false);
  });
});
