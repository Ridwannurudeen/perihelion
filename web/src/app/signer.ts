/**
 * Who signs in the app: a test account whose key this page made and keeps in
 * the browser, or the visitor's own Freighter wallet. Both answer with the
 * same plain failure kinds. A key is never logged and never leaves storage.
 *
 * The keys saved by the older practice pages are neither read nor deleted.
 */

import { Keypair, type Transaction } from "@stellar/stellar-sdk";
import {
  freighterInstalled,
  freighterSigner,
  readFreighterStatus,
  requestFreighterAddress,
  type FreighterStatus,
} from "../lib/wallet";
import { SANDBOX_STORAGE_PREFIX, type StorageLike } from "../sandbox/keys";
import { TX_TIME_LIMIT_SECONDS } from "../sandbox/tx";
import type { Address, FailureKind } from "./chain-types";

export const APP_STORAGE_PREFIX = "perihelion.app.v1.";
/** A person needs longer than a page to approve, and the desk accepts a due time signed this long ago. */
export const WALLET_TIME_LIMIT_SECONDS = 100;
/** Added to a due time signed in a wallet, so that a slow approval still leaves the term asked for. */
export const WALLET_LEAD_SECONDS = 45;

export type SignerKind = "test-account" | "freighter";

export interface AppSigner {
  address: Address;
  kind: SignerKind;
  timeLimitSeconds: number;
  leadSeconds: number;
  /** The signed envelope, base64. Throws a WalletError when the wallet does not sign. */
  sign(tx: Transaction): Promise<string>;
}

export type WalletFailure = Extract<
  FailureKind,
  "wallet-refused" | "wallet-locked" | "wallet-account" | "wallet-failed" | "wallet-missing" | "wrong-network"
>;

export class WalletError extends Error {
  readonly kind: WalletFailure;

  constructor(kind: WalletFailure, message: string) {
    super(message);
    this.name = "WalletError";
    this.kind = kind;
  }
}

/** The part of the wallet extension the app uses. Tests put a fake here. */
export interface WalletPort {
  installed(): Promise<boolean>;
  request(): Promise<Address>;
  status(): Promise<FreighterStatus>;
  sign(address: Address, networkPassphrase: string, xdr: string): Promise<string>;
}

export const freighterPort: WalletPort = {
  installed: freighterInstalled,
  request: requestFreighterAddress,
  status: readFreighterStatus,
  sign: async (address, networkPassphrase, xdr) =>
    (await freighterSigner(address, networkPassphrase).signTransaction(xdr)).signedTxXdr,
};

/**
 * The shared helpers save under the older pages' prefix, and "Start again" on
 * those pages deletes everything there. This view keeps the app's records
 * under its own prefix.
 */
export function appStorage(base: StorageLike): StorageLike {
  const own = (key: string) =>
    key.startsWith(SANDBOX_STORAGE_PREFIX)
      ? `${APP_STORAGE_PREFIX}${key.slice(SANDBOX_STORAGE_PREFIX.length)}`
      : key;
  return {
    getItem: (key) => base.getItem(own(key)),
    setItem: (key, value) => base.setItem(own(key), value),
    removeItem: (key) => base.removeItem(own(key)),
    key: (index) => base.key(index),
    get length() {
      return base.length;
    },
  };
}

export function testAccountSigner(secret: string): AppSigner {
  const keypair = Keypair.fromSecret(secret);
  return {
    address: keypair.publicKey(),
    kind: "test-account",
    timeLimitSeconds: TX_TIME_LIMIT_SECONDS,
    leadSeconds: 0,
    sign: async (tx) => {
      tx.sign(keypair);
      return tx.toXDR();
    },
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A visitor who said no, or a wallet that failed for a reason of its own. */
function notSigned(error: unknown): WalletError {
  const message = messageOf(error);
  return new WalletError(
    /declin|reject|denied|cancel/i.test(message) ? "wallet-refused" : "wallet-failed",
    message,
  );
}

function requireNetwork(status: FreighterStatus, networkPassphrase: string): void {
  if (status.networkPassphrase === networkPassphrase) return;
  throw new WalletError(
    status.networkPassphrase === null ? "wallet-locked" : "wrong-network",
    status.networkPassphrase === null
      ? "The wallet did not say which network it is on. Unlock it and try again."
      : `The wallet is on ${status.network ?? "another network"}. Switch it to the test network and try again.`,
  );
}

export function walletSigner(
  address: Address,
  networkPassphrase: string,
  port: WalletPort,
): AppSigner {
  return {
    address,
    kind: "freighter",
    timeLimitSeconds: WALLET_TIME_LIMIT_SECONDS,
    leadSeconds: WALLET_LEAD_SECONDS,
    sign: async (tx) => {
      if (!(await port.installed())) {
        throw new WalletError("wallet-missing", "No wallet answered in this browser.");
      }
      const status = await port.status();
      if (status.address === null) {
        throw new WalletError("wallet-locked", "The wallet is locked. Unlock it and try again.");
      }
      if (status.address !== address) {
        throw new WalletError(
          "wallet-account",
          `Switch it back to ${address.slice(0, 4)}...${address.slice(-4)}, or connect again.`,
        );
      }
      requireNetwork(status, networkPassphrase);
      try {
        return await port.sign(address, networkPassphrase, tx.toXDR());
      } catch (error) {
        throw notSigned(error);
      }
    },
  };
}

/** Ask the wallet for its account and check that it is on this network. */
export async function connectWallet(
  port: WalletPort,
  networkPassphrase: string,
): Promise<Address> {
  if (!(await port.installed())) {
    throw new WalletError("wallet-missing", "No wallet answered in this browser.");
  }
  let address: Address;
  try {
    address = await port.request();
  } catch (error) {
    const message = messageOf(error);
    throw /lock/i.test(message) ? new WalletError("wallet-locked", message) : notSigned(error);
  }
  requireNetwork(await port.status(), networkPassphrase);
  return address;
}

type SavedAccount = { kind: SignerKind; address: Address };

/** The saved test key, and which account the visitor used last. */
export class AccountStore {
  private readonly secretKey: string;
  private readonly activeKey: string;
  private readonly storage: StorageLike;

  constructor(storage: StorageLike, network: string) {
    this.storage = storage;
    this.secretKey = `${APP_STORAGE_PREFIX}${network}.account`;
    this.activeKey = `${APP_STORAGE_PREFIX}${network}.active`;
  }

  testSecret(): string | null {
    const saved = this.storage.getItem(this.secretKey);
    if (saved === null) return null;
    try {
      return Keypair.fromSecret(saved).secret();
    } catch {
      return null;
    }
  }

  /** The saved test key, or a new one, saved before anything is funded with it. */
  ensureTestSecret(): string {
    const saved = this.testSecret();
    if (saved !== null) return saved;
    const secret = Keypair.random().secret();
    this.storage.setItem(this.secretKey, secret);
    return secret;
  }

  setActive(account: SavedAccount): void {
    this.storage.setItem(this.activeKey, JSON.stringify(account));
  }

  active(): SavedAccount | null {
    const raw = this.storage.getItem(this.activeKey);
    if (raw === null) return null;
    try {
      const value = JSON.parse(raw) as Partial<SavedAccount> | null;
      return (value?.kind === "test-account" || value?.kind === "freighter") &&
        typeof value.address === "string"
        ? { kind: value.kind, address: value.address }
        : null;
    } catch {
      return null;
    }
  }

  /** Leave the current account. Its test key goes with it; a wallet keeps its own. */
  forget(): void {
    if (this.active()?.kind === "test-account") this.storage.removeItem(this.secretKey);
    this.storage.removeItem(this.activeKey);
  }
}
