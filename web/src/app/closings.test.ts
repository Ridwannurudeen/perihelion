import { describe, expect, it, vi } from "vitest";
import { Address as ScAddress, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { Api } from "@stellar/stellar-sdk/rpc";
import { memoryStorage } from "../sandbox/test-support";
import { Closings, closingFrom, type ClosingLoan, type ClosingServer } from "./closings";
import { accountId, appMarket, contractFrom, START } from "./test-support";

const { cash, pool } = appMarket().contracts;
const loan: ClosingLoan = {
  escrow: contractFrom("escrow"),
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
    expect(closingFrom(REPAID, loan, cash, pool)).toEqual({ ending: "repaid", paid: 801n });
  });

  it("is repaid when the buyer's cash could only be set aside", () => {
    const held = event(loan.escrow, [xdr.ScVal.scvSymbol("cash_held")], nativeToScVal(1000n, { type: "i128" }));
    expect(closingFrom([sent(loan.escrow, pool, 801n), held], loan, cash, pool).ending).toBe("repaid");
  });

  it("is paid by the locked cash otherwise, less what the pool gave back", () => {
    const events = [
      sent(loan.escrow, pool, 850n),
      sent(pool, loan.escrow, 49n),
      sent(loan.escrow, pool, 1000n, contractFrom("another asset")),
    ];
    expect(closingFrom(events, loan, cash, pool)).toEqual({ ending: "paid-by-cash", paid: 801n });
  });
});

function setup(storage = memoryStorage()) {
  const server = {
    getHealth: vi.fn(async () => ({ status: "healthy", latestLedger: 1000, oldestLedger: 1 })),
    getEvents: vi.fn(async () => ({
      events: [{ contractId: { contractId: () => loan.escrow }, txHash: "ab" }],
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
    expect(first.get(loan.escrow)).toEqual({ ending: "repaid", paid: 801n });
    const second = make();
    expect(second.get(loan.escrow)).toEqual({ ending: "repaid", paid: 801n });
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

  it("knows nothing when the transaction is gone", async () => {
    const { server, make } = setup();
    server.getTransaction.mockResolvedValue({ status: Api.GetTransactionStatus.NOT_FOUND } as never);
    const closings = make();
    await closings.learn([loan], START);
    expect(closings.get(loan.escrow)).toBeNull();
  });
});
