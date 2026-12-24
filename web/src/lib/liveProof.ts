import {
  describeOutcome,
  isAlreadyDelivered,
  verdictLabel,
} from "./title";
import type { OutcomeRecord, TitleVerdict } from "./types";

export type ProofQueryKind = "note-transfer" | "title-deliver";

export interface RecordedProofCase {
  verdict: TitleVerdict;
  pull: OutcomeRecord;
  probe: OutcomeRecord | null;
  date?: string;
}

export interface ProofQuery {
  id: string;
  kind: ProofQueryKind;
  label: string;
  contractName: string;
  contractId: string;
  escrow?: string;
  transaction: string;
  recorded?: RecordedProofCase;
}

export interface ProofBalanceQuery {
  contractId: string;
  pool: string;
  transaction: string;
}

export interface LiveProofReads {
  rpcUrl: string;
  queries: ProofQuery[];
  noteBalance?: ProofBalanceQuery;
}

export function testnetContractUrl(contractId: string): string {
  return `https://stellar.expert/explorer/testnet/contract/${contractId}`;
}

export type ProofOutcome =
  | {
      status: "answered";
      tag: string;
      plain: string;
      reason?: string;
      changedNotice?: string;
      detail: string;
      ledger: number;
      contractName: string;
      contractId: string;
    }
  | { status: "unavailable"; message: string };

const NOTE_ERROR_NAMES: Record<number, string> = {
  1: "NotAllowed",
  2: "InsufficientBalance",
  3: "InsufficientAllowance",
  4: "InvalidExpiration",
  5: "NegativeAmount",
  6: "ZeroAmount",
};

const DESK_ERROR_NAMES: Record<number, string> = {
  9101: "UnknownEscrow",
  9102: "NotStellarAsset",
  9103: "IssuerUnderwriter",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorCode(message: string): number | null {
  const match = /^HostError: Error\(Contract, #(\d+)\)/.exec(message);
  return match ? Number(match[1]) : null;
}

function sameOutcome(a: OutcomeRecord, b: OutcomeRecord): boolean {
  if (a.tag !== b.tag) return false;
  if (a.tag === "Contract" && b.tag === "Contract") return a.code === b.code;
  return true;
}

function recordedCaseReason(recorded: RecordedProofCase): string | undefined {
  const pull = recorded.pull.tag === "Contract" ? recorded.pull.code : null;
  const probe =
    recorded.probe?.tag === "Contract" ? recorded.probe.code : null;
  if (recorded.verdict === "UnderwriterSide" && pull === 10 && probe === 10) {
    return "The shares were promised to an open sell order, so they could not move.";
  }
  if (recorded.verdict === "BorrowerSide" && pull === 10 && probe === 9001) {
    return "The receiver's account is set to hold fewer shares than were sent.";
  }
  if (recorded.verdict === "BorrowerSide" && pull === 13 && probe === 9001) {
    return "The receiver's account has not been set up to hold these shares.";
  }
  return undefined;
}

function parseOutcomeJson(value: unknown): OutcomeRecord | null {
  if (!isRecord(value) || !Array.isArray(value.vec)) return null;
  const tags = value.vec;
  const first = tags[0];
  if (!isRecord(first) || typeof first.symbol !== "string") return null;
  switch (first.symbol) {
    case "NotRun":
      return { tag: "NotRun" };
    case "Ok":
      return { tag: "Ok" };
    case "Host":
      return { tag: "Host" };
    case "Contract": {
      const code = tags[1];
      if (isRecord(code) && typeof code.u32 === "number") {
        return { tag: "Contract", code: code.u32 };
      }
      return null;
    }
    default:
      return null;
  }
}

function parseVerdictJson(value: unknown): TitleVerdict | null {
  if (!isRecord(value) || !Array.isArray(value.vec)) return null;
  const first = value.vec[0];
  if (!isRecord(first) || typeof first.symbol !== "string") return null;
  switch (first.symbol) {
    case "Delivered":
    case "BorrowerSide":
    case "UnderwriterSide":
    case "Inconclusive":
      return first.symbol;
    default:
      return null;
  }
}

function mapField(value: unknown, field: string): unknown {
  if (!isRecord(value) || !Array.isArray(value.map)) return undefined;
  const entry = value.map.find(
    (item) => isRecord(item) && isRecord(item.key) && item.key.symbol === field,
  );
  return isRecord(entry) ? entry.val : undefined;
}

function refusedNoteError(
  code: number,
):
  | {
      tag: string;
      plain: string;
      reason?: string;
      detail: string;
    }
  | { error: string } {
  const name = NOTE_ERROR_NAMES[code];
  const label = name ? `${name} (#${code})` : `contract error #${code}`;
  if (code === 1) {
    return {
      tag: "Refused",
      plain: "No. The receipt cannot go to an account that is not registered.",
      reason:
        "This holds even if the lending pool approves the transfer. It keeps the receipt with registered accounts.",
      detail: `NOTE.transfer refused with ${label}.`,
    };
  }
  const plainLabel = name ? `${name} #${code}` : `contract error #${code}`;
  return {
    error: `The NOTE contract stopped for a different reason (${plainLabel}), so this does not answer the question.`,
  };
}

function refusedDeskError(code: number): {
  tag: string;
  plain: string;
  detail: string;
} {
  const name = DESK_ERROR_NAMES[code];
  const label = name ? `${name} (#${code})` : `contract error #${code}`;
  if (code === 9101) {
    return {
      tag: "Refused",
      plain: "This escrow was not opened by the desk.",
      detail: `TitleDesk.deliver rejected with ${label}.`,
    };
  }
  if (code === 9102) {
    return {
      tag: "Refused",
      plain: "This asset is not a Stellar Asset Contract.",
      detail: `TitleDesk.deliver rejected with ${label}.`,
    };
  }
  if (code === 9103) {
    return {
      tag: "Refused",
      plain: "The desk refuses an issuer as the sender.",
      detail: `TitleDesk.deliver rejected with ${label}.`,
    };
  }
  return {
    tag: "Refused",
    plain: "The desk refused the delivery call.",
    detail: `TitleDesk.deliver rejected with ${label}.`,
  };
}

function parseDeliveryAnswer(
  query: ProofQuery,
  value: unknown,
  ledger: number,
): ProofOutcome {
  const verdict = parseVerdictJson(mapField(value, "verdict"));
  const pull = parseOutcomeJson(mapField(value, "pull"));
  const probe = parseOutcomeJson(mapField(value, "probe"));
  if (!verdict || !pull || !probe) {
    return {
      status: "unavailable",
      message: "The testnet answer did not contain a delivery verdict. No result is shown.",
    };
  }
  const alreadyDelivered = isAlreadyDelivered(verdict, pull);
  let tag: string;
  let plain: string;
  if (verdict === "Delivered") {
    tag = "Delivered";
    plain = "Delivered. The sender's shares reached the receiver.";
  } else if (verdict === "UnderwriterSide") {
    tag = "Sender's side";
    plain = "The sender's side.";
  } else if (verdict === "BorrowerSide") {
    tag = "Receiver's side";
    plain = "The receiver's side.";
  } else if (alreadyDelivered) {
    tag = "Already delivered";
    plain = "Already delivered. These shares were pulled once already.";
  } else {
    tag = "Inconclusive";
    plain = "Inconclusive. The contract did not blame a side.";
  }

  const recorded = query.recorded;
  const changed =
    recorded !== undefined &&
    (verdict !== recorded.verdict || !sameOutcome(pull, recorded.pull));
  const changedNotice = changed
    ? `This escrow has changed since it was recorded${recorded?.date ? ` on ${recorded.date}` : ""}, so it no longer shows this case.`
    : undefined;

  let reason: string | undefined;
  if (pull.tag === "Contract" && pull.code === 9) {
    reason = "The sender's approval is missing or expired.";
  } else if (
    recorded &&
    verdict === recorded.verdict &&
    sameOutcome(pull, recorded.pull) &&
    recorded.probe !== null &&
    sameOutcome(probe, recorded.probe)
  ) {
    reason = recordedCaseReason(recorded);
  }

  return {
    status: "answered",
    tag,
    plain,
    ...(reason ? { reason } : {}),
    ...(changedNotice ? { changedNotice } : {}),
    detail: `TitleDesk.deliver returned ${verdictLabel(verdict)}; pull ${describeOutcome(pull)}, probe ${describeOutcome(probe)}.`,
    ledger,
    contractName: query.contractName,
    contractId: query.contractId,
  };
}

export function parseProofResponse(
  query: ProofQuery,
  body: unknown,
): ProofOutcome {
  if (!isRecord(body) || isRecord(body.error) || !isRecord(body.result)) {
    if (isRecord(body) && isRecord(body.error)) {
      return {
        status: "unavailable",
        message: "Stellar testnet returned an error. No result is shown.",
      };
    }
    return {
      status: "unavailable",
      message: "Testnet did not answer. No result is shown.",
    };
  }
  const result = body.result;
  const ledger =
    typeof result.latestLedger === "number" &&
    Number.isInteger(result.latestLedger) &&
    result.latestLedger > 0
      ? result.latestLedger
      : null;
  if (ledger === null) {
    return {
      status: "unavailable",
      message: "Stellar testnet gave an incomplete answer. No result is shown.",
    };
  }
  if (typeof result.error === "string") {
    const code = errorCode(result.error);
    if (code === null) {
      return {
        status: "unavailable",
        message: "Stellar testnet gave an unreadable error. No result is shown.",
      };
    }
    const answer =
      query.kind === "note-transfer"
        ? refusedNoteError(code)
        : refusedDeskError(code);
    if ("error" in answer) {
      return { status: "unavailable", message: answer.error };
    }
    return {
      status: "answered",
      ...answer,
      ledger,
      contractName: query.contractName,
      contractId: query.contractId,
    };
  }
  if (query.kind === "note-transfer") {
    return {
      status: "unavailable",
      message: "The simulation did not return a refusal. No result is shown.",
    };
  }
  const results = result.results;
  if (!Array.isArray(results) || !isRecord(results[0])) {
    return {
      status: "unavailable",
      message: "Stellar testnet gave an incomplete answer. No result is shown.",
    };
  }
  return parseDeliveryAnswer(query, results[0].returnValueJson, ledger);
}

export function parseNoteBalanceResponse(body: unknown): bigint | null {
  if (!isRecord(body) || isRecord(body.error) || !isRecord(body.result)) {
    return null;
  }
  const result = body.result;
  if (typeof result.error === "string") return null;
  const results = result.results;
  if (!Array.isArray(results) || !isRecord(results[0])) return null;
  const returnValue = results[0].returnValueJson;
  if (
    !isRecord(returnValue) ||
    typeof returnValue.i128 !== "string" ||
    !/^-?\d+$/.test(returnValue.i128)
  ) {
    return null;
  }
  try {
    return BigInt(returnValue.i128);
  } catch {
    return null;
  }
}

export async function simulate(
  rpcUrl: string,
  id: string,
  transaction: string,
  signal: AbortSignal,
): Promise<unknown | null> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "simulateTransaction",
      params: { transaction, xdrFormat: "json" },
    }),
  });
  if (!response.ok) return null;
  return (await response.json()) as unknown;
}

export async function loadProofAnswer(
  reads: LiveProofReads,
  query: ProofQuery,
  signal: AbortSignal,
): Promise<ProofOutcome> {
  try {
    const body = await simulate(reads.rpcUrl, query.id, query.transaction, signal);
    if (body === null) {
      return {
        status: "unavailable",
        message: "Testnet did not answer. No result is shown.",
      };
    }
    return parseProofResponse(query, body);
  } catch {
    return {
      status: "unavailable",
      message: "Testnet did not answer. No result is shown.",
    };
  }
}

export async function loadNoteBalance(
  reads: LiveProofReads,
  signal: AbortSignal,
): Promise<bigint | null> {
  if (!reads.noteBalance) return null;
  try {
    const body = await simulate(
      reads.rpcUrl,
      "note-balance",
      reads.noteBalance.transaction,
      signal,
    );
    return body === null ? null : parseNoteBalanceResponse(body);
  } catch {
    return null;
  }
}
