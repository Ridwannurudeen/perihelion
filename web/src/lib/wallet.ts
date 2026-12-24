/**
 * Signer plumbing: local throwaway keypairs (browser only), an optional
 * imported secret, and Freighter for accounts the judge already holds. All
 * three expose the same full signer shape (envelope + auth entry).
 *
 * Extension-backed roles keep their own expected public address. Before every
 * signature the extension account and network are rechecked against that
 * binding, so switching accounts in Freighter can never silently sign for the
 * wrong role.
 */

import { Keypair } from "@stellar/stellar-sdk";
import {
  KeypairSigner,
  type SignAuthEntry,
  type SignTransaction,
} from "@stellar/stellar-sdk/contract";
import {
  getAddress,
  getNetwork,
  isConnected,
  requestAccess,
  signAuthEntry as freighterSignAuthEntry,
  signTransaction as freighterSignTransaction,
} from "@stellar/freighter-api";
import type { StoredSigner } from "./types";

export type SignerKind = "local" | "imported" | "freighter";

export interface FullSigner {
  address: string;
  networkPassphrase: string;
  kind: SignerKind;
  signTransaction: SignTransaction;
  signAuthEntry: SignAuthEntry;
  /**
   * Recheck the account and network before signing. Local keys are bound to
   * the passphrase they were created with; extension signers re-read the live
   * account and network from Freighter.
   */
  revalidate?: () => Promise<void>;
}

export interface FreighterStatus {
  address: string | null;
  networkPassphrase: string | null;
  network: string | null;
  error: string | null;
}

function walletMessage(error: unknown, fallback: string): string {
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const message =
      typeof record.message === "string" && record.message
        ? record.message
        : fallback;
    const ext = Array.isArray(record.ext)
      ? record.ext.filter((item): item is string => typeof item === "string")
      : [];
    return ext.length > 0 ? `${message} (${ext.join(", ")})` : message;
  }
  if (typeof error === "string" && error) return error;
  return fallback;
}

export function localSigner(
  secret: string,
  networkPassphrase: string,
  kind: "local" | "imported" = "local",
): FullSigner {
  const keypair = Keypair.fromSecret(secret);
  const signer = new KeypairSigner(keypair, networkPassphrase);
  return {
    address: keypair.publicKey(),
    networkPassphrase,
    kind,
    signTransaction: signer.signTransaction,
    signAuthEntry: signer.signAuthEntry,
  };
}

export function generateLocalKeypair(): { secret: string; address: string } {
  const keypair = Keypair.random();
  return { secret: keypair.secret(), address: keypair.publicKey() };
}

export function addressFromSecret(secret: string): string | null {
  try {
    return Keypair.fromSecret(secret.trim()).publicKey();
  } catch {
    return null;
  }
}

export async function readFreighterStatus(): Promise<FreighterStatus> {
  let address: string | null = null;
  let networkPassphrase: string | null = null;
  let network: string | null = null;
  let error: string | null = null;
  try {
    const addressResult = await getAddress();
    if (addressResult.error || !addressResult.address) {
      error = walletMessage(
        addressResult.error,
        "Varial (formerly Freighter) did not report its current account.",
      );
    } else {
      address = addressResult.address;
    }
  } catch (cause) {
    error = walletMessage(cause, "Varial (formerly Freighter) could not be reached.");
  }
  if (address) {
    try {
      const networkResult = await getNetwork();
      if (networkResult.error) {
        error = walletMessage(
          networkResult.error,
          "Varial (formerly Freighter) did not report its current network.",
        );
      } else {
        networkPassphrase = networkResult.networkPassphrase ?? null;
        network = networkResult.network ?? null;
      }
    } catch (cause) {
      error = walletMessage(cause, "Varial (formerly Freighter) network could not be read.");
    }
  }
  return { address, networkPassphrase, network, error };
}

/**
 * The persistent mismatch warning for an extension-backed role. The slot's
 * expected address is fixed at connect time; signing is blocked while the
 * extension reports another account, another network, or cannot be read.
 */
export function freighterSlotIssue(
  expectedAddress: string,
  expectedPassphrase: string,
  status: FreighterStatus,
): string | null {
  if (status.error) {
    return `Varial (formerly Freighter) account check failed: ${status.error}`;
  }
  if (!status.address) {
    return "Varial (formerly Freighter) did not report an account. Unlock the extension with the expected account or reconnect this role.";
  }
  if (status.address !== expectedAddress) {
    return `Varial (formerly Freighter) account mismatch: this role expects ${expectedAddress}, but Varial currently reports ${status.address}. Switch Varial back to the expected account or reconnect this role.`;
  }
  if (!status.networkPassphrase) {
    return "Varial (formerly Freighter) did not report its network, so signing is blocked until it can be checked.";
  }
  if (status.networkPassphrase !== expectedPassphrase) {
    return `Varial (formerly Freighter) network mismatch: this app is bound to "${expectedPassphrase}", but Varial reports "${status.networkPassphrase}"${status.network ? ` (${status.network})` : ""}. Switch Varial's network before signing.`;
  }
  return null;
}

/** Recheck the live extension account and network; throws on any mismatch. */
export async function verifyFreighterBinding(
  expectedAddress: string,
  expectedPassphrase: string,
): Promise<void> {
  const status = await readFreighterStatus();
  const issue = freighterSlotIssue(expectedAddress, expectedPassphrase, status);
  if (issue) throw new Error(issue);
}

export function freighterSigner(
  address: string,
  networkPassphrase: string,
): FullSigner {
  const revalidate = () => verifyFreighterBinding(address, networkPassphrase);
  return {
    address,
    networkPassphrase,
    kind: "freighter",
    revalidate,
    signTransaction: async (xdr, options) => {
      await revalidate();
      const result = await freighterSignTransaction(xdr, {
        networkPassphrase: options?.networkPassphrase ?? networkPassphrase,
        address,
      });
      if (result.error || !result.signedTxXdr) {
        throw new Error(
          walletMessage(
            result.error,
            "Varial (formerly Freighter) did not return a signed transaction. Is the extension installed and unlocked?",
          ),
        );
      }
      if (result.signerAddress && result.signerAddress !== address) {
        throw new Error(
          `Varial (formerly Freighter) signed with ${result.signerAddress}, but this role expects ${address}.`,
        );
      }
      return {
        signedTxXdr: result.signedTxXdr,
        signerAddress: result.signerAddress || address,
      };
    },
    signAuthEntry: async (entryXdr, options) => {
      await revalidate();
      const result = await freighterSignAuthEntry(entryXdr, {
        networkPassphrase: options?.networkPassphrase ?? networkPassphrase,
        address,
      });
      if (result.error || !result.signedAuthEntry) {
        throw new Error(
          walletMessage(
            result.error,
            "Varial (formerly Freighter) did not sign the authorization entry.",
          ),
        );
      }
      if (result.signerAddress && result.signerAddress !== address) {
        throw new Error(
          `Varial (formerly Freighter) signed the authorization entry with ${result.signerAddress}, but this role expects ${address}.`,
        );
      }
      return {
        signedAuthEntry: result.signedAuthEntry,
        signerAddress: result.signerAddress || address,
      };
    },
  };
}

export function signerForSlot(
  slot: StoredSigner | undefined,
  networkPassphrase: string,
): FullSigner | null {
  if (!slot) return null;
  if (slot.mode === "freighter") {
    return slot.address
      ? freighterSigner(slot.address, networkPassphrase)
      : null;
  }
  try {
    return localSigner(slot.secret, networkPassphrase, slot.mode);
  } catch {
    return null;
  }
}

export async function requestFreighterAddress(): Promise<string> {
  const result = await requestAccess();
  if (result.error || !result.address) {
    throw new Error(
      walletMessage(
        result.error,
        "Varial (formerly Freighter) did not return an address. Install or unlock the extension and allow this network in Varial.",
      ),
    );
  }
  return result.address;
}

export async function freighterInstalled(): Promise<boolean> {
  try {
    const result = await isConnected();
    return result.isConnected === true && !result.error;
  } catch {
    return false;
  }
}

export const FREIGHTER_INSTALL_URL = "https://www.freighter.app/";

export interface ConnectFreighterAddressResult {
  ok: boolean;
  address?: string;
  error?: string;
  issue?: string;
  network?: string | null;
  networkPassphrase?: string | null;
}

/**
 * Header connection path for a read-only wallet: request the Freighter account,
 * then recheck the reported account and network against the selected app
 * network before treating the wallet as connected.
 */
export async function connectFreighterAddress(
  expectedPassphrase: string,
): Promise<ConnectFreighterAddressResult> {
  try {
    const address = await requestFreighterAddress();
    const status = await readFreighterStatus();
    const issue = freighterSlotIssue(address, expectedPassphrase, status);
    if (issue) {
      return {
        ok: false,
        issue,
        network: status.network,
        networkPassphrase: status.networkPassphrase,
      };
    }
    return { ok: true, address };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface FriendbotResult {
  ok: boolean;
  message: string;
}

export async function fundWithFriendbot(
  address: string,
  friendbotUrl: string,
  networkLabel: string,
): Promise<FriendbotResult> {
  try {
    const separator = friendbotUrl.includes("?") ? "&" : "?";
    const response = await fetch(
      `${friendbotUrl}${separator}addr=${encodeURIComponent(address)}`,
    );
    if (response.ok) {
      return {
        ok: true,
        message: `Friendbot funded this account with ${networkLabel} XLM for fees.`,
      };
    }
    const body = await response.text();
    if (/already|exist/i.test(body)) {
      return {
        ok: true,
        message: `This account is already funded on ${networkLabel}.`,
      };
    }
    return {
      ok: false,
      message: `Friendbot refused the request (HTTP ${response.status}): ${body.slice(0, 180)}`,
    };
  } catch (error) {
    return {
      ok: false,
      message: `Friendbot could not be reached: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
