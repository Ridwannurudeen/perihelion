import { useState } from "react";
import { ROLE_META, ROLES, type Role } from "../lib/roles";
import {
  deleteLegacyRoleSlots,
  deletePreviousTestnetRoleSlots,
  loadLegacyRoleSlots,
  loadPreviousTestnetRoleSlots,
  readRoleSlots,
  recoverLegacyRoleSlots,
  recoverPreviousTestnetRoleSlots,
  roleSlotConflicts,
  type SignerDeletionResult,
  type SignerRecoveryResult,
  type SignerResolution,
} from "../lib/storage";
import type { RoleSlots } from "../lib/types";
import { Notice } from "./ui";

function SignerRecoveryNotice({
  title,
  description,
  sourceId,
  scope,
  networkLabel,
  slots,
  canRecover,
  recover,
  remove,
  onRemoved,
  onRecovered,
}: {
  title: string;
  description: string;
  sourceId: string;
  scope: string;
  networkLabel: string;
  slots: RoleSlots;
  canRecover: boolean;
  recover: (resolutions?: SignerResolution) => SignerRecoveryResult;
  remove: () => SignerDeletionResult;
  onRemoved: () => void;
  onRecovered: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [resolutions, setResolutions] = useState<SignerResolution>({});
  const [error, setError] = useState<string | null>(null);
  const roles = ROLES.filter((role) => role in slots);
  const destination = readRoleSlots(scope);
  const conflicts = destination.ok
    ? roleSlotConflicts(destination.slots, slots)
    : [];
  const unresolved = conflicts.filter((role) => !resolutions[role]);

  const submit = () => {
    if (!confirmed || !canRecover) return;
    const result = recover(resolutions);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setError(null);
    onRecovered();
  };

  const removeRecord = () => {
    if (
      typeof window !== "undefined" &&
      !window.confirm(
        "Delete the old signer record permanently? Scoped signers are not touched.",
      )
    ) {
      return;
    }
    const result = remove();
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setError(null);
    onRemoved();
  };

  return (
    <Notice tone="warn" title={title} className="legacy-signers">
      <p>
        {description} ({roles.map((role) => ROLE_META[role].label).join(", ")}).
        They are not assigned to any network automatically.
      </p>
      {!destination.ok ? (
        <p className="field-error">
          This destination scope could not be read ({destination.error}). Nothing
          will be overwritten; try again once browser storage is available.
        </p>
      ) : null}
      {conflicts.length > 0 ? (
        <fieldset className="legacy-signer-conflicts">
          <legend>
            These roles already have a signer in {networkLabel}. Choose which to
            keep for each role:
          </legend>
          {conflicts.map((role) => (
            <div key={role} className="legacy-signer-conflict">
              <strong>{ROLE_META[role].label}</strong>
              <label>
                <input
                  type="radio"
                  name={`resolve-${sourceId}-${scope}-${role}`}
                  checked={resolutions[role] === "destination"}
                  onChange={() =>
                    setResolutions((current) => ({
                      ...current,
                      [role]: "destination",
                    }))
                  }
                />{" "}
                Keep the current {networkLabel} signer
              </label>
              <label>
                <input
                  type="radio"
                  name={`resolve-${sourceId}-${scope}-${role}`}
                  checked={resolutions[role] === "legacy"}
                  onChange={() =>
                    setResolutions((current) => ({
                      ...current,
                      [role]: "legacy",
                    }))
                  }
                />{" "}
                Replace it with the old signer
              </label>
            </div>
          ))}
        </fieldset>
      ) : null}
      {canRecover ? (
        <label className="legacy-signer-confirm">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
          />{" "}
          Save them to the {networkLabel} scope <code>{scope}</code>.
        </label>
      ) : (
        <p className="field-hint">
          Open the testnet market deployment to recover these signers into its
          market scope, or delete the old record.
        </p>
      )}
      <div className="button-row">
        {canRecover ? (
          <button
            type="button"
            className="btn btn-small"
            disabled={
              !confirmed ||
              !destination.ok ||
              unresolved.length > 0
            }
            onClick={submit}
          >
            Recover signers
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-small btn-ghost"
          onClick={removeRecord}
        >
          Delete old signers
        </button>
      </div>
      {error ? <p className="field-error">{error}</p> : null}
    </Notice>
  );
}

/**
 * Signers stored before deployment scoping (and testnet signers stored under
 * the old literal `testnet` scope) are never attached to a network
 * automatically. The user confirms the destination scope, resolves every
 * occupied-role collision explicitly, or deletes the old record explicitly.
 */
export function LegacySignerNotice({
  scope,
  networkLabel,
  canRecoverPreviousTestnet,
  onRecovered,
}: {
  scope: string;
  networkLabel: string;
  canRecoverPreviousTestnet: boolean;
  onRecovered: () => void;
}) {
  const [legacy, setLegacy] = useState(() => loadLegacyRoleSlots());
  const [previousTestnet, setPreviousTestnet] = useState(() =>
    loadPreviousTestnetRoleSlots(),
  );
  const rolesLabel = (slots: RoleSlots) =>
    ROLES.filter((role: Role) => role in slots).length;

  return (
    <>
      {legacy ? (
        <SignerRecoveryNotice
          title="Old unscoped signers found"
          description={`An earlier version saved ${rolesLabel(legacy)} role signer${rolesLabel(legacy) === 1 ? "" : "s"} without a deployment scope`}
          sourceId="legacy"
          scope={scope}
          networkLabel={networkLabel}
          slots={legacy}
          canRecover
          recover={(resolutions) =>
            recoverLegacyRoleSlots(scope, legacy, resolutions)
          }
          remove={() => deleteLegacyRoleSlots()}
          onRemoved={() => setLegacy(null)}
          onRecovered={onRecovered}
        />
      ) : null}
      {previousTestnet ? (
        <SignerRecoveryNotice
          title="Old testnet-scoped signers found"
          description={`A previous version saved ${rolesLabel(previousTestnet)} testnet role signer${rolesLabel(previousTestnet) === 1 ? "s" : "s"} under the literal testnet scope`}
          sourceId="previous-testnet"
          scope={scope}
          networkLabel={networkLabel}
          slots={previousTestnet}
          canRecover={canRecoverPreviousTestnet}
          recover={(resolutions) =>
            recoverPreviousTestnetRoleSlots(scope, previousTestnet, resolutions)
          }
          remove={() => deletePreviousTestnetRoleSlots()}
          onRemoved={() => setPreviousTestnet(null)}
          onRecovered={onRecovered}
        />
      ) : null}
    </>
  );
}
