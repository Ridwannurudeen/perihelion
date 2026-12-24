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





export interface Seat {
  direct: string;
  escrow: string;
  frozen_at: u64;
  maturity: u64;
  seat: string;
  taken_back_at: u64;
}


export interface Config {
  direct_hash: Buffer;
  direct_pool: string;
  market: Market;
  seat_hash: Buffer;
}


export interface Market {
  cash: string;
  controller: string;
  cover: string;
  gated: string;
  note: string;
  pool: string;
}


export const DeskError = {
  1: {message:"AlreadyStarted"},
  2: {message:"NoLoan"},
  3: {message:"BadTerm"},
  4: {message:"NotAnAccount"},
  5: {message:"NotRefused"}
}




export interface Client {
  /**
   * Construct and simulate a start transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  start: ({visitor, maturity}: {visitor: string, maturity: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Seat>>

  /**
   * Construct and simulate a freeze transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The issuer freezes the shares behind both of the visitor's loans.
   */
  freeze: ({visitor}: {visitor: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a loan_of transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  loan_of: ({visitor}: {visitor: string}, options?: MethodOptions) => Promise<AssembledTransaction<Option<Seat>>>

  /**
   * Construct and simulate a unfreeze transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The issuer lifts the freeze, so the buyer can collect the shares.
   */
  unfreeze: ({visitor}: {visitor: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a take_back transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The issuer takes back every share behind the visitor's covered loan.
   * The direct loan is left alone: its shares sit in one balance with other
   * visitors' shares inside the Blend pool.
   */
  take_back: ({visitor}: {visitor: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a try_direct transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Spend the buyer's cash on the direct loan, exactly as the covered loan
   * is closed. Anyone may call. A refusal is recorded only when Blend tried
   * to hand over the shares and the asset contract refused; any other
   * failure reverts.
   */
  try_direct: ({visitor}: {visitor: string}, options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {config}: {config: Config},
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
    return ContractClient.deploy({config}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAAAQAAAAAAAAAAAAAABFNlYXQAAAAGAAAAAAAAAAZkaXJlY3QAAAAAABMAAAAAAAAABmVzY3JvdwAAAAAAEwAAAAAAAAAJZnJvemVuX2F0AAAAAAAABgAAAAAAAAAIbWF0dXJpdHkAAAAGAAAAAAAAAARzZWF0AAAAEwAAAAAAAAANdGFrZW5fYmFja19hdAAAAAAAAAY=",
        "AAAAAQAAAAAAAAAAAAAABkNvbmZpZwAAAAAABAAAAAAAAAALZGlyZWN0X2hhc2gAAAAD7gAAACAAAAAAAAAAC2RpcmVjdF9wb29sAAAAABMAAAAAAAAABm1hcmtldAAAAAAH0AAAAAZNYXJrZXQAAAAAAAAAAAAJc2VhdF9oYXNoAAAAAAAD7gAAACA=",
        "AAAAAQAAAAAAAAAAAAAABk1hcmtldAAAAAAABgAAAAAAAAAEY2FzaAAAABMAAAAAAAAACmNvbnRyb2xsZXIAAAAAABMAAAAAAAAABWNvdmVyAAAAAAAAEwAAAAAAAAAFZ2F0ZWQAAAAAAAATAAAAAAAAAARub3RlAAAAEwAAAAAAAAAEcG9vbAAAABM=",
        "AAAABQAAAAAAAAAAAAAAB1N0YXJ0ZWQAAAAAAQAAAA9zYW5kYm94X3N0YXJ0ZWQAAAAABQAAAAAAAAAHdmlzaXRvcgAAAAATAAAAAQAAAAAAAAAGZXNjcm93AAAAAAATAAAAAAAAAAAAAAAEc2VhdAAAABMAAAAAAAAAAAAAAAZkaXJlY3QAAAAAABMAAAAAAAAAAAAAAAhtYXR1cml0eQAAAAYAAAAAAAAAAg==",
        "AAAABAAAAAAAAAAAAAAACURlc2tFcnJvcgAAAAAAAAUAAAAAAAAADkFscmVhZHlTdGFydGVkAAAAAAABAAAAAAAAAAZOb0xvYW4AAAAAAAIAAAAAAAAAB0JhZFRlcm0AAAAAAwAAAAAAAAAMTm90QW5BY2NvdW50AAAABAAAAAAAAAAKTm90UmVmdXNlZAAAAAAABQ==",
        "AAAABQAAAE5UaGUgaXNzdWVyJ3MgYWN0aW9uIG9uIG9uZSB2aXNpdG9yJ3Mgc2hhcmVzOiAwIGxpZnRlZCwgMSBmcm96ZW4sIDIgdGFrZW4gYmFjay4AAAAAAAAAAAALSXNzdWVyQWN0ZWQAAAAAAQAAABRzYW5kYm94X2lzc3Vlcl9hY3RlZAAAAAIAAAAAAAAAB3Zpc2l0b3IAAAAAEwAAAAEAAAAAAAAABmFjdGlvbgAAAAAABAAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAADERpcmVjdENsb3NlZAAAAAEAAAAVc2FuZGJveF9kaXJlY3RfY2xvc2VkAAAAAAAAAgAAAAAAAAAHdmlzaXRvcgAAAAATAAAAAQAAAAAAAAAGZGlyZWN0AAAAAAATAAAAAAAAAAI=",
        "AAAABQAAAHRUaGUgc2FtZSBidXllciBjYXNoIHRyaWVkIHRvIGNsb3NlIHRoZSBkaXJlY3QgbG9hbiBhbmQgdGhlIHNoYXJlcyB3b3VsZApub3QgbW92ZSwgc28gdGhlIHdob2xlIHJlcGF5bWVudCB3YXMgdW5kb25lLgAAAAAAAAANRGlyZWN0UmVmdXNlZAAAAAAAAAEAAAAWc2FuZGJveF9kaXJlY3RfcmVmdXNlZAAAAAAABAAAAAAAAAAHdmlzaXRvcgAAAAATAAAAAQAAAAAAAAAGZGlyZWN0AAAAAAATAAAAAAAAAAAAAAALZGVidF91bnBhaWQAAAAACwAAAAAAAAAAAAAABWVycm9yAAAAAAAABAAAAAAAAAAC",
        "AAAAAAAAAAAAAAAFc3RhcnQAAAAAAAACAAAAAAAAAAd2aXNpdG9yAAAAABMAAAAAAAAACG1hdHVyaXR5AAAABgAAAAEAAAfQAAAABFNlYXQ=",
        "AAAAAAAAAEFUaGUgaXNzdWVyIGZyZWV6ZXMgdGhlIHNoYXJlcyBiZWhpbmQgYm90aCBvZiB0aGUgdmlzaXRvcidzIGxvYW5zLgAAAAAAAAZmcmVlemUAAAAAAAEAAAAAAAAAB3Zpc2l0b3IAAAAAEwAAAAA=",
        "AAAAAAAAAAAAAAAHbG9hbl9vZgAAAAABAAAAAAAAAAd2aXNpdG9yAAAAABMAAAABAAAD6AAAB9AAAAAEU2VhdA==",
        "AAAAAAAAAEFUaGUgaXNzdWVyIGxpZnRzIHRoZSBmcmVlemUsIHNvIHRoZSBidXllciBjYW4gY29sbGVjdCB0aGUgc2hhcmVzLgAAAAAAAAh1bmZyZWV6ZQAAAAEAAAAAAAAAB3Zpc2l0b3IAAAAAEwAAAAA=",
        "AAAAAAAAALRUaGUgaXNzdWVyIHRha2VzIGJhY2sgZXZlcnkgc2hhcmUgYmVoaW5kIHRoZSB2aXNpdG9yJ3MgY292ZXJlZCBsb2FuLgpUaGUgZGlyZWN0IGxvYW4gaXMgbGVmdCBhbG9uZTogaXRzIHNoYXJlcyBzaXQgaW4gb25lIGJhbGFuY2Ugd2l0aCBvdGhlcgp2aXNpdG9ycycgc2hhcmVzIGluc2lkZSB0aGUgQmxlbmQgcG9vbC4AAAAJdGFrZV9iYWNrAAAAAAAAAQAAAAAAAAAHdmlzaXRvcgAAAAATAAAAAA==",
        "AAAAAAAAAOFTcGVuZCB0aGUgYnV5ZXIncyBjYXNoIG9uIHRoZSBkaXJlY3QgbG9hbiwgZXhhY3RseSBhcyB0aGUgY292ZXJlZCBsb2FuCmlzIGNsb3NlZC4gQW55b25lIG1heSBjYWxsLiBBIHJlZnVzYWwgaXMgcmVjb3JkZWQgb25seSB3aGVuIEJsZW5kIHRyaWVkCnRvIGhhbmQgb3ZlciB0aGUgc2hhcmVzIGFuZCB0aGUgYXNzZXQgY29udHJhY3QgcmVmdXNlZDsgYW55IG90aGVyCmZhaWx1cmUgcmV2ZXJ0cy4AAAAAAAAKdHJ5X2RpcmVjdAAAAAAAAQAAAAAAAAAHdmlzaXRvcgAAAAATAAAAAQAAAAE=",
        "AAAAAAAAAMZEZXBsb3llZCBsYXN0LiBUaGUgY29udHJvbGxlciBtdXN0IGFscmVhZHkgYmUgdGhlIHNoYXJlcycgYWRtaW4gYW5kIG5hbWUKdGhpcyBhZGRyZXNzIGFzIGl0cyBvd25lciwgdGhpcyBhZGRyZXNzIG11c3QgYmUgdGhlIGNhc2ggYWRtaW4sIGFuZCBib3RoCnBvb2xzIG11c3QgYmUgYWN0aXZlLiBMZW5kcyBlYWNoIHBvb2wgaXRzIGNhc2ggb25jZS4AAAAAAA1fX2NvbnN0cnVjdG9yAAAAAAAAAQAAAAAAAAAGY29uZmlnAAAAAAfQAAAABkNvbmZpZwAAAAAAAA==" ]),
      options
    )
  }
  public readonly fromJSON = {
    start: this.txFromJSON<Seat>,
        freeze: this.txFromJSON<null>,
        loan_of: this.txFromJSON<Option<Seat>>,
        unfreeze: this.txFromJSON<null>,
        take_back: this.txFromJSON<null>,
        try_direct: this.txFromJSON<boolean>
  }
}