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
  collateral: string;
  collateral_amount: i128;
  maturity: u64;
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
  4: {message:"NothingToClaim"}
}

export interface Client {
  /**
   * Construct and simulate a loan transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  loan: (options?: MethodOptions) => Promise<AssembledTransaction<Loan>>

  /**
   * Construct and simulate a open transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The borrower posts collateral through the escrow and borrows from the
   * Blend pool. The loan can never exceed the buyer's reserved cash.
   */
  open: ({collateral_amount, borrow_amount}: {collateral_amount: i128, borrow_amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a claim transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The buyer pulls the collateral and any unused cash after settlement.
   * If the issuer has revoked the buyer, this fails and the collateral
   * stays in the escrow.
   */
  claim: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a cancel transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The buyer recovers the reserve from a loan that was funded but never
   * opened. Cancelling settles the escrow so it cannot be opened later.
   */
  cancel: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a settle transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Repay the whole debt from the reserved cash and withdraw all collateral,
   * in one `submit`. Anyone may call it once a liquidation auction is live
   * or the loan has matured; the borrower may call it at any time.
   */
  settle: ({caller}: {caller: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {pool, collateral, cash, borrower, buyer, reserve, maturity}: {pool: string, collateral: string, cash: string, borrower: string, buyer: string, reserve: i128, maturity: u64},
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
    return ContractClient.deploy({pool, collateral, cash, borrower, buyer, reserve, maturity}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAAAQAAAAAAAAAAAAAABExvYW4AAAAKAAAAAAAAAAhib3Jyb3dlZAAAAAsAAAAAAAAACGJvcnJvd2VyAAAAEwAAAAAAAAAFYnV5ZXIAAAAAAAATAAAAAAAAAARjYXNoAAAAEwAAAAAAAAAKY29sbGF0ZXJhbAAAAAAAEwAAAAAAAAARY29sbGF0ZXJhbF9hbW91bnQAAAAAAAALAAAAAAAAAAhtYXR1cml0eQAAAAYAAAAAAAAABHBvb2wAAAATAAAAAAAAAAdyZXNlcnZlAAAAAAsAAAAAAAAABnN0YXR1cwAAAAAH0AAAAAZTdGF0dXMAAA==",
        "AAAAAwAAAAAAAAAAAAAABlN0YXR1cwAAAAAAAwAAAAAAAAAGRnVuZGVkAAAAAAAAAAAAAAAAAARPcGVuAAAAAQAAAAAAAAAHU2V0dGxlZAAAAAAC",
        "AAAABAAAAAAAAAAAAAAAC0VzY3Jvd0Vycm9yAAAAAAQAAAAAAAAACldyb25nU3RhdGUAAAAAAAEAAAAAAAAAEFJlc2VydmVCZWxvd0xvYW4AAAACAAAAAAAAAA1Ob3RTZXR0bGVhYmxlAAAAAAAAAwAAAAAAAAAOTm90aGluZ1RvQ2xhaW0AAAAAAAQ=",
        "AAAAAAAAAAAAAAAEbG9hbgAAAAAAAAABAAAH0AAAAARMb2Fu",
        "AAAAAAAAAIZUaGUgYm9ycm93ZXIgcG9zdHMgY29sbGF0ZXJhbCB0aHJvdWdoIHRoZSBlc2Nyb3cgYW5kIGJvcnJvd3MgZnJvbSB0aGUKQmxlbmQgcG9vbC4gVGhlIGxvYW4gY2FuIG5ldmVyIGV4Y2VlZCB0aGUgYnV5ZXIncyByZXNlcnZlZCBjYXNoLgAAAAAABG9wZW4AAAACAAAAAAAAABFjb2xsYXRlcmFsX2Ftb3VudAAAAAAAAAsAAAAAAAAADWJvcnJvd19hbW91bnQAAAAAAAALAAAAAA==",
        "AAAAAAAAAJxUaGUgYnV5ZXIgcHVsbHMgdGhlIGNvbGxhdGVyYWwgYW5kIGFueSB1bnVzZWQgY2FzaCBhZnRlciBzZXR0bGVtZW50LgpJZiB0aGUgaXNzdWVyIGhhcyByZXZva2VkIHRoZSBidXllciwgdGhpcyBmYWlscyBhbmQgdGhlIGNvbGxhdGVyYWwKc3RheXMgaW4gdGhlIGVzY3Jvdy4AAAAFY2xhaW0AAAAAAAAAAAAAAA==",
        "AAAAAAAAAIhUaGUgYnV5ZXIgcmVjb3ZlcnMgdGhlIHJlc2VydmUgZnJvbSBhIGxvYW4gdGhhdCB3YXMgZnVuZGVkIGJ1dCBuZXZlcgpvcGVuZWQuIENhbmNlbGxpbmcgc2V0dGxlcyB0aGUgZXNjcm93IHNvIGl0IGNhbm5vdCBiZSBvcGVuZWQgbGF0ZXIuAAAABmNhbmNlbAAAAAAAAAAAAAA=",
        "AAAAAAAAAM5SZXBheSB0aGUgd2hvbGUgZGVidCBmcm9tIHRoZSByZXNlcnZlZCBjYXNoIGFuZCB3aXRoZHJhdyBhbGwgY29sbGF0ZXJhbCwKaW4gb25lIGBzdWJtaXRgLiBBbnlvbmUgbWF5IGNhbGwgaXQgb25jZSBhIGxpcXVpZGF0aW9uIGF1Y3Rpb24gaXMgbGl2ZQpvciB0aGUgbG9hbiBoYXMgbWF0dXJlZDsgdGhlIGJvcnJvd2VyIG1heSBjYWxsIGl0IGF0IGFueSB0aW1lLgAAAAAABnNldHRsZQAAAAAAAQAAAAAAAAAGY2FsbGVyAAAAAAATAAAAAA==",
        "AAAAAAAAAI1UaGUgYnV5ZXIgcmVzZXJ2ZXMgYHJlc2VydmVgIG9mIGBjYXNoYCBmb3IgdGhpcyBsb2FuIGFsb25lLiBOb3RoaW5nIGVsc2UKY2FuIGRyYXcgb24gaXQsIHNvIGEgc2Vjb25kIGxvYW4gY2Fubm90IGJlIGNvdmVyZWQgYnkgdGhlIHNhbWUgY2FzaC4AAAAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAcAAAAAAAAABHBvb2wAAAATAAAAAAAAAApjb2xsYXRlcmFsAAAAAAATAAAAAAAAAARjYXNoAAAAEwAAAAAAAAAIYm9ycm93ZXIAAAATAAAAAAAAAAVidXllcgAAAAAAABMAAAAAAAAAB3Jlc2VydmUAAAAACwAAAAAAAAAIbWF0dXJpdHkAAAAGAAAAAA==" ]),
      options
    )
  }
  public readonly fromJSON = {
    loan: this.txFromJSON<Loan>,
        open: this.txFromJSON<null>,
        claim: this.txFromJSON<null>,
        cancel: this.txFromJSON<null>,
        settle: this.txFromJSON<null>
  }
}