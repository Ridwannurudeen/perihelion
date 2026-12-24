import { StrKey } from "@stellar/stellar-sdk";
import { errorMessage } from "./logger.js";

export interface DiscoveryResult {
  /** Every discovered escrow, in loan_at order first. */
  escrows: string[];
  /** Escrows listed by cover.loan_at(0), loan_at(1), ... in opening order. */
  indexedEscrows: string[];
  /** Escrows listed in the deployment file that were not already found by index. */
  listedEscrows: string[];
  /** Listed escrows the cover does not know about. */
  ignoredListed: string[];
  /** Number of list and listed-loan reads used by discovery. */
  probes: number;
}

export interface DiscoveryParams {
  cover: string;
  listedLoans?: readonly string[];
  isEscrow?: (escrow: string) => Promise<boolean>;
  /** Batched existence check over listed candidate escrow contract ids. */
  readEscrowInstances?: (escrows: readonly string[]) => Promise<Set<string>>;
  /** cover.loan_at(index): escrow in opening order, or null past the end. */
  loanAt: (index: number) => Promise<string | null>;
  /**
   * The cover's stored list entries from an index on, in order. Null marks an
   * entry the RPC did not return; loan_at then decides whether the list ends.
   */
  readLoanEntries?: (first: number) => Promise<Array<string | null>>;
  /**
   * Indexed escrows found by earlier calls; new ones are added to it. The
   * cover only appends to its list, so the scan starts after them.
   */
  known?: string[];
  /**
   * Called when a list read fails. Discovery then returns the loans it knows.
   * Without it, a failed read rejects.
   */
  onReadError?: (error: string) => void;
  maxScan?: number;
}

/**
 * Discover all loans for a cover through cover.loan_at(index), which returns
 * the escrow in opening order and None past the last loan. Escrows listed in
 * the deployment file are verified with is_escrow and merged in so a
 * deployment listing can never hide loans.
 */
export async function discoverLoans(params: DiscoveryParams): Promise<DiscoveryResult> {
  const maxScan = params.maxScan;
  const checkEscrow = async (escrow: string): Promise<boolean> => {
    if (params.isEscrow) return params.isEscrow(escrow);
    if (params.readEscrowInstances) {
      const existing = await params.readEscrowInstances([escrow]);
      return existing.has(escrow);
    }
    throw new Error("discoverLoans requires isEscrow or readEscrowInstances");
  };
  const indexed = params.known ?? [];
  let probes = 0;
  let batch: Array<string | null> = [];
  try {
    for (;;) {
      const index = indexed.length;
      if (maxScan !== undefined && index >= maxScan) {
        throw new Error(
          `loan discovery reached the scan cap of ${maxScan}; refusing to truncate loans silently`,
        );
      }
      if (batch.length === 0 && params.readLoanEntries) {
        batch = await params.readLoanEntries(index);
        probes += 1;
      }
      let escrow = batch.shift() ?? null;
      if (escrow === null) {
        escrow = await params.loanAt(index);
        probes += 1;
      }
      if (escrow === null) break;
      if (typeof escrow !== "string" || !StrKey.isValidContract(escrow)) {
        throw new Error(
          `cover.loan_at(${index}) returned an invalid contract id: ${JSON.stringify(escrow)}`,
        );
      }
      indexed.push(escrow);
    }
  } catch (error) {
    if (!params.onReadError) throw error;
    params.onReadError(
      `loan list read failed at index ${indexed.length}: ${errorMessage(error)}`,
    );
  }

  const escrows = [...indexed];
  const listedEscrows: string[] = [];
  const ignoredListed: string[] = [];
  const seen = new Set(escrows);
  for (const listed of params.listedLoans ?? []) {
    if (seen.has(listed)) continue;
    probes += 1;
    let registered: boolean;
    try {
      registered = await checkEscrow(listed);
    } catch (error) {
      if (!params.onReadError) throw error;
      params.onReadError(`listed loan ${listed} could not be checked: ${errorMessage(error)}`);
      continue;
    }
    if (registered) {
      seen.add(listed);
      escrows.push(listed);
      listedEscrows.push(listed);
    } else {
      ignoredListed.push(listed);
    }
  }
  return {
    escrows,
    indexedEscrows: [...indexed],
    listedEscrows,
    ignoredListed,
    probes,
  };
}
