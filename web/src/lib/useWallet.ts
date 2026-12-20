import { useCallback, useEffect, useMemo, useState } from "react";
import { Keypair } from "@stellar/stellar-sdk";
import { ROLES, type Role } from "./roles";
import {
  loadActiveRole,
  loadRoleSlots,
  saveActiveRole,
  saveRoleSlots,
} from "./storage";
import type { RoleSlots } from "./types";
import {
  detectFreighterAddress,
  freighterNetworkNotice,
  freighterSigner,
  generateLocalKeypair,
  requestFreighterAddress,
  signerForSlot,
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
  activeRole: Role;
  setActiveRole: (role: Role) => void;
  signersByRole: Record<Role, FullSigner | null>;
  activeSigner: FullSigner | null;
  freighterAddress: string | null;
  generateLocalKey: (role: Role) => void;
  importSecret: (role: Role, secret: string) => ImportSecretResult;
  connectFreighter: (role: Role) => Promise<ConnectFreighterResult>;
  clearSigner: (role: Role) => void;
  resolveSigner: (address: string) => FullSigner | null;
}

/**
 * One signer slot per role. Local/imported secrets live only in localStorage
 * under the network/deployment scope; Freighter slots follow the connected
 * extension address. Switching roles therefore switches the acting account
 * without five browser profiles.
 */
export function useWallet(networkPassphrase: string, scope: string): WalletApi {
  const [slots, setSlots] = useState<RoleSlots>(() => loadRoleSlots(scope));
  const [activeRole, setActiveRoleState] = useState<Role>(() =>
    loadActiveRole(scope),
  );
  const [freighterAddress, setFreighterAddress] = useState<string | null>(null);

  useEffect(() => {
    saveRoleSlots(scope, slots);
  }, [scope, slots]);

  useEffect(() => {
    saveActiveRole(scope, activeRole);
  }, [scope, activeRole]);

  useEffect(() => {
    let cancelled = false;
    void detectFreighterAddress().then((address) => {
      if (!cancelled && address) {
        setFreighterAddress((current) => current ?? address);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const signersByRole = useMemo(() => {
    const next: Partial<Record<Role, FullSigner | null>> = {};
    for (const role of ROLES) {
      next[role] = signerForSlot(slots[role], freighterAddress, networkPassphrase);
    }
    return next as Record<Role, FullSigner | null>;
  }, [slots, freighterAddress, networkPassphrase]);

  const generateLocalKey = useCallback((role: Role) => {
    const { secret } = generateLocalKeypair();
    setSlots((current) => ({ ...current, [role]: { mode: "local", secret } }));
  }, []);

  const importSecret = useCallback(
    (role: Role, secret: string): ImportSecretResult => {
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
    [],
  );

  const connectFreighter = useCallback(
    async (role: Role): Promise<ConnectFreighterResult> => {
      try {
        const address = await requestFreighterAddress();
        setFreighterAddress(address);
        setSlots((current) => ({ ...current, [role]: { mode: "freighter" } }));
        const notice = await freighterNetworkNotice(networkPassphrase);
        return { ok: true, notice };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    [networkPassphrase],
  );

  const clearSigner = useCallback((role: Role) => {
    setSlots((current) => {
      if (!(role in current)) return current;
      const next = { ...current };
      delete next[role];
      return next;
    });
  }, []);

  const resolveSigner = useCallback(
    (address: string): FullSigner | null => {
      for (const role of ROLES) {
        const signer = signersByRole[role];
        if (signer && signer.address === address) return signer;
      }
      if (freighterAddress === address) {
        return freighterSigner(freighterAddress, networkPassphrase);
      }
      return null;
    },
    [signersByRole, freighterAddress, networkPassphrase],
  );

  return {
    slots,
    activeRole,
    setActiveRole: setActiveRoleState,
    signersByRole,
    activeSigner: signersByRole[activeRole],
    freighterAddress,
    generateLocalKey,
    importSecret,
    connectFreighter,
    clearSigner,
    resolveSigner,
  };
}
