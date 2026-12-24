/**
 * Recorded example transactions from the market file. They are shown only
 * under a label that names their network and never mixed with live reads.
 */

import {
  explorerTxUrl,
  type ExampleAction,
  type ExampleTransactions,
  type SandboxNetwork,
} from "./market";

export function recordedLabel(network: SandboxNetwork): string {
  return network === "testnet"
    ? "Recorded run on Stellar testnet"
    : "Recorded run on a local network";
}
export const RECORDED_NOTE =
  "Recorded earlier. These links are history, not live reads of your loan.";
export const NO_RECORDED_RUN =
  "No recorded run is available for this network.";

const ACTION_LABELS: Record<ExampleAction, string> = {
  start: "Start two loans",
  freeze: "Freeze the shares",
  unfreeze: "Lift the freeze",
  take_back: "In a separate run, take the shares back",
  try_direct: "Try to close the direct loan",
  settle: "Close the covered loan",
  collect: "Pay the buyer",
};

/** The order the deploy script runs them in. The take-back uses a second visitor's loan. */
const RUN_ORDER: readonly ExampleAction[] = [
  "start",
  "freeze",
  "try_direct",
  "settle",
  "unfreeze",
  "collect",
  "take_back",
];

export interface RecordedEntry {
  action: ExampleAction;
  label: string;
  hash: string;
  url: string | null;
}

export interface RecordedRunView {
  readonly live: false;
  available: boolean;
  entries: RecordedEntry[];
  note: string;
}

export function recordedRunFor(
  network: SandboxNetwork,
  examples: ExampleTransactions | null | undefined,
): RecordedRunView {
  if (!examples) {
    return {
      live: false,
      available: false,
      entries: [],
      note: NO_RECORDED_RUN,
    };
  }
  const entries: RecordedEntry[] = [];
  for (const action of RUN_ORDER) {
    const hash = examples[action];
    if (!hash) continue;
    entries.push({
      action,
      label: ACTION_LABELS[action],
      hash: hash.toLowerCase(),
      url: explorerTxUrl(network, hash),
    });
  }
  if (entries.length === 0) {
    return {
      live: false,
      available: false,
      entries: [],
      note: NO_RECORDED_RUN,
    };
  }
  return {
    live: false,
    available: true,
    entries,
    note: RECORDED_NOTE,
  };
}
