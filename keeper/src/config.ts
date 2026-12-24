import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { StrKey } from "@stellar/stellar-sdk";
import type { KeySource } from "./key.js";
import type { LogLimit } from "./logger.js";

export type NetworkName = "local" | "testnet";

export interface NetworkDefaults {
  rpcUrl: string;
  networkPassphrase: string;
}

export const NETWORK_DEFAULTS: Record<NetworkName, NetworkDefaults> = {
  local: {
    rpcUrl: "http://localhost:8000/soroban/rpc",
    networkPassphrase: "Standalone Network ; February 2017",
  },
  testnet: {
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase: "Test SDF Network ; September 2015",
  },
};

export const DEFAULT_INTERVAL_MS = 15_000;
const MAX_I128 = (1n << 127n) - 1n;

export interface ConfigOverrides {
  network?: string;
  rpcUrl?: string;
  deploymentPath?: string;
  identity?: string;
  intervalMs?: string;
  maxTopup?: string;
  restartAuctions?: string;
  watchOnly?: string;
}

export interface ResolvedConfig {
  network: NetworkName;
  rpcUrl: string;
  networkPassphrase: string;
  deploymentPath: string;
  cover: string;
  pool: string;
  gated: string;
  listedLoans: string[];
  /** Candidate holder addresses checked for pending redeem requests. */
  redeemers: string[];
  key: KeySource;
  maxTopup: bigint;
  /** Opt-in to starting a new 100% auction after a stale delete. Default off. */
  restartAuctions: boolean;
  /** Read, decide and log actions without a key, signing, or sending. */
  watchOnly: boolean;
  intervalMs: number;
  /** When set, the keeper acts on these escrows only and on no redemption. */
  onlyEscrows: string[] | null;
}

interface DeploymentContractMap {
  cover?: unknown;
  pool?: unknown;
  [key: string]: unknown;
}

interface DeploymentJson {
  network?: unknown;
  rpcUrl?: unknown;
  networkPassphrase?: unknown;
  contracts?: unknown;
  loans?: unknown;
  redeemers?: unknown;
  roles?: unknown;
}

export function parseNetworkName(value: string): NetworkName {
  if (value === "local" || value === "testnet") return value;
  throw new Error(`network must be "local" or "testnet", got "${value}"`);
}

export function parseNonNegativeBigInt(raw: string, label: string): bigint {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${label} must be a non-negative integer, got "${raw}"`);
  }
  const value = BigInt(raw.trim());
  if (value > MAX_I128) throw new Error(`${label} exceeds i128 range`);
  return value;
}

export function parseBooleanOption(raw: string, label: string): boolean {
  const value = raw.trim().toLowerCase();
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${label} must be "true" or "false", got "${raw}"`);
}

export function parseIntervalMs(raw: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`interval must be a positive integer number of milliseconds, got "${raw}"`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`interval must be a positive integer number of milliseconds, got "${raw}"`);
  }
  return value;
}

function requireContractId(value: unknown, label: string): string {
  if (typeof value !== "string" || !StrKey.isValidContract(value)) {
    throw new Error(`deployment ${label} is not a valid contract id: ${JSON.stringify(value)}`);
  }
  return value;
}

export function parseListedLoans(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("deployment loans must be an array");
  const loans: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    let escrow: unknown;
    if (typeof entry === "string") {
      escrow = entry;
    } else if (typeof entry === "object" && entry !== null && "escrow" in entry) {
      escrow = (entry as { escrow?: unknown }).escrow;
    } else {
      throw new Error(`deployment loan entry must be an escrow id or {escrow}: ${JSON.stringify(entry)}`);
    }
    const validated = requireContractId(escrow, "loan escrow");
    if (!seen.has(validated)) {
      seen.add(validated);
      loans.push(validated);
    }
  }
  return loans;
}

function isHolderAddress(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value))
  );
}

function addUnique(target: string[], entries: Iterable<string>): void {
  for (const entry of entries) {
    if (!target.includes(entry)) target.push(entry);
  }
}

function parseDeploymentRedeemers(deployment: DeploymentJson): string[] {
  const redeemers: string[] = [];
  if (deployment.redeemers !== undefined && deployment.redeemers !== null) {
    if (!Array.isArray(deployment.redeemers)) {
      throw new Error("deployment redeemers must be an array");
    }
    for (const entry of deployment.redeemers) {
      if (!isHolderAddress(entry)) {
        throw new Error(`deployment redeemer is not a valid address: ${JSON.stringify(entry)}`);
      }
      addUnique(redeemers, [entry]);
    }
  }
  if (
    typeof deployment.roles === "object" &&
    deployment.roles !== null &&
    !Array.isArray(deployment.roles)
  ) {
    for (const value of Object.values(deployment.roles as Record<string, unknown>)) {
      if (isHolderAddress(value)) addUnique(redeemers, [value]);
    }
  }
  return redeemers;
}

function parseEnvRedeemers(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const redeemers: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    if (!isHolderAddress(trimmed)) {
      throw new Error(`KEEPER_REDEEMERS entry is not a valid address: "${trimmed}"`);
    }
    addUnique(redeemers, [trimmed]);
  }
  return redeemers;
}

/** Set but empty is an error, so a lost value can never mean every loan. */
function parseOnlyEscrows(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  const escrows = [...new Set(raw.split(",").map((part) => part.trim()).filter((part) => part.length > 0))];
  if (escrows.length === 0) throw new Error("KEEPER_ONLY_ESCROWS is set but names no escrow");
  for (const escrow of escrows) {
    if (!StrKey.isValidContract(escrow)) {
      throw new Error(`KEEPER_ONLY_ESCROWS entry is not a valid contract id: "${escrow}"`);
    }
  }
  return escrows;
}

function readDeploymentFile(filePath: string): DeploymentJson {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`cannot read deployment file ${filePath}: ${detail}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`deployment file ${filePath} is not valid JSON: ${detail}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`deployment file ${filePath} must contain a JSON object`);
  }
  return parsed as DeploymentJson;
}

function defaultDeploymentPath(network: NetworkName): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(moduleDir, "..", "..", "deployments", `${network}.json`);
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveConfig(
  overrides: ConfigOverrides,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedConfig {
  const explicitNetwork = nonEmpty(overrides.network ?? env.KEEPER_NETWORK);
  const explicitDeployment = nonEmpty(overrides.deploymentPath ?? env.KEEPER_DEPLOYMENT);

  let deployment: DeploymentJson | null = null;
  let deploymentPath: string;
  let network: NetworkName;

  if (explicitDeployment !== undefined) {
    deploymentPath = path.resolve(explicitDeployment);
    deployment = readDeploymentFile(deploymentPath);
    if (explicitNetwork !== undefined) {
      network = parseNetworkName(explicitNetwork);
    } else if (typeof deployment.network === "string") {
      network = parseNetworkName(deployment.network);
    } else {
      network = "local";
    }
  } else {
    network = parseNetworkName(explicitNetwork ?? "local");
    deploymentPath = defaultDeploymentPath(network);
    deployment = readDeploymentFile(deploymentPath);
  }

  if (typeof deployment.network === "string" && deployment.network !== network) {
    throw new Error(
      `deployment file ${deploymentPath} is for network "${deployment.network}", but the keeper selected "${network}"`,
    );
  }

  if (typeof deployment.contracts !== "object" || deployment.contracts === null) {
    throw new Error(`deployment file ${deploymentPath} is missing contracts`);
  }
  const contracts = deployment.contracts as DeploymentContractMap;
  const cover = requireContractId(contracts.cover, "contracts.cover");
  const pool = requireContractId(contracts.pool, "contracts.pool");
  const gated = requireContractId(contracts.gated, "contracts.gated");
  const listedLoans = parseListedLoans(deployment.loans);
  const redeemers: string[] = [];
  addUnique(redeemers, parseDeploymentRedeemers(deployment));
  addUnique(redeemers, parseEnvRedeemers(env.KEEPER_REDEEMERS));

  const defaults = NETWORK_DEFAULTS[network];
  const rpcUrl =
    nonEmpty(overrides.rpcUrl ?? env.KEEPER_RPC_URL) ??
    (typeof deployment.rpcUrl === "string" && deployment.rpcUrl.length > 0
      ? deployment.rpcUrl
      : defaults.rpcUrl);
  const networkPassphrase =
    typeof deployment.networkPassphrase === "string" && deployment.networkPassphrase.length > 0
      ? deployment.networkPassphrase
      : defaults.networkPassphrase;

  const watchOnly = parseBooleanOption(
    overrides.watchOnly ?? env.KEEPER_WATCH_ONLY ?? "false",
    "watch only",
  );
  const maxTopup = parseNonNegativeBigInt(
    overrides.maxTopup ?? env.KEEPER_MAX_TOPUP ?? "0",
    "max top-up",
  );
  const restartAuctions = parseBooleanOption(
    overrides.restartAuctions ?? env.KEEPER_RESTART_AUCTIONS ?? "false",
    "restart auctions",
  );
  const intervalMs = parseIntervalMs(
    overrides.intervalMs ?? env.KEEPER_INTERVAL_MS ?? String(DEFAULT_INTERVAL_MS),
  );

  const secret = nonEmpty(env.KEEPER_SECRET);
  const identity = nonEmpty(overrides.identity ?? env.KEEPER_IDENTITY);
  let key: KeySource;
  if (watchOnly) {
    if (maxTopup > 0n) {
      throw new Error(
        "watch-only mode cannot top up or read a keeper USDC balance; leave max top-up at 0",
      );
    }
    key = { kind: "none" };
  } else if (secret !== undefined) {
    key = { kind: "secret", secret };
  } else if (identity !== undefined) {
    key = {
      kind: "identity",
      identity,
      stellarBin: nonEmpty(env.STELLAR_BIN) ?? "stellar",
    };
  } else {
    throw new Error("set KEEPER_SECRET or KEEPER_IDENTITY (or pass --identity <name>)");
  }

  return {
    network,
    rpcUrl,
    networkPassphrase,
    deploymentPath,
    cover,
    pool,
    gated,
    listedLoans,
    redeemers,
    key,
    maxTopup,
    restartAuctions,
    watchOnly,
    intervalMs,
    onlyEscrows: parseOnlyEscrows(env.KEEPER_ONLY_ESCROWS),
  };
}

/** Below this a log could fill up with a few cycles; it also catches a limit given in megabytes. */
const MIN_LOG_MAX_BYTES = 1_000_000;

/** The log limit of `watch`, or null when the log may grow without limit. */
export function resolveLogLimit(env: NodeJS.ProcessEnv): LogLimit | null {
  const value = nonEmpty(env.KEEPER_LOG_MAX_BYTES);
  if (value === undefined) return null;
  if (!/^\d+$/.test(value) || Number(value) < MIN_LOG_MAX_BYTES) {
    throw new Error(
      `KEEPER_LOG_MAX_BYTES must be a whole number of at least ${MIN_LOG_MAX_BYTES}, got "${value}"`,
    );
  }
  const file = nonEmpty(env.KEEPER_LOG_FILE);
  if (file === undefined) {
    throw new Error(
      "KEEPER_LOG_MAX_BYTES needs a log file; start the keeper with scripts/testnet/keeper-run.sh or unset it",
    );
  }
  return { file, maxBytes: Number(value) };
}

function describeRpcUrl(rpcUrl: string): string {
  try {
    return new URL(rpcUrl).origin;
  } catch {
    return "invalid-url";
  }
}

export function describeConfig(config: ResolvedConfig): string {
  const keyDescription =
    config.key.kind === "secret"
      ? "env:KEEPER_SECRET"
      : config.key.kind === "identity"
        ? `identity:${config.key.identity}`
        : "none(watch-only)";
  return [
    `network=${config.network}`,
    `rpc=${describeRpcUrl(config.rpcUrl)}`,
    `deployment=${config.deploymentPath}`,
    `cover=${config.cover}`,
    `pool=${config.pool}`,
    `gated=${config.gated}`,
    `redeemers=${config.redeemers.length}`,
    `key=${keyDescription}`,
    `maxTopup=${config.maxTopup}`,
    `restartAuctions=${config.restartAuctions}`,
    `watchOnly=${config.watchOnly}`,
    `intervalMs=${config.intervalMs}`,
    `onlyEscrows=${config.onlyEscrows === null ? "all" : config.onlyEscrows.join(",")}`,
  ].join(" ");
}
