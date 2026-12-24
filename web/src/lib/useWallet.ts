import { useCallback, useEffect, useMemo, useState } from "react";
import { Keypair } from "@stellar/stellar-sdk";
import { ROLES, type Role } from "./roles";
import {
  loadActiveRole,
  readRoleSlots,
  saveActiveRole,
  saveRoleSlots,
  signersStorageKey,
  type RoleSlotsRead,
} from "./storage";
import type { RoleSlots, StoredSigner } from "./types";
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
  address?: string;
  error?: string;
  notice?: string | null;
}

export interface SignerChangeResult {
  ok: boolean;
  error?: string;
}

export type ImportSecretResult = SignerChangeResult;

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
  generateLocalKey: (role: Role) => SignerChangeResult;
  importSecret: (role: Role, secret: string) => ImportSecretResult;
  connectFreighter: (role: Role) => Promise<ConnectFreighterResult>;
  clearSigner: (role: Role) => SignerChangeResult;
  resolveSigner: (address: string) => FullSigner | null;
}

const EMPTY_FREIGHTER_STATUS: FreighterStatus = {
  address: null,
  networkPassphrase: null,
  network: null,
  error: null,
};

function sameStoredSigner(
  a: StoredSigner | undefined,
  b: StoredSigner | undefined,
): boolean {
  if (!a || !b) return a === b;
  if (a.mode !== b.mode) return false;
  if (a.mode === "freighter" && b.mode === "freighter") {
    return a.address === b.address;
  }
  if (a.mode !== "freighter" && b.mode !== "freighter") {
    return a.secret === b.secret;
  }
  return false;
}

/**
 * One signer slot per role. Local/imported secrets live only in localStorage
 * under the network/deployment scope. Each change re-reads the stored slots,
 * changes only its own role and writes the merged record back, so two open
 * tabs cannot erase each other's keys. Each Freighter slot stores the public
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
    saveActiveRole(scope, activeRole);
  }, [scope, activeRole, hydration]);

  useEffect(() => {
    if (!hydration.ok) return;
    const key = signersStorageKey(scope);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== key) return;
      const fresh = readRoleSlots(scope);
      if (fresh.ok) setSlots(fresh.slots);
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
    };
  }, [hydration, scope]);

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

  const writeRole = useCallback(
    (role: Role, next: StoredSigner | null): SignerChangeResult => {
      if (!hydration.ok) {
        return {
          ok: false,
          error: `Stored signer slots could not be read (${hydration.error}); nothing was changed.`,
        };
      }
      const fresh = readRoleSlots(scope);
      if (!fresh.ok) {
        return {
          ok: false,
          error: `Stored signer slots could not be read (${fresh.error}); nothing was changed.`,
        };
      }
      const updated: RoleSlots = { ...fresh.slots };
      if (next === null) delete updated[role];
      else updated[role] = next;
      if (!saveRoleSlots(scope, updated)) {
        return {
          ok: false,
          error: "Browser storage refused to save this signer key. The key was not changed.",
        };
      }
      setSlots(updated);
      return { ok: true };
    },
    [hydration, scope],
  );

  const generateLocalKey = useCallback(
    (role: Role): SignerChangeResult => {
      const { secret } = generateLocalKeypair();
      return writeRole(role, { mode: "local", secret });
    },
    [writeRole],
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
      return writeRole(role, { mode: "imported", secret: trimmed });
    },
    [hydration, writeRole],
  );

  const connectFreighter = useCallback(
    async (role: Role): Promise<ConnectFreighterResult> => {
      if (!hydration.ok) {
        return {
          ok: false,
          error: `Stored signer slots could not be read (${hydration.error}); nothing was changed.`,
        };
      }
      const beforeRead = readRoleSlots(scope);
      if (!beforeRead.ok) {
        return {
          ok: false,
          error: `Stored signer slots could not be read (${beforeRead.error}); nothing was changed.`,
        };
      }
      const before = beforeRead.slots[role];
      try {
        const address = await requestFreighterAddress();
        const currentRead = readRoleSlots(scope);
        if (!currentRead.ok) {
          return {
            ok: false,
            error: `Stored signer slots could not be read (${currentRead.error}); nothing was changed.`,
          };
        }
        const current = currentRead.slots[role];
        if (!sameStoredSigner(before, current)) {
          setSlots(currentRead.slots);
          return {
            ok: false,
            error:
              "This role's key changed while Varial was open. Connect again to replace it.",
          };
        }
        const nextSlots: RoleSlots = {
          ...currentRead.slots,
          [role]: { mode: "freighter", address },
        };
        if (!saveRoleSlots(scope, nextSlots)) {
          return {
            ok: false,
            error:
              "Browser storage refused to save this signer key. The key was not changed.",
          };
        }
        setSlots(nextSlots);
        const status = await readFreighterStatus();
        setFreighterStatus(status);
        const notice = freighterSlotIssue(address, networkPassphrase, status);
        return { ok: true, address, notice };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    [hydration, networkPassphrase, scope],
  );

  const clearSigner = useCallback(
    (role: Role): SignerChangeResult => writeRole(role, null),
    [writeRole],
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
