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





export interface Ask {
  borrower: string;
  fee: i128;
  loan: i128;
  posted: u64;
  shares: i128;
  term: u64;
}




export interface Config {
  market: Market;
  quote_hash: Buffer;
}


export interface Market {
  cash: string;
  controller: string;
  cover: string;
  gated: string;
  note: string;
  pool: string;
}




/**
 * `escrow` is the loan's address; before a draw nothing is deployed there
 * yet. A house loan (borrower is the desk) has no quote: `quote` repeats
 * `escrow` and the backer is the escrow's buyer directly.
 */
export interface LoanRef {
  backer: string;
  borrower: string;
  draw_by: u64;
  escrow: string;
  fee: i128;
  frozen_at: u64;
  loan: i128;
  maturity: u64;
  quote: string;
  reserve: i128;
  shares: i128;
  taken_back_at: u64;
}

/**
 * Codes from 30 up are used by no other contract in the market, so a page can
 * name them without asking which contract failed.
 */
export const DeskError = {
  1: {message:"BadAmount"},
  2: {message:"BadTerm"},
  3: {message:"AskExists"},
  4: {message:"NoAsk"},
  5: {message:"AskTaken"},
  6: {message:"NotParty"},
  7: {message:"NotAnAccount"},
  /**
   * Never raised: a full board drops its oldest ask.
   */
  8: {message:"BoardFull"},
  9: {message:"NoLoan"},
  /**
   * The loan holds no shares to freeze or take.
   */
  30: {message:"NothingHeld"},
  31: {message:"NotFrozen"},
  /**
   * The caller holds too few shares or too little cash.
   */
  32: {message:"NotEnough"},
  33: {message:"TooSoon"},
  34: {message:"FaucetCap"},
  /**
   * The time to draw has passed.
   */
  35: {message:"Lapsed"},
  /**
   * The backer took the cash back.
   */
  36: {message:"Withdrawn"},
  37: {message:"OwnAsk"},
  /**
   * The house loan is not at the stage this call needs.
   */
  38: {message:"WrongState"},
  /**
   * The borrower no longer holds the shares the ask promised.
   */
  39: {message:"BorrowerShort"},
  /**
   * The pool still has cash to lend.
   */
  40: {message:"PoolHasCash"}
}


export interface Client {
  /**
   * Construct and simulate a ask transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Post an ask for another person to back. One per account.
   */
  ask: ({visitor, shares, loan, term, fee}: {visitor: string, shares: i128, loan: i128, term: u64, fee: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a asks transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The live asks on the board that nobody is backing, oldest first. An ask
   * comes back when its backer withdraws or the time to draw runs out.
   */
  asks: (options?: MethodOptions) => Promise<AssembledTransaction<Array<Ask>>>

  /**
   * Construct and simulate a back transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Lock the backer's own cash for `borrower`'s ask. The borrower may draw
   * until `draw_by`, about ten minutes ahead; the loan is due one term later.
   */
  back: ({backer, borrower, draw_by}: {backer: string, borrower: string, draw_by: u64}, options?: MethodOptions) => Promise<AssembledTransaction<LoanRef>>

  /**
   * Construct and simulate a book transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The newest 50 loans an account took or backed, newest first.
   */
  book: ({who}: {who: string}, options?: MethodOptions) => Promise<AssembledTransaction<Array<LoanRef>>>

  /**
   * Construct and simulate a draw transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The borrower takes the loan a person backed.
   */
  draw: ({visitor}: {visitor: string}, options?: MethodOptions) => Promise<AssembledTransaction<LoanRef>>

  /**
   * Construct and simulate a ask_of transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The ask of one account that can be backed now, also when it was dropped
   * from a full board.
   */
  ask_of: ({who}: {who: string}, options?: MethodOptions) => Promise<AssembledTransaction<Option<Ask>>>

  /**
   * Construct and simulate a borrow transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Borrow now, with our program as the backer. `maturity` is the due time.
   */
  borrow: ({visitor, shares, loan, maturity}: {visitor: string, shares: i128, loan: i128, maturity: u64}, options?: MethodOptions) => Promise<AssembledTransaction<LoanRef>>

  /**
   * Construct and simulate a faucet transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Top the visitor up to 10,000 test dollars and 10,000 test shares.
   */
  faucet: ({visitor}: {visitor: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a freeze transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The issuer freezes the shares behind one of the visitor's open loans.
   */
  freeze: ({visitor, escrow}: {visitor: string, escrow: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a limits transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Largest loan, faucet amount, shortest and longest term in seconds.
   */
  limits: (options?: MethodOptions) => Promise<AssembledTransaction<readonly [i128, i128, u64, u64]>>

  /**
   * Construct and simulate a recent transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The newest 100 opened loans of the whole market, newest first.
   */
  recent: (options?: MethodOptions) => Promise<AssembledTransaction<Array<LoanRef>>>

  /**
   * Construct and simulate a refill transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Lend the pool more test cash once three quarters of a seed is out. Open
   * to anyone, so nobody can leave the market with nothing to lend.
   */
  refill: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a unfreeze transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The issuer lifts the freeze, also after the loan has ended.
   */
  unfreeze: ({visitor, escrow}: {visitor: string, escrow: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a take_back transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The issuer takes back every share an open loan holds.
   */
  take_back: ({visitor, escrow}: {visitor: string, escrow: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a cancel_ask transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Take the ask down, and turn away a backer whose loan is not drawn yet.
   * The backing then shows as ended, and that backer takes the cash back
   * with the quote's own `cancel`.
   */
  cancel_ask: ({visitor}: {visitor: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a house_fund transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The visitor locks cash for a loan our program will take. It is not open
   * yet: until `house_open` the visitor may call the escrow's `cancel`.
   */
  house_fund: ({backer, shares, loan, maturity}: {backer: string, shares: i128, loan: i128, maturity: u64}, options?: MethodOptions) => Promise<AssembledTransaction<LoanRef>>

  /**
   * Construct and simulate a house_open transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Our program puts up its shares, borrows, and pays the backer's fee.
   */
  house_open: ({backer, escrow}: {backer: string, escrow: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a house_repay transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Our program repays its own loan; the backer's cash goes straight back.
   */
  house_repay: ({backer, escrow}: {backer: string, escrow: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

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
      new ContractSpec([ "AAAAAQAAAAAAAAAAAAAAA0FzawAAAAAGAAAAAAAAAAhib3Jyb3dlcgAAABMAAAAAAAAAA2ZlZQAAAAALAAAAAAAAAARsb2FuAAAACwAAAAAAAAAGcG9zdGVkAAAAAAAGAAAAAAAAAAZzaGFyZXMAAAAAAAsAAAAAAAAABHRlcm0AAAAG",
        "AAAABQAAAAAAAAAAAAAABUFza2VkAAAAAAAAAQAAAAVhc2tlZAAAAAAAAAUAAAAAAAAACGJvcnJvd2VyAAAAEwAAAAEAAAAAAAAABnNoYXJlcwAAAAAACwAAAAAAAAAAAAAABGxvYW4AAAALAAAAAAAAAAAAAAAEdGVybQAAAAYAAAAAAAAAAAAAAANmZWUAAAAACwAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAABURyYXduAAAAAAAAAQAAAAVkcmF3bgAAAAAAAAUAAAAAAAAACGJvcnJvd2VyAAAAEwAAAAEAAAAAAAAABmJhY2tlcgAAAAAAEwAAAAEAAAAAAAAABmVzY3JvdwAAAAAAEwAAAAAAAAAAAAAABGxvYW4AAAALAAAAAAAAAAAAAAADZmVlAAAAAAsAAAAAAAAAAg==",
        "AAAAAQAAAAAAAAAAAAAABkNvbmZpZwAAAAAAAgAAAAAAAAAGbWFya2V0AAAAAAfQAAAABk1hcmtldAAAAAAAAAAAAApxdW90ZV9oYXNoAAAAAAPuAAAAIA==",
        "AAAAAQAAAAAAAAAAAAAABk1hcmtldAAAAAAABgAAAAAAAAAEY2FzaAAAABMAAAAAAAAACmNvbnRyb2xsZXIAAAAAABMAAAAAAAAABWNvdmVyAAAAAAAAEwAAAAAAAAAFZ2F0ZWQAAAAAAAATAAAAAAAAAARub3RlAAAAEwAAAAAAAAAEcG9vbAAAABM=",
        "AAAABQAAAAAAAAAAAAAABkJhY2tlZAAAAAAAAQAAAAZiYWNrZWQAAAAAAAUAAAAAAAAACGJvcnJvd2VyAAAAEwAAAAEAAAAAAAAABmJhY2tlcgAAAAAAEwAAAAEAAAAAAAAABmVzY3JvdwAAAAAAEwAAAAAAAAAAAAAAB3Jlc2VydmUAAAAACwAAAAAAAAAAAAAACG1hdHVyaXR5AAAABgAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAABkZhdWNldAAAAAAAAQAAAAZmYXVjZXQAAAAAAAMAAAAAAAAAB3Zpc2l0b3IAAAAAEwAAAAEAAAAAAAAABGNhc2gAAAALAAAAAAAAAAAAAAAGc2hhcmVzAAAAAAALAAAAAAAAAAI=",
        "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",
        "AAAAAAAAACxUaGUgYm9ycm93ZXIgdGFrZXMgdGhlIGxvYW4gYSBwZXJzb24gYmFja2VkLgAAAARkcmF3AAAAAQAAAAAAAAAHdmlzaXRvcgAAAAATAAAAAQAAB9AAAAAHTG9hblJlZgA=",
        "AAAAAAAAAFpUaGUgYXNrIG9mIG9uZSBhY2NvdW50IHRoYXQgY2FuIGJlIGJhY2tlZCBub3csIGFsc28gd2hlbiBpdCB3YXMgZHJvcHBlZApmcm9tIGEgZnVsbCBib2FyZC4AAAAAAAZhc2tfb2YAAAAAAAEAAAAAAAAAA3dobwAAAAATAAAAAQAAA+gAAAfQAAAAA0FzawA=",
        "AAAAAAAAAEdCb3Jyb3cgbm93LCB3aXRoIG91ciBwcm9ncmFtIGFzIHRoZSBiYWNrZXIuIGBtYXR1cml0eWAgaXMgdGhlIGR1ZSB0aW1lLgAAAAAGYm9ycm93AAAAAAAEAAAAAAAAAAd2aXNpdG9yAAAAABMAAAAAAAAABnNoYXJlcwAAAAAACwAAAAAAAAAEbG9hbgAAAAsAAAAAAAAACG1hdHVyaXR5AAAABgAAAAEAAAfQAAAAB0xvYW5SZWYA",
        "AAAAAAAAAEFUb3AgdGhlIHZpc2l0b3IgdXAgdG8gMTAsMDAwIHRlc3QgZG9sbGFycyBhbmQgMTAsMDAwIHRlc3Qgc2hhcmVzLgAAAAAAAAZmYXVjZXQAAAAAAAEAAAAAAAAAB3Zpc2l0b3IAAAAAEwAAAAA=",
        "AAAAAAAAAEVUaGUgaXNzdWVyIGZyZWV6ZXMgdGhlIHNoYXJlcyBiZWhpbmQgb25lIG9mIHRoZSB2aXNpdG9yJ3Mgb3BlbiBsb2Fucy4AAAAAAAAGZnJlZXplAAAAAAACAAAAAAAAAAd2aXNpdG9yAAAAABMAAAAAAAAABmVzY3JvdwAAAAAAEwAAAAA=",
        "AAAAAAAAAEJMYXJnZXN0IGxvYW4sIGZhdWNldCBhbW91bnQsIHNob3J0ZXN0IGFuZCBsb25nZXN0IHRlcm0gaW4gc2Vjb25kcy4AAAAAAAZsaW1pdHMAAAAAAAAAAAABAAAD7QAAAAQAAAALAAAACwAAAAYAAAAG",
        "AAAAAAAAAD5UaGUgbmV3ZXN0IDEwMCBvcGVuZWQgbG9hbnMgb2YgdGhlIHdob2xlIG1hcmtldCwgbmV3ZXN0IGZpcnN0LgAAAAAABnJlY2VudAAAAAAAAAAAAAEAAAPqAAAH0AAAAAdMb2FuUmVmAA==",
        "AAAAAAAAAIdMZW5kIHRoZSBwb29sIG1vcmUgdGVzdCBjYXNoIG9uY2UgdGhyZWUgcXVhcnRlcnMgb2YgYSBzZWVkIGlzIG91dC4gT3Blbgp0byBhbnlvbmUsIHNvIG5vYm9keSBjYW4gbGVhdmUgdGhlIG1hcmtldCB3aXRoIG5vdGhpbmcgdG8gbGVuZC4AAAAABnJlZmlsbAAAAAAAAAAAAAA=",
        "AAAAAAAAADtUaGUgaXNzdWVyIGxpZnRzIHRoZSBmcmVlemUsIGFsc28gYWZ0ZXIgdGhlIGxvYW4gaGFzIGVuZGVkLgAAAAAIdW5mcmVlemUAAAACAAAAAAAAAAd2aXNpdG9yAAAAABMAAAAAAAAABmVzY3JvdwAAAAAAEwAAAAA=",
        "AAAAAAAAADVUaGUgaXNzdWVyIHRha2VzIGJhY2sgZXZlcnkgc2hhcmUgYW4gb3BlbiBsb2FuIGhvbGRzLgAAAAAAAAl0YWtlX2JhY2sAAAAAAAACAAAAAAAAAAd2aXNpdG9yAAAAABMAAAAAAAAABmVzY3JvdwAAAAAAEwAAAAA=",
        "AAAAAAAAAKpUYWtlIHRoZSBhc2sgZG93biwgYW5kIHR1cm4gYXdheSBhIGJhY2tlciB3aG9zZSBsb2FuIGlzIG5vdCBkcmF3biB5ZXQuClRoZSBiYWNraW5nIHRoZW4gc2hvd3MgYXMgZW5kZWQsIGFuZCB0aGF0IGJhY2tlciB0YWtlcyB0aGUgY2FzaCBiYWNrCndpdGggdGhlIHF1b3RlJ3Mgb3duIGBjYW5jZWxgLgAAAAAACmNhbmNlbF9hc2sAAAAAAAEAAAAAAAAAB3Zpc2l0b3IAAAAAEwAAAAA=",
        "AAAAAAAAAItUaGUgdmlzaXRvciBsb2NrcyBjYXNoIGZvciBhIGxvYW4gb3VyIHByb2dyYW0gd2lsbCB0YWtlLiBJdCBpcyBub3Qgb3Blbgp5ZXQ6IHVudGlsIGBob3VzZV9vcGVuYCB0aGUgdmlzaXRvciBtYXkgY2FsbCB0aGUgZXNjcm93J3MgYGNhbmNlbGAuAAAAAApob3VzZV9mdW5kAAAAAAAEAAAAAAAAAAZiYWNrZXIAAAAAABMAAAAAAAAABnNoYXJlcwAAAAAACwAAAAAAAAAEbG9hbgAAAAsAAAAAAAAACG1hdHVyaXR5AAAABgAAAAEAAAfQAAAAB0xvYW5SZWYA",
        "AAAAAAAAAENPdXIgcHJvZ3JhbSBwdXRzIHVwIGl0cyBzaGFyZXMsIGJvcnJvd3MsIGFuZCBwYXlzIHRoZSBiYWNrZXIncyBmZWUuAAAAAApob3VzZV9vcGVuAAAAAAACAAAAAAAAAAZiYWNrZXIAAAAAABMAAAAAAAAABmVzY3JvdwAAAAAAEwAAAAA=",
        "AAAAAAAAAEZPdXIgcHJvZ3JhbSByZXBheXMgaXRzIG93biBsb2FuOyB0aGUgYmFja2VyJ3MgY2FzaCBnb2VzIHN0cmFpZ2h0IGJhY2suAAAAAAALaG91c2VfcmVwYXkAAAAAAgAAAAAAAAAGYmFja2VyAAAAAAATAAAAAAAAAAZlc2Nyb3cAAAAAABMAAAAA",
        "AAAAAAAAAMNEZXBsb3llZCBsYXN0LiBUaGUgY29udHJvbGxlciBtdXN0IGFscmVhZHkgYmUgdGhlIHNoYXJlcycgYWRtaW4gYW5kIG5hbWUKdGhpcyBhZGRyZXNzIGFzIGl0cyBvd25lciwgdGhpcyBhZGRyZXNzIG11c3QgYmUgdGhlIGNhc2ggYWRtaW4sIGFuZCB0aGUKcG9vbCBtdXN0IGJlIGFjdGl2ZS4gTGVuZHMgdGhlIHBvb2wgaXRzIGNhc2ggb25jZS4AAAAADV9fY29uc3RydWN0b3IAAAAAAAABAAAAAAAAAAZjb25maWcAAAAAB9AAAAAGQ29uZmlnAAAAAAAA" ]),
      options
    )
  }
  public readonly fromJSON = {
    ask: this.txFromJSON<null>,
        asks: this.txFromJSON<Array<Ask>>,
        back: this.txFromJSON<LoanRef>,
        book: this.txFromJSON<Array<LoanRef>>,
        draw: this.txFromJSON<LoanRef>,
        ask_of: this.txFromJSON<Option<Ask>>,
        borrow: this.txFromJSON<LoanRef>,
        faucet: this.txFromJSON<null>,
        freeze: this.txFromJSON<null>,
        limits: this.txFromJSON<readonly [i128, i128, u64, u64]>,
        recent: this.txFromJSON<Array<LoanRef>>,
        refill: this.txFromJSON<null>,
        unfreeze: this.txFromJSON<null>,
        take_back: this.txFromJSON<null>,
        cancel_ask: this.txFromJSON<null>,
        house_fund: this.txFromJSON<LoanRef>,
        house_open: this.txFromJSON<null>,
        house_repay: this.txFromJSON<null>
  }
}