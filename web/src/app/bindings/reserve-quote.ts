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





export interface Quote {
  activation_expiry: u64;
  asset: string;
  borrower: string;
  controller: string;
  cover: string;
  gated: string;
  maturity: u64;
  max_loan: i128;
  min_collateral: i128;
  min_proceeds: i128;
  note: string;
  pool: string;
  premium: i128;
  provider: string;
  reserve: i128;
}


export interface Market {
  asset: string;
  controller: string;
  cover: string;
  gated: string;
  note: string;
  pool: string;
}

export const QuoteError = {
  1: {message:"InvalidParties"},
  2: {message:"InvalidTerms"},
  3: {message:"InvalidAmount"},
  4: {message:"WrongState"},
  5: {message:"Expired"},
  6: {message:"CollateralBelowMin"},
  7: {message:"LoanAboveMax"},
  8: {message:"ProceedsBelowMin"},
  9: {message:"EscrowMismatch"},
  10: {message:"EscrowTermsMismatch"},
  11: {message:"NotSettled"},
  12: {message:"NothingToRelease"},
  13: {message:"NotAuthorized"}
}


export enum QuoteStatus {
  Active = 0,
  Drawn = 1,
  Cancelled = 2,
}



export interface Client {
  /**
   * Construct and simulate a draw transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Draw the quoted reserve in one atomic call: deploy the covered loan
   * escrow from `cover`, check its terms, open it for `collateral_amount`
   * and `borrow_amount`, and pay `premium` from the borrower to the
   * provider. `escrow` is the expected escrow address, derived from the
   * cover's next loan salt; any other address reverts.
   */
  draw: ({collateral_amount, borrow_amount, escrow}: {collateral_amount: i128, borrow_amount: i128, escrow: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a quote transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The quote's terms.
   */
  quote: (options?: MethodOptions) => Promise<AssembledTransaction<Quote>>

  /**
   * Construct and simulate a cancel transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Revoke an active quote and return its full reserve to the provider.
   * A drawn or already cancelled quote cannot be cancelled.
   */
  cancel: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a escrow transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The claimed loan escrow, once the quote has been drawn.
   */
  escrow: (options?: MethodOptions) => Promise<AssembledTransaction<string>>

  /**
   * Construct and simulate a status transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  status: (options?: MethodOptions) => Promise<AssembledTransaction<QuoteStatus>>

  /**
   * Construct and simulate a release transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * After the drawn loan has settled, collect whatever the frozen escrow
   * currently entitles its buyer to, then forward this contract's full
   * balances to the provider. The escrow's `NothingToClaim` means it holds
   * nothing currently claimable (for example GATED reserved for the
   * borrower's deferred collateral or for outstanding orphaned NOTE), so
   * forwarding balances the quote already holds continues without taking
   * that reserved balance. The provider authorizes it.
   */
  release: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {market, provider, borrower, min_collateral, max_loan, reserve, activation_expiry, maturity, premium, min_proceeds}: {market: Market, provider: string, borrower: string, min_collateral: i128, max_loan: i128, reserve: i128, activation_expiry: u64, maturity: u64, premium: i128, min_proceeds: i128},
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
    return ContractClient.deploy({market, provider, borrower, min_collateral, max_loan, reserve, activation_expiry, maturity, premium, min_proceeds}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAAAQAAAAAAAAAAAAAABVF1b3RlAAAAAAAADwAAAAAAAAARYWN0aXZhdGlvbl9leHBpcnkAAAAAAAAGAAAAAAAAAAVhc3NldAAAAAAAABMAAAAAAAAACGJvcnJvd2VyAAAAEwAAAAAAAAAKY29udHJvbGxlcgAAAAAAEwAAAAAAAAAFY292ZXIAAAAAAAATAAAAAAAAAAVnYXRlZAAAAAAAABMAAAAAAAAACG1hdHVyaXR5AAAABgAAAAAAAAAIbWF4X2xvYW4AAAALAAAAAAAAAA5taW5fY29sbGF0ZXJhbAAAAAAACwAAAAAAAAAMbWluX3Byb2NlZWRzAAAACwAAAAAAAAAEbm90ZQAAABMAAAAAAAAABHBvb2wAAAATAAAAAAAAAAdwcmVtaXVtAAAAAAsAAAAAAAAACHByb3ZpZGVyAAAAEwAAAAAAAAAHcmVzZXJ2ZQAAAAAL",
        "AAAAAQAAAAAAAAAAAAAABk1hcmtldAAAAAAABgAAAAAAAAAFYXNzZXQAAAAAAAATAAAAAAAAAApjb250cm9sbGVyAAAAAAATAAAAAAAAAAVjb3ZlcgAAAAAAABMAAAAAAAAABWdhdGVkAAAAAAAAEwAAAAAAAAAEbm90ZQAAABMAAAAAAAAABHBvb2wAAAAT",
        "AAAABAAAAAAAAAAAAAAAClF1b3RlRXJyb3IAAAAAAA0AAAAAAAAADkludmFsaWRQYXJ0aWVzAAAAAAABAAAAAAAAAAxJbnZhbGlkVGVybXMAAAACAAAAAAAAAA1JbnZhbGlkQW1vdW50AAAAAAAAAwAAAAAAAAAKV3JvbmdTdGF0ZQAAAAAABAAAAAAAAAAHRXhwaXJlZAAAAAAFAAAAAAAAABJDb2xsYXRlcmFsQmVsb3dNaW4AAAAAAAYAAAAAAAAADExvYW5BYm92ZU1heAAAAAcAAAAAAAAAEFByb2NlZWRzQmVsb3dNaW4AAAAIAAAAAAAAAA5Fc2Nyb3dNaXNtYXRjaAAAAAAACQAAAAAAAAATRXNjcm93VGVybXNNaXNtYXRjaAAAAAAKAAAAAAAAAApOb3RTZXR0bGVkAAAAAAALAAAAAAAAABBOb3RoaW5nVG9SZWxlYXNlAAAADAAAAAAAAAANTm90QXV0aG9yaXplZAAAAAAAAA0=",
        "AAAABQAAAAAAAAAAAAAAClF1b3RlRHJhd24AAAAAAAEAAAALcXVvdGVfZHJhd24AAAAABQAAAAAAAAAIYm9ycm93ZXIAAAATAAAAAQAAAAAAAAAGZXNjcm93AAAAAAATAAAAAAAAAAAAAAAKY29sbGF0ZXJhbAAAAAAACwAAAAAAAAAAAAAACGJvcnJvd2VkAAAACwAAAAAAAAAAAAAAB3ByZW1pdW0AAAAACwAAAAAAAAAC",
        "AAAAAwAAAAAAAAAAAAAAC1F1b3RlU3RhdHVzAAAAAAMAAAAAAAAABkFjdGl2ZQAAAAAAAAAAAAAAAAAFRHJhd24AAAAAAAABAAAAAAAAAAlDYW5jZWxsZWQAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAADVF1b3RlUmVsZWFzZWQAAAAAAAABAAAADnF1b3RlX3JlbGVhc2VkAAAAAAADAAAAAAAAAAhwcm92aWRlcgAAABMAAAABAAAAAAAAAARjYXNoAAAACwAAAAAAAAAAAAAABWdhdGVkAAAAAAAACwAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAADlF1b3RlQ2FuY2VsbGVkAAAAAAABAAAAD3F1b3RlX2NhbmNlbGxlZAAAAAACAAAAAAAAAAhwcm92aWRlcgAAABMAAAABAAAAAAAAAAZyZWZ1bmQAAAAAAAsAAAAAAAAAAg==",
        "AAAAAAAAAUBEcmF3IHRoZSBxdW90ZWQgcmVzZXJ2ZSBpbiBvbmUgYXRvbWljIGNhbGw6IGRlcGxveSB0aGUgY292ZXJlZCBsb2FuCmVzY3JvdyBmcm9tIGBjb3ZlcmAsIGNoZWNrIGl0cyB0ZXJtcywgb3BlbiBpdCBmb3IgYGNvbGxhdGVyYWxfYW1vdW50YAphbmQgYGJvcnJvd19hbW91bnRgLCBhbmQgcGF5IGBwcmVtaXVtYCBmcm9tIHRoZSBib3Jyb3dlciB0byB0aGUKcHJvdmlkZXIuIGBlc2Nyb3dgIGlzIHRoZSBleHBlY3RlZCBlc2Nyb3cgYWRkcmVzcywgZGVyaXZlZCBmcm9tIHRoZQpjb3ZlcidzIG5leHQgbG9hbiBzYWx0OyBhbnkgb3RoZXIgYWRkcmVzcyByZXZlcnRzLgAAAARkcmF3AAAAAwAAAAAAAAARY29sbGF0ZXJhbF9hbW91bnQAAAAAAAALAAAAAAAAAA1ib3Jyb3dfYW1vdW50AAAAAAAACwAAAAAAAAAGZXNjcm93AAAAAAATAAAAAA==",
        "AAAAAAAAABJUaGUgcXVvdGUncyB0ZXJtcy4AAAAAAAVxdW90ZQAAAAAAAAAAAAABAAAH0AAAAAVRdW90ZQAAAA==",
        "AAAAAAAAAHtSZXZva2UgYW4gYWN0aXZlIHF1b3RlIGFuZCByZXR1cm4gaXRzIGZ1bGwgcmVzZXJ2ZSB0byB0aGUgcHJvdmlkZXIuCkEgZHJhd24gb3IgYWxyZWFkeSBjYW5jZWxsZWQgcXVvdGUgY2Fubm90IGJlIGNhbmNlbGxlZC4AAAAABmNhbmNlbAAAAAAAAAAAAAA=",
        "AAAAAAAAADdUaGUgY2xhaW1lZCBsb2FuIGVzY3Jvdywgb25jZSB0aGUgcXVvdGUgaGFzIGJlZW4gZHJhd24uAAAAAAZlc2Nyb3cAAAAAAAAAAAABAAAAEw==",
        "AAAAAAAAAAAAAAAGc3RhdHVzAAAAAAAAAAAAAQAAB9AAAAALUXVvdGVTdGF0dXMA",
        "AAAAAAAAActBZnRlciB0aGUgZHJhd24gbG9hbiBoYXMgc2V0dGxlZCwgY29sbGVjdCB3aGF0ZXZlciB0aGUgZnJvemVuIGVzY3JvdwpjdXJyZW50bHkgZW50aXRsZXMgaXRzIGJ1eWVyIHRvLCB0aGVuIGZvcndhcmQgdGhpcyBjb250cmFjdCdzIGZ1bGwKYmFsYW5jZXMgdG8gdGhlIHByb3ZpZGVyLiBUaGUgZXNjcm93J3MgYE5vdGhpbmdUb0NsYWltYCBtZWFucyBpdCBob2xkcwpub3RoaW5nIGN1cnJlbnRseSBjbGFpbWFibGUgKGZvciBleGFtcGxlIEdBVEVEIHJlc2VydmVkIGZvciB0aGUKYm9ycm93ZXIncyBkZWZlcnJlZCBjb2xsYXRlcmFsIG9yIGZvciBvdXRzdGFuZGluZyBvcnBoYW5lZCBOT1RFKSwgc28KZm9yd2FyZGluZyBiYWxhbmNlcyB0aGUgcXVvdGUgYWxyZWFkeSBob2xkcyBjb250aW51ZXMgd2l0aG91dCB0YWtpbmcKdGhhdCByZXNlcnZlZCBiYWxhbmNlLiBUaGUgcHJvdmlkZXIgYXV0aG9yaXplcyBpdC4AAAAAB3JlbGVhc2UAAAAAAAAAAAA=",
        "AAAAAAAAAItDb21taXQgYHJlc2VydmVgIG9mIGBhc3NldGAgZnJvbSBgcHJvdmlkZXJgIGFuZCBwdWJsaXNoIHRoZSBxdW90ZSdzCnRlcm1zLiBUaGUgcHJvdmlkZXIgYXV0aG9yaXplcyB0aGUgcmVzZXJ2ZSB0cmFuc2ZlciBpbnRvIHRoaXMgY29udHJhY3QuAAAAAA1fX2NvbnN0cnVjdG9yAAAAAAAACgAAAAAAAAAGbWFya2V0AAAAAAfQAAAABk1hcmtldAAAAAAAAAAAAAhwcm92aWRlcgAAABMAAAAAAAAACGJvcnJvd2VyAAAAEwAAAAAAAAAObWluX2NvbGxhdGVyYWwAAAAAAAsAAAAAAAAACG1heF9sb2FuAAAACwAAAAAAAAAHcmVzZXJ2ZQAAAAALAAAAAAAAABFhY3RpdmF0aW9uX2V4cGlyeQAAAAAAAAYAAAAAAAAACG1hdHVyaXR5AAAABgAAAAAAAAAHcHJlbWl1bQAAAAALAAAAAAAAAAxtaW5fcHJvY2VlZHMAAAALAAAAAA==" ]),
      options
    )
  }
  public readonly fromJSON = {
    draw: this.txFromJSON<null>,
        quote: this.txFromJSON<Quote>,
        cancel: this.txFromJSON<null>,
        escrow: this.txFromJSON<string>,
        status: this.txFromJSON<QuoteStatus>,
        release: this.txFromJSON<null>
  }
}