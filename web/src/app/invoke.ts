/**
 * Sends one contract call for one account and does not lose track of it.
 *
 * - One call at a time per account, across tabs. A second press of the same
 *   button joins the first one.
 * - The signed envelope is saved before it is sent. While its result is
 *   unknown nothing else is sent: the next press, or the next page load, looks
 *   the old hash up first.
 * - Until its time limit the same envelope is offered to the network again
 *   every few seconds. Once a ledger has passed the limit it can never land, and
 *   a fresh one with a higher fee takes its place. The fresh one has the same
 *   sequence number, so the network can accept at most one of the two.
 * - A call that failed on chain is simulated again. The simulation either says
 *   why the contract refuses, or gives the fresh footprint that was missing.
 */

import { TransactionBuilder, type Transaction, type xdr } from "@stellar/stellar-sdk";
import type { Spec } from "@stellar/stellar-sdk/contract";
import { Api, assembleTransaction } from "@stellar/stellar-sdk/rpc";
import { CostError, requireFeeFits, requireRunFunds, type BalanceServer } from "../sandbox/cost";
import type { StorageLike } from "../sandbox/keys";
import { latestLedger } from "../sandbox/ledger";
import {
  clearPending,
  hexFromBytes,
  readPending,
  savePending,
  type SendTransport,
  type SignedTransactionRecord,
} from "../sandbox/send";
import { spareLoanKeysFor } from "../sandbox/start";
import {
  buildCallTx,
  DEFAULT_INSTRUCTION_MARGIN,
  DEFAULT_RESOURCE_FEE_MARGIN,
  DEFAULT_WRITE_MARGIN,
  decorateAssembledTransaction,
  inclusionFeeBidFor,
  SimulationFailureError,
  simulateWithRetry,
  StartConflictError,
  VISITOR_FEE_MAX,
  type SimServerLike,
} from "../sandbox/tx";
import type { Address, FailureKind, HistoryEntry, Progress, Result } from "./chain-types";
import { readAccount, type EntryServer } from "./account";
import { APP_STORAGE_PREFIX, WalletError, type AppSigner } from "./signer";

/** One press sends at most a first envelope and three fresh ones. */
const MAX_ENVELOPES = 4;
/** Each fresh envelope bids this many times more to be taken up. */
const FEE_STEP = 10n;
const POLL_MS = 1000;
/** Every so many polls the chain's clock is read and the envelope offered again. */
const POLLS_PER_CLOCK_READ = 4;
const MAX_POLLS = 150;
const MAX_MISSED_READS = 10;
const BUSY_WAIT_MS = 2000;
/** How long the second opinion on a lost envelope may take. */
const LANDED_TRIES = 10;
const MAX_SENT_ENTRIES = 100;
/** A node can show a ledger this much later than it closed. */
const LATE_READ_SECONDS = 10;
/** The network's answers that mean this envelope is dead and a new one is fine. */
const REPLACEABLE_CODES = new Set(["txBadSeq", "txTooLate", "txSorobanInvalid"]);

export interface Refusal {
  /** The contract that refused, when the simulation named it. */
  contract: Address | null;
  code: number | null;
  message: string;
}

export interface Explained {
  kind: FailureKind;
  detail: string;
}

/** The pool has no cash for this. The desk can put more in. */
export const LENT_OUT: Explained = { kind: "refused", detail: "The pool is lent out right now." };

const NO_FEES: Explained = {
  kind: "no-fees",
  detail: "This account has too little test XLM for the network fee.",
};

export interface Step<T> {
  /** Same key, same intention: a second press joins the first. */
  key: string;
  /** What the visitor did, for the history. */
  label: string;
  contractId: Address;
  spec: Spec;
  method: string;
  /** `now` is the ledger's clock, moved forward a little for a wallet. */
  args: (now: number) => object;
  /** The call opens a loan on the cover, which numbers all loans in one list. */
  opensLoan?: boolean;
  /** Looks at the simulated answer before anything is signed, and says what is wrong with it. */
  check?: (native: unknown) => Explained | null;
  /** What to do once before trying again when the answer was `LENT_OUT`. */
  whenLentOut?: () => Step<null>;
  parse: (native: unknown) => T;
  escrow: (value: T) => Address | null;
  explain: (refusal: Refusal) => Explained;
}

export interface SenderDeps {
  server: SimServerLike & BalanceServer & EntryServer;
  transport: SendTransport;
  storage: StorageLike;
  /** Names the market in saved records, so another market never reads them. */
  scope: string;
  networkPassphrase: string;
  rpcUrl: string;
  horizonUrl: string;
  coverId: Address;
  firstLoanIndex: number;
  fetchImpl: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  /** Gets an account more test XLM for the network fees. False when it did not come. */
  topUp?: (address: Address) => Promise<boolean>;
}

interface Meta {
  key: string;
  label: string;
  sequence: string;
  /** Hashes of envelopes with the same sequence number that ran out before this one. */
  earlier: string[];
}

type Success = { status: "success"; returnValue: unknown; ledger: number };

type Followed =
  | Success
  | { status: "failed" }
  | { status: "gone" }
  | { status: "unknown" };

type Sent = Followed | { status: "refused"; code: string | null };

type Landed =
  | { status: "never" }
  | { status: "unclear" }
  /** `found` is null when only Horizon still knows it, so its answer cannot be read. */
  | { status: "landed"; record: SignedTransactionRecord; found: Success | null };

function metaOf(record: SignedTransactionRecord): Meta | null {
  try {
    const meta = JSON.parse(record.stateBefore) as Partial<Meta> | null;
    return typeof meta?.key === "string" &&
      typeof meta.label === "string" &&
      typeof meta.sequence === "string"
      ? { key: meta.key, label: meta.label, sequence: meta.sequence, earlier: meta.earlier ?? [] }
      : null;
  } catch {
    return null;
  }
}

/** The headline error of a failed simulation, and the contract it started in. */
export function refusalFrom(message: string): Refusal {
  const headline = /Error\(Contract,\s*#(\d+)\)/.exec(message);
  if (!headline) return { contract: null, code: null, message };
  let contract: Address | null = null;
  // The log is newest first, so the last match is where the error started.
  const pattern = new RegExp(
    `contract:(C[A-Z2-7]{55}), topics:\\[error, Error\\(Contract, #${headline[1]}\\)`,
    "g",
  );
  for (const match of message.matchAll(pattern)) contract = match[1]!;
  return { contract, code: Number(headline[1]), message };
}

/** The call would work, but not as the visitor was told. */
class ChangedError extends Error {
  constructor(readonly explained: Explained) {
    super(explained.detail);
  }
}

function textOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class Sender {
  private readonly deps: SenderDeps;
  private readonly inFlight = new Map<string, Promise<Result<unknown>>>();
  private readonly queues = new Map<Address, Promise<unknown>>();
  /** The newest ledger that holds one of our calls; a read from before it is old. */
  confirmedLedger = 0;
  readonly listeners = new Set<(progress: Progress) => void>();
  /** Envelopes the network turned down. Their hash may still be found, but sending them again is no use. */
  private readonly turnedDown = new Set<string>();

  constructor(deps: SenderDeps) {
    this.deps = deps;
  }

  run<T>(signer: AppSigner, step: Step<T>): Promise<Result<T>> {
    const id = `${signer.address}|${step.key}`;
    const joined = this.inFlight.get(id);
    if (joined) return joined as Promise<Result<T>>;
    const mine = this.inTurn(signer.address, () => this.carryOut(signer, step)).finally(() =>
      this.inFlight.delete(id),
    );
    this.inFlight.set(id, mine);
    return mine;
  }

  /**
   * After a reload: look the saved call up once. The reload may have cut it off
   * before it reached the network, so the same signed envelope is offered again
   * while it is valid; it can land only once. One that is not found stays saved,
   * because the next press needs its place in the sequence.
   */
  async resume(address: Address): Promise<void> {
    if (this.queues.has(address)) return;
    const record = this.pending(address);
    if (!record) return;
    const found = await this.deps.transport.get(record.hash);
    if (found.status === "SUCCESS") {
      this.confirmed(address, record, found.ledger ?? 0, null);
    } else if (found.status === "FAILED") {
      this.clear(address, record.hash);
    } else if (!this.turnedDown.has(record.hash) && !(await this.isOver(record))) {
      await this.offerAgain(record);
    }
  }

  /** A saved call that nobody on this page waits for, and until when it can still land. */
  leftOpen(address: Address): { hash: string; until: number } | null {
    const record = this.queues.has(address) ? null : this.pending(address);
    return record && { hash: record.hash, until: record.maxTime + LATE_READ_SECONDS };
  }

  /** The calls this browser saw confirmed, newest first. */
  sent(address: Address): HistoryEntry[] {
    const raw = this.deps.storage.getItem(this.sentKey(address));
    if (raw === null) return [];
    try {
      const list = JSON.parse(raw) as unknown;
      return Array.isArray(list) ? (list as HistoryEntry[]) : [];
    } catch {
      return [];
    }
  }

  async now(): Promise<number> {
    const { server, horizonUrl, fetchImpl } = this.deps;
    return (await latestLedger({ rpc: server, horizonUrl, fetchImpl })).closeTime;
  }

  private sentKey(address: Address): string {
    return `${APP_STORAGE_PREFIX}${this.deps.scope}.sent.${address}`;
  }

  private pending(address: Address): SignedTransactionRecord | null {
    return readPending(this.deps.storage, this.deps.scope, address);
  }

  /** Forget a settled record, unless a newer one has taken its place. */
  private clear(address: Address, hash: string): void {
    if (this.pending(address)?.hash === hash) {
      clearPending(this.deps.storage, this.deps.scope, address);
    }
  }

  private inTurn<T>(address: Address, work: () => Promise<T>): Promise<T> {
    const before = this.queues.get(address) ?? Promise.resolve();
    const locks = globalThis.navigator?.locks;
    const name = `${APP_STORAGE_PREFIX}${this.deps.scope}.${address}`;
    const locked = () => (locks ? (locks.request(name, work) as Promise<T>) : work());
    const mine = before.then(locked, locked);
    this.queues.set(address, mine);
    const done = () => {
      if (this.queues.get(address) === mine) this.queues.delete(address);
    };
    mine.then(done, done);
    return mine;
  }

  /** Names of this account's calls on this site's other market, the auction drill. */
  namesElsewhere(address: Address): Map<string, string> {
    const { storage } = this.deps;
    const names = new Map<string, string>();
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (!key?.startsWith(APP_STORAGE_PREFIX) || !key.endsWith(`.sent.${address}`)) continue;
      if (key === this.sentKey(address)) continue;
      try {
        for (const { hash, label } of JSON.parse(storage.getItem(key)!) as HistoryEntry[])
          if (label) names.set(hash, label);
      } catch {
        // Not a list of ours. Those rows keep their plain name.
      }
    }
    return names;
  }

  private confirmed(
    address: Address,
    record: SignedTransactionRecord,
    ledger: number,
    escrow: Address | null,
  ): void {
    this.confirmedLedger = Math.max(this.confirmedLedger, ledger);
    const entry: HistoryEntry = {
      hash: record.hash,
      at: record.savedAt,
      label: metaOf(record)?.label ?? null,
      escrow,
    };
    const others = this.sent(address).filter((item) => item.hash !== record.hash);
    try {
      this.deps.storage.setItem(
        this.sentKey(address),
        JSON.stringify([entry, ...others].slice(0, MAX_SENT_ENTRIES)),
      );
    } catch {
      // The list is a convenience; Horizon still has the transaction.
    }
    this.clear(address, record.hash);
  }

  private finish<T>(
    signer: AppSigner,
    step: Step<T>,
    record: SignedTransactionRecord,
    found: Success,
  ): Result<T> {
    let value: T;
    try {
      value = step.parse(step.spec.funcResToNative(step.method, found.returnValue as xdr.ScVal));
    } catch (error) {
      this.confirmed(signer.address, record, found.ledger, null);
      return {
        ok: false,
        kind: "unknown-result",
        hash: record.hash,
        detail: `The transaction went through, but its answer could not be read: ${textOf(error)}`,
      };
    }
    this.confirmed(signer.address, record, found.ledger, step.escrow(value));
    return { ok: true, hash: record.hash, value };
  }

  /** All tries and what happens between them are one press, so nothing else comes in between. */
  private async carryOut<T>(signer: AppSigner, step: Step<T>): Promise<Result<T>> {
    let first = await this.execute(signer, step);
    if (!first.ok && first.kind === "no-fees" && (await this.deps.topUp?.(signer.address))) {
      first = await this.execute(signer, step);
    }
    if (first.ok || first.detail !== LENT_OUT.detail || !step.whenLentOut) return first;
    // An envelope that is still open could land yet. It is settled first, by the next press.
    if (this.pending(signer.address)) return first;
    const refilled = await this.execute(signer, step.whenLentOut());
    if (!refilled.ok && refilled.kind !== "refused") return refilled;
    // Refused means that someone else was faster.
    return this.execute(signer, step);
  }

  private async execute<T>(signer: AppSigner, step: Step<T>): Promise<Result<T>> {
    /** The last envelope that ran out unseen. Its place in the sequence is still ours. */
    let ranOut: SignedTransactionRecord | null = null;
    let lastHash: string | null = null;
    const old = this.pending(signer.address);
    if (old) {
      const found = await this.follow(old, await this.isOver(old));
      if (found.status === "unknown") return unknown(old.hash);
      if (found.status === "success") {
        if (metaOf(old)?.key === step.key) return this.finish(signer, step, old, found);
        this.confirmed(signer.address, old, found.ledger, null);
      } else if (found.status === "gone") {
        ranOut = old;
      } else {
        this.clear(signer.address, old.hash);
      }
    }
    let plainMargins = false;
    let feeFactor = 1n;
    for (let attempt = 1; attempt <= MAX_ENVELOPES; attempt += 1) {
      let record: SignedTransactionRecord;
      try {
        this.tell({ phase: "preparing", attempt });
        const built = await this.build(signer, step, plainMargins, feeFactor);
        if (ranOut && metaOf(ranOut)?.sequence !== built.sequence) {
          const landed = await this.landed(ranOut);
          if (landed.status === "unclear") return unknown(ranOut.hash);
          if (landed.status === "landed") {
            const same = metaOf(ranOut)?.key === step.key;
            if (same && landed.found) return this.finish(signer, step, landed.record, landed.found);
            this.confirmed(signer.address, landed.record, landed.found?.ledger ?? 0, null);
            this.clear(signer.address, ranOut.hash);
            if (same) {
              return {
                ok: false,
                kind: "unknown-result",
                hash: landed.record.hash,
                detail: "This went through earlier. Nothing was sent again.",
              };
            }
          }
          ranOut = null;
        }
        this.tell({ phase: "signing", attempt });
        const xdrText = await signer.sign(built.tx);
        const hash = hexFromBytes(built.tx.hash());
        const signed = TransactionBuilder.fromXDR(xdrText, this.deps.networkPassphrase);
        if (hexFromBytes(signed.hash()) !== hash) {
          throw new WalletError(
            "wallet-failed",
            "It signed something other than this step.",
          );
        }
        const lost = ranOut && metaOf(ranOut);
        record = {
          hash,
          maxTime: built.maxTime,
          xdr: xdrText,
          label: signer.address,
          stateBefore: JSON.stringify({
            key: step.key,
            label: step.label,
            sequence: built.sequence,
            earlier: ranOut && lost ? [ranOut.hash, ...lost.earlier] : [],
          } satisfies Meta),
          savedAt: built.maxTime - signer.timeLimitSeconds,
        };
      } catch (error) {
        // The contract may refuse only because the earlier envelope did land.
        const seen = ranOut && metaOf(ranOut)?.key === step.key && (await this.lookAll(ranOut));
        if (seen) return this.finish(signer, step, seen.record, seen.found);
        const why = this.explainError(error, step);
        // One went out before this, from this press or an earlier one of the same button.
        const sent = lastHash ?? (ranOut && metaOf(ranOut)?.key === step.key ? ranOut.hash : null);
        if (sent && (why.kind === "offline" || why.kind.startsWith("wallet-"))) return unknown(sent);
        return { ok: false, hash: lastHash, ...why };
      }
      try {
        savePending(this.deps.storage, this.deps.scope, record);
      } catch {
        return {
          ok: false,
          kind: "refused",
          hash: lastHash,
          detail: "This browser would not save the signed transaction, so it was not sent.",
        };
      }
      lastHash = record.hash;
      this.tell({ phase: "sent", attempt });
      const sent = await this.send(record);
      if (sent.status === "success") return this.finish(signer, step, record, sent);
      if (sent.status === "unknown") return unknown(record.hash);
      if (sent.status === "gone") {
        ranOut = record;
        feeFactor *= FEE_STEP;
        continue;
      }
      this.clear(signer.address, record.hash);
      if (sent.status === "failed") {
        // It used the place in the sequence, so an earlier envelope is dead too.
        ranOut = null;
      } else {
        if (ranOut) savePending(this.deps.storage, this.deps.scope, ranOut);
        if (sent.code === "txSorobanInvalid") plainMargins = true;
        if (sent.code === null || !REPLACEABLE_CODES.has(sent.code)) {
          return { ok: false, hash: record.hash, ...explainCode(sent.code) };
        }
        // The network's nodes can be a ledger apart. Give them a moment to agree.
        await this.deps.sleep(BUSY_WAIT_MS);
      }
    }
    if (ranOut) {
      return {
        ok: false,
        kind: "unknown-result",
        hash: ranOut.hash,
        detail: `The network did not take this up in ${MAX_ENVELOPES} tries. Nothing was sent twice.`,
      };
    }
    return {
      ok: false,
      kind: "refused",
      hash: lastHash,
      detail: `The network did not carry this out after ${MAX_ENVELOPES} tries. Try again.`,
    };
  }

  private tell(progress: Progress): void {
    for (const listener of this.listeners) listener(progress);
  }

  private explainError<T>(error: unknown, step: Step<T>): Explained {
    if (error instanceof ChangedError) return error.explained;
    if (error instanceof WalletError) return { kind: error.kind, detail: error.message };
    if (error instanceof CostError) {
      return error.reason === "balance"
        ? NO_FEES
        : { kind: "refused", detail: "The network's fee is too high right now. Try again later." };
    }
    const message = textOf(error);
    if (/^account not found/i.test(message)) return NO_FEES;
    if (error instanceof StartConflictError) return step.explain(refusalFrom(message));
    if (error instanceof SimulationFailureError && !error.network) {
      return step.explain(refusalFrom(message));
    }
    return { kind: "offline", detail: message };
  }

  private async build<T>(
    signer: AppSigner,
    step: Step<T>,
    plainMargins: boolean,
    feeFactor: bigint,
  ): Promise<{ tx: Transaction; sequence: string; maxTime: number }> {
    const { server, networkPassphrase, rpcUrl, fetchImpl } = this.deps;
    const bid = (await inclusionFeeBidFor({ server, fetchImpl, rpcUrl })) * feeFactor;
    const inclusionFee = bid < VISITOR_FEE_MAX ? bid : VISITOR_FEE_MAX;
    const feeMargin = DEFAULT_RESOURCE_FEE_MARGIN;
    // A node one ledger behind can refuse a good step, so a refusal is asked
    // for once more before it is believed.
    let refusals = 0;
    const simulated = await simulateWithRetry({
      sleep: this.deps.sleep,
      random: this.deps.random,
      conflict: (error) =>
        /^account not found/i.test(error) || (/Error\(Contract,/.test(error) && ++refusals > 1),
      attempt: async () => {
        const { account } = await readAccount(server, signer.address);
        const now = await this.now();
        const base = buildCallTx({
          account,
          networkPassphrase,
          contractId: step.contractId,
          spec: step.spec,
          method: step.method,
          args: step.args(now + signer.leadSeconds),
          nowSeconds: now,
          timeoutSeconds: signer.timeLimitSeconds,
          fee: inclusionFee.toString(),
        });
        const simulation = await server.simulateTransaction(base);
        if (Api.isSimulationError(simulation)) return { ok: false, error: simulation.error };
        if (!Api.isSimulationSuccess(simulation)) {
          return { ok: false, error: "Simulation did not return resource data." };
        }
        requireFeeFits(BigInt(simulation.minResourceFee), feeMargin, inclusionFee);
        const { tx, newFee } = decorateAssembledTransaction(
          assembleTransaction(base, simulation).build(),
          {
            networkPassphrase,
            feeMargin,
            inclusionFee,
            writeMargin: plainMargins ? 0 : DEFAULT_WRITE_MARGIN,
            instructionMargin: plainMargins ? 0 : DEFAULT_INSTRUCTION_MARGIN,
            ...(step.opensLoan
              ? {
                  appendKeys: (data) =>
                    spareLoanKeysFor(data, this.deps.coverId, this.deps.firstLoanIndex),
                }
              : {}),
          },
        );
        const answer = simulation.result?.retval;
        return { ok: true, value: { tx, newFee, answer, maxTime: now + signer.timeLimitSeconds } };
      },
    });
    const { tx, newFee, answer, maxTime } = simulated.value;
    const wrong = step.check?.(step.spec.funcResToNative(step.method, answer!));
    if (wrong) throw new ChangedError(wrong);
    if (step.opensLoan) await requireRunFunds(server, signer.address, newFee);
    return { tx, sequence: tx.sequence, maxTime };
  }

  private async send(record: SignedTransactionRecord): Promise<Sent> {
    for (;;) {
      let sent;
      try {
        sent = await this.deps.transport.send(record.xdr);
      } catch {
        // The reply was lost, not necessarily the transaction.
        return this.follow(record);
      }
      if (sent.status === "ERROR") {
        const found = await this.look(record.hash);
        return found ?? { status: "refused", code: sent.code ?? null };
      }
      if (sent.status !== "TRY_AGAIN_LATER") return this.follow(record);
      // Not taken up yet. The same envelope can be offered again safely.
      await this.deps.sleep(BUSY_WAIT_MS);
      const found = await this.look(record.hash);
      if (found) return found;
      if (await this.isOver(record)) return this.follow(record);
    }
  }

  /** The final result under this hash, or null when none was seen. */
  private async look(
    hash: string,
  ): Promise<Extract<Followed, { status: "success" | "failed" }> | null> {
    try {
      const found = await this.deps.transport.get(hash);
      if (found.status === "SUCCESS") {
        return { status: "success", returnValue: found.returnValue, ledger: found.ledger ?? 0 };
      }
      return found.status === "FAILED" ? { status: "failed" } : null;
    } catch {
      return null;
    }
  }

  private async isOver(record: SignedTransactionRecord): Promise<boolean> {
    try {
      return (await this.now()) > record.maxTime;
    } catch {
      return false;
    }
  }

  /**
   * The network can drop an envelope it had accepted. Offering the same one
   * again cannot carry it out twice, and only its hash says how it went.
   */
  private async offerAgain(record: SignedTransactionRecord): Promise<void> {
    try {
      const { status } = await this.deps.transport.send(record.xdr);
      if (status === "ERROR") this.turnedDown.add(record.hash);
    } catch {
      // The next look at the hash decides.
    }
  }

  /**
   * Watch a sent envelope until it lands, fails, or can no longer land. `over`
   * says that its time had already passed when the watching began.
   */
  private async follow(record: SignedTransactionRecord, over = false): Promise<Followed> {
    let missed = 0;
    for (let poll = 1; poll <= MAX_POLLS; poll += 1) {
      try {
        const found = await this.deps.transport.get(record.hash);
        missed = 0;
        if (found.status === "SUCCESS") {
          return { status: "success", returnValue: found.returnValue, ledger: found.ledger ?? 0 };
        }
        if (found.status === "FAILED") return { status: "failed" };
        // Not found, on a read made after the envelope's time was over.
        if (over) return { status: "gone" };
      } catch {
        missed += 1;
        if (missed >= MAX_MISSED_READS) return { status: "unknown" };
      }
      if (poll % POLLS_PER_CLOCK_READ === 0) {
        over = await this.isOver(record);
        if (!over) await this.offerAgain(record);
      }
      await this.deps.sleep(POLL_MS);
    }
    return { status: "unknown" };
  }

  /** An envelope or one that ran out before it in the same place, if the node saw it land. */
  private async lookAll(
    record: SignedTransactionRecord,
  ): Promise<{ record: SignedTransactionRecord; found: Success } | null> {
    for (const hash of [record.hash, ...(metaOf(record)?.earlier ?? [])]) {
      const found = await this.look(hash);
      if (found?.status === "success") return { record: { ...record, hash }, found };
    }
    return null;
  }

  /**
   * The account's sequence moved past an envelope that was never seen. Either
   * it landed after all, or something else used its place. Horizon counts as
   * saying "never" only once it holds a ledger from after the time limit.
   */
  private async landed(record: SignedTransactionRecord): Promise<Landed> {
    const { horizonUrl, fetchImpl, sleep } = this.deps;
    const base = `${horizonUrl.replace(/\/$/, "")}/transactions/`;
    let landedHash: string | null = null;
    for (let attempt = 1; attempt <= LANDED_TRIES; attempt += 1) {
      const seen = await this.lookAll(record);
      if (seen) return { status: "landed", ...seen };
      try {
        const horizon = await latestLedger({ horizonUrl, fetchImpl });
        let missing = 0;
        const hashes = [record.hash, ...(metaOf(record)?.earlier ?? [])];
        for (const hash of hashes) {
          const response = await fetchImpl(base + hash);
          if (response.status === 404) missing += 1;
          else if (response.ok) {
            const body = (await response.json()) as { successful?: unknown };
            if (body.successful === false) return { status: "never" };
            landedHash = hash;
          }
        }
        if (missing === hashes.length && horizon.closeTime > record.maxTime) {
          return { status: "never" };
        }
      } catch {
        // Horizon did not answer. Ask again.
      }
      await sleep(POLL_MS);
    }
    return landedHash === null
      ? { status: "unclear" }
      : { status: "landed", record: { ...record, hash: landedHash }, found: null };
  }
}

function unknown(hash: string): Result<never> {
  return {
    ok: false,
    kind: "unknown-result",
    hash,
    detail: "The network has not said yet whether this went through. Nothing will be sent twice.",
  };
}

function explainCode(code: string | null): Explained {
  if (code === "txInsufficientBalance" || code === "txNoAccount") return NO_FEES;
  return {
    kind: "refused",
    detail: `The network refused the transaction${code ? ` (${code})` : ""}. Try again.`,
  };
}
