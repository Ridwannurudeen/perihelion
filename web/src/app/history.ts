/**
 * What an account did, newest first: the calls this browser saw confirmed,
 * joined with Horizon's list, which also knows the ones made elsewhere.
 */

import { Address as ScAddress, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { AppMarket } from "./app-market";
import type { Address, HistoryEntry } from "./chain-types";

const HISTORY_LIMIT = 50;

/** One label per contract call, the same whether this browser or the chain remembers it. */
export const LABELS = {
  faucet: "Got test money",
  borrow: "Borrowed, backed by our program",
  ask: "Posted an ask",
  cancel_ask: "Took the ask down",
  back: "Locked cash for a loan",
  draw: "Borrowed, backed by a person",
  repay: "Repaid the loan",
  withdraw_gated: "Got the shares back",
  settle: "Closed the loan with the locked cash",
  freeze: "Froze the shares",
  unfreeze: "Lifted the freeze",
  take_back: "Took the shares back",
  lend: "Lent to the pool",
  take_out: "Took money out of the pool",
  house_fund: "Locked cash for our program's loan",
  house_open: "Let our program borrow",
  house_repay: "Had our program repay",
  refill: "Put more test money in the pool",
  cancel: "Took the locked cash back",
  claim: "Collected from a backed loan",
  release: "Collected from a backed loan",
} as const;

const ACCOUNT_OPENED = "The test network opened the account";

const ESCROW_CALLS = new Set(["repay", "withdraw_gated", "settle", "cancel", "claim"]);
const DESK_LOAN_CALLS = new Set(["freeze", "unfreeze", "take_back", "house_open", "house_repay"]);

/** Name one of our calls from its signed envelope, or null for anything else. */
export function describeEnvelope(
  envelope: string,
  market: AppMarket,
): { label: string | null; escrow: Address | null } {
  const none = { label: null, escrow: null };
  try {
    const parsed = TransactionBuilder.fromXDR(envelope, market.networkPassphrase);
    const tx = "innerTransaction" in parsed ? parsed.innerTransaction : parsed;
    const operation = tx.operations[0];
    if (operation?.type === "createAccount") return { label: ACCOUNT_OPENED, escrow: null };
    if (operation?.type !== "invokeHostFunction") return none;
    if (operation.func.switch() !== xdr.HostFunctionType.hostFunctionTypeInvokeContract()) {
      return none;
    }
    const call = operation.func.invokeContract();
    const contract = ScAddress.fromScAddress(call.contractAddress()).toString();
    const name = String(call.functionName());
    const args = call.args().map((arg) => scValToNative(arg) as unknown);
    if (contract === market.contracts.pool && name === "submit") {
      const kind = (args[3] as { request_type?: number }[] | undefined)?.[0]?.request_type;
      return kind === 0 || kind === 1
        ? { label: kind === 0 ? LABELS.lend : LABELS.take_out, escrow: null }
        : none;
    }
    if (!(name in LABELS)) return none;
    const label = LABELS[name as keyof typeof LABELS];
    if (contract === market.contracts.desk) {
      return { label, escrow: DESK_LOAN_CALLS.has(name) ? String(args[1]) : null };
    }
    return { label, escrow: ESCROW_CALLS.has(name) ? contract : null };
  } catch {
    return none;
  }
}

interface HorizonTransactions {
  _embedded?: { records?: { hash: string; created_at: string; envelope_xdr: string }[] };
}

export async function readHistory(options: {
  market: AppMarket;
  address: Address;
  sent: readonly HistoryEntry[];
  /** Names of calls made on the auction drill's market, which this one cannot read. */
  elsewhere?: ReadonlyMap<string, string>;
  fetchImpl: typeof fetch;
}): Promise<HistoryEntry[]> {
  const { market, address, sent, elsewhere, fetchImpl } = options;
  let onChain: HistoryEntry[];
  try {
    const response = await fetchImpl(
      `${market.horizonUrl.replace(/\/$/, "")}/accounts/${address}/transactions?order=desc&limit=${HISTORY_LIMIT}`,
    );
    if (response.status === 404) onChain = [];
    else if (!response.ok) throw new Error(`Horizon answered HTTP ${response.status}.`);
    else {
      const body = (await response.json()) as HorizonTransactions;
      onChain = (body._embedded?.records ?? []).map((record) => ({
        hash: record.hash,
        at: Math.floor(Date.parse(record.created_at) / 1000),
        ...describeEnvelope(record.envelope_xdr, market),
      }));
    }
  } catch (error) {
    if (sent.length === 0) throw error;
    return [...sent];
  }
  const own = new Map(sent.map((entry) => [entry.hash, entry]));
  const joined = onChain.map((entry) => {
    const mine = own.get(entry.hash);
    own.delete(entry.hash);
    const drill = elsewhere?.get(entry.hash);
    if (!mine && drill) return { ...entry, label: `Auction drill: ${drill}`, escrow: null };
    return mine ? { ...mine, at: entry.at, escrow: mine.escrow ?? entry.escrow } : entry;
  });
  return [...joined, ...own.values()].sort((a, b) => b.at - a.at);
}
