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




export const CoverError = {
  1: {message:"InvalidParties"},
  2: {message:"InvalidReserve"},
  3: {message:"InvalidAmount"},
  4: {message:"NotEscrow"},
  5: {message:"InsufficientBacking"},
  6: {message:"ExceedsOutstanding"},
  7: {message:"NotAuthorized"},
  8: {message:"NoteBorrowable"},
  9: {message:"NotGovernor"},
  10: {message:"RedeemPending"},
  11: {message:"NoRedeemRequest"},
  12: {message:"RedeemTooEarly"},
  13: {message:"PayoutBelowMin"},
  14: {message:"ZeroPayout"},
  15: {message:"OracleDecimalsTooLow"}
}






export interface Client {
  /**
   * Construct and simulate a loan_at transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The escrow of the market's `index`-th loan, counted from 0 in opening
   * order, or `None` past the last one. Lets anyone list every loan.
   */
  loan_at: ({index}: {index: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Option<string>>>

  /**
   * Construct and simulate a burn_for transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Burn a registered escrow's NOTE and reduce its outstanding count.
   */
  burn_for: ({escrow, amount}: {escrow: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a mint_for transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Mint NOTE to a registered escrow, never more than the GATED it holds.
   */
  mint_for: ({escrow, amount}: {escrow: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a is_escrow transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Whether `escrow` was deployed and registered by this cover.
   */
  is_escrow: ({escrow}: {escrow: string}, options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

  /**
   * Construct and simulate a open_loan transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Deploy a covered-escrow for one loan, register it, and register it as
   * a NOTE holder. The buyer and borrower authorize; the cover authorizes
   * its own escrow constructor call. The escrow address is keyed by the
   * buyer's own loan counter, hashed with the buyer's address, so another
   * buyer's loan cannot move it; the market-wide loan count still advances.
   * The issuer must authorize the cover
   * once on GATED to hold the shared redemption pool, and authorize each
   * returned escrow on GATED: one issuer action per loan.
   */
  open_loan: ({borrower, buyer, reserve, maturity}: {borrower: string, buyer: string, reserve: i128, maturity: u64}, options?: MethodOptions) => Promise<AssembledTransaction<string>>

  /**
   * Construct and simulate a outstanding transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The NOTE minted for `escrow` and not yet burned.
   */
  outstanding: ({escrow}: {escrow: string}, options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a fill_auction transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Fill all of a registered escrow's live liquidation auction from the
   * cover's own Blend position in the same `submit` that repays the bid,
   * so the cover never holds debt, then withdraw any NOTE lot. The escrow
   * first sends the cover `amount` cash, at least the scaled bid; Blend
   * refunds the excess repayment and the lot to the escrow, leaving the
   * cover's position empty. From block 400 the bid is zero and Blend
   * refuses a repayment, so the cover fills alone and returns the cash.
   * Only the registered `escrow` may call it.
   */
  fill_auction: ({escrow, amount}: {escrow: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a pool_orphans transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Move an escrow's orphaned NOTE backing into the market-wide redemption
   * pool. Only the registered `escrow` may call it. The cover computes the
   * orphan count itself from the escrow's pool position and outstanding
   * NOTE; `gated_amount` is the GATED the escrow moved to the cover for
   * those orphans.
   */
  pool_orphans: ({escrow, gated_amount}: {escrow: string, gated_amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a pooled_gated transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The GATED backing the shared redemption pool.
   */
  pooled_gated: (options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a pooled_notes transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The orphaned NOTE in the shared redemption pool.
   */
  pooled_notes: (options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a cancel_redeem transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Cancel `holder`'s pending redemption and restore the burned NOTE.
   */
  cancel_redeem: ({holder}: {holder: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a request_redeem transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Start redeeming `amount` NOTE from `holder`: burn it immediately and
   * reserve up to `amount` of the pool's unrequested NOTE. The payout is
   * fixed only when `complete_redeem` runs after one day of ledgers, at
   * which point it must be at least `min_payout` and above zero.
   */
  request_redeem: ({holder, amount, min_payout}: {holder: string, amount: i128, min_payout: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a complete_redeem transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Complete `holder`'s pending redemption after the delay. Anyone may
   * call it; the GATED always pays `holder`. The payout is
   * `amount * pooled_gated / pooled_notes`, rounded down, where
   * `pooled_gated` is capped by the GATED the cover actually holds and
   * `pooled_notes` still counts pending requests.
   */
  complete_redeem: ({holder}: {holder: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a register_redeemer transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Register `holder` to hold and receive NOTE out of the pool, only if the
   * issuer has authorized the holder on GATED.
   */
  register_redeemer: ({holder}: {holder: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {pool, gated, note, cash, governor, escrow_wasm_hash}: {pool: string, gated: string, note: string, cash: string, governor: string, escrow_wasm_hash: Buffer},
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
    return ContractClient.deploy({pool, gated, note, cash, governor, escrow_wasm_hash}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAABAAAAAAAAAAAAAAACkNvdmVyRXJyb3IAAAAAAA8AAAAAAAAADkludmFsaWRQYXJ0aWVzAAAAAAABAAAAAAAAAA5JbnZhbGlkUmVzZXJ2ZQAAAAAAAgAAAAAAAAANSW52YWxpZEFtb3VudAAAAAAAAAMAAAAAAAAACU5vdEVzY3JvdwAAAAAAAAQAAAAAAAAAE0luc3VmZmljaWVudEJhY2tpbmcAAAAABQAAAAAAAAASRXhjZWVkc091dHN0YW5kaW5nAAAAAAAGAAAAAAAAAA1Ob3RBdXRob3JpemVkAAAAAAAABwAAAAAAAAAOTm90ZUJvcnJvd2FibGUAAAAAAAgAAAAAAAAAC05vdEdvdmVybm9yAAAAAAkAAAAAAAAADVJlZGVlbVBlbmRpbmcAAAAAAAAKAAAAAAAAAA9Ob1JlZGVlbVJlcXVlc3QAAAAACwAAAAAAAAAOUmVkZWVtVG9vRWFybHkAAAAAAAwAAAAAAAAADlBheW91dEJlbG93TWluAAAAAAANAAAAAAAAAApaZXJvUGF5b3V0AAAAAAAOAAAAAAAAABRPcmFjbGVEZWNpbWFsc1Rvb0xvdwAAAA8=",
        "AAAABQAAAAAAAAAAAAAACkxvYW5GdW5kZWQAAAAAAAEAAAALbG9hbl9mdW5kZWQAAAAABQAAAAAAAAAGZXNjcm93AAAAAAATAAAAAQAAAAAAAAAIYm9ycm93ZXIAAAATAAAAAAAAAAAAAAAFYnV5ZXIAAAAAAAATAAAAAAAAAAAAAAAHcmVzZXJ2ZQAAAAALAAAAAAAAAAAAAAAIbWF0dXJpdHkAAAAGAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAADU9ycGhhbnNQb29sZWQAAAAAAAABAAAADm9ycGhhbnNfcG9vbGVkAAAAAAADAAAAAAAAAAZlc2Nyb3cAAAAAABMAAAABAAAAAAAAAAVub3RlcwAAAAAAAAsAAAAAAAAAAAAAAAVnYXRlZAAAAAAAAAsAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAD1JlZGVlbUNhbmNlbGxlZAAAAAABAAAAEHJlZGVlbV9jYW5jZWxsZWQAAAACAAAAAAAAAAZob2xkZXIAAAAAABMAAAABAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAAAA==",
        "AAAABQAAAAAAAAAAAAAAD1JlZGVlbUNvbXBsZXRlZAAAAAABAAAAEHJlZGVlbV9jb21wbGV0ZWQAAAACAAAAAAAAAAZob2xkZXIAAAAAABMAAAABAAAAAAAAAAZwYXlvdXQAAAAAAAsAAAAAAAAAAA==",
        "AAAABQAAAAAAAAAAAAAAD1JlZGVlbVJlcXVlc3RlZAAAAAABAAAAEHJlZGVlbV9yZXF1ZXN0ZWQAAAAEAAAAAAAAAAZob2xkZXIAAAAAABMAAAABAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAAAAAAAAptaW5fcGF5b3V0AAAAAAALAAAAAAAAAAAAAAAMcmVhZHlfbGVkZ2VyAAAABAAAAAAAAAAC",
        "AAAAAAAAAIZUaGUgZXNjcm93IG9mIHRoZSBtYXJrZXQncyBgaW5kZXhgLXRoIGxvYW4sIGNvdW50ZWQgZnJvbSAwIGluIG9wZW5pbmcKb3JkZXIsIG9yIGBOb25lYCBwYXN0IHRoZSBsYXN0IG9uZS4gTGV0cyBhbnlvbmUgbGlzdCBldmVyeSBsb2FuLgAAAAAAB2xvYW5fYXQAAAAAAQAAAAAAAAAFaW5kZXgAAAAAAAAGAAAAAQAAA+gAAAAT",
        "AAAAAAAAAEFCdXJuIGEgcmVnaXN0ZXJlZCBlc2Nyb3cncyBOT1RFIGFuZCByZWR1Y2UgaXRzIG91dHN0YW5kaW5nIGNvdW50LgAAAAAAAAhidXJuX2ZvcgAAAAIAAAAAAAAABmVzY3JvdwAAAAAAEwAAAAAAAAAGYW1vdW50AAAAAAALAAAAAA==",
        "AAAAAAAAAEVNaW50IE5PVEUgdG8gYSByZWdpc3RlcmVkIGVzY3JvdywgbmV2ZXIgbW9yZSB0aGFuIHRoZSBHQVRFRCBpdCBob2xkcy4AAAAAAAAIbWludF9mb3IAAAACAAAAAAAAAAZlc2Nyb3cAAAAAABMAAAAAAAAABmFtb3VudAAAAAAACwAAAAA=",
        "AAAAAAAAADtXaGV0aGVyIGBlc2Nyb3dgIHdhcyBkZXBsb3llZCBhbmQgcmVnaXN0ZXJlZCBieSB0aGlzIGNvdmVyLgAAAAAJaXNfZXNjcm93AAAAAAAAAQAAAAAAAAAGZXNjcm93AAAAAAATAAAAAQAAAAE=",
        "AAAAAAAAAfxEZXBsb3kgYSBjb3ZlcmVkLWVzY3JvdyBmb3Igb25lIGxvYW4sIHJlZ2lzdGVyIGl0LCBhbmQgcmVnaXN0ZXIgaXQgYXMKYSBOT1RFIGhvbGRlci4gVGhlIGJ1eWVyIGFuZCBib3Jyb3dlciBhdXRob3JpemU7IHRoZSBjb3ZlciBhdXRob3JpemVzCml0cyBvd24gZXNjcm93IGNvbnN0cnVjdG9yIGNhbGwuIFRoZSBlc2Nyb3cgYWRkcmVzcyBpcyBrZXllZCBieSB0aGUKYnV5ZXIncyBvd24gbG9hbiBjb3VudGVyLCBoYXNoZWQgd2l0aCB0aGUgYnV5ZXIncyBhZGRyZXNzLCBzbyBhbm90aGVyCmJ1eWVyJ3MgbG9hbiBjYW5ub3QgbW92ZSBpdDsgdGhlIG1hcmtldC13aWRlIGxvYW4gY291bnQgc3RpbGwgYWR2YW5jZXMuClRoZSBpc3N1ZXIgbXVzdCBhdXRob3JpemUgdGhlIGNvdmVyCm9uY2Ugb24gR0FURUQgdG8gaG9sZCB0aGUgc2hhcmVkIHJlZGVtcHRpb24gcG9vbCwgYW5kIGF1dGhvcml6ZSBlYWNoCnJldHVybmVkIGVzY3JvdyBvbiBHQVRFRDogb25lIGlzc3VlciBhY3Rpb24gcGVyIGxvYW4uAAAACW9wZW5fbG9hbgAAAAAAAAQAAAAAAAAACGJvcnJvd2VyAAAAEwAAAAAAAAAFYnV5ZXIAAAAAAAATAAAAAAAAAAdyZXNlcnZlAAAAAAsAAAAAAAAACG1hdHVyaXR5AAAABgAAAAEAAAAT",
        "AAAAAAAAADBUaGUgTk9URSBtaW50ZWQgZm9yIGBlc2Nyb3dgIGFuZCBub3QgeWV0IGJ1cm5lZC4AAAALb3V0c3RhbmRpbmcAAAAAAQAAAAAAAAAGZXNjcm93AAAAAAATAAAAAQAAAAs=",
        "AAAAAAAAAgVGaWxsIGFsbCBvZiBhIHJlZ2lzdGVyZWQgZXNjcm93J3MgbGl2ZSBsaXF1aWRhdGlvbiBhdWN0aW9uIGZyb20gdGhlCmNvdmVyJ3Mgb3duIEJsZW5kIHBvc2l0aW9uIGluIHRoZSBzYW1lIGBzdWJtaXRgIHRoYXQgcmVwYXlzIHRoZSBiaWQsCnNvIHRoZSBjb3ZlciBuZXZlciBob2xkcyBkZWJ0LCB0aGVuIHdpdGhkcmF3IGFueSBOT1RFIGxvdC4gVGhlIGVzY3JvdwpmaXJzdCBzZW5kcyB0aGUgY292ZXIgYGFtb3VudGAgY2FzaCwgYXQgbGVhc3QgdGhlIHNjYWxlZCBiaWQ7IEJsZW5kCnJlZnVuZHMgdGhlIGV4Y2VzcyByZXBheW1lbnQgYW5kIHRoZSBsb3QgdG8gdGhlIGVzY3JvdywgbGVhdmluZyB0aGUKY292ZXIncyBwb3NpdGlvbiBlbXB0eS4gRnJvbSBibG9jayA0MDAgdGhlIGJpZCBpcyB6ZXJvIGFuZCBCbGVuZApyZWZ1c2VzIGEgcmVwYXltZW50LCBzbyB0aGUgY292ZXIgZmlsbHMgYWxvbmUgYW5kIHJldHVybnMgdGhlIGNhc2guCk9ubHkgdGhlIHJlZ2lzdGVyZWQgYGVzY3Jvd2AgbWF5IGNhbGwgaXQuAAAAAAAADGZpbGxfYXVjdGlvbgAAAAIAAAAAAAAABmVzY3JvdwAAAAAAEwAAAAAAAAAGYW1vdW50AAAAAAALAAAAAA==",
        "AAAAAAAAASRNb3ZlIGFuIGVzY3JvdydzIG9ycGhhbmVkIE5PVEUgYmFja2luZyBpbnRvIHRoZSBtYXJrZXQtd2lkZSByZWRlbXB0aW9uCnBvb2wuIE9ubHkgdGhlIHJlZ2lzdGVyZWQgYGVzY3Jvd2AgbWF5IGNhbGwgaXQuIFRoZSBjb3ZlciBjb21wdXRlcyB0aGUKb3JwaGFuIGNvdW50IGl0c2VsZiBmcm9tIHRoZSBlc2Nyb3cncyBwb29sIHBvc2l0aW9uIGFuZCBvdXRzdGFuZGluZwpOT1RFOyBgZ2F0ZWRfYW1vdW50YCBpcyB0aGUgR0FURUQgdGhlIGVzY3JvdyBtb3ZlZCB0byB0aGUgY292ZXIgZm9yCnRob3NlIG9ycGhhbnMuAAAADHBvb2xfb3JwaGFucwAAAAIAAAAAAAAABmVzY3JvdwAAAAAAEwAAAAAAAAAMZ2F0ZWRfYW1vdW50AAAACwAAAAA=",
        "AAAAAAAAAC1UaGUgR0FURUQgYmFja2luZyB0aGUgc2hhcmVkIHJlZGVtcHRpb24gcG9vbC4AAAAAAAAMcG9vbGVkX2dhdGVkAAAAAAAAAAEAAAAL",
        "AAAAAAAAADBUaGUgb3JwaGFuZWQgTk9URSBpbiB0aGUgc2hhcmVkIHJlZGVtcHRpb24gcG9vbC4AAAAMcG9vbGVkX25vdGVzAAAAAAAAAAEAAAAL",
        "AAAAAAAAAAAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAYAAAAAAAAABHBvb2wAAAATAAAAAAAAAAVnYXRlZAAAAAAAABMAAAAAAAAABG5vdGUAAAATAAAAAAAAAARjYXNoAAAAEwAAAAAAAAAIZ292ZXJub3IAAAATAAAAAAAAABBlc2Nyb3dfd2FzbV9oYXNoAAAD7gAAACAAAAAA",
        "AAAAAAAAAEFDYW5jZWwgYGhvbGRlcmAncyBwZW5kaW5nIHJlZGVtcHRpb24gYW5kIHJlc3RvcmUgdGhlIGJ1cm5lZCBOT1RFLgAAAAAAAA1jYW5jZWxfcmVkZWVtAAAAAAAAAQAAAAAAAAAGaG9sZGVyAAAAAAATAAAAAA==",
        "AAAAAAAAAQpTdGFydCByZWRlZW1pbmcgYGFtb3VudGAgTk9URSBmcm9tIGBob2xkZXJgOiBidXJuIGl0IGltbWVkaWF0ZWx5IGFuZApyZXNlcnZlIHVwIHRvIGBhbW91bnRgIG9mIHRoZSBwb29sJ3MgdW5yZXF1ZXN0ZWQgTk9URS4gVGhlIHBheW91dCBpcwpmaXhlZCBvbmx5IHdoZW4gYGNvbXBsZXRlX3JlZGVlbWAgcnVucyBhZnRlciBvbmUgZGF5IG9mIGxlZGdlcnMsIGF0CndoaWNoIHBvaW50IGl0IG11c3QgYmUgYXQgbGVhc3QgYG1pbl9wYXlvdXRgIGFuZCBhYm92ZSB6ZXJvLgAAAAAADnJlcXVlc3RfcmVkZWVtAAAAAAADAAAAAAAAAAZob2xkZXIAAAAAABMAAAAAAAAABmFtb3VudAAAAAAACwAAAAAAAAAKbWluX3BheW91dAAAAAAACwAAAAA=",
        "AAAAAAAAASZDb21wbGV0ZSBgaG9sZGVyYCdzIHBlbmRpbmcgcmVkZW1wdGlvbiBhZnRlciB0aGUgZGVsYXkuIEFueW9uZSBtYXkKY2FsbCBpdDsgdGhlIEdBVEVEIGFsd2F5cyBwYXlzIGBob2xkZXJgLiBUaGUgcGF5b3V0IGlzCmBhbW91bnQgKiBwb29sZWRfZ2F0ZWQgLyBwb29sZWRfbm90ZXNgLCByb3VuZGVkIGRvd24sIHdoZXJlCmBwb29sZWRfZ2F0ZWRgIGlzIGNhcHBlZCBieSB0aGUgR0FURUQgdGhlIGNvdmVyIGFjdHVhbGx5IGhvbGRzIGFuZApgcG9vbGVkX25vdGVzYCBzdGlsbCBjb3VudHMgcGVuZGluZyByZXF1ZXN0cy4AAAAAAA9jb21wbGV0ZV9yZWRlZW0AAAAAAQAAAAAAAAAGaG9sZGVyAAAAAAATAAAAAA==",
        "AAAAAAAAAHJSZWdpc3RlciBgaG9sZGVyYCB0byBob2xkIGFuZCByZWNlaXZlIE5PVEUgb3V0IG9mIHRoZSBwb29sLCBvbmx5IGlmIHRoZQppc3N1ZXIgaGFzIGF1dGhvcml6ZWQgdGhlIGhvbGRlciBvbiBHQVRFRC4AAAAAABFyZWdpc3Rlcl9yZWRlZW1lcgAAAAAAAAEAAAAAAAAABmhvbGRlcgAAAAAAEwAAAAA=" ]),
      options
    )
  }
  public readonly fromJSON = {
    loan_at: this.txFromJSON<Option<string>>,
        burn_for: this.txFromJSON<null>,
        mint_for: this.txFromJSON<null>,
        is_escrow: this.txFromJSON<boolean>,
        open_loan: this.txFromJSON<string>,
        outstanding: this.txFromJSON<i128>,
        fill_auction: this.txFromJSON<null>,
        pool_orphans: this.txFromJSON<null>,
        pooled_gated: this.txFromJSON<i128>,
        pooled_notes: this.txFromJSON<i128>,
        cancel_redeem: this.txFromJSON<null>,
        request_redeem: this.txFromJSON<null>,
        complete_redeem: this.txFromJSON<null>,
        register_redeemer: this.txFromJSON<null>
  }
}