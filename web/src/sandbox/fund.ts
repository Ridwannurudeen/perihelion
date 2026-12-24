/**
 * Funding is lazy: friendbot is called only from a click or key press, never
 * when this module loads. The visitor account created by friendbot later
 * creates the second account with a classic createAccount transaction paid
 * from the visitor's own XLM, not from friendbot.
 */

import {
  Account,
  BASE_FEE,
  Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { readLatestLedger } from "../lib/latest-ledger";
import { NETWORK_DOWN } from "./copy";
import { costFromCode, type CostOutcome } from "./cost";
import { sandboxStorageKey, type StorageLike } from "./keys";
import type { SandboxNetwork } from "./market";
import { hexFromBytes, submitSigned, type ChainClock, type SendTransport, type SignedTransactionRecord } from "./send";
import {
  TX_TIME_LIMIT_SECONDS,
  closeTimeSeconds,
  inclusionFeeBidFor,
  looksLikeNetworkError,
  readFeeStats,
  chooseInclusionFee,
  type SimServerLike,
} from "./tx";

export const FRIENDBOT_TIMEOUT_MS = 30_000;
export const SECOND_ACCOUNT_STARTING_BALANCE = "2";

export type FriendbotOutcome =
  | { status: "funded" }
  | { status: "already" }
  | { status: "busy"; message: string }
  | { status: "failed"; message: string };

export interface FriendbotOptions {
  friendbotUrl: string;
  address: string;
  network: SandboxNetwork;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  storage?: StorageLike | null;
  /** Optional fresh existence check; true means no call is made. */
  accountExists?: (address: string) => Promise<boolean | null>;
}

class FriendbotTimeout extends Error {
  constructor() {
    super("Friendbot timed out.");
    this.name = "FriendbotTimeout";
  }
}

/** The faucet answers with a JSON problem report; show only its words. */
function problemText(body: string): string {
  try {
    const { title, detail } = JSON.parse(body) as { title?: unknown; detail?: unknown };
    const words = [title, detail].filter((part) => typeof part === "string" && part !== "");
    return words.length > 0 ? words.join(". ") : body;
  } catch {
    return body;
  }
}

function friendlyBody(body: string): string {
  const clean = problemText(body).replace(/\s+/g, " ").trim();
  return clean.length > 160 ? `${clean.slice(0, 157)}...` : clean;
}

function looksBusy(status: number, body: string): boolean {
  return (
    status === 429 ||
    status === 503 ||
    status === 504 ||
    /busy|rate.?limit|too many|try again later/i.test(body)
  );
}

function looksAlready(body: string): boolean {
  return /already|exist|createAccountAlreadyExist/i.test(body);
}

function setFundedMarker(
  storage: StorageLike | null | undefined,
  network: SandboxNetwork,
  address: string,
): void {
  if (!storage) return;
  try {
    storage.setItem(sandboxStorageKey(network, `funded.${address}`), "1");
  } catch {
    // A full or disabled storage only loses the local duplicate guard.
  }
}

function readFundedMarker(
  storage: StorageLike | null | undefined,
  network: SandboxNetwork,
  address: string,
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(sandboxStorageKey(network, `funded.${address}`)) === "1";
  } catch {
    return false;
  }
}

function clearFundedMarker(
  storage: StorageLike | null | undefined,
  network: SandboxNetwork,
  address: string,
): void {
  if (!storage) return;
  try {
    storage.removeItem(sandboxStorageKey(network, `funded.${address}`));
  } catch {
    // Ignore cleanup failure.
  }
}

/**
 * Fund the visitor once. A fresh account-exists check wins over the local
 * marker; without one, the marker stops a duplicate friendbot request. A
 * timeout or a lost reply is reported as busy only when a fresh check does not
 * show the account on chain.
 */
export async function ensureVisitorFunded(
  options: FriendbotOptions,
): Promise<FriendbotOutcome> {
  const storage = options.storage ?? null;
  const timeoutMs = options.timeoutMs ?? FRIENDBOT_TIMEOUT_MS;
  if (options.accountExists) {
    try {
      const exists = await options.accountExists(options.address);
      if (exists === true) {
        setFundedMarker(storage, options.network, options.address);
        return { status: "already" };
      }
      if (exists === false) {
        clearFundedMarker(storage, options.network, options.address);
      }
    } catch {
      // Fall through to the marker and a friendbot request.
    }
  } else if (readFundedMarker(storage, options.network, options.address)) {
    return { status: "already" };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const separator = options.friendbotUrl.includes("?") ? "&" : "?";
  const url = `${options.friendbotUrl}${separator}addr=${encodeURIComponent(options.address)}`;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new FriendbotTimeout());
    }, timeoutMs);
  });

  try {
    const response = await Promise.race([
      (async () => {
        const result = await fetchImpl(url, { signal: controller.signal });
        const body = await result.text().catch(() => "");
        return { status: result.status, ok: result.ok, body };
      })(),
      timeout,
    ]);
    if (response.ok) {
      setFundedMarker(storage, options.network, options.address);
      return { status: "funded" };
    }
    if (looksAlready(response.body)) {
      setFundedMarker(storage, options.network, options.address);
      return { status: "already" };
    }
    if (looksBusy(response.status, response.body)) {
      return {
        status: "busy",
        message: `Friendbot answered HTTP ${response.status}: ${friendlyBody(response.body)}`,
      };
    }
    return {
      status: "failed",
      message: `Friendbot refused the request (HTTP ${response.status}): ${friendlyBody(response.body)}`,
    };
  } catch (error) {
    // The account can be funded even though the reply never came.
    const exists = await options.accountExists?.(options.address).catch(() => null);
    if (exists === true) {
      setFundedMarker(storage, options.network, options.address);
      return { status: "funded" };
    }
    if (
      error instanceof FriendbotTimeout ||
      (error instanceof Error && error.name === "AbortError")
    ) {
      return {
        status: "busy",
        message: `Friendbot did not answer within ${Math.ceil(timeoutMs / 1000)} seconds.`,
      };
    }
    return {
      status: "busy",
      message: error instanceof Error ? error.message : "Friendbot could not be reached.",
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Classic account creation from the visitor to the second account. */
export function buildCreateSecondAccountTx(options: {
  source: Account;
  secondAddress: string;
  networkPassphrase: string;
  nowSeconds: number;
  timeoutSeconds?: number;
  startingBalance?: string;
  inclusionFee?: bigint | string;
}): Transaction {
  const timeout = options.timeoutSeconds ?? TX_TIME_LIMIT_SECONDS;
  return new TransactionBuilder(options.source, {
    fee: options.inclusionFee !== undefined ? options.inclusionFee.toString() : BASE_FEE,
    networkPassphrase: options.networkPassphrase,
    timebounds: { minTime: 0, maxTime: options.nowSeconds + timeout },
  })
    .addOperation(
      Operation.createAccount({
        destination: options.secondAddress,
        startingBalance: options.startingBalance ?? SECOND_ACCOUNT_STARTING_BALANCE,
      }),
    )
    .build();
}

export async function accountExistsOnHorizon(
  horizonUrl: string,
  address: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const url = `${horizonUrl.replace(/\/$/, "")}/accounts/${encodeURIComponent(address)}`;
  const response = await fetchImpl(url);
  if (response.ok) return true;
  if (response.status === 404) return false;
  throw new Error(`Horizon answered HTTP ${response.status}.`);
}

export type SecondAccountOutcome =
  | {
      status: "funded";
      hash: string;
      ledger: number | null;
      confirmedByChainRead: boolean;
    }
  | { status: "already" }
  | CostOutcome
  | { status: "network"; message: string; detail?: string }
  | { status: "pending"; message: string; hash?: string }
  | { status: "failed"; message: string; hash?: string; detail?: string };

export interface SecondAccountParams {
  visitor: { address: string; secret: string };
  secondAddress: string;
  networkPassphrase: string;
  network: SandboxNetwork;
  startingBalance?: string;
}

export interface SecondAccountDeps {
  server: SimServerLike;
  transport: SendTransport;
  storage: StorageLike;
  clock: ChainClock;
  sleep: (ms: number) => Promise<void>;
  accountExists: (address: string) => Promise<boolean>;
  fetchImpl?: typeof fetch;
  rpcUrl?: string;
  onBusy?: (message: string) => void;
}

async function prepareSecondAccountTx(
  deps: SecondAccountDeps,
  params: SecondAccountParams,
): Promise<SignedTransactionRecord> {
  const keypair = Keypair.fromSecret(params.visitor.secret);
  if (keypair.publicKey() !== params.visitor.address) {
    throw new Error("The visitor key does not match the visitor address.");
  }
  const source = await deps.server.getAccount(params.visitor.address);
  const ledger = await readLatestLedger(deps.server);
  const closeTime = closeTimeSeconds(ledger.closeTime);
  const stats = await readFeeStats(deps.server, deps.fetchImpl, deps.rpcUrl);
  const inclusionFee = chooseInclusionFee(stats, "visitor");
  const tx = buildCreateSecondAccountTx({
    source,
    secondAddress: params.secondAddress,
    networkPassphrase: params.networkPassphrase,
    nowSeconds: closeTime,
    timeoutSeconds: TX_TIME_LIMIT_SECONDS,
    startingBalance: params.startingBalance,
    inclusionFee,
  });
  tx.sign(keypair);
  const bounds = tx.timeBounds;
  const maxTime = bounds ? Number(bounds.maxTime) : Number.NaN;
  if (!Number.isFinite(maxTime) || maxTime <= 0) {
    throw new Error("The create-account transaction has no time limit.");
  }
  const stateBefore = JSON.stringify({
    exists: await deps.accountExists(params.secondAddress),
  });
  return {
    hash: hexFromBytes(tx.hash()),
    maxTime,
    xdr: tx.toXDR(),
    label: "create-second",
    stateBefore,
    savedAt: closeTime,
  };
}

/**
 * Create the second account from the visitor's account. It never calls
 * friendbot and it does nothing when the account already exists.
 */
export async function fundSecondAccount(
  deps: SecondAccountDeps,
  params: SecondAccountParams,
): Promise<SecondAccountOutcome> {
  let exists: boolean;
  try {
    exists = await deps.accountExists(params.secondAddress);
  } catch (error) {
    return {
      status: "network",
      message: NETWORK_DOWN,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (exists) return { status: "already" };

  let record: SignedTransactionRecord;
  try {
    record = await prepareSecondAccountTx(deps, params);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (looksLikeNetworkError(detail)) {
      return { status: "network", message: NETWORK_DOWN, detail };
    }
    return { status: "failed", message: "The second account transaction could not be built.", detail };
  }
  const readState = async (): Promise<string> =>
    JSON.stringify({ exists: await deps.accountExists(params.secondAddress) });
  const result = await submitSigned<null>({
    record,
    transport: deps.transport,
    storage: deps.storage,
    network: params.network,
    clock: deps.clock,
    sleep: deps.sleep,
    readState,
    ...(deps.onBusy ? { onBusy: deps.onBusy } : {}),
    buildResend: async () => prepareSecondAccountTx(deps, params),
  });
  if (result.outcome === "confirmed") {
    return { status: "funded", hash: result.hash, ledger: result.ledger, confirmedByChainRead: false };
  }
  if (result.outcome === "state-changed" || result.outcome === "failed") {
    let fresh = false;
    try {
      fresh = await deps.accountExists(params.secondAddress);
    } catch {
      fresh = false;
    }
    if (fresh) {
      return { status: "funded", hash: result.hash, ledger: result.ledger, confirmedByChainRead: true };
    }
    if (result.outcome === "failed") {
      return {
        status: "failed",
        message: result.message ?? "The create-account transaction failed on chain.",
        hash: result.hash,
      };
    }
  }
  if (result.outcome === "waiting" || result.outcome === "unavailable" || result.outcome === "unknown") {
    return { status: "pending", message: result.message ?? "The second account is not confirmed yet.", hash: result.hash };
  }
  if (result.outcome === "rejected") {
    const cost = costFromCode(result.code, false);
    if (cost) return cost;
    return { status: "failed", message: result.message ?? "The network refused the create-account transaction.", hash: result.hash };
  }
  return { status: "pending", message: result.message ?? "The create-account transaction expired.", hash: result.hash };
}
