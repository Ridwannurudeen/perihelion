import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  Address,
  Keypair,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import type { Spec } from "@stellar/stellar-sdk/contract";
import type { ResolvedConfig } from "../src/config";
import { Client as CoverClient } from "../src/contracts/cover";
import { Client as PoolClient } from "../src/contracts/pool";
import type { KeeperRuntime } from "../src/runner";

const PASSPHRASE = "Standalone Network ; February 2017";
const SCALAR_12 = 1_000_000_000_000n;

export function contractId(n: number, tag = 1): string {
  const bytes = Buffer.alloc(32, 0);
  bytes[0] = tag;
  bytes.writeUInt32BE(n, 28);
  return StrKey.encodeContract(bytes);
}

export const COVER = contractId(1, 200);
export const POOL = contractId(2, 200);
const CASH = contractId(3, 200);
const NOTE = contractId(4, 200);
const GATED = contractId(5, 200);

export interface StandInLoan {
  escrow: string;
  status: "Funded" | "Open" | "Settled";
  maturity: number;
}

export interface StandInRequest {
  method: string;
  /** Contract function of a simulateTransaction, or null. */
  fn: string | null;
  /** First index of a read of the cover's loan list, or null. */
  listIndex: number | null;
}

/** "stall": never answered. "stall-body": headers and half a body, then nothing. */
export type Fault = "stall" | "stall-body" | "error" | { delayMs: number } | null;

/** How a sendTransaction ends for the network and for the caller. */
export type SendFault =
  | "applied-but-unanswered"
  | "lost"
  /** Refused, as when an earlier transaction of the same account is waiting or just landed. */
  | "try-again-later"
  | "bad-sequence";

const symbol = (name: string): xdr.ScVal => xdr.ScVal.scvSymbol(name);
const i128 = (value: bigint): xdr.ScVal => nativeToScVal(value, { type: "i128" });
const address = (id: string): xdr.ScVal => new Address(id).toScVal();
const field = (key: string, val: xdr.ScVal): xdr.ScMapEntry =>
  new xdr.ScMapEntry({ key: symbol(key), val });
const STATUS_NUMBER = { Funded: 0, Open: 1, Settled: 2 } as const;

function ledgerCloseMeta(header: xdr.LedgerHeader): string {
  return new xdr.LedgerCloseMeta(
    1,
    new xdr.LedgerCloseMetaV1({
      ext: new xdr.LedgerCloseMetaExt(0),
      ledgerHeader: new xdr.LedgerHeaderHistoryEntry({
        hash: Buffer.alloc(32),
        header,
        ext: new xdr.LedgerHeaderHistoryEntryExt(0),
      }),
      txSet: new xdr.GeneralizedTransactionSet(
        1,
        new xdr.TransactionSetV1({ previousLedgerHash: Buffer.alloc(32), phases: [] }),
      ),
      txProcessing: [],
      upgradesProcessing: [],
      scpInfo: [],
      totalByteSizeOfLiveSorobanState: new xdr.Uint64(0),
      evictedKeys: [],
      unused: [],
    }),
  ).toXDR("base64");
}

const HEADER =
  "AAAAHqOICPADWm3rBTynqPrPbeBZDVk88PMnlnWGpGHQUKd3KhBB5QVNlVm2E2yK385aO/R5OuBkG+xn//R/4WFTqDMAAAAAay03LwAAAAAAAAADAAABoqifkLUAAAAAtV0Qsrt9KE7VwDpHpeG1kMkPV4NVRxzEUHu+ggTSPIsAAABAxUUjMZdIYmYAYp3nXm1/kxNeRIB/n50VhwRrsvAOVQ9a8XJ2hQwVeoRAmf8asrsS8482EwOgs4D4iCUqmaLDCi/QVgwoB54nZRb4szyWMPIJZIyZe9IUWLHFsJt172spzkNM+k3SD5dbNDbqTa1V5jr5FSrsdG2e3sfylFRlo9YAYfd0DeC2s6dkAAAAAHRBdPQpSgAAAAAAAAAAABXr2wAAAGQATEtAAAAAyLUIlZV66egoW7ApSE+1ChMpFzyDkpcbBcJKYi4YIW7c+K/mTS2KbIAQvpr7ohJjrxV6x5UXSGINhy5xHYQYqN4b/S4Ol5iUjZkLLzDbNJt2ZEvTRY4q1wKSSGRm3LkiudagLr30gwHyZqrZeJzjR4hxJnYj1fqpC48clitFun9VAAAAAA==";
const CLOSE_META = ledgerCloseMeta(xdr.LedgerHeader.fromXDR(HEADER, "base64"));
const RESULT_META = new xdr.TransactionMeta(
  3,
  new xdr.TransactionMetaV3({
    ext: new xdr.ExtensionPoint(0),
    txChangesBefore: [],
    operations: [],
    txChangesAfter: [],
    sorobanMeta: null,
  }),
).toXDR("base64");
const RESULT = new xdr.TransactionResult({
  feeCharged: new xdr.Int64(1),
  result: xdr.TransactionResultResult.txSuccess([]),
  ext: new xdr.TransactionResultExt(0),
}).toXDR("base64");
const BAD_SEQUENCE = new xdr.TransactionResult({
  feeCharged: new xdr.Int64(0),
  result: xdr.TransactionResultResult.txBadSeq(),
  ext: new xdr.TransactionResultExt(0),
}).toXDR("base64");

/**
 * A stand-in Stellar RPC over HTTP for one cover. It holds loans, redemption
 * requests and sent transactions, and can stall, delay or fail any request.
 */
export class StandInRpc {
  loans: StandInLoan[] = [];
  /** Holders whose request is ready and whose event is in the ledger given. */
  redemptions = new Map<string, number>();
  ledger = 5_000;
  oldestLedger = 1;
  /** Ledgers closed by each getEvents call, for a chain faster than its reads. */
  ledgersPerEventRead = 0;
  /** Ledgers one getEvents call looks at. */
  eventScanLedgers = 10_000;
  /** Chain time minus this machine's time, in seconds. */
  clockOffset = 0;
  fault: (request: StandInRequest) => Fault = () => null;
  sendFault: () => SendFault | null = () => null;
  requests: StandInRequest[] = [];
  /** Hash of every sendTransaction and getTransaction, in order of arrival. */
  transactions: Array<{ method: "send" | "get"; hash: string }> = [];
  settled: Array<{ escrow: string; at: number }> = [];
  completed: string[] = [];
  url = "";
  private readonly applied = new Map<string, { envelope: string; ledger: number }>();
  private readonly server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => this.answer(JSON.parse(body), response));
  });
  private readonly specs = {
    cover: new CoverClient(this.clientOptions(COVER)).spec,
    pool: new PoolClient(this.clientOptions(POOL)).spec,
  };

  private clientOptions(id: string) {
    return { contractId: id, rpcUrl: "http://127.0.0.1", networkPassphrase: PASSPHRASE, allowHttp: true };
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  now(): number {
    return Math.floor(Date.now() / 1000) + this.clockOffset;
  }

  count(method: string): number {
    return this.requests.filter((request) => request.method === method).length;
  }

  runtime(lines: string[], overrides: Partial<ResolvedConfig> = {}): KeeperRuntime {
    const keypair = Keypair.random();
    const log = (message: string): void => void lines.push(message);
    return {
      config: {
        network: "local",
        rpcUrl: this.url,
        networkPassphrase: PASSPHRASE,
        deploymentPath: "stand-in",
        cover: COVER,
        pool: POOL,
        gated: GATED,
        listedLoans: [],
        redeemers: [],
        key: { kind: "secret", secret: keypair.secret() },
        maxTopup: 0n,
        restartAuctions: false,
        watchOnly: false,
        intervalMs: 1,
        onlyEscrows: null,
        ...overrides,
      },
      keypair,
      address: keypair.publicKey(),
      logger: { info: log, warn: log, error: log },
    };
  }

  private answer(
    call: { id: number; method: string; params: any },
    response: http.ServerResponse,
  ): void {
    const request: StandInRequest = { method: call.method, fn: null, listIndex: null };
    let invocation: xdr.InvokeContractArgs | null = null;
    if (call.method === "simulateTransaction") {
      invocation = this.invocation(call.params.transaction);
      request.fn = invocation.functionName().toString();
    } else if (call.method === "getLedgerEntries") {
      request.listIndex = this.listIndex(call.params.keys[0]);
    }
    this.requests.push(request);
    const fault = this.fault(request);
    if (fault === "stall") return;
    let payload: { result: unknown } | { error: { code: number; message: string } };
    let answered = true;
    try {
      if (fault === "error") throw new Error("stand-in failure");
      if (call.method === "sendTransaction") {
        const sent = this.send(call.params.transaction);
        answered = sent.answered;
        payload = { result: sent.result };
      } else {
        payload = { result: this.result(call.method, call.params, invocation) };
      }
    } catch (error) {
      payload = { error: { code: -32000, message: (error as Error).message } };
    }
    if (!answered) return;
    const text = JSON.stringify({ jsonrpc: "2.0", id: call.id, ...payload });
    setTimeout(
      () => {
        response.setHeader("content-type", "application/json");
        if (fault === "stall-body") {
          response.write(text.slice(0, text.length / 2));
          return;
        }
        response.end(text);
      },
      typeof fault === "object" && fault !== null ? fault.delayMs : 0,
    );
  }

  private invocation(envelope: string): xdr.InvokeContractArgs {
    const tx = TransactionBuilder.fromXDR(envelope, PASSPHRASE) as Transaction;
    return (tx.operations[0] as unknown as { func: xdr.HostFunction }).func.invokeContract();
  }

  private listIndex(key: string): number | null {
    const parsed = xdr.LedgerKey.fromXDR(key, "base64");
    if (parsed.switch().name !== "contractData") return null;
    const name = parsed.contractData().key();
    if (name.switch().name !== "scvVec") return null;
    const [kind, index] = scValToNative(name) as [string, bigint];
    return kind === "Loan" ? Number(index) : null;
  }

  private send(envelope: string): { answered: boolean; result: unknown } {
    const tx = TransactionBuilder.fromXDR(envelope, PASSPHRASE) as Transaction;
    const hash = tx.hash().toString("hex");
    this.transactions.push({ method: "send", hash });
    const fault = this.sendFault();
    const latest = { hash, latestLedger: this.ledger, latestLedgerCloseTime: this.now() };
    if (fault === "try-again-later") {
      return { answered: true, result: { status: "TRY_AGAIN_LATER", ...latest } };
    }
    if (fault === "bad-sequence") {
      return {
        answered: true,
        result: { status: "ERROR", errorResultXdr: BAD_SEQUENCE, ...latest },
      };
    }
    if (fault !== "lost" && !this.applied.has(hash)) {
      this.ledger += 1;
      this.applied.set(hash, { envelope, ledger: this.ledger });
      const call = this.invocation(envelope);
      const contract = Address.fromScAddress(call.contractAddress()).toString();
      if (call.functionName().toString() === "complete_redeem") {
        const holder = scValToNative(call.args()[0]) as string;
        this.redemptions.delete(holder);
        this.completed.push(holder);
      } else {
        const loan = this.loans.find((entry) => entry.escrow === contract);
        if (loan) loan.status = "Settled";
        this.settled.push({ escrow: contract, at: Date.now() });
      }
    }
    return {
      answered: fault === null,
      result: { status: "PENDING", hash, latestLedger: this.ledger, latestLedgerCloseTime: this.now() },
    };
  }

  private result(method: string, params: any, invocation: xdr.InvokeContractArgs | null): unknown {
    if (method === "getLatestLedger") {
      return {
        id: "0".repeat(64),
        protocolVersion: 30,
        sequence: this.ledger,
        closeTime: String(this.now()),
        headerXdr: HEADER,
        metadataXdr: CLOSE_META,
      };
    }
    if (method === "getHealth") {
      return {
        status: "healthy",
        latestLedger: this.ledger,
        oldestLedger: this.oldestLedger,
        ledgerRetentionWindow: 1,
      };
    }
    if (method === "getEvents") return this.events(params);
    if (method === "getLedgerEntries") {
      return {
        latestLedger: this.ledger,
        entries: params.keys.flatMap((key: string) => {
          const data = this.entry(xdr.LedgerKey.fromXDR(key, "base64"));
          return data === null
            ? []
            : [{ key, lastModifiedLedgerSeq: 1, xdr: data.toXDR("base64") }];
        }),
      };
    }
    if (method === "getTransaction") {
      this.transactions.push({ method: "get", hash: params.hash });
      const found = this.applied.get(params.hash);
      return {
        status: found ? "SUCCESS" : "NOT_FOUND",
        latestLedger: this.ledger,
        latestLedgerCloseTime: this.now(),
        oldestLedger: this.oldestLedger,
        oldestLedgerCloseTime: 0,
        ...(found && {
          ledger: found.ledger,
          createdAt: this.now(),
          applicationOrder: 1,
          feeBump: false,
          envelopeXdr: found.envelope,
          resultXdr: RESULT,
          resultMetaXdr: RESULT_META,
        }),
      };
    }
    if (method === "simulateTransaction" && invocation) {
      if (invocation.functionName().toString() === "get_auction") {
        return { latestLedger: this.ledger, error: "HostError: Error(Contract, #1200)", events: [] };
      }
      return {
        latestLedger: this.ledger,
        minResourceFee: "1",
        transactionData: new SorobanDataBuilder()
          .setFootprint([], [this.contractDataKey(COVER, symbol("Written"))])
          .build()
          .toXDR("base64"),
        results: [{ auth: [], xdr: this.simulated(invocation).toXDR("base64") }],
        events: [],
      };
    }
    throw new Error(`stand-in does not answer ${method}`);
  }

  /** Pages the way Stellar RPC does: a page that is not full ends at the last ledger it looked at. */
  private events(params: any): unknown {
    const cursor: string | undefined = params.pagination?.cursor;
    const from = cursor ? Number(BigInt(cursor.split("-")[0]) >> 32n) + 1 : params.startLedger;
    if (from > this.ledger + 1 || from < this.oldestLedger) {
      throw new Error("startLedger must be within the ledger range");
    }
    const to = Math.min(this.ledger, from + this.eventScanLedgers - 1);
    const events = [...this.redemptions]
      .filter(([, ledger]) => ledger >= from && ledger <= to)
      .map(([holder, ledger]) => ({
        type: "contract",
        ledger,
        ledgerClosedAt: "2026-12-24T00:00:00Z",
        contractId: COVER,
        id: `${BigInt(ledger) << 32n}-0`,
        inSuccessfulContractCall: true,
        txHash: "0".repeat(64),
        topic: [symbol("redeem_requested").toXDR("base64"), address(holder).toXDR("base64")],
        value: this.redeemRequest().toXDR("base64"),
      }));
    this.ledger += this.ledgersPerEventRead;
    return { events, cursor: `${(BigInt(to) << 32n) + 0xffffffffn}-4294967295`, latestLedger: this.ledger };
  }

  private redeemRequest(): xdr.ScVal {
    return xdr.ScVal.scvMap([
      field("amount", i128(5n)),
      field("min_payout", i128(0n)),
      field("ready_ledger", xdr.ScVal.scvU32(10)),
    ]);
  }

  private contractDataKey(contract: string, key: xdr.ScVal): xdr.LedgerKey {
    return xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(contract).toScAddress(),
        key,
        durability: xdr.ContractDataDurability.persistent(),
      }),
    );
  }

  private entry(key: xdr.LedgerKey): xdr.LedgerEntryData | null {
    if (key.switch().name === "account") {
      return xdr.LedgerEntryData.account(
        new xdr.AccountEntry({
          accountId: key.account().accountId(),
          balance: new xdr.Int64(1_000_000_000n),
          seqNum: new xdr.Int64(BigInt(this.applied.size)),
          numSubEntries: 0,
          inflationDest: null,
          flags: 0,
          homeDomain: "",
          thresholds: Buffer.alloc(4),
          signers: [],
          ext: new xdr.AccountEntryExt(0),
        }),
      );
    }
    const data = key.contractData();
    const val = this.stored(Address.fromScAddress(data.contract()).toString(), data.key());
    return val === null
      ? null
      : xdr.LedgerEntryData.contractData(
          new xdr.ContractDataEntry({
            ext: new xdr.ExtensionPoint(0),
            contract: data.contract(),
            key: data.key(),
            durability: data.durability(),
            val,
          }),
        );
  }

  private stored(contract: string, key: xdr.ScVal): xdr.ScVal | null {
    if (key.switch().name === "scvLedgerKeyContractInstance") {
      const loan = this.loans.find((entry) => entry.escrow === contract);
      if (!loan && contract !== CASH) return null;
      return xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
          storage: loan
            ? [new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([symbol("Loan")]), val: this.loan(loan) })]
            : null,
        }),
      );
    }
    const [kind, value] = scValToNative(key) as [string, unknown];
    if (kind === "Loan") {
      const loan = this.loans[Number(value)];
      return loan ? address(loan.escrow) : null;
    }
    if (kind === "Redeem") {
      return this.redemptions.has(value as string) ? this.redeemRequest() : null;
    }
    return null;
  }

  private loan(loan: StandInLoan): xdr.ScVal {
    return xdr.ScVal.scvMap([
      field("borrowed", i128(500n)),
      field("cash", address(CASH)),
      field("collateral_amount", i128(1_000n)),
      field("cover", address(COVER)),
      field("gated", address(GATED)),
      field("maturity", nativeToScVal(BigInt(loan.maturity), { type: "u64" })),
      field("note", address(NOTE)),
      field("pool", address(POOL)),
      field("reserve", i128(1_000n)),
      field("status", xdr.ScVal.scvU32(STATUS_NUMBER[loan.status])),
    ]);
  }

  private simulated(invocation: xdr.InvokeContractArgs): xdr.ScVal {
    const fn = invocation.functionName().toString();
    const args = invocation.args().map((arg) => scValToNative(arg) as unknown);
    const typed = (spec: Spec, value: unknown): xdr.ScVal =>
      spec.nativeToScVal(value, spec.getFunc(fn).outputs()[0]);
    switch (fn) {
      case "loan_at": {
        const loan = this.loans[Number(args[0])];
        return loan ? address(loan.escrow) : xdr.ScVal.scvVoid();
      }
      case "is_escrow":
        return xdr.ScVal.scvBool(this.loans.some((loan) => loan.escrow === args[0]));
      case "outstanding":
        return typed(this.specs.cover, 1_000n);
      case "balance":
        return i128(1_000n);
      case "get_positions":
        return typed(this.specs.pool, {
          liabilities: [[0, 500n]],
          collateral: [[1, 1_000n]],
          supply: [],
        });
      case "get_reserve":
        return typed(this.specs.pool, {
          asset: args[0],
          config: {
            c_factor: 0, decimals: 7, enabled: true, index: args[0] === CASH ? 0 : 1, l_factor: 0,
            max_util: 0, r_base: 0, r_one: 0, r_three: 0, r_two: 0, reactivity: 0, supply_cap: 0n,
            util: 0,
          },
          data: {
            b_rate: SCALAR_12, b_supply: 0n, backstop_credit: 0n, d_rate: SCALAR_12, d_supply: 0n,
            ir_mod: 0n, last_time: 0n,
          },
          scalar: 10_000_000n,
        });
      case "settle":
      case "complete_redeem":
        return xdr.ScVal.scvVoid();
      default:
        throw new Error(`stand-in does not simulate ${fn}`);
    }
  }
}
