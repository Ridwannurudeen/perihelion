import { describeOutcome, verdictLabel } from "./title";
import type { OutcomeRecord, TitleVerdict } from "./types";

export type ProofQueryKind = "note-transfer" | "title-deliver";

export interface ProofQuery {
  id: string;
  kind: ProofQueryKind;
  label: string;
  contractName: string;
  contractId: string;
  escrow?: string;
  transaction: string;
}

export interface LiveProofReads {
  rpcUrl: string;
  queries: ProofQuery[];
}

export function testnetContractUrl(contractId: string): string {
  return `https://stellar.expert/explorer/testnet/contract/${contractId}`;
}

export type ProofOutcome =
  | {
      status: "answered";
      plain: string;
      detail: string;
      ledger: number;
      contractName: string;
      contractId: string;
    }
  | { status: "unavailable"; message: string };

const NOTE_ERROR_NAMES: Record<number, string> = {
  1: "NotAllowed",
};

const DESK_ERROR_NAMES: Record<number, string> = {
  9101: "UnknownEscrow",
  9102: "NotStellarAsset",
  9103: "IssuerUnderwriter",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(message: string): number | null {
  const match = /#(\d+)/.exec(message);
  return match ? Number(match[1]) : null;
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

function refusedNoteError(code: number): { plain: string; detail: string } {
  const name = NOTE_ERROR_NAMES[code];
  const label = name ? `${name} (#${code})` : `contract error #${code}`;
  if (code === 1) {
    return {
      plain: "Refused. An outsider cannot take a NOTE receipt from the pool.",
      detail: `NOTE.transfer refused with ${label}.`,
    };
  }
  return {
    plain: "Refused by the NOTE contract.",
    detail: `NOTE.transfer refused with ${label}.`,
  };
}

function refusedDeskError(code: number): { plain: string; detail: string } {
  const name = DESK_ERROR_NAMES[code];
  const label = name ? `${name} (#${code})` : `contract error #${code}`;
  if (code === 9101) {
    return {
      plain: "This escrow was not opened by the desk.",
      detail: `TitleDesk.deliver rejected with ${label}.`,
    };
  }
  if (code === 9102) {
    return {
      plain: "This asset is not a Stellar Asset Contract.",
      detail: `TitleDesk.deliver rejected with ${label}.`,
    };
  }
  if (code === 9103) {
    return {
      plain: "The desk refuses an issuer as the seller.",
      detail: `TitleDesk.deliver rejected with ${label}.`,
    };
  }
  return {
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
      message: "The testnet answer did not contain a delivery verdict. Nothing was signed or sent.",
    };
  }
  const alreadyDelivered =
    verdict === "Inconclusive" &&
    pull.tag === "Contract" &&
    pull.code === 9003;
  let plain: string;
  if (verdict === "Delivered") {
    plain = "Delivered. The seller's shares reached the buyer.";
  } else if (verdict === "UnderwriterSide") {
    plain = "The seller is at fault.";
  } else if (verdict === "BorrowerSide") {
    plain = "The buyer is at fault.";
  } else if (alreadyDelivered) {
    plain = "Already delivered. These shares were pulled once already.";
  } else {
    plain = "Inconclusive. The contract did not blame a side.";
  }
  return {
    status: "answered",
    plain,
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
    return {
      status: "unavailable",
      message: "Stellar testnet is not answering. Nothing was signed or sent.",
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
      message: "Stellar testnet gave an incomplete answer. Nothing was signed or sent.",
    };
  }
  if (typeof result.error === "string") {
    const code = errorCode(result.error);
    if (code === null) {
      return {
        status: "unavailable",
        message: "Stellar testnet gave an unreadable error. Nothing was signed or sent.",
      };
    }
    const answer =
      query.kind === "note-transfer"
        ? refusedNoteError(code)
        : refusedDeskError(code);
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
      message: "The simulation did not return a refusal. Nothing was signed or sent.",
    };
  }
  const results = result.results;
  if (!Array.isArray(results) || !isRecord(results[0])) {
    return {
      status: "unavailable",
      message: "Stellar testnet gave an incomplete answer. Nothing was signed or sent.",
    };
  }
  return parseDeliveryAnswer(query, results[0].returnValueJson, ledger);
}

export async function loadProofAnswer(
  reads: LiveProofReads,
  query: ProofQuery,
  signal: AbortSignal,
): Promise<ProofOutcome> {
  try {
    const response = await fetch(reads.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: query.id,
        method: "simulateTransaction",
        params: { transaction: query.transaction, xdrFormat: "json" },
      }),
    });
    if (!response.ok) {
      return {
        status: "unavailable",
        message: "Stellar testnet is not answering. Nothing was signed or sent.",
      };
    }
    return parseProofResponse(query, await response.json());
  } catch {
    return {
      status: "unavailable",
      message: "Stellar testnet is not answering. Nothing was signed or sent.",
    };
  }
}
