import type { Delivery, Outcome } from "../contracts/title-desk";
import type { NetworkName } from "./deployment";
import { formatInteger, formatUnits, shortAddress } from "./format";
import type {
  OutcomeRecord,
  StoredTitleDelivery,
  TitleResourceUse,
  TitleVerdict,
} from "./types";

export function toOutcomeRecord(outcome: Outcome): OutcomeRecord {
  switch (outcome.tag) {
    case "Ok":
      return { tag: "Ok" };
    case "NotRun":
      return { tag: "NotRun" };
    case "Host":
      return { tag: "Host" };
    case "Contract":
      return { tag: "Contract", code: outcome.values[0] };
  }
}

export function verdictTag(delivery: Delivery): TitleVerdict {
  return delivery.verdict.tag;
}

export function toStoredDelivery(
  escrow: string,
  delivery: Delivery,
  txHash: string,
  ledger: number | null,
  time: number,
  network: NetworkName,
  resources?: TitleResourceUse,
): StoredTitleDelivery {
  return {
    escrow,
    verdict: verdictTag(delivery),
    pull: toOutcomeRecord(delivery.pull),
    probe: toOutcomeRecord(delivery.probe),
    txHash,
    ledger,
    time,
    network,
    ...(resources ? { resources } : {}),
  };
}

const OUTCOME_NAMES: Record<number, string> = {
  6: "account missing",
  9: "allowance missing or expired",
  10: "balance insufficient or moved",
  11: "balance deauthorized",
  13: "trustline missing",
  9001: "ProbeOk",
  9002: "NegativeAmount",
  9003: "AlreadyPulled",
  9004: "ZeroShares",
};

export function describeOutcome(outcome: OutcomeRecord): string {
  switch (outcome.tag) {
    case "NotRun":
      return "Not run";
    case "Ok":
      return "Ok";
    case "Host":
      return "Host error";
    case "Contract": {
      const name = OUTCOME_NAMES[outcome.code];
      return name
        ? `Contract #${outcome.code} (${name})`
        : `Contract #${outcome.code}`;
    }
  }
}

export function verdictLabel(verdict: TitleVerdict): string {
  switch (verdict) {
    case "Delivered":
      return "Delivered";
    case "BorrowerSide":
      return "BorrowerSide";
    case "UnderwriterSide":
      return "UnderwriterSide";
    case "Inconclusive":
      return "Inconclusive";
  }
}

export function verdictExplanation(verdict: TitleVerdict): string {
  switch (verdict) {
    case "Delivered":
      return "The pull succeeded; the sender's shares reached the receiver.";
    case "BorrowerSide":
      return "The pull hit an asset fault and the probe then returned ProbeOk (#9001): the fault is on the receiver's side.";
    case "UnderwriterSide":
      return "Both the pull and the probe hit an allowlisted Stellar Asset Contract fault: the fault is on the sender's side.";
    case "Inconclusive":
      return "The failure is outside the allowlist (for example AlreadyPulled #9003 or a host error). No side is blamed.";
  }
}

export function isAlreadyDelivered(
  verdict: TitleVerdict | null,
  pull: OutcomeRecord | null,
): boolean {
  return (
    verdict === "Inconclusive" &&
    pull?.tag === "Contract" &&
    pull.code === 9003
  );
}

/**
 * Only the recorded desk administrator can sign TitleDesk.deliver. The admin
 * address comes from the deployment file's recorded evidence (Gate F records
 * it for testnet; the local deploy writes its seeded admin).
 */
export function deskAdminBlockReason(
  signerAddress: string | null,
  titleAdmin: string | undefined,
): string | null {
  if (!titleAdmin) {
    return "The deployment file does not record titleAdmin, so deliver cannot be bound to the desk administrator.";
  }
  if (!signerAddress) {
    return `Only the desk administrator (${shortAddress(titleAdmin, 6, 6)}) can sign TitleDesk.deliver. Set that account as the active role's signer.`;
  }
  if (signerAddress !== titleAdmin) {
    return `Only the desk administrator (${shortAddress(titleAdmin, 6, 6)}) can sign TitleDesk.deliver. The active signer is ${shortAddress(signerAddress, 6, 6)}.`;
  }
  return null;
}

// ------------------------------------------------------------ recorded history

export interface TitleHistoryRun {
  date: string;
  ledgerFrom: number;
  ledgerTo: number;
  desk: string;
  deskAdmin: string;
  deskWasmHash: string;
  escrowWasmHash: string;
  escrowWasmProvenance: string;
  shares: bigint;
  asset: {
    code: string;
    issuer: string;
    sac: string;
    flags: string[];
  };
  cashSac: string;
}

export interface TitleHistoryEvent {
  id: string;
  ledger: number;
  kind: "delivery" | "retry" | "simulation-rejection";
  caseId: string;
  caseLabel: string;
  escrow: string;
  underwriter: string | null;
  recipient: string | null;
  txHash: string | null;
  escrowDeployTx: string | null;
  setupTx: string | null;
  verdict: TitleVerdict | null;
  pull: OutcomeRecord | null;
  probe: OutcomeRecord | null;
  error: { code: number; name: string } | null;
  result: string;
  observation: string;
  previousEventId: string | null;
}

export interface TitleUnknownHistory {
  id: string;
  label: string;
  status: "unknown";
  escrow: string | null;
  detail: string;
}

export interface TitleHistoryView {
  loaded: boolean;
  error: string | null;
  network: "testnet" | "local" | null;
  recordedAt: string | null;
  source: Record<string, string>;
  run: TitleHistoryRun | null;
  events: TitleHistoryEvent[];
  unknown: TitleUnknownHistory[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : null;
}

function hex64(value: unknown): string | null {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value)
    ? value.toLowerCase()
    : null;
}

function contractId(value: unknown): string | null {
  return typeof value === "string" && /^C[A-Z2-7]{55}$/.test(value)
    ? value
    : null;
}

const TITLE_VERDICTS: readonly TitleVerdict[] = [
  "Delivered",
  "BorrowerSide",
  "UnderwriterSide",
  "Inconclusive",
];

function parseOutcomeRecord(value: unknown): OutcomeRecord | null {
  if (!isRecord(value) || typeof value.tag !== "string") return null;
  switch (value.tag) {
    case "NotRun":
      return { tag: "NotRun" };
    case "Ok":
      return { tag: "Ok" };
    case "Host":
      return { tag: "Host" };
    case "Contract":
      return typeof value.code === "number" && Number.isInteger(value.code)
        ? { tag: "Contract", code: value.code }
        : null;
    default:
      return null;
  }
}

function emptyHistory(error: string | null = null): TitleHistoryView {
  return {
    loaded: false,
    error,
    network: null,
    recordedAt: null,
    source: {},
    run: null,
    events: [],
    unknown: [],
  };
}

/**
 * Parse the recorded Gate F title history. Events are validated and returned
 * in chronological ledger order; anything unrecorded stays in `unknown`.
 */
export function parseTitleHistory(raw: unknown): TitleHistoryView {
  if (raw === null || raw === undefined) return emptyHistory();
  if (!isRecord(raw)) return emptyHistory("title-history.json is not an object");
  if (raw.schemaVersion !== 1) {
    return emptyHistory("title-history schemaVersion must be 1");
  }
  if (raw.network !== "testnet" && raw.network !== "local") {
    return emptyHistory("title-history network must be testnet or local");
  }
  const recordedAt = str(raw, "recordedAt");
  if (recordedAt && !Number.isFinite(Date.parse(recordedAt))) {
    return emptyHistory("title-history recordedAt must be an ISO timestamp");
  }
  const source: Record<string, string> = {};
  if (isRecord(raw.source)) {
    for (const [key, value] of Object.entries(raw.source)) {
      if (typeof value === "string" && value.trim()) source[key] = value.trim();
    }
  }

  let run: TitleHistoryRun | null = null;
  if (isRecord(raw.run)) {
    const range = isRecord(raw.run.ledgerRange) ? raw.run.ledgerRange : null;
    const asset = isRecord(raw.run.asset) ? raw.run.asset : null;
    const desk = contractId(raw.run.desk);
    const deskAdmin = typeof raw.run.deskAdmin === "string"
      ? raw.run.deskAdmin
      : null;
    const deskWasmHash = hex64(raw.run.deskWasmHash);
    const escrowWasmHash = hex64(raw.run.escrowWasmHash);
    const sharesText = typeof raw.run.shares === "string" ? raw.run.shares : null;
    if (
      !range ||
      typeof range.from !== "number" ||
      typeof range.to !== "number" ||
      !desk ||
      !deskAdmin ||
      !deskWasmHash ||
      !escrowWasmHash ||
      !sharesText ||
      !/^\d+$/.test(sharesText) ||
      !asset ||
      typeof asset.code !== "string" ||
      typeof asset.issuer !== "string" ||
      typeof asset.sac !== "string" ||
      !Array.isArray(asset.flags)
    ) {
      return emptyHistory("title-history run metadata is incomplete");
    }
    run = {
      date: str(raw.run, "date") ?? "",
      ledgerFrom: range.from,
      ledgerTo: range.to,
      desk,
      deskAdmin,
      deskWasmHash,
      escrowWasmHash,
      escrowWasmProvenance: str(raw.run, "escrowWasmProvenance") ?? "",
      shares: BigInt(sharesText),
      asset: {
        code: asset.code,
        issuer: asset.issuer,
        sac: asset.sac,
        flags: asset.flags.filter(
          (flag): flag is string => typeof flag === "string",
        ),
      },
      cashSac: typeof raw.run.cashSac === "string" ? raw.run.cashSac : "",
    };
  }

  const events: TitleHistoryEvent[] = [];
  const seenIds = new Set<string>();
  if (!Array.isArray(raw.events)) {
    return emptyHistory("title-history events must be an array");
  }
  for (const item of raw.events) {
    if (!isRecord(item)) return emptyHistory("title-history event is not an object");
    const id = str(item, "id");
    const ledger = item.ledger;
    const kind = item.kind;
    const escrow = contractId(item.escrow);
    const result = str(item, "result");
    const observation = str(item, "observation");
    if (
      !id ||
      seenIds.has(id) ||
      typeof ledger !== "number" ||
      !Number.isInteger(ledger) ||
      (kind !== "delivery" &&
        kind !== "retry" &&
        kind !== "simulation-rejection") ||
      !escrow ||
      !result ||
      !observation
    ) {
      return emptyHistory(`title-history event ${id ?? "(no id)"} is invalid`);
    }
    const rawVerdict = item.verdict;
    let verdict: TitleVerdict | null = null;
    if (rawVerdict !== null && rawVerdict !== undefined) {
      if (!TITLE_VERDICTS.includes(rawVerdict as TitleVerdict)) {
        return emptyHistory(`title-history event ${id} has an unknown verdict`);
      }
      verdict = rawVerdict as TitleVerdict;
    }
    const pull =
      item.pull === null || item.pull === undefined
        ? null
        : parseOutcomeRecord(item.pull);
    const probe =
      item.probe === null || item.probe === undefined
        ? null
        : parseOutcomeRecord(item.probe);
    if ((item.pull != null && !pull) || (item.probe != null && !probe)) {
      return emptyHistory(`title-history event ${id} has an invalid outcome`);
    }
    const rawError = item.error;
    let error: { code: number; name: string } | null = null;
    if (rawError !== null && rawError !== undefined) {
      if (
        !isRecord(rawError) ||
        typeof rawError.code !== "number" ||
        typeof rawError.name !== "string"
      ) {
        return emptyHistory(`title-history event ${id} has an invalid error`);
      }
      error = { code: rawError.code, name: rawError.name };
    }
    if (kind === "simulation-rejection") {
      if (item.txHash !== null) {
        return emptyHistory(
          `title-history event ${id} is a simulation rejection and cannot have a transaction hash`,
        );
      }
    } else if (!hex64(item.txHash)) {
      return emptyHistory(`title-history event ${id} needs a valid transaction hash`);
    }
    seenIds.add(id);
    events.push({
      id,
      ledger,
      kind,
      caseId: str(item, "case") ?? "",
      caseLabel: str(item, "caseLabel") ?? "",
      escrow,
      underwriter:
        typeof item.underwriter === "string" ? item.underwriter : null,
      recipient: typeof item.recipient === "string" ? item.recipient : null,
      txHash: hex64(item.txHash),
      escrowDeployTx: hex64(item.escrowDeployTx),
      setupTx: hex64(item.setupTx),
      verdict,
      pull,
      probe,
      error,
      result,
      observation,
      previousEventId: str(item, "previousEventId"),
    });
  }
  events.sort((a, b) => a.ledger - b.ledger);

  const unknown: TitleUnknownHistory[] = [];
  if (raw.unknown !== undefined) {
    if (!Array.isArray(raw.unknown)) {
      return emptyHistory("title-history unknown records must be an array");
    }
    for (const item of raw.unknown) {
      if (!isRecord(item)) return emptyHistory("title-history unknown record is invalid");
      const id = str(item, "id");
      const label = str(item, "label");
      const detail = str(item, "detail");
      if (!id || !label || !detail || item.status !== "unknown") {
        return emptyHistory("title-history unknown record is incomplete");
      }
      unknown.push({
        id,
        label,
        status: "unknown",
        escrow: typeof item.escrow === "string" ? item.escrow : null,
        detail,
      });
    }
  }
  return {
    loaded: true,
    error: null,
    network: raw.network,
    recordedAt,
    source,
    run,
    events,
    unknown,
  };
}

/** Read the build-time embedded title history without failing in tests. */
export function embeddedTitleHistory(): unknown {
  try {
    return typeof __TITLE_HISTORY__ === "undefined" ? null : __TITLE_HISTORY__;
  } catch {
    return null;
  }
}

export function recordedEventsForEscrow(
  history: TitleHistoryView,
  escrow: string,
): TitleHistoryEvent[] {
  return history.events.filter((event) => event.escrow === escrow);
}

const FAILING_CASE_LABELS: Record<string, string> = {
  "1": "Shares tied up in a sell order",
  "2": "Receiver's limit too low",
  "3": "Receiver not set up",
};

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function recordedDateLabel(history: TitleHistoryView): string | undefined {
  const raw = history.run?.date ?? history.recordedAt;
  if (!raw) return undefined;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return undefined;
  const date = new Date(parsed);
  return `${date.getUTCDate()} ${SHORT_MONTHS[date.getUTCMonth()] ?? ""}`.trim();
}

export interface RecordedFailingEscrow {
  caseId: string;
  escrow: string;
  label: string;
  verdict: "UnderwriterSide" | "BorrowerSide";
  pull: OutcomeRecord;
  probe: OutcomeRecord | null;
  date?: string;
}

/**
 * Recorded delivery cases that name a side and belong to the desk currently in
 * the deployment file. The live answer is never returned here.
 */
export function recordedFailingEscrows(
  history: TitleHistoryView,
  deskId: string | undefined,
): RecordedFailingEscrow[] {
  if (!history.loaded || !deskId || history.run?.desk !== deskId) return [];
  const seen = new Set<string>();
  const cases: RecordedFailingEscrow[] = [];
  for (const event of history.events) {
    if (event.kind !== "delivery") continue;
    if (
      event.verdict !== "UnderwriterSide" &&
      event.verdict !== "BorrowerSide"
    ) {
      continue;
    }
    if (!event.pull) continue;
    if (seen.has(event.escrow)) continue;
    seen.add(event.escrow);
    const date = recordedDateLabel(history);
    cases.push({
      caseId: event.caseId,
      escrow: event.escrow,
      label: FAILING_CASE_LABELS[event.caseId] ?? event.caseLabel,
      verdict: event.verdict,
      pull: event.pull,
      probe: event.probe,
      ...(date ? { date } : {}),
    });
  }
  return cases.sort(
    (a, b) => Number(a.caseId) - Number(b.caseId) || a.caseId.localeCompare(b.caseId),
  );
}

export function unknownHistoryForEscrow(
  history: TitleHistoryView,
  escrow: string,
): TitleUnknownHistory[] {
  return history.unknown.filter((entry) => entry.escrow === escrow);
}

// ------------------------------------------------------------ readiness

export interface TitleTrustlineRead {
  balance: bigint;
  limit: bigint;
  sellingLiabilities: bigint;
  buyingLiabilities: bigint;
}

export interface TitleReadinessInputs {
  escrow: string;
  shares: bigint;
  underwriter: string;
  recipient: string;
  asset: string;
  assetIssuer: string | null;
  cash: string;
  observationLedger: number | null;
  /** SAC reads for the underwriter. */
  sellerBalance: bigint | null;
  sellerAuthorized: boolean | null;
  sellerTrustline: boolean | null;
  /** SAC reads for the recipient. */
  recipientAuthorized: boolean | null;
  recipientTrustline: boolean | null;
  /** Horizon trustline reads, including exchange liabilities and limits. */
  sellerTrustlineInfo: TitleTrustlineRead | null;
  recipientTrustlineInfo: TitleTrustlineRead | null;
  allowance: bigint | null;
  horizonError: string | null;
  sacError: string | null;
  simulated: Delivery | null;
  simulationError: string | null;
}

export type ReadinessStatus = "ok" | "blocked" | "unknown";

export interface ReadinessCheck {
  id:
    | "seller-shares"
    | "exchange-liabilities"
    | "allowance"
    | "seller-authorization"
    | "receiver-authorization"
    | "receiver-capacity"
    | "simulated-delivery";
  label: string;
  status: ReadinessStatus;
  value: string;
  detail: string;
}

export function availableSellerShares(
  info: TitleTrustlineRead | null,
): bigint | null {
  if (!info) return null;
  const available = info.balance - info.sellingLiabilities;
  return available > 0n ? available : 0n;
}

export function receiverCapacity(
  info: TitleTrustlineRead | null,
): bigint | null {
  if (!info) return null;
  const capacity = info.limit - info.balance - info.buyingLiabilities;
  return capacity > 0n ? capacity : 0n;
}

function sharesText(value: bigint): string {
  return `${formatUnits(value, { minFractionDigits: 0 })} shares`;
}

export interface TitleReadinessReport {
  escrow: string;
  shares: bigint;
  underwriter: string;
  recipient: string;
  asset: string;
  cash: string;
  observationLedger: number | null;
  availableSellerShares: bigint | null;
  sellerBalance: bigint | null;
  sellingLiabilities: bigint | null;
  receiverCapacity: bigint | null;
  allowance: bigint | null;
  checks: ReadinessCheck[];
  simulated: Delivery | null;
  simulationError: string | null;
  horizonError: string | null;
  sacError: string | null;
  status: "ready" | "blocked" | "unknown" | "delivered";
}

/**
 * Advisory pre-flight report for one title escrow. Every field comes from a
 * chain or Horizon read; unreadable inputs stay unknown rather than passing.
 */
export function buildTitleReadiness(
  inputs: TitleReadinessInputs,
): TitleReadinessReport {
  const shares = inputs.shares;
  const available = availableSellerShares(inputs.sellerTrustlineInfo);
  const capacity = receiverCapacity(inputs.recipientTrustlineInfo);
  const sellingLiabilities =
    inputs.sellerTrustlineInfo?.sellingLiabilities ?? null;
  const issuerRecipient =
    inputs.assetIssuer !== null && inputs.recipient === inputs.assetIssuer;
  const checks: ReadinessCheck[] = [];

  if (inputs.sellerTrustline === false) {
    checks.push({
      id: "seller-authorization",
      label: "Sender authorization",
      status: "blocked",
      value: "no trustline",
      detail: "The sender has no trustline for this asset (SAC #13).",
    });
  } else if (inputs.sellerAuthorized === true) {
    checks.push({
      id: "seller-authorization",
      label: "Sender authorization",
      status: "ok",
      value: "authorized",
      detail: "The asset issuer has authorized the sender's trustline.",
    });
  } else if (inputs.sellerAuthorized === false) {
    checks.push({
      id: "seller-authorization",
      label: "Sender authorization",
      status: "blocked",
      value: "not authorized",
      detail:
        "The sender's trustline is not authorized (SAC #11); the issuer must authorize it.",
    });
  } else {
    checks.push({
      id: "seller-authorization",
      label: "Sender authorization",
      status: "unknown",
      value: "unknown",
      detail: "The sender's authorization could not be read.",
    });
  }

  if (inputs.sellerTrustline === false) {
    checks.push({
      id: "seller-shares",
      label: "Available sender shares",
      status: "blocked",
      value: "no trustline",
      detail: "The sender has no trustline for this asset (SAC #13).",
    });
  } else if (available !== null && inputs.sellerTrustlineInfo) {
    checks.push({
      id: "seller-shares",
      label: "Available sender shares",
      status: available >= shares ? "ok" : "blocked",
      value: sharesText(available),
      detail: `Trustline balance ${sharesText(inputs.sellerTrustlineInfo.balance)} minus selling liabilities ${sharesText(inputs.sellerTrustlineInfo.sellingLiabilities)} leaves ${sharesText(available)} available for the ${sharesText(shares)} delivery.`,
    });
  } else if (inputs.sellerBalance !== null) {
    checks.push({
      id: "seller-shares",
      label: "Available sender shares",
      status: "unknown",
      value: sharesText(inputs.sellerBalance),
      detail:
        "Horizon trustline data was unavailable, so selling liabilities could not be subtracted from the SAC balance; deliverable shares are unknown.",
    });
  } else {
    checks.push({
      id: "seller-shares",
      label: "Available sender shares",
      status: "unknown",
      value: "unknown",
      detail: "The sender's share balance could not be read.",
    });
  }

  if (inputs.sellerTrustlineInfo) {
    const lockedBelowDelivery =
      sellingLiabilities !== null &&
      sellingLiabilities > 0n &&
      available !== null &&
      available < shares;
    checks.push({
      id: "exchange-liabilities",
      label: "Exchange selling liabilities",
      status: lockedBelowDelivery ? "blocked" : "ok",
      value: sharesText(sellingLiabilities ?? 0n),
      detail:
        sellingLiabilities === 0n
          ? "The sender has no selling liabilities on this asset."
          : `A resting SDEX sell offer locks ${sharesText(sellingLiabilities ?? 0n)}. The SAC balance still reports the full balance, so balance alone does not prove deliverability.`,
    });
  } else {
    checks.push({
      id: "exchange-liabilities",
      label: "Exchange selling liabilities",
      status: "unknown",
      value: "unknown",
      detail:
        inputs.horizonError ??
        "Horizon trustline data for the sender could not be read.",
    });
  }

  if (inputs.allowance !== null) {
    checks.push({
      id: "allowance",
      label: "Allowance to the escrow",
      status: inputs.allowance >= shares ? "ok" : "blocked",
      value: sharesText(inputs.allowance),
      detail:
        inputs.allowance >= shares
          ? `The escrow is approved to spend the ${sharesText(shares)} delivery.`
          : `The allowance is below ${sharesText(shares)}; an expired allowance reads as 0. The sender must approve the escrow.`,
    });
  } else {
    checks.push({
      id: "allowance",
      label: "Allowance to the escrow",
      status: "unknown",
      value: "unknown",
      detail:
        inputs.sacError ?? "The allowance could not be read from the asset contract.",
    });
  }

  if (issuerRecipient) {
    checks.push({
      id: "receiver-authorization",
      label: "Recipient authorization",
      status: "ok",
      value: "issuer redemption",
      detail:
        "The recipient is the asset issuer. The desk permits an issuer recipient because delivered shares are redeemed to the issuer account, so no recipient trustline or trustline authorization is required.",
    });
  } else if (inputs.recipientTrustline === false) {
    checks.push({
      id: "receiver-authorization",
      label: "Recipient authorization",
      status: "blocked",
      value: "no trustline",
      detail:
        "The recipient has no trustline for this asset (SAC #13). Creating a trustline always comes first; separate issuer authorization is required only when the asset has the AUTH_REQUIRED_FLAG set.",
    });
  } else if (inputs.recipientAuthorized === true) {
    checks.push({
      id: "receiver-authorization",
      label: "Recipient authorization",
      status: "ok",
      value: "authorized",
      detail: "The asset issuer has authorized the recipient's trustline.",
    });
  } else if (inputs.recipientAuthorized === false) {
    checks.push({
      id: "receiver-authorization",
      label: "Recipient authorization",
      status: "blocked",
      value: "not authorized",
      detail:
        "The recipient's trustline is not authorized (SAC #11); the issuer must authorize it.",
    });
  } else {
    checks.push({
      id: "receiver-authorization",
      label: "Recipient authorization",
      status: "unknown",
      value: "unknown",
      detail: "The recipient's authorization could not be read.",
    });
  }

  if (issuerRecipient) {
    checks.push({
      id: "receiver-capacity",
      label: "Receiver capacity",
      status: "ok",
      value: "not applicable",
      detail:
        "The recipient is the asset issuer; ordinary trustline limit and buying-liability capacity do not apply to issuer redemption.",
    });
  } else if (inputs.recipientTrustline === false) {
    checks.push({
      id: "receiver-capacity",
      label: "Receiver capacity",
      status: "blocked",
      value: "no trustline",
      detail: "The recipient has no trustline for this asset.",
    });
  } else if (capacity !== null && inputs.recipientTrustlineInfo) {
    checks.push({
      id: "receiver-capacity",
      label: "Receiver capacity",
      status: capacity >= shares ? "ok" : "blocked",
      value: sharesText(capacity),
      detail: `Trustline limit ${sharesText(inputs.recipientTrustlineInfo.limit)} minus balance ${sharesText(inputs.recipientTrustlineInfo.balance)} and buying liabilities ${sharesText(inputs.recipientTrustlineInfo.buyingLiabilities)} leaves ${sharesText(capacity)} receiving capacity for the ${sharesText(shares)} delivery.`,
    });
  } else {
    checks.push({
      id: "receiver-capacity",
      label: "Receiver capacity",
      status: "unknown",
      value: "unknown",
      detail:
        inputs.horizonError ??
        "Horizon trustline data for the recipient could not be read.",
    });
  }

  if (inputs.simulated) {
    const verdict = verdictTag(inputs.simulated);
    const pull = toOutcomeRecord(inputs.simulated.pull);
    const probe = toOutcomeRecord(inputs.simulated.probe);
    const alreadyDelivered = isAlreadyDelivered(verdict, pull);
    const simulationStatus: ReadinessStatus =
      alreadyDelivered || verdict === "Delivered"
        ? "ok"
        : verdict === "Inconclusive"
          ? "unknown"
          : "blocked";
    checks.push({
      id: "simulated-delivery",
      label: "Simulated delivery",
      status: simulationStatus,
      value: alreadyDelivered ? "Already delivered" : verdictLabel(verdict),
      detail: alreadyDelivered
        ? `A read-only deliver simulation returned Inconclusive with pull ${describeOutcome(pull)} (AlreadyPulled). The shares were already delivered; no side is blamed.`
        : verdict === "Delivered"
          ? `A read-only deliver simulation returned Delivered (pull ${describeOutcome(pull)}, probe ${describeOutcome(probe)}). The atomic transaction remains final.`
          : `${verdictExplanation(verdict)} Simulated pull ${describeOutcome(pull)}, probe ${describeOutcome(probe)}.`,
    });
  } else {
    checks.push({
      id: "simulated-delivery",
      label: "Simulated delivery",
      status: "unknown",
      value: "unavailable",
      detail:
        inputs.simulationError ??
        "The read-only deliver simulation did not return a verdict.",
    });
  }

  const simulatedPull = inputs.simulated
    ? toOutcomeRecord(inputs.simulated.pull)
    : null;
  const alreadyDelivered = isAlreadyDelivered(
    inputs.simulated ? verdictTag(inputs.simulated) : null,
    simulatedPull,
  );
  const hasBlocked = checks.some((check) => check.status === "blocked");
  const hasUnknown = checks.some((check) => check.status === "unknown");
  const status = alreadyDelivered
    ? "delivered"
    : hasBlocked
      ? "blocked"
      : hasUnknown
        ? "unknown"
        : "ready";

  return {
    escrow: inputs.escrow,
    shares,
    underwriter: inputs.underwriter,
    recipient: inputs.recipient,
    asset: inputs.asset,
    cash: inputs.cash,
    observationLedger: inputs.observationLedger,
    availableSellerShares: available,
    sellerBalance: inputs.sellerBalance,
    sellingLiabilities,
    receiverCapacity: capacity,
    allowance: inputs.allowance,
    checks,
    simulated: inputs.simulated,
    simulationError: inputs.simulationError,
    horizonError: inputs.horizonError,
    sacError: inputs.sacError,
    status,
  };
}

export function readinessLabel(
  status: TitleReadinessReport["status"],
): string {
  switch (status) {
    case "ready":
      return "Ready at this observation";
    case "blocked":
      return "Blocked at this observation";
    case "delivered":
      return "Already delivered";
    case "unknown":
      return "Unknown at this observation";
  }
}

export function observationLedgerLabel(
  observationLedger: number | null,
): string {
  return observationLedger === null
    ? "observation ledger unknown"
    : `observation ledger ${formatInteger(observationLedger)}`;
}
