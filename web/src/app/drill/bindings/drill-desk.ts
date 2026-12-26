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





/**
 * One loan's price: 14 decimals, 0 for no price. Over at `until`.
 */
export interface Drill {
  price: i128;
  until: u64;
}


/**
 * Codes no other contract in the market uses.
 */
export const DrillError = {
  /**
   * Not a loan of this market.
   */
  50: {message:"NotLoan"},
  /**
   * Only the loan's borrower or buyer may drill it.
   */
  51: {message:"NotParty"},
  52: {message:"NotAnAccount"},
  /**
   * The loan is not open.
   */
  53: {message:"NotOpen"},
  /**
   * The price of this loan is not moved, or the drill has lapsed.
   */
  54: {message:"NoDrill"},
  /**
   * Blend stopped without giving a reason.
   */
  55: {message:"NotStarted"}
}




export interface Client {
  /**
   * Construct and simulate a stop transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The feed gives no price for this loan's shares.
   */
  stop: ({visitor, escrow}: {visitor: string, escrow: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a close transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Close the loan from its locked cash at the loan's price. Any account
   * may call; the loan's own rule decides whether it may be closed now.
   */
  close: ({caller, escrow}: {caller: string, escrow: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a lower transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The price of this loan's shares falls until they are worth only what
   * was borrowed: 0.80 for 800 against 1,000 shares.
   */
  lower: ({visitor, escrow}: {visitor: string, escrow: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a restore transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * End the drill early.
   */
  restore: ({visitor, escrow}: {visitor: string, escrow: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a price_of transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The loan's drill price, or nothing when the market's 1.00 applies.
   */
  price_of: ({escrow}: {escrow: string}, options?: MethodOptions) => Promise<AssembledTransaction<Option<Drill>>>

  /**
   * Construct and simulate a start_auction transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Ask Blend for its own liquidation auction of the whole loan, at the
   * loan's price. True when it started. False when the price is stopped
   * and Blend refused for want of one; any other failure reverts.
   */
  start_auction: ({visitor, escrow}: {visitor: string, escrow: string}, options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {oracle, pool, cover, cash, note}: {oracle: string, pool: string, cover: string, cash: string, note: string},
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
    return ContractClient.deploy({oracle, pool, cover, cash, note}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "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",
        "AAAAAAAAAEJUaGUgbG9hbidzIGRyaWxsIHByaWNlLCBvciBub3RoaW5nIHdoZW4gdGhlIG1hcmtldCdzIDEuMDAgYXBwbGllcy4AAAAAAAhwcmljZV9vZgAAAAEAAAAAAAAABmVzY3JvdwAAAAAAEwAAAAEAAAPoAAAH0AAAAAVEcmlsbAAAAA==",
        "AAAAAAAAAAAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAUAAAAAAAAABm9yYWNsZQAAAAAAEwAAAAAAAAAEcG9vbAAAABMAAAAAAAAABWNvdmVyAAAAAAAAEwAAAAAAAAAEY2FzaAAAABMAAAAAAAAABG5vdGUAAAATAAAAAA==",
        "AAAAAAAAAMVBc2sgQmxlbmQgZm9yIGl0cyBvd24gbGlxdWlkYXRpb24gYXVjdGlvbiBvZiB0aGUgd2hvbGUgbG9hbiwgYXQgdGhlCmxvYW4ncyBwcmljZS4gVHJ1ZSB3aGVuIGl0IHN0YXJ0ZWQuIEZhbHNlIHdoZW4gdGhlIHByaWNlIGlzIHN0b3BwZWQKYW5kIEJsZW5kIHJlZnVzZWQgZm9yIHdhbnQgb2Ygb25lOyBhbnkgb3RoZXIgZmFpbHVyZSByZXZlcnRzLgAAAAAAAA1zdGFydF9hdWN0aW9uAAAAAAAAAgAAAAAAAAAHdmlzaXRvcgAAAAATAAAAAAAAAAZlc2Nyb3cAAAAAABMAAAABAAAAAQ==" ]),
      options
    )
  }
  public readonly fromJSON = {
    stop: this.txFromJSON<null>,
        close: this.txFromJSON<null>,
        lower: this.txFromJSON<null>,
        restore: this.txFromJSON<null>,
        price_of: this.txFromJSON<Option<Drill>>,
        start_auction: this.txFromJSON<boolean>
  }
}