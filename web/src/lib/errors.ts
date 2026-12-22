/**
 * Turns wallet, RPC, host and contract failures into a stable error name plus
 * a plain explanation. The names and codes come from the generated contract
 * bindings, so regenerating bindings keeps this mapping in sync.
 */

import { CoverError } from "../contracts/cover";
import { EscrowError } from "../contracts/covered-escrow";
import { NoteError } from "../contracts/note";
import { PoolError } from "../contracts/pool";
import { DeskError } from "../contracts/title-desk";
import { formatInteger } from "./format";

export type ErrorSource =
  | "cover"
  | "escrow"
  | "note"
  | "pool"
  | "titleDesk"
  | "sac";

export interface ErrorTable {
  label: string;
  names: Record<number, string>;
  /** Descriptive names (SAC) read better as "SAC #13 (trustline missing)". */
  descriptive?: boolean;
}

function namesFrom(
  generated: Record<number, { message: string }>,
): Record<number, string> {
  const names: Record<number, string> = {};
  for (const [key, value] of Object.entries(generated)) {
    names[Number(key)] = value.message;
  }
  return names;
}

export const ERROR_TABLES: Record<ErrorSource, ErrorTable> = {
  cover: { label: "CoverError", names: namesFrom(CoverError) },
  escrow: { label: "EscrowError", names: namesFrom(EscrowError) },
  note: { label: "NoteError", names: namesFrom(NoteError) },
  pool: { label: "PoolError", names: namesFrom(PoolError) },
  titleDesk: { label: "DeskError", names: namesFrom(DeskError) },
  sac: {
    label: "SAC",
    descriptive: true,
    names: {
      6: "account missing",
      9: "allowance missing or expired",
      10: "balance insufficient or moved",
      11: "balance deauthorized",
      13: "trustline missing",
    },
  },
};

const EXPLANATIONS: Record<string, string> = {
  "note.NotAllowed":
    "NOTE only moves between the Blend pool and an address the cover registered; this holder is not registered.",
  "note.InsufficientBalance":
    "The address holds less NOTE than this call asks to move or burn.",
  "note.InsufficientAllowance":
    "The NOTE allowance is too low or has expired.",
  "note.InvalidExpiration": "The allowance expiration is already in the past.",
  "note.NegativeAmount": "NOTE amounts cannot be negative.",
  "note.ZeroAmount": "NOTE amounts must be greater than zero.",
  "cover.InvalidParties": "Buyer and borrower must be different accounts.",
  "cover.InvalidReserve": "The reserve must be greater than zero.",
  "cover.InvalidAmount": "The amount must be greater than zero.",
  "cover.NotEscrow": "Only an escrow this cover deployed may make this call.",
  "cover.InsufficientBacking":
    "The escrow does not hold enough GATED to back that much NOTE.",
  "cover.ExceedsOutstanding":
    "The shared redemption pool holds less unrequested NOTE than this asks for (pooled NOTE minus pending requests). An open loan's backing is not in the shared pool.",
  "cover.NotAuthorized":
    "The GATED issuer has not authorized this address on GATED. Unapproved addresses cannot become NOTE holders.",
  "cover.NoteBorrowable":
    "Blend's NOTE reserve has a non-zero lending factor, so new loans are refused.",
  "cover.RedeemPending":
    "This holder already has a pending redemption request. Cancel it or complete it once it is ready before requesting again.",
  "cover.NoRedeemRequest":
    "This holder has no pending redemption request to complete or cancel.",
  "cover.RedeemTooEarly":
    "The request's one-day delay has not passed yet. Complete it at or after its ready ledger.",
  "cover.PayoutBelowMin":
    "At today's pool rate the payout would be below the request's minimum payout, so completion is refused and the request stays pending.",
  "cover.ZeroPayout":
    "At today's pool rate this request would pay zero GATED, so completion is refused.",
  "cover.NotGovernor":
    "The Blend pool admin is not the Perihelion pool governor. The loan cannot open until the handover is complete.",
  "cover.OracleDecimalsTooLow":
    "The pool's price oracle has fewer than 14 decimals. A loan can open only on a pool whose oracle reports at least 14 decimals, with prices and minimum collateral in that same unit.",
  "escrow.WrongState": "The loan is not in the state this action requires.",
  "escrow.ReserveBelowLoan":
    "The borrow amount is higher than the buyer's reserved USDC.",
  "escrow.NotSettleable":
    "A non-borrower can settle only while a liquidation auction is live, after maturity, or when the escrow has no Blend debt.",
  "escrow.NothingToClaim":
    "There is no releasable GATED or unused USDC left in this escrow.",
  "escrow.TopupTooLow":
    "Max top-up is below the shortfall. On the reserve path it must cover the Blend debt above the escrow's usable cash; on the cover-fill path it must cover the cover's decayed bid above that cash. The contract pulls the whole max top-up first and refunds the unused part after the call.",
  "escrow.MaxBelowDebt":
    "The max repay is below the current Blend debt. Use at least the displayed debt; a partial liquidation auction filled from the cover can need 1 stroop more.",
  "escrow.NoteBorrowable":
    "Blend lists NOTE as borrowable (its l_factor is non-zero), so the loan cannot open.",
  "escrow.AuctionDecaying":
    "The Blend pool is not active (on ice or frozen) and the live liquidation auction's bid has decayed. Repay and settle wait until the auction is stale at start block + 500 ledgers, when del_auction deletes it and the loan can exit.",
  "escrow.SyncBlocked":
    "The escrow could not transfer GATED to the shared redemption pool. The backing stays in the escrow until the transfer can succeed.",
  "escrow.PositionNotEmpty":
    "The escrow's Blend position still has liabilities, collateral or supply left, so the loan cannot be marked settled.",
  "escrow.LoanMatured":
    "The ledger time has reached or passed this loan's maturity, so the loan cannot be opened. The funded escrow can still be cancelled by the buyer to return the reserve.",
  "pool.BadRequest": "Blend rejected the request as malformed.",
  "pool.UnauthorizedError": "Blend did not accept this account's authorization.",
  "pool.InvalidUtilRate":
    "Blend rejected the borrow on the reserve's utilization or lending settings.",
  "pool.InvalidLiquidation":
    "Blend refused the liquidation request. The auction terms or account state are not eligible.",
  "pool.AuctionInProgress":
    "A liquidation auction is already live for this account.",
  "pool.InvalidLot":
    "Blend rejected the auction lot or the collateral withdrawal amount.",
  "pool.InvalidBid": "Blend rejected the auction bid.",
  "pool.ReserveDisabled": "That Blend reserve is disabled.",
  "pool.MinCollateralNotMet": "The position would fall below Blend's minimum collateral.",
  "pool.InternalReserveNotFound":
    "Blend has no reserve for that asset on this pool yet (the NOTE reserve may still be queued).",
  "pool.InvalidDTokenBurnAmount":
    "Blend refused to burn more debt tokens than the position holds.",
  "pool.InvalidBTokenBurnAmount":
    "Blend refused to burn more collateral tokens than the position holds.",
  "titleDesk.UnknownEscrow":
    "The desk did not deploy this escrow, so deliver refuses it.",
  "titleDesk.NotStellarAsset": "That asset is not a Stellar Asset Contract.",
  "titleDesk.IssuerUnderwriter":
    "The asset issuer cannot also be the underwriter on a title escrow.",
};

const CONTRACT_ERROR = /Error\(\s*Contract\s*,\s*#(\d+)\s*\)/i;
const HOST_ERROR = /Error\(\s*([A-Za-z][A-Za-z0-9_]*)\s*,\s*([A-Za-z][A-Za-z0-9_]*)\s*\)/;

export type DecodedErrorKind =
  | "contract"
  | "host"
  | "wallet"
  | "signer"
  | "unknown";

export interface DecodedError {
  kind: DecodedErrorKind;
  /** e.g. "NotAllowed", "Context.InvalidAction", "UserRejected". */
  errorName: string;
  /** Compact label, e.g. "NoteError.NotAllowed (#1)". */
  short: string;
  /** Plain one-line explanation for the UI. */
  explanation: string;
  /** Raw simulation or wallet text, trimmed for display. */
  raw: string;
  source?: ErrorSource;
  code?: number;
  hostType?: string;
  hostCode?: string;
}

export interface DescribeErrorContext {
  /** Ordered sources used to attribute a raw contract code. */
  sources?: readonly ErrorSource[];
  /**
   * Codes that more than one source defines, resolved explicitly for the
   * specific action (for example NOTE's ZeroAmount #6 versus the cover's
   * ExceedsOutstanding #6 inside `request_redeem`).
   */
  sourceOverrides?: Readonly<Partial<Record<number, ErrorSource>>>;
  /** One-line explanation tailored to the action, overriding the table. */
  hint?: string;
}

export function extractErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    if (typeof record.message === "string") return record.message;
    if (typeof record.error === "string") return record.error;
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

function trimRaw(text: string, max = 700): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

function explanationFor(
  source: ErrorSource,
  name: string,
  hint: string | undefined,
): string {
  if (hint) return hint;
  return (
    EXPLANATIONS[`${source}.${name}`] ??
    `The ${ERROR_TABLES[source].label} rejected the call with ${name}.`
  );
}

function decodeContractCode(
  code: number,
  sources: readonly ErrorSource[],
  overrides: Readonly<Partial<Record<number, ErrorSource>>> | undefined,
  raw: string,
  hint: string | undefined,
): DecodedError {
  const ordered = overrides?.[code]
    ? [
        overrides[code],
        ...sources.filter((source) => source !== overrides[code]),
      ].filter((source): source is ErrorSource => source !== undefined)
    : sources;
  for (const source of ordered) {
    const table = ERROR_TABLES[source];
    const name = table.names[code];
    if (name) {
      const short = table.descriptive
        ? `${table.label} #${code} (${name})`
        : `${table.label}.${name} (#${code})`;
      return {
        kind: "contract",
        errorName: name,
        short,
        explanation: explanationFor(source, name, hint),
        raw: trimRaw(raw),
        source,
        code,
      };
    }
  }

  // No ordered source claimed the code: search the tables for a unique match.
  const matches: Array<{ source: ErrorSource; name: string }> = [];
  for (const [source, table] of Object.entries(ERROR_TABLES) as Array<
    [ErrorSource, ErrorTable]
  >) {
    const name = table.names[code];
    if (name) matches.push({ source, name });
  }
  if (matches.length === 1 && matches[0]) {
    const { source, name } = matches[0];
    const table = ERROR_TABLES[source];
    const short = table.descriptive
      ? `${table.label} #${code} (${name})`
      : `${table.label}.${name} (#${code})`;
    return {
      kind: "contract",
      errorName: name,
      short,
      explanation: explanationFor(source, name, hint),
      raw: trimRaw(raw),
      source,
      code,
    };
  }

  return {
    kind: "contract",
    errorName: `Contract #${code}`,
    short: `Contract #${code}`,
    explanation:
      hint ?? `A contract rejected the call with error code #${code}.`,
    raw: trimRaw(raw),
    code,
  };
}

export function describeError(
  error: unknown,
  context: DescribeErrorContext = {},
): DecodedError {
  const text = extractErrorMessage(error);
  const raw = trimRaw(text);
  const sources = context.sources ?? [];
  const hint = context.hint;

  const contractMatch = CONTRACT_ERROR.exec(text);
  if (contractMatch?.[1]) {
    const code = Number(contractMatch[1]);
    return decodeContractCode(
      Number.isFinite(code) ? code : -1,
      sources,
      context.sourceOverrides,
      text,
      hint,
    );
  }

  const hostMatch = HOST_ERROR.exec(text);
  if (hostMatch?.[1] && hostMatch[2]) {
    const hostType = hostMatch[1];
    const hostCode = hostMatch[2];
    return {
      kind: "host",
      errorName: `${hostType}.${hostCode}`,
      short: `HostError · ${hostType}.${hostCode}`,
      explanation:
        hint ??
        `The Soroban host rejected the invocation with ${hostType}.${hostCode}.`,
      raw,
      hostType,
      hostCode,
    };
  }

  if (/^Missing co-signer:/i.test(text)) {
    return {
      kind: "signer",
      errorName: "MissingCoSignature",
      short: "Needs another signature",
      explanation: text.replace(/^Missing co-signer:\s*/i, "Missing co-signer: "),
      raw,
    };
  }

  if (/user (declined|rejected)|declined by user|rejected by user|action rejected/i.test(text)) {
    return {
      kind: "wallet",
      errorName: "UserRejected",
      short: "Wallet rejected",
      explanation: "The wallet declined to sign the transaction.",
      raw,
    };
  }

  if (/account not found|accountnotfound|not funded|does not exist/i.test(text)) {
    return {
      kind: "wallet",
      errorName: "AccountNotFunded",
      short: "Account not funded",
      explanation:
        "This account is not funded on this network yet. Use Fund XLM with Friendbot, then try again.",
      raw,
    };
  }

  if (/Failed to fetch|NetworkError|fetch failed|timed out|timeout/i.test(text)) {
    return {
      kind: "wallet",
      errorName: "NetworkError",
      short: "Network error",
      explanation:
        "The network RPC or wallet could not be reached. Check the connection and retry.",
      raw,
    };
  }

  return {
    kind: "unknown",
    errorName: "Error",
    short: "Call failed",
    explanation: hint ?? (text.trim() || "The call failed before reaching the chain."),
    raw,
  };
}

/** Convenience: the compact label for an error without any source context. */
export function errorLabel(error: unknown, context?: DescribeErrorContext): string {
  return describeError(error, context).short;
}

/**
 * Action-specific recovery copy for `cover.register_redeemer`: a missing
 * trustline (SAC #13), a deauthorized trustline and an unauthorized holder
 * (CoverError.NotAuthorized #7) are different conditions.
 */
export function registrationHint(decoded: DecodedError): string | undefined {
  if (decoded.source === "sac" && decoded.code === 13) {
    return "This address has no GATED trustline yet. Create a GATED trustline from that account first; a trustline is separate from issuer authorization. Then ask the issuer to authorize the address on GATED and register again.";
  }
  if (decoded.source === "sac" && decoded.code === 11) {
    return "This address's GATED trustline is deauthorized. Ask the issuer to authorize the address again on GATED, then register.";
  }
  if (decoded.source === "cover" && decoded.errorName === "NotAuthorized") {
    return "This address has a GATED trustline the issuer has not authorized. Authorize it on GATED in the Issuer console first, then register again.";
  }
  return undefined;
}

/**
 * Recovery copy for `cover.complete_redeem` when the request exists but cannot
 * pay: too early, below its minimum payout, or zero backing/payout.
 */
export function redeemCompletionHint(
  decoded: DecodedError,
  readyLedger: number,
  ledgersLeft: number,
): string | undefined {
  if (decoded.errorName === "RedeemTooEarly") {
    return `The chain refused: the request is ready at ledger ${formatInteger(readyLedger)} and about ${formatInteger(ledgersLeft)} ledgers remain. Nothing moved; the request stays pending.`;
  }
  if (decoded.errorName === "PayoutBelowMin") {
    return "At today's pool rate the payout is below this request's minimum, so completion is refused and the request stays pending. Wait for the pool rate to recover, or cancel to return the burned NOTE to the holder.";
  }
  if (decoded.errorName === "ZeroPayout") {
    return "At today's pool backing this request would pay zero GATED, so completion is refused and the request stays pending. Wait for backing to return, or cancel to recover the burned NOTE.";
  }
  if (decoded.errorName === "ExceedsOutstanding") {
    return "The pooled obligations are now below the burned amount of this request, so completion is refused. Nothing moved; the request stays pending for cancellation.";
  }
  return undefined;
}
