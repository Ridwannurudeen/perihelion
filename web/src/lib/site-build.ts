/**
 * Build-time guards for release artifacts. Kept pure so the rules can be
 * tested without writing deployment files.
 */

import { parseDeploymentText, type Deployment } from "./deployment.ts";
import { parseEarnLoans } from "./earn-loans.ts";
import { parseEvidence } from "./evidence.ts";
import { CLOCK_SKEW_MS, parseLoanEvidence } from "./loan-evidence.ts";
import { parseSavedEvents, SAVED_EVENTS_FILE } from "./saved-events.ts";
import { parseTitleHistory } from "./title.ts";
import { parseMarketConfig, type MarketConfig } from "../sandbox/market.ts";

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
  release = false,
): "testnet.json" | "fresh.json" {
  const name = market?.trim() ?? "";
  if (name !== "" && name !== "fresh" && name !== "testnet") {
    throw new Error(`MARKET must be empty, fresh or testnet; got "${market}".`);
  }
  if (name !== "") return `${name}.json` as const;
  const fresh = exists("fresh.json");
  if (release && fresh && exists("testnet.json")) {
    throw new Error(
      "Both markets exist in deployments/. Set MARKET=fresh or MARKET=testnet for a release build.",
    );
  }
  return fresh ? "fresh.json" : "testnet.json";
}

/**
 * A scratch deployment file for local preview builds only. Release builds
 * always use the repository's deployments/ files.
 */
export function deploymentFileOverride(
  value: string | undefined,
  release: boolean,
): string | null {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return null;
  if (release) {
    throw new Error(
      "DEPLOYMENT_FILE is only for local preview or scratch builds; a release build reads deployments/testnet.json or deployments/fresh.json.",
    );
  }
  return trimmed;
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

/**
 * A local record stays out of a local build and stops a release build. Any
 * other problem stops both, so a wrong file never ships as "no record".
 */
export function parseEarnLoansForBuild(raw: string | null, release: boolean): unknown {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `deployments/earn-loans.json is not valid JSON: ${message}. Fix or remove it before building.`,
    );
  }
  if (!release && (parsed as { network?: unknown } | null)?.network === "local") return null;
  const { error } = parseEarnLoans(parsed);
  if (error !== null || parsed === null) {
    throw new Error(
      `deployments/earn-loans.json cannot be shown: ${error ?? "it is empty"}. Fix or remove it before building.`,
    );
  }
  return parsed;
}

/** Every required contract must match; others match when the market has them. */
function loanEvidenceContractProblem(
  contracts: Record<string, string>,
  deployment: Deployment,
): string | null {
  const required = ["pool", "cover", "gated", "usdc", "note", "governor"];
  for (const name of new Set([...required, ...Object.keys(contracts)])) {
    const deployed = deployment.contracts[name as keyof typeof deployment.contracts];
    if (!deployed) {
      if (!required.includes(name)) continue;
      return `contract ${name} cannot be checked: the testnet deployment file has no ${name}.`;
    }
    if (contracts[name] !== deployed) {
      return `contract ${name} ${String(contracts[name])} does not match the testnet deployment ${deployed}. A relabelled or stale evidence file must not ship. Evidence from the fresh market needs MARKET=fresh.`;
    }
  }
  return null;
}

/** Evidence names in loan-evidence.json and their templates in release.json. */
const RELEASE_TEMPLATES: Record<string, string> = {
  note: "note",
  governor: "poolGovernor",
  cover: "cover",
  coveredEscrow: "coveredEscrow",
  issuerController: "issuerController",
};

function requireReleasedCode(
  wasmHashes: Record<string, string>,
  releaseManifest: string | null,
): void {
  if (releaseManifest === null) {
    throw new Error(
      "deployments/loan-evidence.json cannot be checked: deployments/release.json is missing.",
    );
  }
  const { templates } = JSON.parse(releaseManifest) as {
    templates: Record<string, { sha256: string } | undefined>;
  };
  for (const [name, hash] of Object.entries(wasmHashes)) {
    const released = templates[RELEASE_TEMPLATES[name] ?? name]?.sha256;
    if (hash.toLowerCase() !== released) {
      throw new Error(
        `deployments/loan-evidence.json wasm hash ${name} ${hash} is not the released build ${String(released)} in deployments/release.json.`,
      );
    }
  }
}

/**
 * These checks catch a stale, mixed up or edited file. They do not prove a run:
 * only the verifier, which reads the transactions from the network, does that.
 */
export function parseLoanEvidenceForBuild(
  raw: string | null,
  release: boolean,
  deployment: Deployment | null = null,
  releaseManifest: string | null = null,
  now = Date.now(),
): unknown {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `deployments/loan-evidence.json is not valid JSON: ${message}. Fix or remove it before building.`,
    );
  }
  const { evidence, error } = parseLoanEvidence(parsed);
  if (evidence?.network === "testnet" && deployment?.network === "testnet") {
    const problem = loanEvidenceContractProblem(evidence.contracts, deployment);
    if (problem) throw new Error(`deployments/loan-evidence.json ${problem}`);
  }
  if (!release) return parsed;
  if (!evidence) {
    throw new Error(
      `deployments/loan-evidence.json fails the loan evidence schema: ${error ?? "unknown error"}. Fix or remove it before a release build.`,
    );
  }
  if (evidence.network !== "testnet") {
    throw new Error(
      `deployments/loan-evidence.json is for ${evidence.network}, not testnet. A release build only publishes testnet evidence; a local-network file must never appear as testnet evidence.`,
    );
  }
  if (deployment?.network !== "testnet") {
    throw new Error(
      "deployments/loan-evidence.json cannot be checked against the testnet deployment file. A release build needs a ready testnet deployment.",
    );
  }
  requireReleasedCode(evidence.wasmHashes, releaseManifest);
  if (Date.parse(evidence.exportedAt) > now + CLOCK_SKEW_MS) {
    throw new Error(
      `deployments/loan-evidence.json was exported in the future (${evidence.exportedAt}).`,
    );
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

/**
 * The saved RPC events (`deployments/rpc-events-fresh.json`), for the market
 * they were saved from only. A release build refuses a record that does not
 * parse rather than show part of it.
 */
export function parseSavedEventsForBuild(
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
      throw new Error(`${SAVED_EVENTS_FILE} is not valid JSON: ${message}. Fix or remove it before a release build.`);
    }
    return null;
  }
  const view = parseSavedEvents(parsed);
  if (view === null) {
    if (release) {
      throw new Error(`${SAVED_EVENTS_FILE} fails the saved-events schema. Fix or remove it before a release build.`);
    }
    return null;
  }
  if (deployment && !view.contracts.includes(deployment.contracts.cover)) return null;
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

/**
 * The sandbox markets this build embeds, by file name. A public build never
 * carries the local one, so local hashes cannot reach a public page.
 */
export function sandboxMarketsForBuild(
  read: (file: string) => string | null,
  publicBuild: boolean,
): Record<string, MarketConfig> {
  const markets: Record<string, MarketConfig> = {};
  const testnet = read("market.testnet.json");
  if (testnet !== null) {
    const market = parseMarketConfig(JSON.parse(testnet));
    if (market?.network !== "testnet") {
      throw new Error(
        "web/src/sandbox/market.testnet.json is not a complete public testnet market. Fix or remove it before a build.",
      );
    }
    markets["market.testnet.json"] = market;
  }
  const local = publicBuild ? null : read("market.local.json");
  if (local !== null) {
    const market = parseMarketConfig(JSON.parse(local));
    if (market?.network === "local") markets["market.local.json"] = market;
  }
  return markets;
}

/**
 * APP_MARKET=local builds the practice app on the local network's market files
 * instead of the public ones. A public build refuses it.
 */
export function appMarketNetwork(
  value: string | undefined,
  publicBuild: boolean,
): "testnet" | "local" {
  if (!value || value === "testnet") return "testnet";
  if (value !== "local") throw new Error(`APP_MARKET must be testnet or local, not "${value}".`);
  if (publicBuild) {
    throw new Error("APP_MARKET=local is for a local build only. Local addresses are never published.");
  }
  return "local";
}
