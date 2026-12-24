/**
 * Build-time guards for release artifacts. Kept pure so the rules can be
 * tested without writing deployment files.
 */

import { parseDeploymentText, type Deployment } from "./deployment";
import { parseEvidence } from "./evidence";
import { parseLoanEvidence } from "./loan-evidence";
import { parseTitleHistory } from "./title";

export function parseReleaseBuildFlag(value: string | undefined): boolean {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") return false;
  if (trimmed !== "1") {
    throw new Error(
      `RELEASE_BUILD must be empty or 1; got "${value}".`,
    );
  }
  return true;
}

export interface ReleaseMarkerInput {
  origin: string | null;
  commit: string;
  market: string;
  poolId: string;
  coverId: string;
  builtAt: string;
}

export function buildReleaseMarker(input: ReleaseMarkerInput): string {
  if (!input.origin || !/^https:\/\/[^/]+/.test(input.origin)) {
    throw new Error("release marker needs an https origin");
  }
  if (!/^[0-9a-f]{40}$/.test(input.commit)) {
    throw new Error(
      `release marker needs the full 40-character commit hash, got "${input.commit}"`,
    );
  }
  if (input.market !== "testnet" && input.market !== "fresh") {
    throw new Error(`release marker market must be testnet or fresh, got "${input.market}"`);
  }
  if (!/^C[A-Z2-7]{55}$/.test(input.poolId)) {
    throw new Error(`release marker pool id is not a contract id: "${input.poolId}"`);
  }
  if (!/^C[A-Z2-7]{55}$/.test(input.coverId)) {
    throw new Error(`release marker cover id is not a contract id: "${input.coverId}"`);
  }
  if (Number.isNaN(Date.parse(input.builtAt))) {
    throw new Error(`release marker builtAt is not a date: "${input.builtAt}"`);
  }
  return `${JSON.stringify({
    release: true,
    origin: input.origin,
    commit: input.commit,
    market: input.market,
    poolId: input.poolId,
    coverId: input.coverId,
    builtAt: input.builtAt,
  })}\n`;
}

/**
 * The one deployment file the whole site is built from: the console, the
 * status page, the live proofs and the evidence checks all read it.
 */
export function marketFileForBuild(
  market: string | undefined,
  exists: (file: string) => boolean,
): "testnet.json" | "fresh.json" {
  const name = market?.trim() ?? "";
  if (name !== "" && name !== "fresh") {
    throw new Error(`MARKET must be empty or fresh; got "${market}".`);
  }
  return name === "fresh" || (!exists("testnet.json") && exists("fresh.json"))
    ? "fresh.json"
    : "testnet.json";
}

export function parseEvidenceForBuild(
  raw: string | null,
  release: boolean,
): unknown {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    if (release) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `deployments/evidence.json is not valid JSON: ${message}. Fix or remove it before a release build.`,
      );
    }
    return null;
  }
  if (release) {
    const view = parseEvidence(parsed);
    if (!view.loaded || view.error) {
      throw new Error(
        `deployments/evidence.json fails the evidence schema: ${view.error ?? "unknown error"}. Fix or remove it before a release build.`,
      );
    }
    if (view.network !== "testnet") {
      throw new Error(
        `deployments/evidence.json is for ${view.network ?? "an unknown network"}, not testnet. A release build only publishes testnet evidence.`,
      );
    }
    if (![view.loans.A, view.loans.B].some((loan) => loan.status === "recorded")) {
      throw new Error(
        "deployments/evidence.json records no covered loan. Fix or remove it before a release build.",
      );
    }
  }
  return parsed;
}

export function parseLoanEvidenceForBuild(
  raw: string | null,
  release: boolean,
  deployment: Deployment | null = null,
): unknown {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    if (release) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `deployments/loan-evidence.json is not valid JSON: ${message}. Fix or remove it before a release build.`,
      );
    }
    return null;
  }
  if (release) {
    const view = parseLoanEvidence(parsed);
    if (!view.available || view.error || !view.evidence) {
      throw new Error(
        `deployments/loan-evidence.json fails the loan evidence schema: ${view.error ?? "unknown error"}. Fix or remove it before a release build.`,
      );
    }
    if (view.evidence.network !== "testnet") {
      throw new Error(
        `deployments/loan-evidence.json is for ${view.evidence.network}, not testnet. A release build only publishes testnet evidence; a local-network file must never appear as testnet evidence.`,
      );
    }
    if (deployment === null || deployment.network !== "testnet") {
      throw new Error(
        "deployments/loan-evidence.json cannot be checked against the testnet deployment file. A release build needs a ready testnet deployment.",
      );
    }
    if (view.evidence.network !== deployment.network) {
      throw new Error(
        `deployments/loan-evidence.json is for ${view.evidence.network}, but the deployment file is for ${deployment.network}.`,
      );
    }
    const required = ["pool", "cover", "gated", "usdc", "note", "governor"];
    for (const name of required) {
      const deployed = deployment.contracts[name as keyof typeof deployment.contracts];
      if (!deployed) {
        throw new Error(
          `deployments/loan-evidence.json contract ${name} cannot be checked: the testnet deployment file has no ${name}.`,
        );
      }
      const evidenceId = view.evidence.contracts[name];
      if (evidenceId !== deployed) {
        throw new Error(
          `deployments/loan-evidence.json contract ${name} ${String(evidenceId)} does not match the testnet deployment ${deployed}. A relabelled or stale evidence file must not ship. Evidence from the fresh market needs MARKET=fresh.`,
        );
      }
    }
    for (const [name, evidenceId] of Object.entries(view.evidence.contracts)) {
      if (required.includes(name)) continue;
      const deployed = deployment.contracts[name as keyof typeof deployment.contracts];
      if (deployed !== undefined && evidenceId !== deployed) {
        throw new Error(
          `deployments/loan-evidence.json contract ${name} ${evidenceId} does not match the testnet deployment ${deployed}. A relabelled or stale evidence file must not ship.`,
        );
      }
    }
  }
  return parsed;
}

/**
 * evidence.json records no contract ids, so it is tied to the market by its
 * transactions: each recorded loan needs one that the market's deployment file
 * lists for its last run, or that the checked loan evidence file lists.
 */
export function requireEvidenceOnMarket(
  evidence: unknown,
  loanEvidence: unknown,
  deploymentText: string | null,
): void {
  if (evidence === null) return;
  const known = new Set<string>();
  const market = JSON.parse(deploymentText ?? "{}") as {
    lastDemo?: { txs?: Array<{ hash?: string }> };
  };
  for (const tx of market.lastDemo?.txs ?? []) {
    if (tx.hash) known.add(tx.hash.toLowerCase());
  }
  for (const loan of Object.values(parseLoanEvidence(loanEvidence).evidence?.loans ?? {})) {
    for (const step of loan.steps) known.add(step.txHash);
  }
  const { loans } = parseEvidence(evidence);
  for (const name of ["A", "B"] as const) {
    const loan = loans[name];
    if (loan.status !== "recorded" && loan.transactions.length === 0) continue;
    if (!loan.transactions.some((tx) => known.has(tx.txHash.toLowerCase()))) {
      throw new Error(
        `deployments/evidence.json Loan ${name} has no transaction from this market's last run. Export it again from this market, or remove it, before a release build.`,
      );
    }
  }
}

export function testnetDeploymentForBuild(
  raw: string | null,
  release: boolean,
  file = "testnet.json",
): Deployment | null {
  const state = parseDeploymentText(raw);
  if (state.status !== "ready" || state.deployment.network !== "testnet") {
    if (release) {
      const reason =
        state.status === "invalid"
          ? state.error
          : state.status === "missing"
            ? "the file is missing"
            : "the file does not describe the testnet";
      throw new Error(
        `deployments/${file} is not ready for a release build: ${reason}.`,
      );
    }
    return null;
  }
  return state.deployment;
}

/** A release build leaves out history recorded on another market's title desk. */
export function parseTitleHistoryForBuild(
  raw: string | null,
  release: boolean,
  deployment: Deployment | null = null,
): unknown {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    if (release) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `deployments/title-history.json is not valid JSON: ${message}. Fix or remove it before a release build.`,
      );
    }
    return null;
  }
  if (release) {
    const view = parseTitleHistory(parsed);
    if (!view.loaded || view.error) {
      throw new Error(
        `deployments/title-history.json fails the title-history schema: ${view.error ?? "unknown error"}. Fix or remove it before a release build.`,
      );
    }
    if (deployment && view.run && view.run.desk !== deployment.contracts.titleDesk) return null;
  }
  return parsed;
}

export function localDeploymentForBuild(
  hasLocal: boolean,
  release: boolean,
): boolean {
  if (hasLocal && release) {
    throw new Error(
      "deployments/local.json is present during a release build. Remove the local deployment file before releasing so local addresses are not published.",
    );
  }
  return hasLocal;
}
