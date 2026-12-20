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




export const GovernorError = {
  1: {message:"NoteBorrowable"},
  2: {message:"UnsafeStatus"},
  3: {message:"NoPool"},
  4: {message:"UnsafeReserve"},
  5: {message:"UnsafePoolConfig"}
}


export interface ReserveConfig {
  c_factor: u32;
  decimals: u32;
  enabled: boolean;
  index: u32;
  l_factor: u32;
  max_util: u32;
  r_base: u32;
  r_one: u32;
  r_three: u32;
  r_two: u32;
  reactivity: u32;
  supply_cap: i128;
  util: u32;
}


export interface ReserveEmissionMetadata {
  res_index: u32;
  res_type: u32;
  share: u64;
}

export interface Client {
  /**
   * Construct and simulate a cash transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The cash asset whose risk and rate parameters this governor guards.
   */
  cash: (options?: MethodOptions) => Promise<AssembledTransaction<string>>

  /**
   * Construct and simulate a note transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The NOTE asset this governor keeps unborrowable.
   */
  note: (options?: MethodOptions) => Promise<AssembledTransaction<string>>

  /**
   * Construct and simulate a set_status transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Only the active status (0) is allowed: on-ice and frozen statuses block
   * borrowing, supplying or cancelling liquidation auctions, while repay and
   * withdraw must stay open for live loans.
   */
  set_status: ({pool_status}: {pool_status: u32}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a update_pool transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * `min_collateral` may only fall and `max_positions` may only rise, so
   * no live position can become unable to act. The backstop take rate only
   * splits interest between lenders and the backstop and never touches a
   * borrower's debt.
   */
  update_pool: ({backstop_take_rate, max_positions, min_collateral}: {backstop_take_rate: u32, max_positions: u32, min_collateral: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a accept_admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Take the pool admin role after the current admin proposed this
   * contract. Every reserve update queued before the handover, for any
   * listed asset, NOTE or cash, is cancelled. An update the old admin
   * already applied cannot be undone, so the handover reverts if NOTE is
   * listed with a nonzero `l_factor`: Blend never lets a listed reserve's
   * `l_factor` go back to zero.
   */
  accept_admin: ({pool}: {pool: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a queue_set_reserve transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pass through a queued reserve config. NOTE's `l_factor` stays zero,
   * and a listed NOTE or cash reserve only takes changes that keep live
   * positions as healthy and their debt as cheap as before.
   */
  queue_set_reserve: ({asset, config}: {asset: string, config: ReserveConfig}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a cancel_set_reserve transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  cancel_set_reserve: ({asset}: {asset: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a set_emissions_config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Emissions only split BLND rewards among suppliers and borrowers; they
   * never enter a position's health or debt.
   */
  set_emissions_config: ({res_emission_metadata}: {res_emission_metadata: Array<ReserveEmissionMetadata>}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {owner, note, cash}: {owner: string, note: string, cash: string},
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
    return ContractClient.deploy({owner, note, cash}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAABAAAAAAAAAAAAAAADUdvdmVybm9yRXJyb3IAAAAAAAAFAAAAAAAAAA5Ob3RlQm9ycm93YWJsZQAAAAAAAQAAAAAAAAAMVW5zYWZlU3RhdHVzAAAAAgAAAAAAAAAGTm9Qb29sAAAAAAADAAAAAAAAAA1VbnNhZmVSZXNlcnZlAAAAAAAABAAAAAAAAAAQVW5zYWZlUG9vbENvbmZpZwAAAAU=",
        "AAAAAAAAAENUaGUgY2FzaCBhc3NldCB3aG9zZSByaXNrIGFuZCByYXRlIHBhcmFtZXRlcnMgdGhpcyBnb3Zlcm5vciBndWFyZHMuAAAAAARjYXNoAAAAAAAAAAEAAAAT",
        "AAAAAAAAADBUaGUgTk9URSBhc3NldCB0aGlzIGdvdmVybm9yIGtlZXBzIHVuYm9ycm93YWJsZS4AAAAEbm90ZQAAAAAAAAABAAAAEw==",
        "AAAAAAAAALhPbmx5IHRoZSBhY3RpdmUgc3RhdHVzICgwKSBpcyBhbGxvd2VkOiBvbi1pY2UgYW5kIGZyb3plbiBzdGF0dXNlcyBibG9jawpib3Jyb3dpbmcsIHN1cHBseWluZyBvciBjYW5jZWxsaW5nIGxpcXVpZGF0aW9uIGF1Y3Rpb25zLCB3aGlsZSByZXBheSBhbmQKd2l0aGRyYXcgbXVzdCBzdGF5IG9wZW4gZm9yIGxpdmUgbG9hbnMuAAAACnNldF9zdGF0dXMAAAAAAAEAAAAAAAAAC3Bvb2xfc3RhdHVzAAAAAAQAAAAA",
        "AAAAAAAAAOFgbWluX2NvbGxhdGVyYWxgIG1heSBvbmx5IGZhbGwgYW5kIGBtYXhfcG9zaXRpb25zYCBtYXkgb25seSByaXNlLCBzbwpubyBsaXZlIHBvc2l0aW9uIGNhbiBiZWNvbWUgdW5hYmxlIHRvIGFjdC4gVGhlIGJhY2tzdG9wIHRha2UgcmF0ZSBvbmx5CnNwbGl0cyBpbnRlcmVzdCBiZXR3ZWVuIGxlbmRlcnMgYW5kIHRoZSBiYWNrc3RvcCBhbmQgbmV2ZXIgdG91Y2hlcyBhCmJvcnJvd2VyJ3MgZGVidC4AAAAAAAALdXBkYXRlX3Bvb2wAAAAAAwAAAAAAAAASYmFja3N0b3BfdGFrZV9yYXRlAAAAAAAEAAAAAAAAAA1tYXhfcG9zaXRpb25zAAAAAAAABAAAAAAAAAAObWluX2NvbGxhdGVyYWwAAAAAAAsAAAAA",
        "AAAAAAAAAWpUYWtlIHRoZSBwb29sIGFkbWluIHJvbGUgYWZ0ZXIgdGhlIGN1cnJlbnQgYWRtaW4gcHJvcG9zZWQgdGhpcwpjb250cmFjdC4gRXZlcnkgcmVzZXJ2ZSB1cGRhdGUgcXVldWVkIGJlZm9yZSB0aGUgaGFuZG92ZXIsIGZvciBhbnkKbGlzdGVkIGFzc2V0LCBOT1RFIG9yIGNhc2gsIGlzIGNhbmNlbGxlZC4gQW4gdXBkYXRlIHRoZSBvbGQgYWRtaW4KYWxyZWFkeSBhcHBsaWVkIGNhbm5vdCBiZSB1bmRvbmUsIHNvIHRoZSBoYW5kb3ZlciByZXZlcnRzIGlmIE5PVEUgaXMKbGlzdGVkIHdpdGggYSBub256ZXJvIGBsX2ZhY3RvcmA6IEJsZW5kIG5ldmVyIGxldHMgYSBsaXN0ZWQgcmVzZXJ2ZSdzCmBsX2ZhY3RvcmAgZ28gYmFjayB0byB6ZXJvLgAAAAAADGFjY2VwdF9hZG1pbgAAAAEAAAAAAAAABHBvb2wAAAATAAAAAA==",
        "AAAAAAAAAAAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAMAAAAAAAAABW93bmVyAAAAAAAAEwAAAAAAAAAEbm90ZQAAABMAAAAAAAAABGNhc2gAAAATAAAAAA==",
        "AAAAAAAAAL9QYXNzIHRocm91Z2ggYSBxdWV1ZWQgcmVzZXJ2ZSBjb25maWcuIE5PVEUncyBgbF9mYWN0b3JgIHN0YXlzIHplcm8sCmFuZCBhIGxpc3RlZCBOT1RFIG9yIGNhc2ggcmVzZXJ2ZSBvbmx5IHRha2VzIGNoYW5nZXMgdGhhdCBrZWVwIGxpdmUKcG9zaXRpb25zIGFzIGhlYWx0aHkgYW5kIHRoZWlyIGRlYnQgYXMgY2hlYXAgYXMgYmVmb3JlLgAAAAARcXVldWVfc2V0X3Jlc2VydmUAAAAAAAACAAAAAAAAAAVhc3NldAAAAAAAABMAAAAAAAAABmNvbmZpZwAAAAAH0AAAAA1SZXNlcnZlQ29uZmlnAAAAAAAAAA==",
        "AAAAAAAAAAAAAAASY2FuY2VsX3NldF9yZXNlcnZlAAAAAAABAAAAAAAAAAVhc3NldAAAAAAAABMAAAAA",
        "AAAAAAAAAG5FbWlzc2lvbnMgb25seSBzcGxpdCBCTE5EIHJld2FyZHMgYW1vbmcgc3VwcGxpZXJzIGFuZCBib3Jyb3dlcnM7IHRoZXkKbmV2ZXIgZW50ZXIgYSBwb3NpdGlvbidzIGhlYWx0aCBvciBkZWJ0LgAAAAAAFHNldF9lbWlzc2lvbnNfY29uZmlnAAAAAQAAAAAAAAAVcmVzX2VtaXNzaW9uX21ldGFkYXRhAAAAAAAD6gAAB9AAAAAXUmVzZXJ2ZUVtaXNzaW9uTWV0YWRhdGEAAAAAAA==",
        "AAAAAQAAAAAAAAAAAAAADVJlc2VydmVDb25maWcAAAAAAAANAAAAAAAAAAhjX2ZhY3RvcgAAAAQAAAAAAAAACGRlY2ltYWxzAAAABAAAAAAAAAAHZW5hYmxlZAAAAAABAAAAAAAAAAVpbmRleAAAAAAAAAQAAAAAAAAACGxfZmFjdG9yAAAABAAAAAAAAAAIbWF4X3V0aWwAAAAEAAAAAAAAAAZyX2Jhc2UAAAAAAAQAAAAAAAAABXJfb25lAAAAAAAABAAAAAAAAAAHcl90aHJlZQAAAAAEAAAAAAAAAAVyX3R3bwAAAAAAAAQAAAAAAAAACnJlYWN0aXZpdHkAAAAAAAQAAAAAAAAACnN1cHBseV9jYXAAAAAAAAsAAAAAAAAABHV0aWwAAAAE",
        "AAAAAQAAAAAAAAAAAAAAF1Jlc2VydmVFbWlzc2lvbk1ldGFkYXRhAAAAAAMAAAAAAAAACXJlc19pbmRleAAAAAAAAAQAAAAAAAAACHJlc190eXBlAAAABAAAAAAAAAAFc2hhcmUAAAAAAAAG" ]),
      options
    )
  }
  public readonly fromJSON = {
    cash: this.txFromJSON<string>,
        note: this.txFromJSON<string>,
        set_status: this.txFromJSON<null>,
        update_pool: this.txFromJSON<null>,
        accept_admin: this.txFromJSON<null>,
        queue_set_reserve: this.txFromJSON<null>,
        cancel_set_reserve: this.txFromJSON<null>,
        set_emissions_config: this.txFromJSON<null>
  }
}