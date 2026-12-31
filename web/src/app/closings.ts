/**
 * How a closed loan ended, read from the transaction that closed it. The
 * escrow itself says only "settled", and once both sides have collected, its
 * balances say nothing either. A closing never changes, so each is read once.
 */

import { Address as ScAddress, scValToNative, xdr } from "@stellar/stellar-sdk";
import { Api, type Server } from "@stellar/stellar-sdk/rpc";
import { safeStartLedger } from "../lib/events";
import type { StorageLike } from "../sandbox/keys";
import type { Address, Ending } from "./chain-types";
import { APP_STORAGE_PREFIX } from "./signer";

export interface Closing {
  ending: Exclude<Ending, null>;
  /** What the pool received for the debt. */
  paid: bigint;
  /** What a closer earned from the buyer's cash, on a market whose locked cash works in the pool. */
  closerFee: bigint;
}

export interface ClosingLoan {
  escrow: Address;
  borrower: Address;
  /** The buyer of the escrow: the paid buyer contract, or the backer of a program loan. */
  buyer: Address;
  reserve: bigint;
  /** The loan did not close before this time. */
  notBefore: number;
}

export type ClosingServer = Pick<Server, "getHealth" | "getEvents" | "getTransaction">;

/** Transactions opened for one page read; the rest follow on the next one. */
const MAX_PER_READ = 10;
const MAX_PAGES = 40;
/** Shorter than a real ledger, so that an estimate lands early rather than late. */
const SHORT_LEDGER_SECONDS = 4;

function topicText(topic: xdr.ScVal | undefined): string | null {
  if (!topic) return null;
  try {
    const value = scValToNative(topic) as unknown;
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

function transferAmount(data: xdr.ScVal): bigint {
  const value = scValToNative(data) as unknown;
  if (typeof value === "bigint") return value;
  const amount = (value as { amount?: unknown } | null)?.amount;
  if (typeof amount !== "bigint") throw new Error("A transfer has no readable amount.");
  return amount;
}

/** Blend's `repay` event carries the cash repaid, then the debt tokens burnt. */
function repaidAmount(data: xdr.ScVal): bigint {
  const value = scValToNative(data) as unknown;
  const amount = Array.isArray(value) ? (value[0] as unknown) : null;
  if (typeof amount !== "bigint") throw new Error("A repayment has no readable amount.");
  return amount;
}

/**
 * What the pool received is Blend's own `repay` events for the escrow, and for
 * the cover when the escrow had it fill a live auction in the same transaction.
 * An escrow whose cash is deposited in the pool nets the deposit against the
 * debt, so the cash moving between the escrow and the pool is the difference,
 * not the debt; without a `repay` event that difference is all there is to read.
 *
 * The loan was repaid when the borrower's own cash paid the debt, or when the
 * escrow handed at least the whole locked cash back in the same transaction (a
 * deposit comes back with its interest). `settle` by a closer never does
 * either: the locked cash pays.
 */
export function closingFrom(
  events: readonly xdr.ContractEvent[],
  loan: ClosingLoan,
  cashId: Address,
  poolId: Address,
  coverId: Address,
): Closing {
  let moved = 0n;
  let repaid: bigint | null = null;
  let fromBorrower = 0n;
  let closerFee = 0n;
  let returned = false;
  for (const event of events) {
    const id = event.contractId();
    if (!id) continue;
    const contract = ScAddress.fromScAddress(
      xdr.ScAddress.scAddressTypeContract(id),
    ).toString();
    const body = event.body().v0();
    const topics = body.topics();
    const name = topicText(topics[0]);
    if (contract === loan.escrow && name === "cash_held") returned = true;
    if (contract === loan.escrow && name === "closer_paid") closerFee += transferAmount(body.data());
    const repayer = topicText(topics[2]);
    if (contract === poolId && name === "repay" && topicText(topics[1]) === cashId && (repayer === loan.escrow || repayer === coverId)) {
      repaid = (repaid ?? 0n) + repaidAmount(body.data());
    }
    if (contract !== cashId || name !== "transfer") continue;
    const from = topicText(topics[1]);
    const to = topicText(topics[2]);
    const amount = transferAmount(body.data());
    if (from === loan.escrow && to === poolId) moved += amount;
    if (from === poolId && to === loan.escrow) moved -= amount;
    if (from === loan.borrower && to === loan.escrow) fromBorrower += amount;
    if (from === loan.escrow && to === loan.borrower) fromBorrower -= amount;
    if (from === loan.escrow && to === loan.buyer && amount >= loan.reserve) returned = true;
  }
  const paid = repaid ?? (moved > 0n ? moved : 0n);
  const byBorrower = paid > 0n && fromBorrower >= paid;
  return { ending: returned || byBorrower ? "repaid" : "paid-by-cash", paid, closerFee };
}

export class Closings {
  private readonly server: ClosingServer;
  private readonly storage: StorageLike;
  private readonly key: string;
  private readonly cashId: Address;
  private readonly poolId: Address;
  private readonly coverId: Address;
  private readonly deployedLedger: number;
  private readonly known = new Map<Address, Closing>();
  /** Closing transactions seen in the events, by escrow, with their ledger. */
  private readonly hashes = new Map<Address, { hash: string; ledger: number }>();
  /** Loans whose closing the network no longer keeps: testnet's RPC holds about a week. */
  private readonly gone = new Set<Address>();
  private scannedFrom = Number.POSITIVE_INFINITY;
  private cursor: string | null = null;

  constructor(options: {
    server: ClosingServer;
    storage: StorageLike;
    scope: string;
    cashId: Address;
    poolId: Address;
    coverId: Address;
    deployedLedger: number;
  }) {
    this.server = options.server;
    this.storage = options.storage;
    this.key = `${APP_STORAGE_PREFIX}${options.scope}.closings`;
    this.cashId = options.cashId;
    this.poolId = options.poolId;
    this.coverId = options.coverId;
    this.deployedLedger = options.deployedLedger;
    this.restore();
  }

  get(escrow: Address): Closing | null {
    return this.known.get(escrow) ?? null;
  }

  /** The loan closed, but before the oldest ledger the network still keeps, so how it ended cannot be read. */
  isGone(escrow: Address): boolean {
    return this.gone.has(escrow);
  }

  /** Look for the closings of these loans, most wanted first. */
  async learn(loans: readonly ClosingLoan[], now: number): Promise<void> {
    const wanted = loans.filter(({ escrow }) => !this.known.has(escrow) && !this.gone.has(escrow));
    if (wanted.length === 0) return;
    if (wanted.some(({ escrow }) => !this.hashes.has(escrow))) await this.scan(wanted, now);
    const found = wanted.filter(({ escrow }) => this.hashes.has(escrow)).slice(0, MAX_PER_READ);
    await Promise.all(
      found.map(async (loan) => {
        const seen = this.hashes.get(loan.escrow)!;
        const tx = await this.server.getTransaction(seen.hash);
        if (tx.status === Api.GetTransactionStatus.NOT_FOUND && tx.oldestLedger > seen.ledger) {
          this.gone.add(loan.escrow);
          return;
        }
        if (tx.status !== Api.GetTransactionStatus.SUCCESS) return;
        const events = tx.events.contractEventsXdr.flat();
        this.known.set(loan.escrow, closingFrom(events, loan, this.cashId, this.poolId, this.coverId));
      }),
    );
    this.save();
  }

  /**
   * Read the market's "loan settled" events, on from where the last read
   * ended. One request covers about 10,000 ledgers, so an empty page is not
   * the end. A closed loan whose event is not found by the latest ledger,
   * though it could have closed before the oldest ledger kept, is gone.
   */
  private async scan(wanted: readonly ClosingLoan[], now: number): Promise<void> {
    const health = await this.server.getHealth();
    const estimateOf = (notBefore: number) =>
      health.latestLedger - Math.ceil(Math.max(0, now - notBefore) / SHORT_LEDGER_SECONDS);
    const kept = safeStartLedger(health);
    const estimate = estimateOf(Math.min(...wanted.map(({ notBefore }) => notBefore)));
    const start = Math.max(kept, this.deployedLedger, estimate);
    if (start < this.scannedFrom) {
      this.scannedFrom = start;
      this.cursor = null;
    }
    const filters: Parameters<Server["getEvents"]>[0]["filters"] = [
      {
        type: "contract",
        topics: [[xdr.ScVal.scvSymbol("loan_settled").toXDR("base64"), "*"]],
      },
    ];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const read = await this.server.getEvents(
        this.cursor === null
          ? { startLedger: start, filters, limit: 100 }
          : { cursor: this.cursor, filters, limit: 100 },
      );
      for (const event of read.events) {
        if (event.contractId) {
          this.hashes.set(event.contractId.contractId(), { hash: event.txHash, ledger: event.ledger });
        }
      }
      const at = /^(\d+)-/.exec(read.cursor);
      const ended =
        read.cursor === "" ||
        read.cursor === this.cursor ||
        (read.events.length < 100 && (!at || Number(BigInt(at[1]!) >> 32n) >= health.latestLedger));
      if (read.cursor !== "") this.cursor = read.cursor;
      if (ended) {
        for (const { escrow, notBefore } of wanted) {
          if (!this.hashes.has(escrow) && Math.max(this.deployedLedger, estimateOf(notBefore)) < kept) {
            this.gone.add(escrow);
          }
        }
        return;
      }
    }
  }

  private restore(): void {
    try {
      const saved = JSON.parse(this.storage.getItem(this.key) ?? "[]") as [
        Address,
        Closing["ending"],
        string,
        string?,
      ][];
      for (const [escrow, ending, paid, closerFee] of saved) {
        // An earlier reader counted a netted closing as negative, or as nothing
        // when no cash moved, and saved no closer's fee: such a closing is read again.
        if (BigInt(paid) < 0n || (paid === "0" && closerFee === undefined)) continue;
        this.known.set(escrow, { ending, paid: BigInt(paid), closerFee: BigInt(closerFee ?? "0") });
      }
    } catch {
      // Unreadable: the closings are read from the chain again.
    }
  }

  private save(): void {
    const list = [...this.known].map(([escrow, { ending, paid, closerFee }]) => [
      escrow,
      ending,
      String(paid),
      String(closerFee),
    ]);
    try {
      this.storage.setItem(this.key, JSON.stringify(list.slice(-200)));
    } catch {
      // Kept in memory for this page only.
    }
  }
}
