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





export interface Market {
  cash: string;
  controller: string;
  cover: string;
  gated: string;
  note: string;
  pool: string;
}

export interface Client {
  /**
   * Construct and simulate a draw transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  draw: ({shares, loan}: {shares: i128, loan: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a fund transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  fund: ({market, visitor, reserve, maturity}: {market: Market, visitor: string, reserve: i128, maturity: u64}, options?: MethodOptions) => Promise<AssembledTransaction<string>>

  /**
   * Construct and simulate a collect transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Collect whatever the settled escrow owes this buyer. Anyone may call.
   */
  collect: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {desk}: {desk: string},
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
    return ContractClient.deploy({desk}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAAAQAAAAAAAAAAAAAABk1hcmtldAAAAAAABgAAAAAAAAAEY2FzaAAAABMAAAAAAAAACmNvbnRyb2xsZXIAAAAAABMAAAAAAAAABWNvdmVyAAAAAAAAEwAAAAAAAAAFZ2F0ZWQAAAAAAAATAAAAAAAAAARub3RlAAAAEwAAAAAAAAAEcG9vbAAAABM=",
        "AAAAAAAAAAAAAAAEZHJhdwAAAAIAAAAAAAAABnNoYXJlcwAAAAAACwAAAAAAAAAEbG9hbgAAAAsAAAAA",
        "AAAAAAAAAAAAAAAEZnVuZAAAAAQAAAAAAAAABm1hcmtldAAAAAAH0AAAAAZNYXJrZXQAAAAAAAAAAAAHdmlzaXRvcgAAAAATAAAAAAAAAAdyZXNlcnZlAAAAAAsAAAAAAAAACG1hdHVyaXR5AAAABgAAAAEAAAAT",
        "AAAAAAAAAEVDb2xsZWN0IHdoYXRldmVyIHRoZSBzZXR0bGVkIGVzY3JvdyBvd2VzIHRoaXMgYnV5ZXIuIEFueW9uZSBtYXkgY2FsbC4AAAAAAAAHY29sbGVjdAAAAAAAAAAAAA==",
        "AAAAAAAAAAAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAEAAAAAAAAABGRlc2sAAAATAAAAAA==" ]),
      options
    )
  }
  public readonly fromJSON = {
    draw: this.txFromJSON<null>,
        fund: this.txFromJSON<string>,
        collect: this.txFromJSON<null>
  }
}