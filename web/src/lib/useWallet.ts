import { useCallback, useEffect, useMemo, useState } from "react";
import { Keypair } from "@stellar/stellar-sdk";
import { ROLES, type Role } from "./roles";
import {
  loadActiveRole,
  readRoleSlots,
  saveActiveRole,
  saveRoleSlots,
  type RoleSlotsRead,
} from "./storage";
import type { RoleSlots } from "./types";
import {
  freighterSlotIssue,
  generateLocalKeypair,
  readFreighterStatus,
  requestFreighterAddress,
  signerForSlot,
  type FreighterStatus,
  type FullSigner,
} from "./wallet";

export interface ConnectFreighterResult {
  ok: boolean;
  error?: string;
  notice?: string | null;
}

export interface ImportSecretResult {
  ok: boolean;
  error?: string;
}

export interface WalletApi {
  slots: RoleSlots;
  /** Why stored signer slots could not be read; slot changes are refused while set. */
  slotsError: string | null;
  activeRole: Role;
  setActiveRole: (role: Role) => void;
  signersByRole: Record<Role, FullSigner | null>;
  activeSigner: FullSigner | null;
  freighterStatus: FreighterStatus;
  activeSignerIssue: string | null;
  issueForRole: (role: Role) => string | null;
  generateLocalKey: (role: Role) => void;
  importSecret: (role: Role, secret: string) => ImportSecretResult;
  connectFreighter: (role: Role) => Promise<ConnectFreighterResult>;
  clearSigner: (role: Role) => void;
  resolveSigner: (address: string) => FullSigner | null;
}

const EMPTY_FREIGHTER_STATUS: FreighterStatus = {
  address: null,
  networkPassphrase: null,
  network: null,
  error: null,
};

/**
 * One signer slot per role. Local/imported secrets live only in localStorage
 * under the network/deployment scope. Each Freighter slot stores the public
 * address that role is expected to sign with: switching the extension account
 * leaves the other slots' expected addresses intact and raises a blocking
 * mismatch until the account is switched back or the role is reconnected.
 */
export function useWallet(networkPassphrase: string, scope: string): WalletApi {
  const [hydration] = useState<RoleSlotsRead>(() => readRoleSlots(scope));
  const [slots, setSlots] = useState<RoleSlots>(() =>
    hydration.ok ? hydration.slots : {},
  );
  const [activeRole, setActiveRoleState] = useState<Role>(() =>
    loadActiveRole(scope),
  );
  const [freighterStatus, setFreighterStatus] = useState<FreighterStatus>(
    EMPTY_FREIGHTER_STATUS,
  );
  const slotsError = hydration.ok ? null : hydration.error;

  useEffect(() => {
    if (!hydration.ok) return;
    saveRoleSlots(scope, slots);
  }, [scope, slots, hydration]);

  useEffect(() => {
    if (!hydration.ok) return;
    saveActiveRole(scope, activeRole);
  }, [scope, activeRole, hydration]);

  useEffect(() => {
    let cancelled = false;
    void readFreighterStatus().then((status) => {
      if (!cancelled) setFreighterStatus(status);
    });
    const onFocus = () => {
      void readFreighterStatus().then((status) => {
        if (!cancelled) setFreighterStatus(status);
      });
    };
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  const signersByRole = useMemo(() => {
    const next: Partial<Record<Role, FullSigner | null>> = {};
    for (const role of ROLES) {
      next[role] = signerForSlot(slots[role], networkPassphrase);
    }
    return next as Record<Role, FullSigner | null>;
  }, [slots, networkPassphrase]);

  const issueForRole = useCallback(
    (role: Role): string | null => {
      const slot = slots[role];
      if (!slot || slot.mode !== "freighter") return null;
      return freighterSlotIssue(slot.address, networkPassphrase, freighterStatus);
    },
    [slots, networkPassphrase, freighterStatus],
  );

  const generateLocalKey = useCallback(
    (role: Role) => {
      if (!hydration.ok) return;
      const { secret } = generateLocalKeypair();
      setSlots((current) => ({ ...current, [role]: { mode: "local", secret } }));
    },
    [hydration],
  );

  const importSecret = useCallback(
    (role: Role, secret: string): ImportSecretResult => {
      if (!hydration.ok) {
        return {
          ok: false,
          error: `Stored signer slots could not be read (${hydration.error}); nothing was changed.`,
        };
      }
      const trimmed = secret.trim();
      if (!trimmed) return { ok: false, error: "Paste a Stellar secret key." };
      try {
        Keypair.fromSecret(trimmed);
      } catch {
        return {
          ok: false,
          error: "That is not a valid Stellar secret key (it starts with S...).",
        };
      }
      setSlots((current) => ({ ...current, [role]: { mode: "imported", secret: trimmed } }));
      return { ok: true };
    },
    [hydration],
  );

  const connectFreighter = useCallback(
    async (role: Role): Promise<ConnectFreighterResult> => {
      if (!hydration.ok) {
        return {
          ok: false,
          error: `Stored signer slots could not be read (${hydration.error}); nothing was changed.`,
        };
      }
      try {
        const address = await requestFreighterAddress();
        setSlots((current) => ({
          ...current,
          [role]: { mode: "freighter", address },
        }));
        const status = await readFreighterStatus();
        setFreighterStatus(status);
        const notice = freighterSlotIssue(address, networkPassphrase, status);
        return { ok: true, notice };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    [hydration, networkPassphrase],
  );

  const clearSigner = useCallback(
    (role: Role) => {
      if (!hydration.ok) return;
      setSlots((current) => {
        if (!(role in current)) return current;
        const next = { ...current };
        delete next[role];
        return next;
      });
    },
    [hydration],
  );

  const resolveSigner = useCallback(
    (address: string): FullSigner | null => {
      for (const role of ROLES) {
        const signer = signersByRole[role];
        if (signer && signer.address === address) return signer;
      }
      return null;
    },
    [signersByRole],
  );

  const activeSigner = signersByRole[activeRole];
  return {
    slots,
    slotsError,
    activeRole,
    setActiveRole: setActiveRoleState,
    signersByRole,
    activeSigner,
    freighterStatus,
    activeSignerIssue: issueForRole(activeRole),
    issueForRole,
    generateLocalKey,
    importSecret,
    connectFreighter,
    clearSigner,
    resolveSigner,
  };
}
