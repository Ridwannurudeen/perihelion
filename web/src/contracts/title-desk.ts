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




export type Outcome = {tag: "NotRun", values: void} | {tag: "Ok", values: void} | {tag: "Contract", values: readonly [u32]} | {tag: "Host", values: void};

export type Verdict = {tag: "Delivered", values: void} | {tag: "BorrowerSide", values: void} | {tag: "UnderwriterSide", values: void} | {tag: "Inconclusive", values: void};


export interface Delivery {
  probe: Outcome;
  pull: Outcome;
  verdict: Verdict;
}

export const DeskError = {
  9101: {message:"UnknownEscrow"},
  9102: {message:"NotStellarAsset"},
  9103: {message:"IssuerUnderwriter"}
}

export interface Client {
  /**
   * Construct and simulate a deliver transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pull the escrow's shares to its recipient. If the pull fails on an
   * asset fault, probe in the same invocation: ProbeOk puts the fault on
   * the borrower's side, an asset fault on the underwriter's side,
   * anything else is inconclusive.
   */
  deliver: ({escrow}: {escrow: string}, options?: MethodOptions) => Promise<AssembledTransaction<Delivery>>

  /**
   * Construct and simulate a open_escrow transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Deploy a title-escrow over a Stellar Asset Contract with this contract
   * as its desk, and record it. The escrow's constructor needs the desk's
   * auth, which only the desk deploying it can give, so the desk
   * authorizes that one constructor call.
   */
  open_escrow: ({salt, asset, cash, underwriter, recipient, shares}: {salt: Buffer, asset: string, cash: string, underwriter: string, recipient: string, shares: i128}, options?: MethodOptions) => Promise<AssembledTransaction<string>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {admin, escrow_wasm_hash}: {admin: string, escrow_wasm_hash: Buffer},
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
    return ContractClient.deploy({admin, escrow_wasm_hash}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAAAgAAAAAAAAAAAAAAB091dGNvbWUAAAAABAAAAAAAAAAAAAAABk5vdFJ1bgAAAAAAAAAAAAAAAAACT2sAAAAAAAEAAAAlRmFpbGVkIHdpdGggdGhpcyBjb250cmFjdCBlcnJvciBjb2RlLgAAAAAAAAhDb250cmFjdAAAAAEAAAAEAAAAAAAAAJBGYWlsZWQgd2l0aCBhIGhvc3QgZXJyb3IsIHN1Y2ggYXMgYXV0aC4gVGhlIGhvc3QgcmVwb3J0cyBldmVyeSBvbmUKYXMgQ29udGV4dCBJbnZhbGlkQWN0aW9uOyBidWRnZXQgYW5kIGZvb3RwcmludCBlcnJvcnMgYWJvcnQgYGRlbGl2ZXJgCml0c2VsZi4AAAAESG9zdA==",
        "AAAAAgAAAAAAAAAAAAAAB1ZlcmRpY3QAAAAABAAAAAAAAAAAAAAACURlbGl2ZXJlZAAAAAAAAAAAAAAAAAAADEJvcnJvd2VyU2lkZQAAAAAAAAAAAAAAD1VuZGVyd3JpdGVyU2lkZQAAAAAAAAAAAAAAAAxJbmNvbmNsdXNpdmU=",
        "AAAAAQAAAAAAAAAAAAAACERlbGl2ZXJ5AAAAAwAAAAAAAAAFcHJvYmUAAAAAAAfQAAAAB091dGNvbWUAAAAAAAAAAARwdWxsAAAH0AAAAAdPdXRjb21lAAAAAAAAAAAHdmVyZGljdAAAAAfQAAAAB1ZlcmRpY3QA",
        "AAAABAAAAAAAAAAAAAAACURlc2tFcnJvcgAAAAAAAAMAAAAAAAAADVVua25vd25Fc2Nyb3cAAAAAACONAAAAAAAAAA9Ob3RTdGVsbGFyQXNzZXQAAAAjjgAAAAAAAAARSXNzdWVyVW5kZXJ3cml0ZXIAAAAAACOP",
        "AAAAAAAAAOVQdWxsIHRoZSBlc2Nyb3cncyBzaGFyZXMgdG8gaXRzIHJlY2lwaWVudC4gSWYgdGhlIHB1bGwgZmFpbHMgb24gYW4KYXNzZXQgZmF1bHQsIHByb2JlIGluIHRoZSBzYW1lIGludm9jYXRpb246IFByb2JlT2sgcHV0cyB0aGUgZmF1bHQgb24KdGhlIGJvcnJvd2VyJ3Mgc2lkZSwgYW4gYXNzZXQgZmF1bHQgb24gdGhlIHVuZGVyd3JpdGVyJ3Mgc2lkZSwKYW55dGhpbmcgZWxzZSBpcyBpbmNvbmNsdXNpdmUuAAAAAAAAB2RlbGl2ZXIAAAAAAQAAAAAAAAAGZXNjcm93AAAAAAATAAAAAQAAB9AAAAAIRGVsaXZlcnk=",
        "AAAAAAAAAO9EZXBsb3kgYSB0aXRsZS1lc2Nyb3cgb3ZlciBhIFN0ZWxsYXIgQXNzZXQgQ29udHJhY3Qgd2l0aCB0aGlzIGNvbnRyYWN0CmFzIGl0cyBkZXNrLCBhbmQgcmVjb3JkIGl0LiBUaGUgZXNjcm93J3MgY29uc3RydWN0b3IgbmVlZHMgdGhlIGRlc2sncwphdXRoLCB3aGljaCBvbmx5IHRoZSBkZXNrIGRlcGxveWluZyBpdCBjYW4gZ2l2ZSwgc28gdGhlIGRlc2sKYXV0aG9yaXplcyB0aGF0IG9uZSBjb25zdHJ1Y3RvciBjYWxsLgAAAAALb3Blbl9lc2Nyb3cAAAAABgAAAAAAAAAEc2FsdAAAA+4AAAAgAAAAAAAAAAVhc3NldAAAAAAAABMAAAAAAAAABGNhc2gAAAATAAAAAAAAAAt1bmRlcndyaXRlcgAAAAATAAAAAAAAAAlyZWNpcGllbnQAAAAAAAATAAAAAAAAAAZzaGFyZXMAAAAAAAsAAAABAAAAEw==",
        "AAAAAAAAAAAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAIAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAQZXNjcm93X3dhc21faGFzaAAAA+4AAAAgAAAAAA==" ]),
      options
    )
  }
  public readonly fromJSON = {
    deliver: this.txFromJSON<Delivery>,
        open_escrow: this.txFromJSON<string>
  }
}