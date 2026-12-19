/**
 * Signer plumbing: local throwaway keypairs (browser only), an optional
 * imported secret, and Freighter for accounts the judge already holds. All
 * three expose the same full signer shape (envelope + auth entry).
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
  requestAccess,
  signAuthEntry as freighterSignAuthEntry,
  signTransaction as freighterSignTransaction,
} from "@stellar/freighter-api";
import type { StoredSigner } from "./types";

export interface FullSigner {
  address: string;
  signTransaction: SignTransaction;
  signAuthEntry: SignAuthEntry;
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

export function localSigner(secret: string, networkPassphrase: string): FullSigner {
  const keypair = Keypair.fromSecret(secret);
  return new KeypairSigner(keypair, networkPassphrase);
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

export function freighterSigner(
  address: string,
  networkPassphrase: string,
): FullSigner {
  return {
    address,
    signTransaction: async (xdr, options) => {
      const result = await freighterSignTransaction(xdr, {
        networkPassphrase: options?.networkPassphrase ?? networkPassphrase,
        address,
      });
      if (result.error || !result.signedTxXdr) {
        throw new Error(
          walletMessage(
            result.error,
            "Freighter did not return a signed transaction. Is the extension installed and unlocked?",
          ),
        );
      }
      return {
        signedTxXdr: result.signedTxXdr,
        signerAddress: result.signerAddress || address,
      };
    },
    signAuthEntry: async (entryXdr, options) => {
      const result = await freighterSignAuthEntry(entryXdr, {
        networkPassphrase: options?.networkPassphrase ?? networkPassphrase,
        address,
      });
      if (result.error || !result.signedAuthEntry) {
        throw new Error(
          walletMessage(
            result.error,
            "Freighter did not sign the authorization entry.",
          ),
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
  freighterAddress: string | null,
  networkPassphrase: string,
): FullSigner | null {
  if (!slot) return null;
  if (slot.mode === "freighter") {
    return freighterAddress
      ? freighterSigner(freighterAddress, networkPassphrase)
      : null;
  }
  try {
    return localSigner(slot.secret, networkPassphrase);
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
        "Freighter did not return an address. Install or unlock the extension and allow this network in Freighter.",
      ),
    );
  }
  return result.address;
}

export async function detectFreighterAddress(): Promise<string | null> {
  try {
    const result = await getAddress();
    if (result.error || !result.address) return null;
    return result.address;
  } catch {
    return null;
  }
}

/** Returns a warning when Freighter is on a different network, else null. */
export async function freighterNetworkNotice(
  expectedPassphrase: string,
): Promise<string | null> {
  try {
    const result = await getNetwork();
    if (result.error) return null;
    if (
      result.networkPassphrase &&
      result.networkPassphrase !== expectedPassphrase
    ) {
      return `Freighter is on ${result.network || "another network"}; switch it to the network this app is showing so signing prompts match.`;
    }
    return null;
  } catch {
    return null;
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
