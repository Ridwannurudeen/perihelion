import type { Delivery, Outcome } from "../contracts/title-desk";
import type { OutcomeRecord, StoredTitleDelivery, TitleVerdict } from "./types";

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
): StoredTitleDelivery {
  return {
    escrow,
    verdict: verdictTag(delivery),
    pull: toOutcomeRecord(delivery.pull),
    probe: toOutcomeRecord(delivery.probe),
    txHash,
    ledger,
    time,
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

export function describeOutcomeShort(outcome: OutcomeRecord): string {
  switch (outcome.tag) {
    case "NotRun":
      return "NotRun";
    case "Ok":
      return "Ok";
    case "Host":
      return "Host";
    case "Contract":
      return `Contract #${outcome.code}`;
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
      return "The pull succeeded; the underwriter's shares reached the recipient.";
    case "BorrowerSide":
      return "The pull hit an asset fault and the probe then returned ProbeOk (#9001): the fault is on the borrower's side.";
    case "UnderwriterSide":
      return "Both the pull and the probe hit an allowlisted Stellar Asset Contract fault: the fault is on the underwriter's side.";
    case "Inconclusive":
      return "The failure is outside the allowlist (for example AlreadyPulled #9003 or a host error). No side is blamed.";
  }
}

export function verdictSummary(delivery: StoredTitleDelivery): string {
  return `${verdictLabel(delivery.verdict)}: pull ${describeOutcomeShort(delivery.pull)}, probe ${describeOutcomeShort(delivery.probe)}. ${verdictExplanation(delivery.verdict)}`;
}
