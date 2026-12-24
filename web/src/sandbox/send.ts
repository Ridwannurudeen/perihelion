/**
 * Signed transaction submission with a local journal. The signed hash and its
 * short maxTime are saved before the first send. A lost reply or a timeout
 * triggers a fresh chain read before anything else: the transaction is only
 * re-sent once if the chain state is unchanged, the old signed envelope has
 * expired and the old hash is still unknown.
 */

import { TransactionBuilder } from "@stellar/stellar-sdk";
import { Api, type Server } from "@stellar/stellar-sdk/rpc";
import { NETWORK_BUSY, NOT_CONFIRMED } from "./copy";
import { SANDBOX_STORAGE_PREFIX, type StorageLike } from "./keys";

export interface SignedTransactionRecord {
  /** Hex transaction hash. */
  hash: string;
  /** Unix seconds after which the signed envelope is invalid. */
  maxTime: number;
  /** Signed envelope XDR, base64. */
  xdr: string;
  label: string;
  /** Fresh chain state serialized before the first send. */
  stateBefore: string;
  /** Unix seconds when the record was saved. */
  savedAt: number;
  /** True once this record itself is the one permitted re-send. */
  resendUsed?: boolean;
}

export type SendStatus = "PENDING" | "DUPLICATE" | "TRY_AGAIN_LATER" | "ERROR";
export type GetStatus = "SUCCESS" | "FAILED" | "NOT_FOUND";

export interface SendResponse {
  status: SendStatus;
  hash?: string;
  /** The network's result code when it answered ERROR, for example txBadSeq. */
  code?: string;
}

/** Unix seconds from the latest ledger. The visitor's own clock may be wrong. */
export type ChainClock = () => number | Promise<number>;

export interface GetResponse {
  status: GetStatus;
  ledger?: number;
  returnValue?: unknown;
}

export interface SendTransport {
  send(signedXdr: string): Promise<SendResponse>;
  get(hash: string): Promise<GetResponse>;
}

/** Wrap the SDK RPC server in the small transport shape used here. */
export function rpcTransport(
  server: Pick<Server, "sendTransaction" | "getTransaction">,
  networkPassphrase: string,
): SendTransport {
  return {
    send: async (signedXdr) => {
      const tx = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
      const response = await server.sendTransaction(tx);
      const code = response.errorResult?.result().switch().name;
      return {
        status: response.status as SendStatus,
        hash: response.hash,
        ...(code ? { code } : {}),
      };
    },
    get: async (hash) => {
      const response = await server.getTransaction(hash);
      if (response.status === Api.GetTransactionStatus.SUCCESS) {
        return {
          status: "SUCCESS",
          ledger: response.ledger,
          returnValue: response.returnValue,
        };
      }
      if (response.status === Api.GetTransactionStatus.FAILED) {
        return { status: "FAILED", ledger: response.ledger };
      }
      return { status: "NOT_FOUND" };
    },
  };
}

export function pendingKey(network: string, label: string): string {
  return `${SANDBOX_STORAGE_PREFIX}${network}.pending.${label}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRecord(value: unknown): SignedTransactionRecord | null {
  if (!isRecord(value)) return null;
  const { hash, maxTime, xdr, label, stateBefore, savedAt, resendUsed } = value;
  if (
    typeof hash !== "string" ||
    !/^[0-9a-f]{64}$/.test(hash) ||
    typeof maxTime !== "number" ||
    !Number.isFinite(maxTime) ||
    typeof xdr !== "string" ||
    xdr.length === 0 ||
    typeof label !== "string" ||
    typeof stateBefore !== "string" ||
    typeof savedAt !== "number" ||
    !Number.isFinite(savedAt)
  ) {
    return null;
  }
  return {
    hash,
    maxTime,
    xdr,
    label,
    stateBefore,
    savedAt,
    ...(resendUsed === true ? { resendUsed: true } : {}),
  };
}

/** Save the signed record. Throws if browser storage refuses the write. */
export function savePending(
  storage: StorageLike,
  network: string,
  record: SignedTransactionRecord,
): void {
  storage.setItem(pendingKey(network, record.label), JSON.stringify(record));
}

export function readPending(
  storage: StorageLike,
  network: string,
  label: string,
): SignedTransactionRecord | null {
  try {
    const raw = storage.getItem(pendingKey(network, label));
    if (raw === null) return null;
    return parseRecord(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export function clearPending(
  storage: StorageLike,
  network: string,
  label: string,
): void {
  try {
    storage.removeItem(pendingKey(network, label));
  } catch {
    // A failed cleanup leaves the record for the next recovery read.
  }
}

export interface SubmitOptions<T> {
  record: SignedTransactionRecord;
  transport: SendTransport;
  storage: StorageLike;
  network: string;
  clock: ChainClock;
  sleep: (ms: number) => Promise<void>;
  /** Fresh chain read used to decide whether anything changed. */
  readState: () => Promise<string>;
  pollIntervalMs?: number;
  maxPolls?: number;
  parseResult?: (returnValue: unknown) => T;
  /** Build and sign a new envelope after the old one expired, used once. */
  buildResend?: () => Promise<SignedTransactionRecord>;
  /** Show the busy message while a TRY_AGAIN_LATER send is retried. */
  onBusy?: (message: string) => void;
  busyRetries?: number;
  busyDelayMs?: number;
}

export type SubmitOutcome =
  | "confirmed"
  | "failed"
  | "rejected"
  | "state-changed"
  | "waiting"
  | "busy"
  | "expired"
  | "unavailable"
  | "unknown";

export interface SubmitResult<T> {
  outcome: SubmitOutcome;
  hash: string;
  ledger: number | null;
  result?: T;
  message?: string;
  /** The network's reason for a rejected transaction. */
  code?: string;
}

function parseValue<T>(
  options: SubmitOptions<T>,
  returnValue: unknown,
): T | undefined {
  if (!options.parseResult || returnValue === undefined) return undefined;
  try {
    return options.parseResult(returnValue);
  } catch {
    return undefined;
  }
}

async function pollForResult<T>(
  options: SubmitOptions<T>,
  record: SignedTransactionRecord,
): Promise<
  | { done: true; result: SubmitResult<T> }
  | { done: false; lastStatus: "missing" | "error" }
> {
  const maxPolls = options.maxPolls ?? 20;
  const pollMs = options.pollIntervalMs ?? 1000;
  for (let poll = 0; poll < maxPolls; poll += 1) {
    let response: GetResponse;
    try {
      response = await options.transport.get(record.hash);
    } catch {
      return { done: false, lastStatus: "error" };
    }
    if (response.status === "SUCCESS") {
      clearPending(options.storage, options.network, record.label);
      const result = parseValue(options, response.returnValue);
      return {
        done: true,
        result: {
          outcome: "confirmed",
          hash: record.hash,
          ledger: response.ledger ?? null,
          ...(result !== undefined ? { result } : {}),
        },
      };
    }
    if (response.status === "FAILED") {
      clearPending(options.storage, options.network, record.label);
      return {
        done: true,
        result: {
          outcome: "failed",
          hash: record.hash,
          ledger: response.ledger ?? null,
          message: "The transaction failed on chain.",
        },
      };
    }
    if (poll < maxPolls - 1) await options.sleep(pollMs);
  }
  return { done: false, lastStatus: "missing" };
}

async function rememberBeforeSend<T>(
  options: SubmitOptions<T>,
  record: SignedTransactionRecord,
): Promise<boolean> {
  try {
    savePending(options.storage, options.network, record);
    return true;
  } catch {
    return false;
  }
}

function resultFromStatus<T>(
  options: SubmitOptions<T>,
  record: SignedTransactionRecord,
  response: GetResponse,
): SubmitResult<T> | null {
  if (response.status === "SUCCESS") {
    clearPending(options.storage, options.network, record.label);
    const result = parseValue(options, response.returnValue);
    return {
      outcome: "confirmed",
      hash: record.hash,
      ledger: response.ledger ?? null,
      ...(result !== undefined ? { result } : {}),
    };
  }
  if (response.status === "FAILED") {
    clearPending(options.storage, options.network, record.label);
    return {
      outcome: "failed",
      hash: record.hash,
      ledger: response.ledger ?? null,
      message: "The transaction failed on chain.",
    };
  }
  return null;
}

/** True once the chain's clock is past the signed time limit, null if unread. */
async function isExpired<T>(
  options: SubmitOptions<T>,
  record: SignedTransactionRecord,
): Promise<boolean | null> {
  try {
    return (await options.clock()) >= record.maxTime;
  } catch {
    return null;
  }
}

function clockUnread<T>(record: SignedTransactionRecord): SubmitResult<T> {
  return {
    outcome: "unavailable",
    hash: record.hash,
    ledger: null,
    message: "The chain's clock could not be read.",
  };
}

/** These codes mean this envelope can never land, so a new one is safe. */
const REPLACEABLE_CODES = new Set(["txBadSeq", "txTooLate"]);
/** These say nothing about the step itself. */
const UNCLEAR_CODES = new Set([...REPLACEABLE_CODES, "txTooEarly", "txInternalError"]);

/**
 * An ERROR reply is a refusal only when the network names a reason. A node that
 * lags behind answers txBadSeq for a good step, so check the chain first and
 * build one replacement.
 */
async function handleError<T>(
  options: SubmitOptions<T>,
  record: SignedTransactionRecord,
  code: string | undefined,
): Promise<SubmitResult<T>> {
  let stateNow: string;
  let checked: GetResponse;
  try {
    stateNow = await options.readState();
    checked = await options.transport.get(record.hash);
  } catch {
    return { outcome: "unknown", hash: record.hash, ledger: null, message: NOT_CONFIRMED };
  }
  const done = resultFromStatus(options, record, checked);
  if (done) return done;
  clearPending(options.storage, options.network, record.label);
  if (stateNow !== record.stateBefore) {
    return {
      outcome: "state-changed",
      hash: record.hash,
      ledger: null,
      message: "The chain state changed, so the old transaction will not be re-sent.",
    };
  }
  if (code !== undefined && !UNCLEAR_CODES.has(code)) {
    return {
      outcome: "rejected",
      hash: record.hash,
      ledger: null,
      message: `The network refused the signed transaction (${code}).`,
      code,
    };
  }
  if (code !== undefined && REPLACEABLE_CODES.has(code) && !record.resendUsed && options.buildResend) {
    return replaceOnce(options, record, stateNow);
  }
  return { outcome: "unknown", hash: record.hash, ledger: null, message: NOT_CONFIRMED };
}

/**
 * A TRY_AGAIN_LATER reply means the network is busy and did not accept the
 * envelope yet. Show the busy line, check chain state and the old hash before
 * every retry, and rebroadcast only the same signed envelope so one step can
 * never be applied twice.
 */
async function retryBusy<T>(
  options: SubmitOptions<T>,
  record: SignedTransactionRecord,
): Promise<SubmitResult<T>> {
  const retries = options.busyRetries ?? 2;
  const delayMs = options.busyDelayMs ?? 2000;
  for (let attempt = 0; ; attempt += 1) {
    let stateNow: string;
    try {
      stateNow = await options.readState();
    } catch {
      return {
        outcome: "unavailable",
        hash: record.hash,
        ledger: null,
        message: "The chain state could not be read.",
      };
    }
    let checked: GetResponse | null = null;
    try {
      checked = await options.transport.get(record.hash);
    } catch {
      checked = null;
    }
    if (checked) {
      const done = resultFromStatus(options, record, checked);
      if (done) return done;
    }
    if (stateNow !== record.stateBefore) {
      clearPending(options.storage, options.network, record.label);
      return {
        outcome: "state-changed",
        hash: record.hash,
        ledger: null,
        message: "The chain state changed, so the old transaction will not be re-sent.",
      };
    }
    if (checked === null) {
      return {
        outcome: "unavailable",
        hash: record.hash,
        ledger: null,
        message: "The transaction status could not be read.",
      };
    }
    const expired = await isExpired(options, record);
    if (expired === null) return clockUnread(record);
    if (expired) {
      return {
        outcome: "expired",
        hash: record.hash,
        ledger: null,
        message: "The signed transaction expired.",
      };
    }
    if (attempt > 0) {
      // The fresh chain read and hash check above passed: retry the same
      // signed envelope, then check what happened to it.
      let sent: SendResponse;
      try {
        sent = await options.transport.send(record.xdr);
      } catch {
        return recover(options, record, false);
      }
      if (sent.status === "ERROR") return handleError(options, record, sent.code);
      if (sent.status !== "TRY_AGAIN_LATER") {
        const polled = await pollForResult(options, record);
        if (polled.done) return polled.result;
      }
    }
    options.onBusy?.(NETWORK_BUSY);
    if (attempt >= retries) {
      return {
        outcome: "busy",
        hash: record.hash,
        ledger: null,
        message: NETWORK_BUSY,
      };
    }
    await options.sleep(delayMs);
  }
}

async function sendFresh<T>(
  options: SubmitOptions<T>,
  record: SignedTransactionRecord,
): Promise<SubmitResult<T>> {
  let sent: SendResponse;
  try {
    sent = await options.transport.send(record.xdr);
  } catch {
    return recover(options, record, true);
  }
  if (sent.status === "ERROR") return handleError(options, record, sent.code);
  if (sent.status === "TRY_AGAIN_LATER") {
    return retryBusy(options, record);
  }
  const polled = await pollForResult(options, record);
  if (polled.done) return polled.result;
  return recover(options, record, true);
}

async function resendOnce<T>(
  options: SubmitOptions<T>,
  record: SignedTransactionRecord,
): Promise<SubmitResult<T>> {
  let sent: SendResponse;
  try {
    sent = await options.transport.send(record.xdr);
  } catch {
    let response: GetResponse | null = null;
    try {
      response = await options.transport.get(record.hash);
    } catch {
      response = null;
    }
    if (response?.status === "SUCCESS") {
      clearPending(options.storage, options.network, record.label);
      const result = parseValue(options, response.returnValue);
      return {
        outcome: "confirmed",
        hash: record.hash,
        ledger: response.ledger ?? null,
        ...(result !== undefined ? { result } : {}),
      };
    }
    if (response?.status === "FAILED") {
      clearPending(options.storage, options.network, record.label);
      return {
        outcome: "failed",
        hash: record.hash,
        ledger: response.ledger ?? null,
        message: "The transaction failed on chain.",
      };
    }
    return {
      outcome: "unknown",
      hash: record.hash,
      ledger: null,
      message: "The re-sent transaction has not been confirmed yet.",
    };
  }
  if (sent.status === "ERROR") return handleError(options, record, sent.code);
  const polled = await pollForResult(options, record);
  if (polled.done) return polled.result;
  return {
    outcome: "unknown",
    hash: record.hash,
    ledger: null,
    message: "The re-sent transaction has not been confirmed yet.",
  };
}

async function recover<T>(
  options: SubmitOptions<T>,
  record: SignedTransactionRecord,
  allowResend: boolean,
): Promise<SubmitResult<T>> {
  // Always read loan_of and escrow state before asking about the old hash.
  let stateNow: string;
  try {
    stateNow = await options.readState();
  } catch {
    return {
      outcome: "unavailable",
      hash: record.hash,
      ledger: null,
      message: "The chain state could not be read.",
    };
  }

  let checked: GetResponse | null = null;
  let checkFailed = false;
  try {
    checked = await options.transport.get(record.hash);
  } catch {
    checkFailed = true;
  }

  if (stateNow !== record.stateBefore) {
    if (checked?.status === "SUCCESS") {
      clearPending(options.storage, options.network, record.label);
      const result = parseValue(options, checked.returnValue);
      return {
        outcome: "confirmed",
        hash: record.hash,
        ledger: checked.ledger ?? null,
        ...(result !== undefined ? { result } : {}),
      };
    }
    if (checked?.status === "FAILED") {
      clearPending(options.storage, options.network, record.label);
      return {
        outcome: "failed",
        hash: record.hash,
        ledger: checked.ledger ?? null,
        message: "The transaction failed on chain.",
      };
    }
    clearPending(options.storage, options.network, record.label);
    return {
      outcome: "state-changed",
      hash: record.hash,
      ledger: checked?.ledger ?? null,
      message: "The chain state changed, so the old transaction will not be re-sent.",
    };
  }

  if (checked?.status === "SUCCESS") {
    clearPending(options.storage, options.network, record.label);
    const result = parseValue(options, checked.returnValue);
    return {
      outcome: "confirmed",
      hash: record.hash,
      ledger: checked.ledger ?? null,
      ...(result !== undefined ? { result } : {}),
    };
  }
  if (checked?.status === "FAILED") {
    clearPending(options.storage, options.network, record.label);
    return {
      outcome: "failed",
      hash: record.hash,
      ledger: checked.ledger ?? null,
      message: "The transaction failed on chain.",
    };
  }
  if (checkFailed || checked === null) {
    return {
      outcome: "unavailable",
      hash: record.hash,
      ledger: null,
      message: "The transaction status could not be read.",
    };
  }

  // State unchanged and the old hash is still unknown.
  const expired = await isExpired(options, record);
  if (expired === null) return clockUnread(record);
  if (!expired) {
    return {
      outcome: "waiting",
      hash: record.hash,
      ledger: null,
      message: "The signed transaction has not expired yet.",
    };
  }
  if (!allowResend) {
    return {
      outcome: "expired",
      hash: record.hash,
      ledger: null,
      message: "The signed transaction expired.",
    };
  }
  if (record.resendUsed) {
    return {
      outcome: "expired",
      hash: record.hash,
      ledger: null,
      message: "The signed transaction expired after its one re-send.",
    };
  }
  if (!options.buildResend) {
    return {
      outcome: "expired",
      hash: record.hash,
      ledger: null,
      message: "The signed transaction expired and no replacement was built.",
    };
  }
  return replaceOnce(options, record, stateNow);
}

/** Build, save and send the one permitted replacement envelope. */
async function replaceOnce<T>(
  options: SubmitOptions<T>,
  record: SignedTransactionRecord,
  stateNow: string,
): Promise<SubmitResult<T>> {
  let fresh: SignedTransactionRecord;
  try {
    if (!options.buildResend) throw new Error("No replacement can be built.");
    fresh = await options.buildResend();
  } catch {
    return {
      outcome: "unavailable",
      hash: record.hash,
      ledger: null,
      message: "A replacement transaction could not be built.",
    };
  }
  const resendRecord: SignedTransactionRecord = {
    ...fresh,
    stateBefore: stateNow,
    resendUsed: true,
  };
  if (!(await rememberBeforeSend(options, resendRecord))) {
    return {
      outcome: "unavailable",
      hash: record.hash,
      ledger: null,
      message: "The replacement transaction could not be saved, so it was not sent.",
    };
  }
  return resendOnce(options, resendRecord);
}

/**
 * Save the signed record, send it, and recover a lost reply or timeout from
 * fresh chain state. Reports success only after a confirmed transaction.
 */
export async function submitSigned<T>(
  options: SubmitOptions<T>,
): Promise<SubmitResult<T>> {
  const { record } = options;
  if (!(await rememberBeforeSend(options, record))) {
    return {
      outcome: "unavailable",
      hash: record.hash,
      ledger: null,
      message: "The signed transaction could not be saved, so it was not sent.",
    };
  }
  return sendFresh(options, record);
}

export function hexFromBytes(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
