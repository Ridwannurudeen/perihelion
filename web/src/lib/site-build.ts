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
          `deployments/loan-evidence.json contract ${name} ${String(evidenceId)} does not match the testnet deployment ${deployed}. A relabelled or stale evidence file must not ship.`,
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

export function testnetDeploymentForBuild(
  raw: string | null,
  release: boolean,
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
        `deployments/testnet.json is not ready for a release build: ${reason}.`,
      );
    }
    return null;
  }
  return state.deployment;
}

export function parseTitleHistoryForBuild(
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
