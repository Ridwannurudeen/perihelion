/**
 * The part of the deploy script's market file that the app needs. A missing or
 * malformed file means the market is not deployed; no address is made up here.
 */

import { StrKey } from "@stellar/stellar-sdk";
import {
  LOCAL_PASSPHRASE,
  TESTNET_FRIENDBOT_URL,
  TESTNET_HORIZON_URL,
  TESTNET_PASSPHRASE,
  TESTNET_RPC_URL,
  type SandboxNetwork,
} from "../sandbox/market";
import type { Address } from "./chain-types";

export interface AppAsset {
  code: string;
  issuer: Address;
}

const CONTRACTS = ["desk", "cover", "pool", "share", "cash"] as const;

export interface AppMarket {
  network: SandboxNetwork;
  networkPassphrase: string;
  rpcUrl: string;
  horizonUrl: string;
  friendbotUrl: string;
  assets: { share: AppAsset; cash: AppAsset };
  contracts: Record<(typeof CONTRACTS)[number], Address>;
  /** The ledger that holds the desk's deployment. Nothing of this market is older. */
  deployedLedger: number;
  firstLoanIndex: number;
  /** Its loans run working-escrow, which keeps the locked cash in the pool as a deposit. */
  working: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAsset(value: unknown): AppAsset | null {
  return isRecord(value) &&
    typeof value.code === "string" &&
    /^[A-Za-z0-9]{1,12}$/.test(value.code) &&
    typeof value.issuer === "string" &&
    StrKey.isValidEd25519PublicKey(value.issuer)
    ? { code: value.code, issuer: value.issuer }
    : null;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

export function parseAppMarket(value: unknown): AppMarket | null {
  if (!isRecord(value) || !isRecord(value.contracts) || !isRecord(value.assets)) return null;
  const { network, networkPassphrase, rpcUrl, horizonUrl, friendbotUrl } = value;
  if (
    typeof rpcUrl !== "string" ||
    typeof horizonUrl !== "string" ||
    typeof friendbotUrl !== "string"
  ) {
    return null;
  }
  const rightNetwork =
    network === "testnet"
      ? networkPassphrase === TESTNET_PASSPHRASE &&
        rpcUrl === TESTNET_RPC_URL &&
        horizonUrl === TESTNET_HORIZON_URL &&
        friendbotUrl === TESTNET_FRIENDBOT_URL
      : network === "local" && networkPassphrase === LOCAL_PASSPHRASE;
  if (!rightNetwork) return null;
  const share = parseAsset(value.assets.share);
  const cash = parseAsset(value.assets.cash);
  if (!share || !cash || !isCount(value.deployedLedger) || !isCount(value.firstLoanIndex)) {
    return null;
  }
  const contracts: Partial<AppMarket["contracts"]> = {};
  for (const name of CONTRACTS) {
    const id = value.contracts[name];
    if (typeof id !== "string" || !StrKey.isValidContract(id)) return null;
    contracts[name] = id;
  }
  return {
    network: network as SandboxNetwork,
    networkPassphrase: networkPassphrase as string,
    rpcUrl,
    horizonUrl,
    friendbotUrl,
    assets: { share, cash },
    contracts: contracts as AppMarket["contracts"],
    deployedLedger: value.deployedLedger,
    firstLoanIndex: value.firstLoanIndex,
    working: typeof value.contracts.workingEscrowWasmHash === "string",
  };
}
