/** A market file and a network in memory for the app's own tests. */

import { Buffer } from "buffer";
import {
  Account,
  Address as ScAddress,
  hash,
  Keypair,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { Api } from "@stellar/stellar-sdk/rpc";
import {
  TESTNET_FRIENDBOT_URL,
  TESTNET_HORIZON_URL,
  TESTNET_PASSPHRASE,
  TESTNET_RPC_URL,
} from "../sandbox/market";
import type { GetResponse, SendResponse, SendTransport } from "../sandbox/send";
import { contractId } from "../sandbox/test-support";
import type { AppMarket } from "./app-market";

export const START = 1_800_000_000;
export const DESK = contractId(1);

export function appMarket(): AppMarket {
  return {
    network: "testnet",
    networkPassphrase: TESTNET_PASSPHRASE,
    rpcUrl: TESTNET_RPC_URL,
    horizonUrl: TESTNET_HORIZON_URL,
    friendbotUrl: TESTNET_FRIENDBOT_URL,
    assets: {
      share: { code: "TESTSHARE", issuer: accountId(1) },
      cash: { code: "TESTUSD", issuer: accountId(2) },
    },
    contracts: {
      desk: DESK,
      cover: contractId(2),
      pool: contractId(3),
      share: contractId(4),
      cash: contractId(5),
    },
    deployedLedger: 10,
    firstLoanIndex: 0,
    working: false,
  };
}

export function accountId(seed: number): string {
  return Keypair.fromRawEd25519Seed(hash(Buffer.from(`app-test-${seed}`))).publicKey();
}

export function contractFrom(text: string): string {
  return StrKey.encodeContract(hash(Buffer.from(text)));
}

/** The answer of `borrow`, `draw`, `back` and `house_fund`. */
export function loanRefVal(escrow: string, borrower: string): xdr.ScVal {
  const amount = (value: bigint) =>
    xdr.ScVal.scvI128(
      new xdr.Int128Parts({
        hi: xdr.Int64.fromString("0"),
        lo: xdr.Uint64.fromString(value.toString()),
      }),
    );
  const time = (value: number) => xdr.ScVal.scvU64(xdr.Uint64.fromString(String(value)));
  const address = (value: string) => new ScAddress(value).toScVal();
  const fields: Record<string, xdr.ScVal> = {
    backer: address(DESK),
    borrower: address(borrower),
    draw_by: time(START + 60),
    escrow: address(escrow),
    fee: amount(1n),
    frozen_at: time(0),
    loan: amount(8n),
    maturity: time(START + 300),
    quote: address(contractId(9)),
    reserve: amount(10n),
    shares: amount(10n),
    taken_back_at: time(0),
  };
  return xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((key) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: fields[key]! })),
  );
}

export interface Seen {
  hash: string;
  sequence: string;
  maxTime: number;
  fee: bigint;
  method: string;
  args: xdr.ScVal[];
  writes: xdr.LedgerKey[];
  instructions: number;
}

export function decode(envelope: string): Seen {
  const tx = TransactionBuilder.fromXDR(envelope, TESTNET_PASSPHRASE) as Transaction;
  const inner = tx.toEnvelope().v1().tx();
  const call = inner.operations()[0]!.body().invokeHostFunctionOp().hostFunction().invokeContract();
  const resources = inner.ext().sorobanData().resources();
  return {
    hash: tx.hash().toString("hex"),
    sequence: tx.sequence,
    maxTime: Number(tx.timeBounds!.maxTime),
    fee: BigInt(tx.fee),
    method: String(call.functionName()),
    args: call.args(),
    writes: resources.footprint().readWrite(),
    instructions: resources.instructions(),
  };
}

/**
 * The network with the rules that matter here: a time limit, one transaction
 * per sequence number, and a final result per hash. `drop` says which offers
 * are answered PENDING and then forgotten.
 */
export class FakeNetwork {
  now = START;
  ledger = 100;
  sequence = 5n;
  readonly offers: Seen[] = [];
  readonly landed = new Map<string, GetResponse>();
  readonly simulated: string[] = [];
  drop: (offer: Seen, count: number) => boolean = () => false;
  /** Overrides the reply to an offer. Null means the network decides. */
  reply: (offer: Seen, count: number) => SendResponse | null = () => null;
  failOnChain: (offer: Seen) => boolean = () => false;
  simulationError: (method: string, count: number) => string | null = () => null;
  /** Hashes the RPC node does not know although they landed. */
  readonly hiddenFromRpc = new Set<string>();
  /** Whether the visitor's account is on the network yet. */
  funded = true;
  /** The visitor's test XLM, in stroops. */
  balance = 100_000_000_000n;
  /** Whether the node leaves this question about an account without an answer. */
  unreachable: () => boolean = () => false;
  /** What a simulation says the call would answer. */
  foreseen: xdr.ScVal = xdr.ScVal.scvVoid();
  answer: (offer: Seen) => xdr.ScVal = () => xdr.ScVal.scvVoid();

  readonly sleep = async (ms: number): Promise<void> => {
    this.now += Math.ceil(ms / 1000);
    this.ledger += 1;
  };

  /** Loans opened, borrowings paid: whatever really happened, in order. */
  get done(): string[] {
    return [...this.landed].filter(([, { status }]) => status === "SUCCESS").map(([id]) => id);
  }

  readonly transport: SendTransport = {
    send: async (envelope) => {
      const offer = decode(envelope);
      this.offers.push(offer);
      const count = this.offers.length;
      const forced = this.reply(offer, count);
      if (forced) return forced;
      if (this.landed.has(offer.hash)) return { status: "DUPLICATE" };
      if (this.now > offer.maxTime) return { status: "ERROR", code: "txTooLate" };
      if (BigInt(offer.sequence) !== this.sequence + 1n) return { status: "ERROR", code: "txBadSeq" };
      if (!this.drop(offer, count)) this.land(offer);
      return { status: "PENDING" };
    },
    get: async (id) => {
      if (this.hiddenFromRpc.has(id)) return { status: "NOT_FOUND" };
      return this.landed.get(id) ?? { status: "NOT_FOUND" };
    },
  };

  land(offer: Seen): void {
    this.sequence += 1n;
    this.landed.set(
      offer.hash,
      this.failOnChain(offer)
        ? { status: "FAILED", ledger: this.ledger }
        : { status: "SUCCESS", ledger: this.ledger, returnValue: this.answer(offer) },
    );
  }

  readonly server = {
    getLatestLedger: async () => ({ sequence: this.ledger, closeTime: String(this.now) }),
    getFeeStats: async () => ({ sorobanInclusionFee: { p90: "100" } }),
    // As in the SDK, whatever goes wrong is called a missing account.
    getAccount: async (address: string) => {
      if (!this.funded || this.unreachable()) throw new Error(`Account not found: ${address}`);
      return new Account(address, String(this.sequence));
    },
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      if (this.unreachable()) throw new Error("timeout of 10000ms exceeded");
      const wanted = keys.filter((key) => key.switch().name === "account" && this.funded);
      return {
        latestLedger: this.ledger,
        entries: wanted.map((key) => ({
          key,
          val: xdr.LedgerEntryData.account(
            new xdr.AccountEntry({
              accountId: key.account().accountId(),
              balance: xdr.Int64.fromString(String(this.balance)),
              seqNum: xdr.Int64.fromString(String(this.sequence)),
              numSubEntries: 0,
              inflationDest: null,
              flags: 0,
              homeDomain: "",
              thresholds: Buffer.from([1, 0, 0, 0]),
              signers: [],
              ext: xdr.AccountEntryExt.fromXDR("AAAAAA==", "base64"),
            }),
          ),
        })),
      };
    },
    simulateTransaction: async (tx: Transaction) => {
      const method = String(
        tx.toEnvelope().v1().tx().operations()[0]!
          .body().invokeHostFunctionOp().hostFunction().invokeContract().functionName(),
      );
      this.simulated.push(method);
      const error = this.simulationError(method, this.simulated.length);
      return {
        id: "1",
        latestLedger: this.ledger,
        events: [],
        _parsed: true,
        ...(error
          ? { error }
          : {
              transactionData: new SorobanDataBuilder().setResources(1_000_000, 10_000, 5_000),
              minResourceFee: "100000",
              result: { auth: [], retval: this.foreseen },
            }),
      } as unknown as Api.SimulateTransactionResponse;
    },
  };

  /** Horizon: the latest ledger, and every transaction that landed. */
  fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/ledgers?")) {
      return Response.json({
        _embedded: {
          records: [
            { sequence: this.ledger, closed_at: new Date(this.now * 1000).toISOString() },
          ],
        },
      });
    }
    const found = this.landed.get(url.slice(url.lastIndexOf("/") + 1));
    return found
      ? Response.json({ successful: found.status === "SUCCESS" })
      : new Response("", { status: 404 });
  }) as typeof fetch;
}
