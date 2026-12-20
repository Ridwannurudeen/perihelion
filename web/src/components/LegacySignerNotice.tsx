import { useState } from "react";
import { ROLE_META, ROLES } from "../lib/roles";
import {
  deleteLegacyRoleSlots,
  loadLegacyRoleSlots,
  recoverLegacyRoleSlots,
} from "../lib/storage";
import { Notice } from "./ui";

/**
 * Signers stored before deployment scoping are never attached to a network
 * automatically. The user confirms the destination scope before recovery, or
 * deletes the old record explicitly.
 */
export function LegacySignerNotice({
  scope,
  networkLabel,
  onRecovered,
}: {
  scope: string;
  networkLabel: string;
  onRecovered: () => void;
}) {
  const [legacy, setLegacy] = useState(() => loadLegacyRoleSlots());
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!legacy) return null;
  const roles = ROLES.filter((role) => role in legacy);

  const recover = () => {
    if (!confirmed || !legacy) return;
    const result = recoverLegacyRoleSlots(scope, legacy);
    if (!result.ok) {
      setError(result.error);
      setLegacy(loadLegacyRoleSlots());
      return;
    }
    setLegacy(null);
    onRecovered();
  };

  const remove = () => {
    if (
      typeof window !== "undefined" &&
      !window.confirm(
        "Delete the old unscoped signers permanently? Scoped signers are not touched.",
      )
    ) {
      return;
    }
    deleteLegacyRoleSlots();
    setLegacy(null);
  };

  return (
    <Notice tone="warn" title="Old unscoped signers found" className="legacy-signers">
      <p>
        An earlier version saved {roles.length} role{" "}
        {roles.length === 1 ? "signer" : "signers"} without a deployment scope (
        {roles.map((role) => ROLE_META[role].label).join(", ")}). They are not
        assigned to any network automatically.
      </p>
      <label className="legacy-signer-confirm">
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(event) => setConfirmed(event.target.checked)}
        />{" "}
        Save them to the {networkLabel} scope <code>{scope}</code>.
      </label>
      <div className="button-row">
        <button
          type="button"
          className="btn btn-small"
          disabled={!confirmed}
          onClick={recover}
        >
          Recover legacy signers
        </button>
        <button type="button" className="btn btn-small btn-ghost" onClick={remove}>
          Delete legacy signers
        </button>
      </div>
      {error ? <p className="field-error">{error}</p> : null}
    </Notice>
  );
}
