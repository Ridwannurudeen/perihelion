import { Buffer } from "buffer";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { StorageLike } from "./keys";
import {
  LOCAL_PASSPHRASE,
  TESTNET_FRIENDBOT_URL,
  TESTNET_HORIZON_URL,
  TESTNET_PASSPHRASE,
  TESTNET_RPC_URL,
  type MarketConfig,
} from "./market";

export function memoryStorage(): StorageLike & { dump(): Record<string, string> } {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
    key: (index) => Array.from(data.keys())[index] ?? null,
    get length() {
      return data.size;
    },
    dump: () => Object.fromEntries(data.entries()),
  };
}

export function contractId(seed: number): string {
  const bytes = Buffer.alloc(32, 0);
  bytes[31] = seed;
  return StrKey.encodeContract(bytes);
}

export function hex64(seed: number): string {
  return seed.toString(16).padStart(64, "0");
}

export function marketFixture(overrides: Partial<MarketConfig> = {}): MarketConfig {
  const base: MarketConfig = {
    network: "testnet",
    ...(overrides.network === "local"
      ? {
          networkPassphrase: LOCAL_PASSPHRASE,
          rpcUrl: "http://localhost:8031/soroban/rpc",
          horizonUrl: "http://localhost:8031",
          friendbotUrl: "http://localhost:8031/friendbot",
        }
      : {
          networkPassphrase: TESTNET_PASSPHRASE,
          rpcUrl: TESTNET_RPC_URL,
          horizonUrl: TESTNET_HORIZON_URL,
          friendbotUrl: TESTNET_FRIENDBOT_URL,
        }),
    deployer: Keypair.random().publicKey(),
    issuers: {
      share: Keypair.random().publicKey(),
      cash: Keypair.random().publicKey(),
      backstop: Keypair.random().publicKey(),
    },
    contracts: {
      desk: contractId(1),
      cover: contractId(2),
      note: contractId(3),
      governor: contractId(4),
      controller: contractId(5),
      oracle: contractId(6),
      directOracle: contractId(7),
      pool: contractId(8),
      directPool: contractId(9),
      share: contractId(10),
      cash: contractId(11),
      blnd: contractId(12),
      backstopDollar: contractId(13),
      backstop: contractId(14),
      comet: contractId(15),
      emitter: contractId(16),
      factory: contractId(17),
      coveredEscrowWasmHash: hex64(1),
      seatWasmHash: hex64(2),
      loanEscrowWasmHash: hex64(3),
      controllerWasmHash: hex64(4),
      poolWasmHash: hex64(5),
      deskSeed: "100000000000000000000",
    },
    firstLoanIndex: 0,
    exampleTransactions: {},
    updatedAt: "2026-12-22T00:00:00Z",
  };
  return {
    ...base,
    ...overrides,
    issuers: { ...base.issuers, ...(overrides.issuers ?? {}) },
    contracts: { ...base.contracts, ...(overrides.contracts ?? {}) },
    exampleTransactions: {
      ...base.exampleTransactions,
      ...(overrides.exampleTransactions ?? {}),
    },
  };
}
