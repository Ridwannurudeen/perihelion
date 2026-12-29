import { Buffer } from "buffer";
import { Address } from "@stellar/stellar-sdk";
import {
  AssembledTransaction,
  Client as ContractClient,
  ClientOptions as ContractClientOptions,
  MethodOptions,
  Result,
  Spec as ContractSpec,
} from "@stellar/stellar-sdk/contract";
import type {
  u32,
  i32,
  u64,
  i64,
  u128,
  i128,
  u256,
  i256,
  Option,
  Timepoint,
  Duration,
} from "@stellar/stellar-sdk/contract";
export * from "@stellar/stellar-sdk";
export * as contract from "@stellar/stellar-sdk/contract";
export * as rpc from "@stellar/stellar-sdk/rpc";

if (typeof window !== "undefined") {
  //@ts-ignore Buffer exists
  window.Buffer = window.Buffer || Buffer;
}





export interface Loan {
  borrowed: i128;
  borrower: string;
  buyer: string;
  cash: string;
  collateral_amount: i128;
  cover: string;
  gated: string;
  maturity: u64;
  note: string;
  pool: string;
  reserve: i128;
  status: Status;
}


/**
 * Cash the escrow owes a closer or the borrower because the buyer's deposit
 * could not leave Blend when it was due. Paid before the buyer's cash.
 */
export interface Owed {
  amount: i128;
  to: string;
}

export enum Status {
  Funded = 0,
  Open = 1,
  Settled = 2,
}






export const EscrowError = {
  1: {message:"WrongState"},
  2: {message:"ReserveBelowLoan"},
  3: {message:"NotSettleable"},
  4: {message:"NothingToClaim"},
  5: {message:"TopupTooLow"},
  6: {message:"MaxBelowDebt"},
  7: {message:"NoteBorrowable"},
  8: {message:"AuctionDecaying"},
  9: {message:"SyncBlocked"},
  20: {message:"PositionNotEmpty"},
  21: {message:"LoanMatured"},
  22: {message:"ReserveBelowCeiling"},
  23: {message:"NoPrice"},
  24: {message:"PoolIlliquid"}
}





export interface Client {
  /**
   * Construct and simulate a loan transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  loan: (options?: MethodOptions) => Promise<AssembledTransaction<Loan>>

  /**
   * Construct and simulate a open transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The borrower deposits GATED, the cover mints NOTE, and one `submit`
   * deposits the reserve as supply, posts the NOTE and borrows. Refuses a
   * draw above the reserve and a reserve below the debt ceiling.
   */
  open: ({collateral_amount, borrow_amount}: {collateral_amount: i128, borrow_amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a owed transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Cash owed to a closer or the borrower, if any.
   */
  owed: (options?: MethodOptions) => Promise<AssembledTransaction<Option<Owed>>>

  /**
   * Construct and simulate a claim transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The buyer pulls the GATED above outstanding NOTE and the borrower's
   * deferred collateral, and its cash: liquid, plus any deposit Blend now
   * lets out, after paying what is owed. Cash owed to a payee that cannot
   * receive it yet stays in the escrow; the buyer gets the rest. Fails only
   * when nothing moves.
   */
  claim: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a repay transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The borrower closes the loan with up to `max_amount` of its own cash.
   * The deposit comes back to the buyer as far as Blend lets it out now;
   * the rest stays in Blend for `claim`. The borrower's unused cash is
   * returned, or owed if Blend kept it.
   */
  repay: ({max_amount}: {max_amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a cancel transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The buyer recovers the reserve from a loan that was funded but never
   * opened. Nothing was deposited yet.
   */
  cancel: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a settle transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Close the loan from the buyer's deposit. Anyone may call it once a
   * liquidation auction is live, the loan has matured, the escrow has no
   * Blend debt, or the shares are gone; the borrower may call it at any
   * time. `max_topup` is the most the caller pays toward the debt, as in
   * `covered-escrow`; it is pulled once and the unused part refunded, at
   * once or as owed cash when Blend keeps the deposit. A caller other
   * than the borrower or the buyer earns `CLOSER_FEE_BPS` of the debt the
   * closing repaid, from the buyer's cash above it and within its cap.
   */
  settle: ({caller, max_topup}: {caller: string, max_topup: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a ceiling transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The debt ceiling `open` checks for `collateral_amount` at today's
   * prices and factors.
   */
  ceiling: ({collateral_amount}: {collateral_amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a deposit transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The buyer's deposit in Blend now, in cash.
   */
  deposit: (options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a release transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * After closing, withdraw any deposit Blend now lets out and pay owed
   * cash first. Anyone may call it. Returns the amount still owed.
   */
  release: (options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a sync_orphans transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Bring any orphaned NOTE backing into the cover's shared redemption pool.
   */
  sync_orphans: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a withdraw_gated transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pull the borrower's deferred GATED after repayment.
   */
  withdraw_gated: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {cover, pool, gated, note, cash, borrower, buyer, reserve, maturity}: {cover: string, pool: string, gated: string, note: string, cash: string, borrower: string, buyer: string, reserve: i128, maturity: u64},
    /** Options for initializing a Client as well as for calling a method, with extras specific to deploying. */
    options: MethodOptions &
      Omit<ContractClientOptions, "contractId"> & {
        /** The hash of the Wasm blob, which must already be installed on-chain. */
        wasmHash: Buffer | string;
        /** Salt used to generate the contract's ID. Passed through to {@link Operation.createCustomContract}. Default: random. */
        salt?: Buffer | Uint8Array;
        /** The format used to decode `wasmHash`, if it's provided as a string. */
        format?: "hex" | "base64";
      }
  ): Promise<AssembledTransaction<T>> {
    return ContractClient.deploy({cover, pool, gated, note, cash, borrower, buyer, reserve, maturity}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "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",
        "AAAABQAAAAAAAAAAAAAADkdhdGVkV2l0aGRyYXduAAAAAAABAAAAD2dhdGVkX3dpdGhkcmF3bgAAAAACAAAAAAAAAAhib3Jyb3dlcgAAABMAAAABAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAAAA==",
        "AAAABQAAAAAAAAAAAAAAEUJvcnJvd2VyR2F0ZWRIZWxkAAAAAAAAAQAAABNib3Jyb3dlcl9nYXRlZF9oZWxkAAAAAAIAAAAAAAAACGJvcnJvd2VyAAAAEwAAAAEAAAAAAAAABmFtb3VudAAAAAAACwAAAAAAAAAA",
        "AAAAAAAAAAAAAAAEbG9hbgAAAAAAAAABAAAH0AAAAARMb2Fu",
        "AAAAAAAAAMZUaGUgYm9ycm93ZXIgZGVwb3NpdHMgR0FURUQsIHRoZSBjb3ZlciBtaW50cyBOT1RFLCBhbmQgb25lIGBzdWJtaXRgCmRlcG9zaXRzIHRoZSByZXNlcnZlIGFzIHN1cHBseSwgcG9zdHMgdGhlIE5PVEUgYW5kIGJvcnJvd3MuIFJlZnVzZXMgYQpkcmF3IGFib3ZlIHRoZSByZXNlcnZlIGFuZCBhIHJlc2VydmUgYmVsb3cgdGhlIGRlYnQgY2VpbGluZy4AAAAAAARvcGVuAAAAAgAAAAAAAAARY29sbGF0ZXJhbF9hbW91bnQAAAAAAAALAAAAAAAAAA1ib3Jyb3dfYW1vdW50AAAAAAAACwAAAAA=",
        "AAAAAAAAAC5DYXNoIG93ZWQgdG8gYSBjbG9zZXIgb3IgdGhlIGJvcnJvd2VyLCBpZiBhbnkuAAAAAAAEb3dlZAAAAAAAAAABAAAD6AAAB9AAAAAET3dlZA==",
        "AAAAAAAAAStUaGUgYnV5ZXIgcHVsbHMgdGhlIEdBVEVEIGFib3ZlIG91dHN0YW5kaW5nIE5PVEUgYW5kIHRoZSBib3Jyb3dlcidzCmRlZmVycmVkIGNvbGxhdGVyYWwsIGFuZCBpdHMgY2FzaDogbGlxdWlkLCBwbHVzIGFueSBkZXBvc2l0IEJsZW5kIG5vdwpsZXRzIG91dCwgYWZ0ZXIgcGF5aW5nIHdoYXQgaXMgb3dlZC4gQ2FzaCBvd2VkIHRvIGEgcGF5ZWUgdGhhdCBjYW5ub3QKcmVjZWl2ZSBpdCB5ZXQgc3RheXMgaW4gdGhlIGVzY3JvdzsgdGhlIGJ1eWVyIGdldHMgdGhlIHJlc3QuIEZhaWxzIG9ubHkKd2hlbiBub3RoaW5nIG1vdmVzLgAAAAAFY2xhaW0AAAAAAAAAAAAAAA==",
        "AAAAAAAAAPFUaGUgYm9ycm93ZXIgY2xvc2VzIHRoZSBsb2FuIHdpdGggdXAgdG8gYG1heF9hbW91bnRgIG9mIGl0cyBvd24gY2FzaC4KVGhlIGRlcG9zaXQgY29tZXMgYmFjayB0byB0aGUgYnV5ZXIgYXMgZmFyIGFzIEJsZW5kIGxldHMgaXQgb3V0IG5vdzsKdGhlIHJlc3Qgc3RheXMgaW4gQmxlbmQgZm9yIGBjbGFpbWAuIFRoZSBib3Jyb3dlcidzIHVudXNlZCBjYXNoIGlzCnJldHVybmVkLCBvciBvd2VkIGlmIEJsZW5kIGtlcHQgaXQuAAAAAAAABXJlcGF5AAAAAAAAAQAAAAAAAAAKbWF4X2Ftb3VudAAAAAAACwAAAAA=",
        "AAAAAAAAAGdUaGUgYnV5ZXIgcmVjb3ZlcnMgdGhlIHJlc2VydmUgZnJvbSBhIGxvYW4gdGhhdCB3YXMgZnVuZGVkIGJ1dCBuZXZlcgpvcGVuZWQuIE5vdGhpbmcgd2FzIGRlcG9zaXRlZCB5ZXQuAAAAAAZjYW5jZWwAAAAAAAAAAAAA",
        "AAAAAAAAAiBDbG9zZSB0aGUgbG9hbiBmcm9tIHRoZSBidXllcidzIGRlcG9zaXQuIEFueW9uZSBtYXkgY2FsbCBpdCBvbmNlIGEKbGlxdWlkYXRpb24gYXVjdGlvbiBpcyBsaXZlLCB0aGUgbG9hbiBoYXMgbWF0dXJlZCwgdGhlIGVzY3JvdyBoYXMgbm8KQmxlbmQgZGVidCwgb3IgdGhlIHNoYXJlcyBhcmUgZ29uZTsgdGhlIGJvcnJvd2VyIG1heSBjYWxsIGl0IGF0IGFueQp0aW1lLiBgbWF4X3RvcHVwYCBpcyB0aGUgbW9zdCB0aGUgY2FsbGVyIHBheXMgdG93YXJkIHRoZSBkZWJ0LCBhcyBpbgpgY292ZXJlZC1lc2Nyb3dgOyBpdCBpcyBwdWxsZWQgb25jZSBhbmQgdGhlIHVudXNlZCBwYXJ0IHJlZnVuZGVkLCBhdApvbmNlIG9yIGFzIG93ZWQgY2FzaCB3aGVuIEJsZW5kIGtlZXBzIHRoZSBkZXBvc2l0LiBBIGNhbGxlciBvdGhlcgp0aGFuIHRoZSBib3Jyb3dlciBvciB0aGUgYnV5ZXIgZWFybnMgYENMT1NFUl9GRUVfQlBTYCBvZiB0aGUgZGVidCB0aGUKY2xvc2luZyByZXBhaWQsIGZyb20gdGhlIGJ1eWVyJ3MgY2FzaCBhYm92ZSBpdCBhbmQgd2l0aGluIGl0cyBjYXAuAAAABnNldHRsZQAAAAAAAgAAAAAAAAAGY2FsbGVyAAAAAAATAAAAAAAAAAltYXhfdG9wdXAAAAAAAAALAAAAAA==",
        "AAAAAAAAAFVUaGUgZGVidCBjZWlsaW5nIGBvcGVuYCBjaGVja3MgZm9yIGBjb2xsYXRlcmFsX2Ftb3VudGAgYXQgdG9kYXkncwpwcmljZXMgYW5kIGZhY3RvcnMuAAAAAAAAB2NlaWxpbmcAAAAAAQAAAAAAAAARY29sbGF0ZXJhbF9hbW91bnQAAAAAAAALAAAAAQAAAAs=",
        "AAAAAAAAACpUaGUgYnV5ZXIncyBkZXBvc2l0IGluIEJsZW5kIG5vdywgaW4gY2FzaC4AAAAAAAdkZXBvc2l0AAAAAAAAAAABAAAACw==",
        "AAAAAAAAAIJBZnRlciBjbG9zaW5nLCB3aXRoZHJhdyBhbnkgZGVwb3NpdCBCbGVuZCBub3cgbGV0cyBvdXQgYW5kIHBheSBvd2VkCmNhc2ggZmlyc3QuIEFueW9uZSBtYXkgY2FsbCBpdC4gUmV0dXJucyB0aGUgYW1vdW50IHN0aWxsIG93ZWQuAAAAAAAHcmVsZWFzZQAAAAAAAAAAAQAAAAs=",
        "AAAAAAAAAEhCcmluZyBhbnkgb3JwaGFuZWQgTk9URSBiYWNraW5nIGludG8gdGhlIGNvdmVyJ3Mgc2hhcmVkIHJlZGVtcHRpb24gcG9vbC4AAAAMc3luY19vcnBoYW5zAAAAAAAAAAA=",
        "AAAAAAAAADtUaGUgYnV5ZXIgcmVzZXJ2ZXMgYHJlc2VydmVgIG9mIGBjYXNoYCBmb3IgdGhpcyBsb2FuIGFsb25lLgAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAkAAAAAAAAABWNvdmVyAAAAAAAAEwAAAAAAAAAEcG9vbAAAABMAAAAAAAAABWdhdGVkAAAAAAAAEwAAAAAAAAAEbm90ZQAAABMAAAAAAAAABGNhc2gAAAATAAAAAAAAAAhib3Jyb3dlcgAAABMAAAAAAAAABWJ1eWVyAAAAAAAAEwAAAAAAAAAHcmVzZXJ2ZQAAAAALAAAAAAAAAAhtYXR1cml0eQAAAAYAAAAA",
        "AAAAAAAAADNQdWxsIHRoZSBib3Jyb3dlcidzIGRlZmVycmVkIEdBVEVEIGFmdGVyIHJlcGF5bWVudC4AAAAADndpdGhkcmF3X2dhdGVkAAAAAAAAAAAAAA==" ]),
      options
    )
  }
  public readonly fromJSON = {
    loan: this.txFromJSON<Loan>,
        open: this.txFromJSON<null>,
        owed: this.txFromJSON<Option<Owed>>,
        claim: this.txFromJSON<null>,
        repay: this.txFromJSON<null>,
        cancel: this.txFromJSON<null>,
        settle: this.txFromJSON<null>,
        ceiling: this.txFromJSON<i128>,
        deposit: this.txFromJSON<i128>,
        release: this.txFromJSON<i128>,
        sync_orphans: this.txFromJSON<null>,
        withdraw_gated: this.txFromJSON<null>
  }
}