import {
  Account,
  Address,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";

export interface DemoStepIds {
  buyer: string;
  borrower: string;
  bidder: string;
  admin: string;
  cover: string;
  controller: string;
  oracle: string;
  pool: string;
  usdc: string;
  note: string;
  escrowA: string;
  escrowB: string;
}

const address = (value: string): xdr.ScVal => new Address(value).toScVal();
const i128 = (value: bigint): xdr.ScVal => nativeToScVal(value, { type: "i128" });

function request(type: number, target: string): xdr.ScVal {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("address"), val: address(target) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("amount"), val: i128(1n) }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("request_type"),
        val: nativeToScVal(type, { type: "u32" }),
      }),
    ]),
  ]);
}

/** Envelopes for the loan steps of a demo run, in the order the demo sends them. */
export function demoStepEnvelopes(passphrase: string, ids: DemoStepIds) {
  let sequence = 0;
  const call = (source: string, contract: string, fn: string, args: xdr.ScVal[] = []): string => {
    sequence += 1;
    return new TransactionBuilder(new Account(source, String(sequence)), {
      fee: "100",
      networkPassphrase: passphrase,
    })
      .addOperation(Operation.invokeContractFunction({ contract, function: fn, args }))
      .setTimeout(0)
      .build()
      .toEnvelope()
      .toXDR("base64");
  };
  const submit = (type: number, target: string): string =>
    call(ids.bidder, ids.pool, "submit", [
      address(ids.bidder),
      address(ids.bidder),
      address(ids.bidder),
      request(type, target),
    ]);
  // Both fixture loans: 20 USDC reserve, 20 GATED collateral, 17 USDC borrowed.
  const openLoan = (): string =>
    call(ids.buyer, ids.cover, "open_loan", [
      address(ids.borrower),
      address(ids.buyer),
      i128(200_000_000n),
      nativeToScVal(1_798_000_000n, { type: "u64" }),
    ]);
  const borrow = (escrow: string): string =>
    call(ids.borrower, escrow, "open", [i128(200_000_000n), i128(170_000_000n)]);
  const authorize = (escrow: string): string =>
    call(ids.buyer, ids.controller, "authorize_escrow", [address(ids.cover), address(escrow)]);
  return {
    aOpen: openLoan(),
    aAuthorize: authorize(ids.escrowA),
    aBorrow: borrow(ids.escrowA),
    aRepay: call(ids.borrower, ids.escrowA, "repay"),
    bOpen: openLoan(),
    bAuthorize: authorize(ids.escrowB),
    bBorrow: borrow(ids.escrowB),
    priceDrop: call(ids.admin, ids.oracle, "set_price_stable", [
      xdr.ScVal.scvVec([i128(100n), i128(90n)]),
    ]),
    auction: call(ids.admin, ids.pool, "new_auction", [
      nativeToScVal(0, { type: "u32" }),
      address(ids.escrowB),
    ]),
    bidderSupply: submit(2, ids.usdc),
    bFill: submit(6, ids.escrowB),
    bClaim: call(ids.buyer, ids.escrowB, "claim"),
    bidderAuthorize: call(ids.admin, ids.controller, "set_authorized", [
      address(ids.bidder),
      nativeToScVal(true),
    ]),
    bidderRegister: call(ids.bidder, ids.cover, "register_redeemer", [address(ids.bidder)]),
    bidderWithdraw: submit(3, ids.note),
  };
}
