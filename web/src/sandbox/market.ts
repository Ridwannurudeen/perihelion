/**
 * Market configuration for the sandbox page. The deploy script writes
 * market.<network>.json next to this file. Nothing here invents an address:
 * a missing or malformed file produces a clean not-deployed state.
 */

import { StrKey } from "@stellar/stellar-sdk";
import { isLoopbackHost } from "../lib/loopback";

export type SandboxNetwork = "local" | "testnet";

export interface SandboxIssuers {
  share: string;
  cash: string;
  backstop: string;
}

export interface SandboxContracts {
  desk: string;
  cover: string;
  note: string;
  governor: string;
  controller: string;
  oracle: string;
  directOracle: string;
  pool: string;
  directPool: string;
  share: string;
  cash: string;
  blnd: string;
  backstopDollar: string;
  backstop: string;
  comet: string;
  emitter: string;
  factory: string;
  coveredEscrowWasmHash: string;
  seatWasmHash: string;
  loanEscrowWasmHash: string;
  controllerWasmHash: string;
  poolWasmHash: string;
  deskSeed?: string;
}

export interface ExampleTransactions {
  start?: string;
  freeze?: string;
  unfreeze?: string;
  take_back?: string;
  try_direct?: string;
  settle?: string;
  collect?: string;
}

export type ExampleAction = keyof ExampleTransactions;

export const EXAMPLE_ACTIONS: readonly ExampleAction[] = [
  "start",
  "freeze",
  "try_direct",
  "settle",
  "unfreeze",
  "collect",
  // The setup run takes the shares back in a second, separate pair of loans.
  "take_back",
];

export interface MarketConfig {
  network: SandboxNetwork;
  networkPassphrase: string;
  rpcUrl: string;
  horizonUrl: string;
  friendbotUrl: string;
  deployer: string;
  issuers: SandboxIssuers;
  contracts: SandboxContracts;
  firstLoanIndex: number;
  locked?: boolean;
  exampleTransactions: ExampleTransactions;
  updatedAt: string;
}

export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
export const LOCAL_PASSPHRASE = "Standalone Network ; February 2017";
export const TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";
export const TESTNET_HORIZON_URL = "https://horizon-testnet.stellar.org";
export const TESTNET_FRIENDBOT_URL = "https://friendbot.stellar.org";
export const TESTNET_EXPLORER = "https://stellar.expert/explorer/testnet";

const NETWORKS: readonly SandboxNetwork[] = ["local", "testnet"];
const HEX_64 = /^[0-9a-fA-F]{64}$/;
const CONTRACT_KEYS: readonly (keyof SandboxContracts)[] = [
  "desk",
  "cover",
  "note",
  "governor",
  "controller",
  "oracle",
  "directOracle",
  "pool",
  "directPool",
  "share",
  "cash",
  "blnd",
  "backstopDollar",
  "backstop",
  "comet",
  "emitter",
  "factory",
];
const HASH_KEYS: readonly (keyof SandboxContracts)[] = [
  "coveredEscrowWasmHash",
  "seatWasmHash",
  "loanEscrowWasmHash",
  "controllerWasmHash",
  "poolWasmHash",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isContract(value: unknown): value is string {
  return typeof value === "string" && StrKey.isValidContract(value);
}

function isAccount(value: unknown): value is string {
  return typeof value === "string" && StrKey.isValidEd25519PublicKey(value);
}

function isHex64(value: unknown): value is string {
  return typeof value === "string" && HEX_64.test(value);
}

/** Parse and validate a market file. Returns null when anything is missing. */
export function parseMarketConfig(value: unknown): MarketConfig | null {
  if (!isRecord(value)) return null;
  const network = value.network;
  if (network !== "local" && network !== "testnet") return null;
  if (
    !nonEmptyString(value.networkPassphrase) ||
    !nonEmptyString(value.rpcUrl) ||
    !nonEmptyString(value.horizonUrl) ||
    !nonEmptyString(value.friendbotUrl) ||
    !nonEmptyString(value.updatedAt) ||
    !isAccount(value.deployer)
  ) {
    return null;
  }
  // A file must belong to the network it names, and the site's content policy
  // only allows these testnet services.
  if (
    network === "testnet"
      ? value.networkPassphrase !== TESTNET_PASSPHRASE ||
        value.rpcUrl !== TESTNET_RPC_URL ||
        value.horizonUrl !== TESTNET_HORIZON_URL ||
        value.friendbotUrl !== TESTNET_FRIENDBOT_URL
      : value.networkPassphrase !== LOCAL_PASSPHRASE
  ) {
    return null;
  }
  if (
    typeof value.firstLoanIndex !== "number" ||
    !Number.isInteger(value.firstLoanIndex) ||
    value.firstLoanIndex < 0
  ) {
    return null;
  }
  if (!isRecord(value.issuers) || !isRecord(value.contracts)) return null;
  const issuers = value.issuers;
  if (
    !isAccount(issuers.share) ||
    !isAccount(issuers.cash) ||
    !isAccount(issuers.backstop)
  ) {
    return null;
  }
  const contracts = value.contracts;
  const parsedContracts: Partial<SandboxContracts> = {};
  for (const key of CONTRACT_KEYS) {
    if (!isContract(contracts[key])) return null;
    parsedContracts[key] = contracts[key] as string;
  }
  for (const key of HASH_KEYS) {
    if (!isHex64(contracts[key])) return null;
    parsedContracts[key] = contracts[key] as string;
  }
  if (
    contracts.deskSeed !== undefined &&
    (typeof contracts.deskSeed !== "string" || !/^\d+$/.test(contracts.deskSeed))
  ) {
    return null;
  }
  if (contracts.deskSeed !== undefined) {
    parsedContracts.deskSeed = contracts.deskSeed;
  }
  const examplesRaw = value.exampleTransactions;
  if (!isRecord(examplesRaw)) return null;
  const exampleTransactions: ExampleTransactions = {};
  for (const action of EXAMPLE_ACTIONS) {
    const hash = examplesRaw[action];
    if (hash === undefined) continue;
    if (!isHex64(hash)) return null;
    exampleTransactions[action] = hash.toLowerCase();
  }
  return {
    network,
    networkPassphrase: value.networkPassphrase,
    rpcUrl: value.rpcUrl,
    horizonUrl: value.horizonUrl,
    friendbotUrl: value.friendbotUrl,
    deployer: value.deployer,
    issuers: {
      share: issuers.share,
      cash: issuers.cash,
      backstop: issuers.backstop,
    },
    contracts: parsedContracts as SandboxContracts,
    firstLoanIndex: value.firstLoanIndex,
    ...(value.locked === true ? { locked: true } : {}),
    exampleTransactions,
    updatedAt: value.updatedAt,
  };
}

/** Pick the market for a network out of the files embedded in this build. */
export function loadMarketConfigFrom(
  modules: Record<string, unknown>,
  network: SandboxNetwork,
): MarketConfig | null {
  const suffix = `market.${network}.json`;
  for (const [path, imported] of Object.entries(modules)) {
    if (!path.endsWith(suffix)) continue;
    const value =
      isRecord(imported) && "default" in imported ? imported.default : imported;
    const market = parseMarketConfig(value);
    return market?.network === network ? market : null;
  }
  return null;
}

/** vite.config.ts embeds only the market files this build may show. */
export function marketConfigFor(network: SandboxNetwork): MarketConfig | null {
  return loadMarketConfigFrom(__SANDBOX_MARKETS__, network);
}

export interface LocationLike {
  search: string;
  hostname: string;
  pathname: string;
  origin: string;
}

/**
 * The local market opens only on a local host: by default when this build has
 * one, or with ?network=local. Everything else is testnet.
 */
export function selectNetwork(
  location: Pick<LocationLike, "search" | "hostname">,
  hasLocalMarket: boolean,
): SandboxNetwork {
  if (!isLoopbackHost(location.hostname)) return "testnet";
  const query = new URLSearchParams(location.search).get("network");
  if (query === "local" || query === "testnet") return query;
  return hasLocalMarket ? "local" : "testnet";
}

/** The escrow address held by a close link, or null when absent or invalid. */
export function parseCloseEscrow(search: string): string | null {
  const value = new URLSearchParams(search).get("close");
  return value && StrKey.isValidContract(value) ? value : null;
}

export function hasCloseParam(search: string): boolean {
  return new URLSearchParams(search).has("close");
}

/**
 * A link that holds only the escrow address (plus, on a local network, the
 * network selector so the other browser reads the same market). No key or
 * secret ever goes into this URL.
 */
export function buildCloseLink(
  location: Pick<LocationLike, "origin" | "pathname">,
  network: SandboxNetwork,
  escrow: string,
): string {
  if (!StrKey.isValidContract(escrow)) {
    throw new Error("A close link needs a contract address.");
  }
  const url = new URL(location.pathname || "/try", location.origin);
  url.searchParams.set("close", escrow);
  if (network === "local") url.searchParams.set("network", "local");
  return url.toString();
}

/** Explorer link for a transaction, or null on a local network. */
export function explorerTxUrl(network: SandboxNetwork, hash: string): string | null {
  const clean = hash.trim().toLowerCase();
  if (!HEX_64.test(clean)) return null;
  return network === "testnet" ? `${TESTNET_EXPLORER}/tx/${clean}` : null;
}

export function explorerContractUrl(
  network: SandboxNetwork,
  id: string,
): string | null {
  return network === "testnet" && StrKey.isValidContract(id)
    ? `${TESTNET_EXPLORER}/contract/${id}`
    : null;
}

export function explorerAccountUrl(
  network: SandboxNetwork,
  id: string,
): string | null {
  return network === "testnet" && StrKey.isValidEd25519PublicKey(id)
    ? `${TESTNET_EXPLORER}/account/${id}`
    : null;
}

export function isSandboxNetwork(value: unknown): value is SandboxNetwork {
  return typeof value === "string" && NETWORKS.includes(value as SandboxNetwork);
}
