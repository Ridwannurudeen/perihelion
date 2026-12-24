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




export const ControllerError = {
  1: {message:"CoverNotApproved"},
  2: {message:"NotEscrow"},
  3: {message:"IssuerDecides"}
}

export interface Client {
  /**
   * Construct and simulate a mint transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Mint `amount` of GATED to `to`. Owner only.
   */
  mint: ({to, amount}: {to: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a clawback transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Claw back `amount` of GATED from `from`. Owner only.
   */
  clawback: ({from, amount}: {from: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a set_admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Hand GATED's admin role to `new_admin`. Owner only.
   */
  set_admin: ({new_admin}: {new_admin: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a revoke_cover transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Stop approving new escrows from `cover` and deauthorize `cover` on
   * GATED. Owner only. Settlement does not depend on the cover's
   * authorization; escrows already authorized stay authorized until the
   * owner revokes them through `set_authorized`. GATED must have the
   * revocable flag set, as the market's GATED does.
   */
  revoke_cover: ({cover}: {cover: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a approve_cover transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Approve `cover` as a source of per-loan escrows and authorize it on
   * GATED to hold the shared redemption pool. Owner only.
   */
  approve_cover: ({cover}: {cover: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a set_authorized transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Authorize or deauthorize `addr` on GATED. Owner only. A redeemer is an
   * explicit owner decision: the cover registers a holder as a redeemer
   * only after this call has authorized them.
   */
  set_authorized: ({addr, authorize}: {addr: string, authorize: boolean}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a authorize_escrow transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Authorize `escrow` on GATED if its `cover` is approved and the cover's
   * registry contains `escrow`. Callable by anyone, and does nothing if
   * `escrow` is already authorized. It works once per escrow: after that, or
   * after the owner's `set_authorized` on it, only the owner can authorize it.
   */
  authorize_escrow: ({cover, escrow}: {cover: string, escrow: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {owner, gated}: {owner: string, gated: string},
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
    return ContractClient.deploy({owner, gated}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAABAAAAAAAAAAAAAAAD0NvbnRyb2xsZXJFcnJvcgAAAAADAAAAAAAAABBDb3Zlck5vdEFwcHJvdmVkAAAAAQAAAAAAAAAJTm90RXNjcm93AAAAAAAAAgAAAAAAAAANSXNzdWVyRGVjaWRlcwAAAAAAAAM=",
        "AAAAAAAAACtNaW50IGBhbW91bnRgIG9mIEdBVEVEIHRvIGB0b2AuIE93bmVyIG9ubHkuAAAAAARtaW50AAAAAgAAAAAAAAACdG8AAAAAABMAAAAAAAAABmFtb3VudAAAAAAACwAAAAA=",
        "AAAAAAAAADRDbGF3IGJhY2sgYGFtb3VudGAgb2YgR0FURUQgZnJvbSBgZnJvbWAuIE93bmVyIG9ubHkuAAAACGNsYXdiYWNrAAAAAgAAAAAAAAAEZnJvbQAAABMAAAAAAAAABmFtb3VudAAAAAAACwAAAAA=",
        "AAAAAAAAADNIYW5kIEdBVEVEJ3MgYWRtaW4gcm9sZSB0byBgbmV3X2FkbWluYC4gT3duZXIgb25seS4AAAAACXNldF9hZG1pbgAAAAAAAAEAAAAAAAAACW5ld19hZG1pbgAAAAAAABMAAAAA",
        "AAAAAAAAATRTdG9wIGFwcHJvdmluZyBuZXcgZXNjcm93cyBmcm9tIGBjb3ZlcmAgYW5kIGRlYXV0aG9yaXplIGBjb3ZlcmAgb24KR0FURUQuIE93bmVyIG9ubHkuIFNldHRsZW1lbnQgZG9lcyBub3QgZGVwZW5kIG9uIHRoZSBjb3ZlcidzCmF1dGhvcml6YXRpb247IGVzY3Jvd3MgYWxyZWFkeSBhdXRob3JpemVkIHN0YXkgYXV0aG9yaXplZCB1bnRpbCB0aGUKb3duZXIgcmV2b2tlcyB0aGVtIHRocm91Z2ggYHNldF9hdXRob3JpemVkYC4gR0FURUQgbXVzdCBoYXZlIHRoZQpyZXZvY2FibGUgZmxhZyBzZXQsIGFzIHRoZSBtYXJrZXQncyBHQVRFRCBkb2VzLgAAAAxyZXZva2VfY292ZXIAAAABAAAAAAAAAAVjb3ZlcgAAAAAAABMAAAAA",
        "AAAAAAAAAAAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAIAAAAAAAAABW93bmVyAAAAAAAAEwAAAAAAAAAFZ2F0ZWQAAAAAAAATAAAAAA==",
        "AAAAAAAAAHlBcHByb3ZlIGBjb3ZlcmAgYXMgYSBzb3VyY2Ugb2YgcGVyLWxvYW4gZXNjcm93cyBhbmQgYXV0aG9yaXplIGl0IG9uCkdBVEVEIHRvIGhvbGQgdGhlIHNoYXJlZCByZWRlbXB0aW9uIHBvb2wuIE93bmVyIG9ubHkuAAAAAAAADWFwcHJvdmVfY292ZXIAAAAAAAABAAAAAAAAAAVjb3ZlcgAAAAAAABMAAAAA",
        "AAAAAAAAALRBdXRob3JpemUgb3IgZGVhdXRob3JpemUgYGFkZHJgIG9uIEdBVEVELiBPd25lciBvbmx5LiBBIHJlZGVlbWVyIGlzIGFuCmV4cGxpY2l0IG93bmVyIGRlY2lzaW9uOiB0aGUgY292ZXIgcmVnaXN0ZXJzIGEgaG9sZGVyIGFzIGEgcmVkZWVtZXIKb25seSBhZnRlciB0aGlzIGNhbGwgaGFzIGF1dGhvcml6ZWQgdGhlbS4AAAAOc2V0X2F1dGhvcml6ZWQAAAAAAAIAAAAAAAAABGFkZHIAAAATAAAAAAAAAAlhdXRob3JpemUAAAAAAAABAAAAAA==",
        "AAAAAAAAAR5BdXRob3JpemUgYGVzY3Jvd2Agb24gR0FURUQgaWYgaXRzIGBjb3ZlcmAgaXMgYXBwcm92ZWQgYW5kIHRoZSBjb3ZlcidzCnJlZ2lzdHJ5IGNvbnRhaW5zIGBlc2Nyb3dgLiBDYWxsYWJsZSBieSBhbnlvbmUsIGFuZCBkb2VzIG5vdGhpbmcgaWYKYGVzY3Jvd2AgaXMgYWxyZWFkeSBhdXRob3JpemVkLiBJdCB3b3JrcyBvbmNlIHBlciBlc2Nyb3c6IGFmdGVyIHRoYXQsIG9yCmFmdGVyIHRoZSBvd25lcidzIGBzZXRfYXV0aG9yaXplZGAgb24gaXQsIG9ubHkgdGhlIG93bmVyIGNhbiBhdXRob3JpemUgaXQuAAAAAAAQYXV0aG9yaXplX2VzY3JvdwAAAAIAAAAAAAAABWNvdmVyAAAAAAAAEwAAAAAAAAAGZXNjcm93AAAAAAATAAAAAA==" ]),
      options
    )
  }
  public readonly fromJSON = {
    mint: this.txFromJSON<null>,
        clawback: this.txFromJSON<null>,
        set_admin: this.txFromJSON<null>,
        revoke_cover: this.txFromJSON<null>,
        approve_cover: this.txFromJSON<null>,
        set_authorized: this.txFromJSON<null>,
        authorize_escrow: this.txFromJSON<null>
  }
}