/**
 * Loan board: the last 50 sandbox loans from the cover's Loan(n) list,
 * counted from batched ledger reads. No per-loan RPC loop is used:
 *   1. read the cover instance entry for its LoanCounter;
 *   2. batch the cover Loan(n) entries for the last up to 50 indices;
 *   3. batch the covered-escrow instance entries that hold each Loan status;
 *   4. batch the share SAC Balance(escrow) entries for balance and authorized.
 * Every expected entry must be present and readable; otherwise the board is
 * unavailable and shows no totals.
 */

import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";

export interface BoardEntry {
  key: xdr.LedgerKey;
  val: xdr.LedgerEntryData;
}

export interface BoardLedgerReader {
  getLedgerEntries(
    keys: readonly xdr.LedgerKey[],
  ): Promise<{ entries: readonly BoardEntry[]; latestLedger: number }>;
  latestCloseTime(): Promise<number>;
}

export interface BoardInput {
  coverId: string;
  shareId: string;
  deskId: string;
  firstLoanIndex: number;
  limit?: number;
}

export interface BoardCounts {
  total: number;
  frozenOrTakenBack: number;
  ofThoseClosed: number;
  stillOpen: number;
  notDueYet: number;
  dueNotClosed: number;
}

export type BoardResult =
  | ({
      ok: true;
      ledger: number;
      indices: number[];
      closeableEscrow: string | null;
    } & BoardCounts)
  | { ok: false; error: string };

export const BOARD_LIMIT = 50;
/** Offer a loan to others only when its own visitor has clearly left it. */
export const CLOSE_ONE_AFTER_SECONDS = 600n;

function contractDataKey(
  contractId: string,
  key: xdr.ScVal,
  durability: xdr.ContractDataDurability,
): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key,
      durability,
    }),
  );
}

export function coverInstanceKey(coverId: string): xdr.LedgerKey {
  return contractDataKey(
    coverId,
    xdr.ScVal.scvLedgerKeyContractInstance(),
    xdr.ContractDataDurability.persistent(),
  );
}

export function coverLoanKey(coverId: string, index: number): xdr.LedgerKey {
  return contractDataKey(
    coverId,
    xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("Loan"),
      xdr.ScVal.scvU64(xdr.Uint64.fromString(String(index)) as xdr.Uint64),
    ]),
    xdr.ContractDataDurability.persistent(),
  );
}

export function escrowInstanceKey(escrowId: string): xdr.LedgerKey {
  return contractDataKey(
    escrowId,
    xdr.ScVal.scvLedgerKeyContractInstance(),
    xdr.ContractDataDurability.persistent(),
  );
}

export function deskSeatKey(deskId: string, visitor: string): xdr.LedgerKey {
  return contractDataKey(
    deskId,
    xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("Seat"),
      new Address(visitor).toScVal(),
    ]),
    xdr.ContractDataDurability.persistent(),
  );
}

export function shareBalanceKey(shareId: string, holder: string): xdr.LedgerKey {
  return contractDataKey(
    shareId,
    xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("Balance"),
      new Address(holder).toScVal(),
    ]),
    xdr.ContractDataDurability.persistent(),
  );
}

function keyId(key: xdr.LedgerKey): string {
  return key.toXDR("base64");
}

function storageKeyName(key: xdr.ScVal): string | null {
  if (key.switch().name === "scvSymbol") return String(key.sym());
  if (key.switch().name === "scvVec") {
    const first = key.vec()?.[0];
    if (first && first.switch().name === "scvSymbol") return String(first.sym());
  }
  return null;
}

function fieldOf(value: unknown, name: string): unknown {
  if (value instanceof Map) {
    for (const [key, field] of value.entries()) {
      if (String(key) === name) return field;
    }
    return undefined;
  }
  if (typeof value === "object" && value !== null) {
    return (value as Record<string, unknown>)[name];
  }
  return undefined;
}

function asBigInt(value: unknown, field: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  throw new Error(`Field ${field} is not an integer.`);
}

function instanceStorageOf(entry: BoardEntry): readonly xdr.ScMapEntry[] {
  const val = entry.val;
  if (val.switch().name !== "contractData") {
    throw new Error("Entry is not contract data.");
  }
  const inner = val.contractData().val();
  if (inner.switch().name !== "scvContractInstance") {
    throw new Error("Entry has no contract instance.");
  }
  return inner.instance().storage() ?? [];
}

function storageValue(
  storage: readonly xdr.ScMapEntry[],
  wanted: string,
): xdr.ScVal | null {
  for (const item of storage) {
    if (storageKeyName(item.key()) === wanted) return item.val();
  }
  return null;
}

function decodeLoanCounter(entry: BoardEntry): bigint {
  const storage = instanceStorageOf(entry);
  const counter = storageValue(storage, "LoanCounter");
  if (counter === null) {
    // A cover with no loans yet may never have written LoanCounter.
    const config = storageValue(storage, "Config");
    if (config === null) throw new Error("Cover instance has no storage entries.");
    return 0n;
  }
  return asBigInt(scValToNative(counter), "LoanCounter");
}

function decodeEscrowAddress(entry: BoardEntry): string {
  const val = entry.val;
  if (val.switch().name !== "contractData") {
    throw new Error("Loan entry is not contract data.");
  }
  const native = scValToNative(val.contractData().val());
  if (typeof native !== "string" || !native.startsWith("C")) {
    throw new Error("Loan entry does not hold a contract address.");
  }
  return native;
}

function decodeEscrowLoan(entry: BoardEntry): {
  status: number;
  borrower: string;
  maturity: bigint;
} {
  const storage = instanceStorageOf(entry);
  const loan = storageValue(storage, "Loan");
  if (loan === null) throw new Error("Escrow instance has no Loan entry.");
  const native = scValToNative(loan);
  const status = fieldOf(native, "status");
  const parsed =
    typeof status === "number"
      ? status
      : typeof status === "bigint"
        ? Number(status)
        : Number.NaN;
  if (parsed !== 0 && parsed !== 1 && parsed !== 2) {
    throw new Error("Escrow Loan status is not readable.");
  }
  const borrower = fieldOf(native, "borrower");
  if (typeof borrower !== "string" || borrower.length === 0) {
    throw new Error("Escrow Loan borrower is not readable.");
  }
  const maturity = asBigInt(fieldOf(native, "maturity"), "maturity");
  return { status: parsed, borrower, maturity };
}

function decodeTakenBackAt(entry: BoardEntry): bigint {
  const native = scValToNative(entry.val.contractData().val());
  const taken = fieldOf(native, "taken_back_at");
  return asBigInt(taken, "taken_back_at");
}

function decodeShareBalance(entry: BoardEntry): {
  amount: bigint;
  authorized: boolean;
} {
  const val = entry.val;
  if (val.switch().name !== "contractData") {
    throw new Error("Share entry is not contract data.");
  }
  const native = scValToNative(val.contractData().val());
  const amount = fieldOf(native, "amount");
  const authorized = fieldOf(native, "authorized");
  if (typeof authorized !== "boolean") {
    throw new Error("Share balance authorization is not readable.");
  }
  return { amount: asBigInt(amount, "amount"), authorized };
}

function indexEntries(
  entries: readonly BoardEntry[],
): Map<string, BoardEntry> {
  const byKey = new Map<string, BoardEntry>();
  for (const entry of entries) {
    byKey.set(keyId(entry.key), entry);
  }
  return byKey;
}

function needEntry(
  byKey: Map<string, BoardEntry>,
  key: xdr.LedgerKey,
  what: string,
): BoardEntry {
  const found = byKey.get(keyId(key));
  if (!found) throw new Error(`Missing ledger entry: ${what}.`);
  return found;
}

/**
 * Read the board. Any failed read, missing entry or unreadable value returns
 * { ok: false } and no counts, so the page never shows a total it did not read.
 */
export async function readBoard(
  reader: BoardLedgerReader,
  input: BoardInput,
): Promise<BoardResult> {
  const limit = input.limit ?? BOARD_LIMIT;
  try {
    if (!Number.isInteger(input.firstLoanIndex) || input.firstLoanIndex < 0) {
      return { ok: false, error: "firstLoanIndex is not a valid loan index." };
    }
    const first = await reader.getLedgerEntries([coverInstanceKey(input.coverId)]);
    const coverEntry = first.entries.find(
      (entry) => keyId(entry.key) === keyId(coverInstanceKey(input.coverId)),
    );
    if (!coverEntry) {
      return { ok: false, error: "The cover instance entry could not be read." };
    }
    const counter = Number(decodeLoanCounter(coverEntry));
    if (!Number.isSafeInteger(counter) || counter < 0) {
      return { ok: false, error: "The cover loan counter is not readable." };
    }
    const available = Math.max(0, counter - input.firstLoanIndex);
    const total = Math.min(limit, available);
    const start = counter - total;
    const indices: number[] = [];
    for (let index = start; index < counter; index += 1) indices.push(index);
    const ledger = first.latestLedger;
    if (total === 0) {
      return {
        ok: true,
        ledger,
        indices,
        total: 0,
        frozenOrTakenBack: 0,
        ofThoseClosed: 0,
        stillOpen: 0,
        notDueYet: 0,
        dueNotClosed: 0,
        closeableEscrow: null,
      };
    }

    const loanKeys = indices.map((index) => coverLoanKey(input.coverId, index));
    const loansResponse = await reader.getLedgerEntries(loanKeys);
    const loansByKey = indexEntries(loansResponse.entries);
    const escrows = indices.map((index, position) =>
      decodeEscrowAddress(needEntry(loansByKey, loanKeys[position]!, `Loan(${index})`)),
    );

    const escrowKeys = escrows.map((escrow) => escrowInstanceKey(escrow));
    const escrowResponse = await reader.getLedgerEntries(escrowKeys);
    const escrowByKey = indexEntries(escrowResponse.entries);
    const loans = escrows.map((escrow, position) =>
      decodeEscrowLoan(
        needEntry(escrowByKey, escrowKeys[position]!, `escrow ${escrow} loan`),
      ),
    );

    const shareKeys = escrows.map((escrow) =>
      shareBalanceKey(input.shareId, escrow),
    );
    const shareResponse = await reader.getLedgerEntries(shareKeys);
    const shareByKey = indexEntries(shareResponse.entries);
    const shares = escrows.map((escrow, position) =>
      decodeShareBalance(
        needEntry(shareByKey, shareKeys[position]!, `share balance for ${escrow}`),
      ),
    );

    const seatKeys = loans.map((loan) =>
      deskSeatKey(input.deskId, loan.borrower),
    );
    const seatResponse = await reader.getLedgerEntries(seatKeys);
    const seatByKey = indexEntries(seatResponse.entries);
    const takenBackAts = loans.map((loan, position) =>
      decodeTakenBackAt(
        needEntry(
          seatByKey,
          seatKeys[position]!,
          `desk seat for borrower ${loan.borrower}`,
        ),
      ),
    );

    let frozenOrTakenBack = 0;
    let ofThoseClosed = 0;
    let stillOpen = 0;
    let notDueYet = 0;
    let dueNotClosed = 0;
    let closeableEscrow: string | null = null;
    const openFrozenPositions: number[] = [];
    for (let position = 0; position < indices.length; position += 1) {
      const status = loans[position]!.status;
      const share = shares[position]!;
      const closed = status === 2;
      const frozen = !share.authorized;
      const takenBack = takenBackAts[position]! > 0n;
      if (frozen || takenBack) {
        frozenOrTakenBack += 1;
        if (closed) ofThoseClosed += 1;
        else openFrozenPositions.push(position);
      }
      if (!closed) stillOpen += 1;
    }
    if (openFrozenPositions.length > 0) {
      const closeTime = BigInt(await reader.latestCloseTime());
      for (const position of openFrozenPositions) {
        if (loans[position]!.maturity > closeTime) notDueYet += 1;
        else {
          dueNotClosed += 1;
          if (
            closeableEscrow === null &&
            loans[position]!.maturity + CLOSE_ONE_AFTER_SECONDS <= closeTime
          ) {
            closeableEscrow = escrows[position]!;
          }
        }
      }
    }
    return {
      ok: true,
      ledger,
      indices,
      total: indices.length,
      frozenOrTakenBack,
      ofThoseClosed,
      stillOpen,
      notDueYet,
      dueNotClosed,
      closeableEscrow,
    };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : "The loan board could not be read.",
    };
  }
}
