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
  9: {message:"SyncBlocked"}
}



export interface Client {
  /**
   * Construct and simulate a loan transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  loan: (options?: MethodOptions) => Promise<AssembledTransaction<Loan>>

  /**
   * Construct and simulate a open transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The borrower deposits GATED, the cover mints the same amount of NOTE
   * to the escrow, and the escrow supplies it and borrows USDC in one
   * `submit`. Only once.
   */
  open: ({collateral_amount, borrow_amount}: {collateral_amount: i128, borrow_amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a claim transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The buyer pulls all remaining GATED in the escrow (the excess above
   * any orphaned NOTE's outstanding count and the borrower's deferred
   * collateral) and any unused cash after settlement. Each asset
   * moves only if its releasable amount is positive; it fails only when
   * both are zero. If the issuer has revoked the buyer, the GATED transfer
   * fails harmlessly and the cash is still delivered; the GATED stays
   * locked in the escrow and a `gated_held` event reports the buyer and
   * the amount.
   */
  claim: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a repay transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The borrower closes the loan normally: pays up to `max_amount` of USDC
   * (Blend refunds any excess above the debt to the escrow, which returns
   * it to the borrower), withdraws and burns the NOTE, deleting a live
   * liquidation auction first if there is one, takes back the GATED above
   * any orphaned NOTE, and returns the unused reserve to the buyer.
   */
  repay: ({max_amount}: {max_amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a cancel transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The buyer recovers the reserve from a loan that was funded but never
   * opened. Cancelling settles the escrow so it cannot be opened later.
   */
  cancel: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a settle transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Repay the whole debt and withdraw the NOTE in one `submit`, deleting a
   * live liquidation auction first if there is one, then burn the
   * withdrawn NOTE. If the escrow's cash is below the debt, the caller
   * tops up the shortfall, which must not exceed `max_topup`. GATED stays
   * in the escrow for the buyer's `claim`. Anyone may call it once a
   * liquidation auction is live or the loan has matured; the borrower may
   * call it at any time.
   */
  settle: ({caller, max_topup}: {caller: string, max_topup: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a sync_orphans transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Bring any orphaned NOTE backing into the cover's shared redemption pool.
   * Anyone may call it while the loan is Open or Settled. Fails with
   * `SyncBlocked` if the GATED transfer is rejected.
   */
  sync_orphans: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a withdraw_gated transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pull the borrower's deferred GATED after repayment. If the transfer
   * fails, the entitlement remains available for a later retry.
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
      new ContractSpec([ "AAAAAQAAAAAAAAAAAAAABExvYW4AAAAMAAAAAAAAAAhib3Jyb3dlZAAAAAsAAAAAAAAACGJvcnJvd2VyAAAAEwAAAAAAAAAFYnV5ZXIAAAAAAAATAAAAAAAAAARjYXNoAAAAEwAAAAAAAAARY29sbGF0ZXJhbF9hbW91bnQAAAAAAAALAAAAAAAAAAVjb3ZlcgAAAAAAABMAAAAAAAAABWdhdGVkAAAAAAAAEwAAAAAAAAAIbWF0dXJpdHkAAAAGAAAAAAAAAARub3RlAAAAEwAAAAAAAAAEcG9vbAAAABMAAAAAAAAAB3Jlc2VydmUAAAAACwAAAAAAAAAGc3RhdHVzAAAAAAfQAAAABlN0YXR1cwAA",
        "AAAAAwAAAAAAAAAAAAAABlN0YXR1cwAAAAAAAwAAAAAAAAAGRnVuZGVkAAAAAAAAAAAAAAAAAARPcGVuAAAAAQAAAAAAAAAHU2V0dGxlZAAAAAAC",
        "AAAABQAAAAAAAAAAAAAACENhc2hIZWxkAAAAAQAAAAljYXNoX2hlbGQAAAAAAAACAAAAAAAAAAVidXllcgAAAAAAABMAAAABAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAAAA==",
        "AAAABQAAAAAAAAAAAAAACUdhdGVkSGVsZAAAAAAAAAEAAAAKZ2F0ZWRfaGVsZAAAAAAAAgAAAAAAAAAFYnV5ZXIAAAAAAAATAAAAAQAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAA=",
        "AAAABAAAAAAAAAAAAAAAC0VzY3Jvd0Vycm9yAAAAAAkAAAAAAAAACldyb25nU3RhdGUAAAAAAAEAAAAAAAAAEFJlc2VydmVCZWxvd0xvYW4AAAACAAAAAAAAAA1Ob3RTZXR0bGVhYmxlAAAAAAAAAwAAAAAAAAAOTm90aGluZ1RvQ2xhaW0AAAAAAAQAAAAAAAAAC1RvcHVwVG9vTG93AAAAAAUAAAAAAAAADE1heEJlbG93RGVidAAAAAYAAAAAAAAADk5vdGVCb3Jyb3dhYmxlAAAAAAAHAAAAAAAAAA9BdWN0aW9uRGVjYXlpbmcAAAAACAAAAAAAAAALU3luY0Jsb2NrZWQAAAAACQ==",
        "AAAABQAAAAAAAAAAAAAADkdhdGVkV2l0aGRyYXduAAAAAAABAAAAD2dhdGVkX3dpdGhkcmF3bgAAAAACAAAAAAAAAAhib3Jyb3dlcgAAABMAAAABAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAAAA==",
        "AAAABQAAAAAAAAAAAAAAEUJvcnJvd2VyR2F0ZWRIZWxkAAAAAAAAAQAAABNib3Jyb3dlcl9nYXRlZF9oZWxkAAAAAAIAAAAAAAAACGJvcnJvd2VyAAAAEwAAAAEAAAAAAAAABmFtb3VudAAAAAAACwAAAAAAAAAA",
        "AAAAAAAAAAAAAAAEbG9hbgAAAAAAAAABAAAH0AAAAARMb2Fu",
        "AAAAAAAAAJtUaGUgYm9ycm93ZXIgZGVwb3NpdHMgR0FURUQsIHRoZSBjb3ZlciBtaW50cyB0aGUgc2FtZSBhbW91bnQgb2YgTk9URQp0byB0aGUgZXNjcm93LCBhbmQgdGhlIGVzY3JvdyBzdXBwbGllcyBpdCBhbmQgYm9ycm93cyBVU0RDIGluIG9uZQpgc3VibWl0YC4gT25seSBvbmNlLgAAAAAEb3BlbgAAAAIAAAAAAAAAEWNvbGxhdGVyYWxfYW1vdW50AAAAAAAACwAAAAAAAAANYm9ycm93X2Ftb3VudAAAAAAAAAsAAAAA",
        "AAAAAAAAAd9UaGUgYnV5ZXIgcHVsbHMgYWxsIHJlbWFpbmluZyBHQVRFRCBpbiB0aGUgZXNjcm93ICh0aGUgZXhjZXNzIGFib3ZlCmFueSBvcnBoYW5lZCBOT1RFJ3Mgb3V0c3RhbmRpbmcgY291bnQgYW5kIHRoZSBib3Jyb3dlcidzIGRlZmVycmVkCmNvbGxhdGVyYWwpIGFuZCBhbnkgdW51c2VkIGNhc2ggYWZ0ZXIgc2V0dGxlbWVudC4gRWFjaCBhc3NldAptb3ZlcyBvbmx5IGlmIGl0cyByZWxlYXNhYmxlIGFtb3VudCBpcyBwb3NpdGl2ZTsgaXQgZmFpbHMgb25seSB3aGVuCmJvdGggYXJlIHplcm8uIElmIHRoZSBpc3N1ZXIgaGFzIHJldm9rZWQgdGhlIGJ1eWVyLCB0aGUgR0FURUQgdHJhbnNmZXIKZmFpbHMgaGFybWxlc3NseSBhbmQgdGhlIGNhc2ggaXMgc3RpbGwgZGVsaXZlcmVkOyB0aGUgR0FURUQgc3RheXMKbG9ja2VkIGluIHRoZSBlc2Nyb3cgYW5kIGEgYGdhdGVkX2hlbGRgIGV2ZW50IHJlcG9ydHMgdGhlIGJ1eWVyIGFuZAp0aGUgYW1vdW50LgAAAAAFY2xhaW0AAAAAAAAAAAAAAA==",
        "AAAAAAAAAVVUaGUgYm9ycm93ZXIgY2xvc2VzIHRoZSBsb2FuIG5vcm1hbGx5OiBwYXlzIHVwIHRvIGBtYXhfYW1vdW50YCBvZiBVU0RDCihCbGVuZCByZWZ1bmRzIGFueSBleGNlc3MgYWJvdmUgdGhlIGRlYnQgdG8gdGhlIGVzY3Jvdywgd2hpY2ggcmV0dXJucwppdCB0byB0aGUgYm9ycm93ZXIpLCB3aXRoZHJhd3MgYW5kIGJ1cm5zIHRoZSBOT1RFLCBkZWxldGluZyBhIGxpdmUKbGlxdWlkYXRpb24gYXVjdGlvbiBmaXJzdCBpZiB0aGVyZSBpcyBvbmUsIHRha2VzIGJhY2sgdGhlIEdBVEVEIGFib3ZlCmFueSBvcnBoYW5lZCBOT1RFLCBhbmQgcmV0dXJucyB0aGUgdW51c2VkIHJlc2VydmUgdG8gdGhlIGJ1eWVyLgAAAAAAAAVyZXBheQAAAAAAAAEAAAAAAAAACm1heF9hbW91bnQAAAAAAAsAAAAA",
        "AAAAAAAAAIhUaGUgYnV5ZXIgcmVjb3ZlcnMgdGhlIHJlc2VydmUgZnJvbSBhIGxvYW4gdGhhdCB3YXMgZnVuZGVkIGJ1dCBuZXZlcgpvcGVuZWQuIENhbmNlbGxpbmcgc2V0dGxlcyB0aGUgZXNjcm93IHNvIGl0IGNhbm5vdCBiZSBvcGVuZWQgbGF0ZXIuAAAABmNhbmNlbAAAAAAAAAAAAAA=",
        "AAAAAAAAAalSZXBheSB0aGUgd2hvbGUgZGVidCBhbmQgd2l0aGRyYXcgdGhlIE5PVEUgaW4gb25lIGBzdWJtaXRgLCBkZWxldGluZyBhCmxpdmUgbGlxdWlkYXRpb24gYXVjdGlvbiBmaXJzdCBpZiB0aGVyZSBpcyBvbmUsIHRoZW4gYnVybiB0aGUKd2l0aGRyYXduIE5PVEUuIElmIHRoZSBlc2Nyb3cncyBjYXNoIGlzIGJlbG93IHRoZSBkZWJ0LCB0aGUgY2FsbGVyCnRvcHMgdXAgdGhlIHNob3J0ZmFsbCwgd2hpY2ggbXVzdCBub3QgZXhjZWVkIGBtYXhfdG9wdXBgLiBHQVRFRCBzdGF5cwppbiB0aGUgZXNjcm93IGZvciB0aGUgYnV5ZXIncyBgY2xhaW1gLiBBbnlvbmUgbWF5IGNhbGwgaXQgb25jZSBhCmxpcXVpZGF0aW9uIGF1Y3Rpb24gaXMgbGl2ZSBvciB0aGUgbG9hbiBoYXMgbWF0dXJlZDsgdGhlIGJvcnJvd2VyIG1heQpjYWxsIGl0IGF0IGFueSB0aW1lLgAAAAAAAAZzZXR0bGUAAAAAAAIAAAAAAAAABmNhbGxlcgAAAAAAEwAAAAAAAAAJbWF4X3RvcHVwAAAAAAAACwAAAAA=",
        "AAAAAAAAALpCcmluZyBhbnkgb3JwaGFuZWQgTk9URSBiYWNraW5nIGludG8gdGhlIGNvdmVyJ3Mgc2hhcmVkIHJlZGVtcHRpb24gcG9vbC4KQW55b25lIG1heSBjYWxsIGl0IHdoaWxlIHRoZSBsb2FuIGlzIE9wZW4gb3IgU2V0dGxlZC4gRmFpbHMgd2l0aApgU3luY0Jsb2NrZWRgIGlmIHRoZSBHQVRFRCB0cmFuc2ZlciBpcyByZWplY3RlZC4AAAAAAAxzeW5jX29ycGhhbnMAAAAAAAAAAA==",
        "AAAAAAAAADtUaGUgYnV5ZXIgcmVzZXJ2ZXMgYHJlc2VydmVgIG9mIGBjYXNoYCBmb3IgdGhpcyBsb2FuIGFsb25lLgAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAkAAAAAAAAABWNvdmVyAAAAAAAAEwAAAAAAAAAEcG9vbAAAABMAAAAAAAAABWdhdGVkAAAAAAAAEwAAAAAAAAAEbm90ZQAAABMAAAAAAAAABGNhc2gAAAATAAAAAAAAAAhib3Jyb3dlcgAAABMAAAAAAAAABWJ1eWVyAAAAAAAAEwAAAAAAAAAHcmVzZXJ2ZQAAAAALAAAAAAAAAAhtYXR1cml0eQAAAAYAAAAA",
        "AAAAAAAAAH9QdWxsIHRoZSBib3Jyb3dlcidzIGRlZmVycmVkIEdBVEVEIGFmdGVyIHJlcGF5bWVudC4gSWYgdGhlIHRyYW5zZmVyCmZhaWxzLCB0aGUgZW50aXRsZW1lbnQgcmVtYWlucyBhdmFpbGFibGUgZm9yIGEgbGF0ZXIgcmV0cnkuAAAAAA53aXRoZHJhd19nYXRlZAAAAAAAAAAAAAA=" ]),
      options
    )
  }
  public readonly fromJSON = {
    loan: this.txFromJSON<Loan>,
        open: this.txFromJSON<null>,
        claim: this.txFromJSON<null>,
        repay: this.txFromJSON<null>,
        cancel: this.txFromJSON<null>,
        settle: this.txFromJSON<null>,
        sync_orphans: this.txFromJSON<null>,
        withdraw_gated: this.txFromJSON<null>
  }
}