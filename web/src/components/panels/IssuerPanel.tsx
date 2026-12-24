import { useEffect, useState, type FormEvent } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import {
  mintGatedAction,
  setGatedAuthorizedAction,
} from "../../lib/actions";
import { readGatedAuthorization } from "../../lib/chain";
import {
  formatAmount,
  formatUnits,
  parseUnits,
  shortAddress,
} from "../../lib/format";
import { ROLES, ROLE_META, canAuthorizeGated } from "../../lib/roles";
import { buildGateContext, type ConsoleContext } from "../types";
import { CodeChip, Field, Notice, Spinner } from "../ui";
import { SettleCard } from "./SettleCard";
import { SyncOrphansCard } from "./SyncOrphansCard";

function AuthPill({ status }: { status: boolean | null }) {
  const label =
    status === true ? "Authorized" : status === false ? "Not authorized" : "Unknown";
  const tone = status === true ? "yes" : status === false ? "no" : "unknown";
  return <span className={`auth-pill auth-${tone}`}>{label}</span>;
}

export function IssuerPanel({ ctx }: { ctx: ConsoleContext }) {
  const role = ctx.wallet.activeRole;
  const decision = canAuthorizeGated(buildGateContext(role, ctx));
  const admin = ctx.market.gatedAdmin;
  const actor = ctx.wallet.activeSigner?.address ?? null;
  const actionCtx = ctx.actionCtx;

  const [customAddress, setCustomAddress] = useState("");
  const [customStatus, setCustomStatus] = useState<{
    address: string;
    authorized: boolean | null;
  }>({ address: "", authorized: null });
  const [customChecking, setCustomChecking] = useState(false);
  const [mintTarget, setMintTarget] = useState(
    ctx.wallet.signersByRole.borrower?.address ?? "",
  );
  const [mintAmountInput, setMintAmountInput] = useState("1000");

  const trimmedCustom = customAddress.trim();
  const customIsAccount = StrKey.isValidEd25519PublicKey(trimmedCustom);
  const customIsContract = StrKey.isValidContract(trimmedCustom);
  const customValid = customIsAccount || customIsContract;

  useEffect(() => {
    setCustomStatus({ address: trimmedCustom, authorized: null });
    if (!customValid) {
      setCustomChecking(false);
      return;
    }
    let cancelled = false;
    setCustomChecking(true);
    void readGatedAuthorization(ctx.deployment, trimmedCustom).then((status) => {
      if (!cancelled) {
        setCustomStatus({ address: trimmedCustom, authorized: status });
        setCustomChecking(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [trimmedCustom, customValid, ctx.deployment]);

  const borrowerSigner = ctx.wallet.signersByRole.borrower?.address ?? "";
  useEffect(() => {
    setMintTarget((current) => current || borrowerSigner);
  }, [borrowerSigner]);

  const mintTargetValid = StrKey.isValidEd25519PublicKey(mintTarget.trim());
  const mintAmount = parseUnits(mintAmountInput);
  const mintDisabled =
    !decision.allowed ||
    !actionCtx ||
    !mintTargetValid ||
    !mintAmount.ok ||
    mintAmount.value <= 0n ||
    ctx.pendingKey !== null;

  const quickAddresses = ROLES.map((candidate) => ({
    role: candidate,
    address: ctx.wallet.signersByRole[candidate]?.address ?? null,
  })).filter(
    (item): item is { role: (typeof ROLES)[number]; address: string } =>
      item.address !== null && item.address !== actor,
  );

  const authorize = async (
    target: string,
    allow: boolean,
    description: string,
    onDone?: () => void,
  ) => {
    if (!actionCtx) return;
    const out = await ctx.performAction(
      {
        key: `gated:${target}:${allow ? "allow" : "revoke"}`,
        actionKey: `gated:${target}:${allow ? "allow" : "revoke"}`,
        role,
        action: allow ? "Authorize on GATED" : "Revoke on GATED",
        sources: ["sac"],
        hint: (decoded) =>
          decoded.kind === "host"
            ? "GATED rejected the admin call: set_authorized needs the GATED issuer admin's signature."
            : undefined,
        successSummary: allow
          ? `The GATED issuer authorized ${description} on GATED.`
          : `The GATED issuer revoked ${description} on GATED.`,
      },
      () => setGatedAuthorizedAction(actionCtx, target, allow),
    );
    if (out) onDone?.();
  };

  const handleCustomSubmit = async (event: FormEvent, allow: boolean) => {
    event.preventDefault();
    if (!customValid) return;
    const target = trimmedCustom;
    const label = customIsAccount
      ? `account ${shortAddress(target, 6, 5)}`
      : `contract ${shortAddress(target, 6, 5)}`;
    await authorize(target, allow, label, () =>
      setCustomStatus((shown) =>
        shown.address === target ? { ...shown, authorized: allow } : shown,
      ),
    );
  };

  const handleMint = async (event: FormEvent) => {
    event.preventDefault();
    if (!actionCtx || !mintTargetValid || !mintAmount.ok) return;
    const target = mintTarget.trim();
    const amount = mintAmount.value;
    await ctx.performAction(
      {
        key: "gated-mint",
        actionKey: `gated-mint:${target}:${amount}`,
        role,
        action: "Mint GATED",
        sources: ["sac"],
        hint: (decoded) =>
          decoded.kind === "host"
            ? "GATED rejected the mint: mint needs the issuer admin's signature."
            : undefined,
        successSummary: `The GATED issuer minted ${formatAmount(amount, "GATED")} to ${shortAddress(target, 6, 5)}. The recipient needs a GATED trustline already.`,
      },
      () => mintGatedAction(actionCtx, target, amount),
    );
  };

  const coverStatus = ctx.market.coverAuthorized;
  const escrowStatus = ctx.selectedLoan?.gatedAuthorized ?? null;

  return (
    <div className="panel-stack">
      <div className="action-card" title="set_authorized">
        <div className="action-head">
          <div>
            <div className="eyebrow">Issuer · GATED admin</div>
            <h3>Authorize accounts on GATED</h3>
          </div>
        </div>
        <p className="action-copy">
          GATED requires issuer authorization. The issuer authorizes the cover
          (so it can hold the shared redemption pool), each loan escrow, and any
          outsider before the cover registers them as a redeemer. Revoking an
          account is how the revocation cases are exercised.
        </p>
        <div className="admin-row">
          <div>
            <div className="eyebrow">On-chain GATED admin</div>
            {admin ? (
              <CodeChip value={admin} display={shortAddress(admin, 8, 6)} />
            ) : (
              <span className="muted">Not read yet</span>
            )}
          </div>
          <div>
            <div className="eyebrow">Issuer signer</div>
            {actor ? (
              <CodeChip value={actor} display={shortAddress(actor, 8, 6)} />
            ) : (
              <span className="muted">None</span>
            )}
          </div>
        </div>
        {!actor ? (
          <Notice tone="warn">
            Set a signer for the Issuer role first. Only the GATED admin account
            can call these functions.
          </Notice>
        ) : decision.allowed ? (
          <Notice tone="ok">This signer is the GATED admin.</Notice>
        ) : (
          <Notice tone="warn" title="This signer cannot authorize GATED">
            {decision.reason}
          </Notice>
        )}
        <p className="action-copy">
          Each account creates its own GATED trustline; issuer authorization
          enables transfers on that existing trustline and never creates one.
        </p>
      </div>

      <div className="action-card">
        <div className="action-head">
          <div>
            <div className="eyebrow">Shared pool backing</div>
            <h3>Cover on GATED</h3>
          </div>
          <AuthPill status={coverStatus} />
        </div>
        <div className="target-row">
          <CodeChip
            value={ctx.deployment.contracts.cover}
            prefix="Cover"
            display={shortAddress(ctx.deployment.contracts.cover, 8, 6)}
          />
        </div>
        <p className="action-copy">
          The cover must be authorized before any loan can open, and again so it
          can hold pooled GATED in the shared redemption pool.
        </p>
        <div className="button-row">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() =>
              void authorize(
                ctx.deployment.contracts.cover,
                true,
                "the cover contract",
              )
            }
            disabled={!decision.allowed || !actionCtx || ctx.pendingKey !== null}
          >
            {ctx.pendingKey === `gated:${ctx.deployment.contracts.cover}:allow` ? (
              <Spinner label="Authorizing…" />
            ) : (
              "Authorize cover"
            )}
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() =>
              void authorize(
                ctx.deployment.contracts.cover,
                false,
                "the cover contract",
              )
            }
            disabled={!decision.allowed || !actionCtx || ctx.pendingKey !== null}
          >
            Revoke cover
          </button>
        </div>
      </div>

      <div className="action-card">
        <div className="action-head">
          <div>
            <div className="eyebrow">Per-loan approval</div>
            <h3>Selected loan escrow on GATED</h3>
          </div>
          <AuthPill status={escrowStatus} />
        </div>
        {ctx.selectedEscrow ? (
          <>
            <div className="target-row">
              <CodeChip
                value={ctx.selectedEscrow}
                prefix="Escrow"
                display={shortAddress(ctx.selectedEscrow, 8, 6)}
              />
            </div>
            <p className="action-copy">
              One issuer action per loan. Until the escrow is authorized, the
              borrower&apos;s{" "}
              <span title="Contract call: escrow.open">opening call</span> cannot
              move GATED into it.
            </p>
            <div className="button-row">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  void authorize(
                    ctx.selectedEscrow ?? "",
                    true,
                    `loan escrow ${shortAddress(ctx.selectedEscrow ?? "", 6, 5)}`,
                  )
                }
                disabled={
                  !ctx.selectedEscrow ||
                  !decision.allowed ||
                  !actionCtx ||
                  ctx.pendingKey !== null
                }
              >
                {ctx.pendingKey ===
                `gated:${ctx.selectedEscrow ?? ""}:allow` ? (
                  <Spinner label="Authorizing…" />
                ) : (
                  "Authorize escrow"
                )}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() =>
                  void authorize(
                    ctx.selectedEscrow ?? "",
                    false,
                    `loan escrow ${shortAddress(ctx.selectedEscrow ?? "", 6, 5)}`,
                  )
                }
                disabled={
                  !ctx.selectedEscrow ||
                  !decision.allowed ||
                  !actionCtx ||
                  ctx.pendingKey !== null
                }
              >
                Revoke escrow
              </button>
            </div>
          </>
        ) : (
          <p className="action-copy">Select a loan to authorize its escrow.</p>
        )}
      </div>

      <form
        className="action-card"
        onSubmit={(event) => void handleCustomSubmit(event, true)}
        title="set_authorized"
      >
        <div className="action-head">
          <div>
            <div className="eyebrow">Redeemers & accounts</div>
            <h3>Another address</h3>
          </div>
          {customValid ? (
            customChecking ? (
              <Spinner label="Checking…" />
            ) : (
              <AuthPill status={customStatus.authorized} />
            )
          ) : null}
        </div>
        <p className="action-copy">
          Authorize a liquidator's account on GATED before they register as a
          redeemer with the cover. Accounts need a GATED trustline; a contract
          target such as an escrow does not.
        </p>
        {quickAddresses.length > 0 ? (
          <div className="quick-row">
            <span className="eyebrow">Role signers</span>
            {quickAddresses.map((item) => (
              <button
                key={item.role}
                type="button"
                className="chip-btn"
                onClick={() => setCustomAddress(item.address)}
                title={item.address}
              >
                {ROLE_META[item.role].label} · {shortAddress(item.address, 4, 4)}
              </button>
            ))}
          </div>
        ) : null}
        <Field
          label="Address on GATED"
          htmlFor="gated-custom"
          hint="A G… account or C… contract."
          error={
            trimmedCustom !== "" && !customValid
              ? "Enter a valid Stellar account or contract address."
              : null
          }
        >
          <input
            id="gated-custom"
            className="input mono"
            placeholder="G… or C…"
            value={customAddress}
            onChange={(event) => setCustomAddress(event.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </Field>
        <div className="button-row">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={
              !customValid ||
              !decision.allowed ||
              !actionCtx ||
              ctx.pendingKey !== null
            }
          >
            {ctx.pendingKey === `gated:${trimmedCustom}:allow` ? (
              <Spinner label="Authorizing…" />
            ) : (
              "Authorize address"
            )}
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={(event) => void handleCustomSubmit(event, false)}
            disabled={
              !customValid ||
              !decision.allowed ||
              !actionCtx ||
              ctx.pendingKey !== null
            }
          >
            Revoke address
          </button>
        </div>
      </form>

      <form className="action-card" onSubmit={handleMint} title="mint">
        <div className="action-head">
          <div>
            <div className="eyebrow">Demo funding</div>
            <h3>Issue GATED</h3>
          </div>
        </div>
        <p className="action-copy">
          A convenience for playing the demo with local throwaway keys: the
          GATED issuer mints GATED to an already-authorized account. USDC comes
          from the seeded holders; this app never mints USDC.
        </p>
        {ctx.wallet.activeSigner && ctx.signerSnapshot ? (
          <div className="inline-figures">
            <span>
              Issuer GATED{" "}
              <strong>
                {ctx.signerSnapshot.gated === null
                  ? "not available"
                  : formatUnits(ctx.signerSnapshot.gated)}
              </strong>
            </span>
          </div>
        ) : null}
        <Field
          label="Recipient account"
          htmlFor="mint-target"
          hint="The recipient needs a GATED trustline already; issuer authorization does not create trustlines."
          error={
            mintTarget.trim() !== "" && !mintTargetValid
              ? "Enter a valid Stellar account address (G…)."
              : null
          }
        >
          <input
            id="mint-target"
            className="input mono"
            placeholder="G…"
            value={mintTarget}
            onChange={(event) => setMintTarget(event.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </Field>
        <Field
          label="Amount"
          htmlFor="mint-amount"
          error={!mintAmount.ok ? mintAmount.error : null}
        >
          <div className="input-unit">
            <input
              id="mint-amount"
              className="input mono"
              inputMode="decimal"
              value={mintAmountInput}
              onChange={(event) => setMintAmountInput(event.target.value)}
            />
            <span>GATED</span>
          </div>
        </Field>
        <button type="submit" className="btn btn-secondary btn-block" disabled={mintDisabled}>
          {ctx.pendingKey === "gated-mint" ? (
            <Spinner label="Minting…" />
          ) : (
            "Mint GATED"
          )}
        </button>
      </form>

      <SettleCard ctx={ctx} />
      <SyncOrphansCard ctx={ctx} />
    </div>
  );
}
