import { Asset, StrKey, TransactionBuilder, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  decodeContractInvocations,
  decodeTransactionMeta,
  type ArchivedReceipt,
  type ContractDataChange,
  type DecodedEvent,
  type TokenMovement,
} from "./verify-demo.js";

const RATE_SCALE = 1_000_000_000_000n;

/** A claim needs a receipt that this copy does not hold, which says nothing about the claim. */
export class MissingReceipt extends Error {
  constructor(readonly hash: string) {
    super(`no saved receipt of ${hash} in this copy`);
  }
}

export interface Balance {
  amount: bigint;
  authorized: boolean;
}

export interface Deployment {
  deployer: string;
  salt: string;
  wasm: string;
  args: unknown[];
}

interface BalanceChange extends Balance {
  token: string;
  holder: string;
  kind: ContractDataChange["kind"];
  ledger: number | null;
}

/** One transaction, read from its saved receipt. */
export interface ReadTransaction {
  hash: string;
  ledger: number;
  at: string;
  /** Unix seconds. */
  time: number;
  source: string;
  call: { contract: string; name: string; args: unknown[] } | null;
  deployment: Deployment | null;
  /** Payments outside contracts, with the issuer of what was paid. */
  payments: Array<{ to: string; issuer: string | undefined }>;
  returned: unknown;
  events: DecodedEvent[];
  movements: TokenMovement[];
  changes: ContractDataChange[];
  balances: BalanceChange[];
}

export type When = "before" | "after";

export interface Position {
  collateral: bigint;
  debtShares: bigint;
}

const contractAddress = (id: unknown): string => StrKey.encodeContract(Buffer.from(id as ArrayLike<number>));

/** A receipt's time as unix seconds: older receipts hold those, newer ones an ISO time. */
export function receiptSeconds(createdAt: string): number {
  return /^\d+$/.test(createdAt) ? Number(createdAt) : Math.floor(Date.parse(createdAt) / 1000);
}

export function isoTime(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
}

/** What a debt in the pool's own debt shares is worth, rounded up as Blend does. */
export function debtValue(debtShares: bigint, rate: bigint): bigint {
  return (debtShares * rate + RATE_SCALE - 1n) / RATE_SCALE;
}

export function sameLedgerKey(key: unknown, kind: string, owner: string): boolean {
  return Array.isArray(key) && key[0] === kind && key[1] === owner;
}

function readDeployment(operation: xdr.Operation): Deployment | null {
  if (operation.body().switch().name !== "invokeHostFunction") return null;
  const host = operation.body().invokeHostFunctionOp().hostFunction();
  if (host.switch().name !== "hostFunctionTypeCreateContractV2") return null;
  const created = host.createContractV2();
  const origin = created.contractIdPreimage().fromAddress();
  const deployer = origin.address();
  return {
    deployer: scValToNative(xdr.ScVal.scvAddress(deployer)) as string,
    salt: Buffer.from(origin.salt()).toString("hex"),
    wasm: Buffer.from(created.executable().wasmHash()).toString("hex"),
    args: created.constructorArgs().map((arg) => scValToNative(arg) as unknown),
  };
}

/** An account holds its tokens in trust lines, which the contract data of a receipt does not show. */
function trustLineChanges(resultMetaXdr: string, networkPassphrase: string): BalanceChange[] {
  const meta = xdr.TransactionMeta.fromXDR(resultMetaXdr, "base64");
  const found: BalanceChange[] = [];
  for (const operation of (meta.switch() === 4 ? meta.v4() : meta.v3()).operations()) {
    for (const change of operation.changes()) {
      const name = change.switch().name;
      if (name !== "ledgerEntryState" && name !== "ledgerEntryUpdated" && name !== "ledgerEntryCreated") continue;
      const kind = name === "ledgerEntryState" ? "state" : name === "ledgerEntryUpdated" ? "updated" : "created";
      const entry = kind === "state" ? change.state() : kind === "updated" ? change.updated() : change.created();
      if (entry.data().switch().name !== "trustline") continue;
      const line = entry.data().trustLine();
      if (!line.asset().switch().name.startsWith("assetTypeCreditAlphanum")) continue;
      found.push({
        token: Asset.fromOperation(line.asset() as unknown as xdr.Asset).contractId(networkPassphrase),
        holder: StrKey.encodeEd25519PublicKey(line.accountId().ed25519()),
        amount: BigInt(line.balance().toString()),
        authorized: (line.flags() & 1) === 1,
        kind,
        ledger: entry.lastModifiedLedgerSeq(),
      });
    }
  }
  return found;
}

/** The saved receipts of one record, read as the history of what its transactions did. */
export class ReceiptBook {
  private readonly read = new Map<string, ReadTransaction>();
  private order: ReadTransaction[] | null = null;

  constructor(
    private readonly hashes: readonly string[],
    private readonly receipts: ReadonlyMap<string, ArchivedReceipt>,
    readonly tokens: Readonly<{ usdc: string; gated: string; note: string }>,
    private readonly networkPassphrase: string,
  ) {}

  tx(hash: string | null | undefined): ReadTransaction {
    if (typeof hash !== "string") throw new Error("the record names no transaction");
    const known = this.read.get(hash);
    if (known) return known;
    const receipt = this.receipts.get(hash);
    if (!receipt?.envelopeXdr || !receipt.resultMetaXdr) throw new MissingReceipt(hash);
    const envelope = TransactionBuilder.fromXDR(receipt.envelopeXdr, this.networkPassphrase);
    const inner = "innerTransaction" in envelope ? envelope.innerTransaction : envelope;
    const operations = inner.toEnvelope().v1().tx().operations();
    const [call] = decodeContractInvocations(receipt.envelopeXdr) ?? [];
    const decoded = decodeTransactionMeta(receipt.resultMetaXdr, Object.values(this.tokens));
    const contractBalances = decoded.contractDataChanges.flatMap(({ contract, key, value, kind, lastModifiedLedger }) => {
      if (contract !== this.tokens.usdc && contract !== this.tokens.gated) return [];
      if (!Array.isArray(key) || key[0] !== "Balance") return [];
      const { amount = 0n, authorized = false } = (value ?? {}) as Partial<Balance>;
      return [{ token: contract, holder: String(key[1]), amount, authorized, kind, ledger: lastModifiedLedger }];
    });
    const time = receiptSeconds(receipt.createdAt);
    const tx: ReadTransaction = {
      hash,
      ledger: receipt.ledger,
      at: isoTime(time),
      time,
      source: inner.source,
      call: call ? { contract: call.contractId, name: call.functionName, args: call.args } : null,
      deployment: operations.length === 1 ? readDeployment(operations[0]) : null,
      payments: inner.operations.flatMap((operation) =>
        operation.type === "payment" ? [{ to: operation.destination, issuer: operation.asset.getIssuer() }] : []),
      returned: decoded.returnValue,
      events: decoded.events,
      movements: decoded.movements,
      changes: decoded.contractDataChanges,
      balances: [...contractBalances, ...trustLineChanges(receipt.resultMetaXdr, this.networkPassphrase)],
    };
    this.read.set(hash, tx);
    return tx;
  }

  /** Every transaction of the record, in the order of the ledgers. */
  all(): ReadTransaction[] {
    this.order ??= [...new Set(this.hashes)].map((hash) => this.tx(hash)).sort((a, b) => a.ledger - b.ledger);
    return this.order;
  }

  /** What one transaction moved from one party to another. */
  moved(hash: string | undefined, token: string, from: string | null, to: string | null): bigint {
    return this.tx(hash).movements.reduce(
      (sum, move) =>
        move.kind === "transfer" && move.contract === token &&
        (from === null || move.from === from) && (to === null || move.to === to)
          ? sum + (move.amount ?? 0n)
          : sum,
      0n,
    );
  }

  /** The newest value the record's receipts show around one transaction. */
  private around<T extends { kind: ContractDataChange["kind"] }>(
    hash: string | undefined,
    when: When,
    changes: (tx: ReadTransaction) => T[],
  ): T | null {
    const at = this.tx(hash);
    const own = changes(at);
    if (own.length > 0) {
      if (when === "after") return own[own.length - 1];
      return own[0].kind === "created" ? null : own[0];
    }
    const earlier = this.all().slice(0, this.all().indexOf(at)).reverse();
    for (const tx of earlier) {
      const found = changes(tx);
      if (found.length > 0) return found[found.length - 1];
    }
    return null;
  }

  /** Nobody holds a token before the first transaction that gives them some. */
  balance(hash: string | undefined, token: string, holder: string, when: When): Balance & { ledger: number | null } {
    return (
      this.around(hash, when, (tx) =>
        tx.balances.filter((change) => change.token === token && change.holder === holder),
      ) ?? { amount: 0n, authorized: false, ledger: null }
    );
  }

  /** NOTE keeps plain amounts, and removes an entry that reaches zero. */
  noteBalance(hash: string | undefined, holder: string, when: When): bigint {
    const found = this.around(hash, when, (tx) =>
      tx.changes.filter((change) => change.contract === this.tokens.note && sameLedgerKey(change.key, "Balance", holder)),
    );
    return typeof found?.value === "bigint" ? found.value : 0n;
  }

  position(hash: string | undefined, pool: string, owner: string, when: When): Position {
    const found = this.around(hash, when, (tx) =>
      tx.changes.filter((change) => change.contract === pool && sameLedgerKey(change.key, "Positions", owner)),
    );
    const { collateral = {}, liabilities = {} } = (found?.value ?? {}) as Record<string, Record<string, bigint>>;
    const sum = (amounts: Record<string, bigint>): bigint => Object.values(amounts).reduce((total, amount) => total + amount, 0n);
    return { collateral: sum(collateral), debtShares: sum(liabilities) };
  }

  /** What the cover says is still outstanding on a loan. */
  outstanding(hash: string | undefined, cover: string, escrow: string, when: When): bigint {
    const found = this.around(hash, when, (tx) =>
      tx.changes.filter((change) => change.contract === cover && sameLedgerKey(change.key, "Outstanding", escrow)),
    );
    return typeof found?.value === "bigint" ? found.value : 0n;
  }

  /** The pool's rate for USDC debt. It only grows. */
  debtRate(hash: string | undefined, pool: string, when: When): bigint {
    const found = this.around(hash, when, (tx) =>
      tx.changes.filter((change) => change.contract === pool && sameLedgerKey(change.key, "ResData", this.tokens.usdc)),
    );
    const rate = (found?.value as { d_rate?: bigint } | null | undefined)?.d_rate;
    if (typeof rate !== "bigint") throw new Error("no receipt of this record shows the pool's debt rate");
    return rate;
  }

  /** The rate the pool stored next, after one transaction; null when the receipts show none. */
  nextDebtRate(hash: string | undefined, pool: string): bigint | null {
    for (const tx of this.all().slice(this.all().indexOf(this.tx(hash)) + 1)) {
      const change = tx.changes.find(
        ({ contract, key, kind }) => contract === pool && kind === "state" && sameLedgerKey(key, "ResData", this.tokens.usdc),
      );
      if (change) return this.debtRate(tx.hash, pool, "after");
    }
    return null;
  }

  event(hash: string | undefined, contract: string, name: string): DecodedEvent {
    const tx = this.tx(hash);
    const found = tx.events.filter((event) => event.contract === contract && event.name === name);
    if (found.length !== 1) throw new Error(`transaction ${tx.hash} has ${found.length} ${name} events, not one`);
    return found[0];
  }
}
