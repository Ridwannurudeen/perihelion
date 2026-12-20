import { useEffect, useState, type FormEvent } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import {
  fillAuctionAction,
  requestRedeemAction,
  registerRedeemerAction,
  repayBlendDebtAction,
  withdrawSeizedNoteAction,
} from "../../lib/actions";
import {
  formatAmount,
  formatInteger,
  formatRate,
  formatUnits,
  parseInteger,
  parseUnits,
  payoutFor,
  shortAddress,
} from "../../lib/format";
import { fillAccountTotals, recordFill, type FillRecord } from "../../lib/fills";
import { pooledSupply } from "../../lib/redeem";
import { registrationHint } from "../../lib/errors";
import {
  DEMO_PRESET,
  canFillAuction,
  canRequestRedeem,
  canRegisterRedeemer,
} from "../../lib/roles";
import type { Positions } from "../../contracts/pool";
import { buildGateContext, type ConsoleContext } from "../types";
import { ActionGate, Field, Notice, Spinner } from "../ui";
import { PendingRedeemCard } from "./PendingRedeemCard";
import { SettleCard } from "./SettleCard";
import { SyncOrphansCard } from "./SyncOrphansCard";

export function LiquidatorPanel({ ctx }: { ctx: ConsoleContext }) {
  const role = ctx.wallet.activeRole;
  const gate = buildGateContext(role, ctx);
  const fillDecision = canFillAuction(gate);
  const registerDecision = canRegisterRedeemer(gate);
  const redeemDecision = canRequestRedeem(gate);
  const loan = ctx.selectedLoan;
  const escrow = ctx.selectedEscrow;
  const snapshot = ctx.signerSnapshot;
  const actionCtx = ctx.actionCtx;
  const signerAddress = ctx.wallet.activeSigner?.address ?? "";

  const rates = {
    usdcIndex: ctx.market.usdcReserve.config.index,
    usdcDRate: ctx.market.usdcReserve.data.d_rate,
    noteIndex: ctx.market.noteReserve.config.index,
    noteBRate: ctx.market.noteReserve.data.b_rate,
  };

  const [percentInput, setPercentInput] = useState<string>(DEMO_PRESET.fillPercent);
  const [registerHolder, setRegisterHolder] = useState(signerAddress);
  const [redeemHolder, setRedeemHolder] = useState(signerAddress);
  const [redeemAmountInput, setRedeemAmountInput] = useState("");
  const [minPayoutInput, setMinPayoutInput] = useState("");
  const [fillHistory, setFillHistory] = useState<FillRecord[]>([]);

  useEffect(() => {
    setRegisterHolder(signerAddress);
    setRedeemHolder(signerAddress);
  }, [signerAddress]);

  useEffect(() => {
    // Keep the fill history across rate refreshes; only a different loan or
    // signer starts a new Blend account history.
    setFillHistory([]);
  }, [escrow, signerAddress]);

  const percent = parseInteger(percentInput, { min: 1, max: 100 });
  const fillKey = escrow ? `fill:${escrow}` : "fill";
  const fillPending = ctx.pendingKey === fillKey;
  const fillDisabled =
    !fillDecision.allowed ||
    !actionCtx ||
    !escrow ||
    !percent.ok ||
    ctx.pendingKey !== null;

  const handleFill = async (event: FormEvent) => {
    event.preventDefault();
    if (!actionCtx || !escrow || !percent.ok) return;
    const value = percent.value;
    const out = await ctx.performAction(
      {
        key: fillKey,
        role,
        action: "Fill liquidation auction",
        sources: ["pool", "sac"],
        hint: (decoded) =>
          decoded.errorName === "InvalidHf"
            ? "Blend rejects a fill that leaves the outsider below health factor 1. A fresh auction's lot scales up over the first 200 ledgers while the bid stays at 100%; wait for the bid discount (about 235 ledgers after the auction starts) so the seized NOTE covers the debt."
            : undefined,
        successSummary: (positions) => {
          const summary = fillAccountTotals(positions, rates);
          const debtPart =
            summary.debt === 0n
              ? "the account holds no USDC Blend debt"
              : `the account holds ${formatAmount(summary.debt, "USDC")} USDC Blend debt`;
          const notePart =
            summary.note > 0n
              ? `${formatAmount(summary.note, "NOTE")} NOTE collateral`
              : "no NOTE collateral";
          return `Filled ${value}% of the liquidation auction on escrow ${shortAddress(escrow, 6, 5)}. Blend returned the signer's account totals after the fill: ${debtPart} and ${notePart}.`;
        },
        successDetail: (positions) => {
          const summary = fillAccountTotals(positions, rates);
          if (summary.note <= 0n) {
            return "The account totals hold no NOTE collateral, so there is nothing to withdraw. These totals include any position held before this fill.";
          }
          if (summary.debt === 0n) {
            return "The account totals hold no USDC Blend debt, so no Blend repayment is needed. These totals include any position held before this fill and are not a per-fill delta. Next: get authorized on GATED as Issuer (if not already), register as a redeemer, withdraw NOTE and request redemption.";
          }
          return `The account totals after the fill are ${formatAmount(summary.debt, "USDC")} USDC debt (${formatInteger(summary.debtTokens)} dTokens) and ${formatAmount(summary.note, "NOTE")} NOTE collateral (${formatInteger(summary.noteTokens)} bTokens). They include any position held before this fill, not just this fill's delta. Next: repay the Blend USDC debt, get authorized on GATED, register as a redeemer, withdraw NOTE and request redemption.`;
        },
      },
      () => fillAuctionAction(actionCtx, escrow, value),
    );
    if (out) {
      const totals = fillAccountTotals(out.result as Positions, rates);
      setFillHistory((previous) =>
        recordFill(previous, {
          id: out.hash,
          txHash: out.hash,
          percent: value,
          time: Date.now(),
          rates: { ...rates },
          totals,
        }),
      );
    }
  };

  const blendDebt = snapshot?.blendDebt ?? 0n;
  const noteRaw = snapshot?.noteCollateralRaw ?? 0n;
  const noteCollateral = snapshot?.noteCollateral ?? 0n;
  const noteInWallet = snapshot?.note ?? 0n;

  const handleRepayBlend = async () => {
    if (!actionCtx || blendDebt <= 0n) return;
    // Interest accrues between the last read and the submit ledger; Blend caps
    // repayment at the live debt and refunds the excess, so send a small buffer.
    const amount = blendDebt + blendDebt / 1000n + 1n;
    await ctx.performAction(
      {
        key: "repay-blend",
        role,
        action: "Repay Blend USDC debt",
        sources: ["sac", "pool"],
        successSummary: `Outsider authorised up to ${formatAmount(amount, "USDC")} for repayment; Blend took only the debt, clearing the USDC debt attached to the seized position.`,
        successDetail: () =>
          "If the position still holds NOTE collateral, withdraw it next.",
      },
      () => repayBlendDebtAction(actionCtx, amount),
    );
  };

  const handleWithdrawNote = async () => {
    if (!actionCtx || noteRaw <= 0n) return;
    const collateral = noteCollateral;
    await ctx.performAction(
      {
        key: "withdraw-note",
        role,
        action: "Withdraw seized NOTE",
        sources: ["note", "sac", "pool"],
        hint: (decoded) =>
          decoded.errorName === "NotAllowed"
            ? "NOTE refused the transfer: this account is not a registered holder. Authorize it on GATED as Issuer, then register it as a redeemer here."
            : undefined,
        successSummary: `Outsider withdrew ${formatAmount(collateral, "NOTE")} from Blend into their wallet.`,
      },
      () => withdrawSeizedNoteAction(actionCtx, noteRaw),
    );
  };

  const registerValid = StrKey.isValidEd25519PublicKey(registerHolder.trim());
  const handleRegister = async (event: FormEvent) => {
    event.preventDefault();
    if (!actionCtx || !registerValid) return;
    const holder = registerHolder.trim();
    await ctx.performAction(
      {
        key: "register-redeemer",
        role,
        action: "Register redeemer",
        sources: ["cover", "sac"],
        sourceOverrides: { 6: "sac", 9: "sac", 10: "sac", 11: "sac", 13: "sac" },
        hint: registrationHint,
        successSummary: `The cover registered ${shortAddress(holder, 6, 5)} as a NOTE holder. The address can now receive NOTE out of Blend.`,
      },
      () => registerRedeemerAction(actionCtx, holder),
    );
  };

  const redeemHolderValid = StrKey.isValidEd25519PublicKey(redeemHolder.trim());
  const redeemAmount = parseUnits(redeemAmountInput);
  const redeemAmountPositive = redeemAmount.ok && redeemAmount.value > 0n;
  const payout = redeemAmountPositive
    ? payoutFor(
        redeemAmount.value,
        ctx.market.pooledGated,
        ctx.market.pooledNotes,
      )
    : null;
  // Requests are capped at the pool's unrequested NOTE.
  const supply = pooledSupply(ctx.market.pooledNotes, ctx.market.pendingNotes);
  const requestable = supply.requestable;
  const exceedsPool = redeemAmountPositive && redeemAmount.value > requestable;
  const poolEmpty = requestable <= 0n;
  const rate = formatRate(ctx.market.pooledGated, ctx.market.pooledNotes, 4);
  // An empty minimum means no minimum (0); a typed value must parse.
  const minPayout =
    minPayoutInput.trim() === ""
      ? ({ ok: true, value: 0n } as const)
      : parseUnits(minPayoutInput);
  const holderHasRequest =
    snapshot !== null &&
    snapshot.address === redeemHolder.trim() &&
    snapshot.redeemRequest !== null;

  const redeemKey = "request-redeem";
  const redeemPending = ctx.pendingKey === redeemKey;
  const redeemDisabled =
    !redeemDecision.allowed ||
    !actionCtx ||
    !redeemHolderValid ||
    !redeemAmount.ok ||
    !redeemAmountPositive ||
    !minPayout.ok ||
    ctx.pendingKey !== null ||
    poolEmpty ||
    exceedsPool;

  const handleRedeem = async (event: FormEvent) => {
    event.preventDefault();
    if (!actionCtx || !redeemHolderValid || !redeemAmount.ok || !minPayout.ok) {
      return;
    }
    const holder = redeemHolder.trim();
    const amount = redeemAmount.value;
    const minimum = minPayout.value;
    await ctx.performAction(
      {
        key: redeemKey,
        role,
        action: "Request redemption",
        sources: ["note", "cover", "sac"],
        sourceOverrides: { 2: "note", 3: "cover", 6: "cover" },
        successSummary: `Burned ${formatAmount(amount, "NOTE")} from ${shortAddress(holder, 6, 5)} and queued a redemption with a ${formatAmount(minimum, "GATED")} minimum payout. Anyone can complete it after 17,280 ledgers; the payout is set at the pool rate then.`,
      },
      () => requestRedeemAction(actionCtx, holder, amount, minimum),
    );
  };

  const auctionLabel =
    loan?.auctionState === "present"
      ? "live"
      : loan?.auctionState === "unknown"
        ? "unknown"
        : "none";

  return (
    <div className="panel-stack">
      <form className="action-card" onSubmit={handleFill}>
        <div className="action-head">
          <div>
            <div className="eyebrow">Outsider · liquidation</div>
            <h3>Fill the auction</h3>
          </div>
          <span className="action-tag">pool.submit · fill</span>
        </div>
        <p className="action-copy">
          Filling a live liquidation auction of this loan moves the seized NOTE
          position and part of its USDC debt into the filler's Blend account.
          The NOTE cannot leave Blend to an unregistered holder.
        </p>
        {loan ? (
          <div className="inline-figures">
            <span>
              Loan status <strong>{loan.status}</strong>
            </span>
            <span>
              Auction <strong>{auctionLabel}</strong>
            </span>
          </div>
        ) : null}
        <Field
          label="Fill percent"
          htmlFor="fill-percent"
          hint="Percent of the auction lot to take, from 1 to 100."
          error={!percent.ok ? percent.error : null}
        >
          <div className="input-unit">
            <input
              id="fill-percent"
              className="input mono"
              inputMode="numeric"
              value={percentInput}
              onChange={(event) => setPercentInput(event.target.value)}
            />
            <span>%</span>
          </div>
        </Field>
        <ActionGate reason={fillDecision.reason} />
        <button
          type="submit"
          className="btn btn-primary btn-block"
          disabled={fillDisabled}
        >
          {fillPending ? <Spinner label="Filling auction…" /> : "Fill auction"}
        </button>
      </form>

      <div className="action-card">
        <div className="action-head">
          <div>
            <div className="eyebrow">Outsider · your Blend book</div>
            <h3>Repay debt & withdraw NOTE</h3>
          </div>
        </div>
        <p className="action-copy">
          A filled auction leaves the outsider holding NOTE collateral and USDC
          debt in Blend. Repay the debt, then withdraw the NOTE. Withdrawing
          requires the issuer's GATED authorization and cover registration, or
          NOTE refuses the transfer.
        </p>
        {snapshot ? (
          <div className="inline-figures">
            <span>
              Remaining Blend debt{" "}
              <strong>{formatAmount(blendDebt, "USDC")}</strong>
            </span>
            <span>
              NOTE collateral{" "}
              <strong>{formatAmount(noteCollateral, "NOTE")}</strong>
            </span>
            <span>
              Wallet USDC{" "}
              <strong>
                {snapshot.usdc === null ? "—" : formatUnits(snapshot.usdc)}
              </strong>
            </span>
          </div>
        ) : (
          <Notice tone="warn">
            Set a signer to read this address's Blend position.
          </Notice>
        )}
        {fillHistory.length > 0 ? (
          <div className="fill-history">
            <p className="field-hint">
              Blend account totals returned by fills in this session. Each row
              includes any position already in the account, and the fresh
              remaining debt above is shown separately.
            </p>
            <ul>
              {[...fillHistory].reverse().map((fill) => (
                <li key={fill.id}>
                  {fill.percent}% fill · account totals{" "}
                  {formatAmount(fill.totals.debt, "USDC")} debt ·{" "}
                  {formatAmount(fill.totals.note, "NOTE")} · tx{" "}
                  {shortAddress(fill.txHash, 6, 5)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="button-row">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void handleRepayBlend()}
            disabled={!actionCtx || blendDebt <= 0n || ctx.pendingKey !== null}
          >
            {ctx.pendingKey === "repay-blend" ? (
              <Spinner label="Repaying…" />
            ) : blendDebt > 0n ? (
              `Repay ${formatAmount(blendDebt, "USDC")}`
            ) : (
              "No Blend debt"
            )}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void handleWithdrawNote()}
            disabled={!actionCtx || noteRaw <= 0n || ctx.pendingKey !== null}
          >
            {ctx.pendingKey === "withdraw-note" ? (
              <Spinner label="Withdrawing…" />
            ) : noteRaw > 0n ? (
              `Withdraw ${formatAmount(noteCollateral, "NOTE")}`
            ) : (
              "No NOTE position"
            )}
          </button>
        </div>
        {noteRaw <= 0n ? (
          <p className="gate-reason">
            No NOTE collateral in this Blend account yet. Fill a live auction
            first; the seized position appears here.
          </p>
        ) : (
          <p className="field-hint">
            Withdraw sends the full stored position (2× collateral request, the
            same shape the contracts and tests use).
          </p>
        )}
      </div>

      <form className="action-card" onSubmit={handleRegister}>
        <div className="action-head">
          <div>
            <div className="eyebrow">Outsider · redeemer gate</div>
            <h3>Register as a redeemer</h3>
          </div>
          <span className="action-tag">cover.register_redeemer</span>
        </div>
        <p className="action-copy">
          Only the cover can register an address to hold NOTE. It checks that
          the issuer has authorized that address on GATED; an unapproved
          outsider is rejected with <code>CoverError.NotAuthorized</code>.
        </p>
        <Field
          label="Holder address"
          htmlFor="register-holder"
          hint="Defaults to the active outsider signer."
          error={
            registerHolder.trim() !== "" && !registerValid
              ? "Enter a valid Stellar account address (G…)."
              : null
          }
        >
          <input
            id="register-holder"
            className="input mono"
            placeholder="G…"
            value={registerHolder}
            onChange={(event) => setRegisterHolder(event.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </Field>
        <ActionGate reason={registerDecision.reason} />
        <button
          type="submit"
          className="btn btn-secondary btn-block"
          disabled={
            !registerDecision.allowed ||
            !actionCtx ||
            !registerValid ||
            ctx.pendingKey !== null
          }
        >
          {ctx.pendingKey === "register-redeemer" ? (
            <Spinner label="Registering…" />
          ) : (
            "Register redeemer"
          )}
        </button>
      </form>

      <form className="action-card" onSubmit={handleRedeem}>
        <div className="action-head">
          <div>
            <div className="eyebrow">Outsider · shared pool · step 1</div>
            <h3>Request redemption</h3>
          </div>
          <span className="action-tag">cover.request_redeem</span>
        </div>
        <p className="action-copy">
          Burns the holder's NOTE now and reserves it against the shared pool.
          The payout is fixed a day later by <code>complete_redeem</code>, pro
          rata and rounded down:{" "}
          <code>amount × pooled GATED ÷ pooled NOTE</code>, with pooled GATED
          capped by the GATED the cover actually holds.
        </p>
        <div className="inline-figures">
          <span>
            Pooled obligations{" "}
            <strong>{formatUnits(supply.obligations)}</strong>
          </span>
          <span>
            Burned pending claims{" "}
            <strong>{formatUnits(supply.pendingBurned)}</strong>
          </span>
          <span>
            Requestable supply <strong>{formatUnits(requestable)}</strong>
          </span>
          <span>
            Rate{" "}
            <strong>{rate === null ? "no pool" : `${rate} GATED/NOTE`}</strong>
          </span>
        </div>
        <Field
          label="Holder address"
          htmlFor="redeem-holder"
          error={
            redeemHolder.trim() !== "" && !redeemHolderValid
              ? "Enter a valid Stellar account address (G…)."
              : null
          }
        >
          <input
            id="redeem-holder"
            className="input mono"
            placeholder="G…"
            value={redeemHolder}
            onChange={(event) => setRedeemHolder(event.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </Field>
        <Field
          label="Amount (NOTE)"
          htmlFor="redeem-amount"
          hint={
            noteInWallet > 0n ? (
              <button
                type="button"
                className="link-btn"
                onClick={() =>
                  setRedeemAmountInput(
                    formatUnits(noteInWallet, { minFractionDigits: 0 }),
                  )
                }
              >
                Use wallet NOTE ({formatUnits(noteInWallet)})
              </button>
            ) : (
              "No NOTE in the outsider's wallet yet."
            )
          }
          error={
            redeemAmountInput.trim() !== "" && !redeemAmount.ok
              ? redeemAmount.error
              : null
          }
        >
          <div className="input-unit">
            <input
              id="redeem-amount"
              className="input mono"
              inputMode="decimal"
              placeholder="0.00"
              value={redeemAmountInput}
              onChange={(event) => setRedeemAmountInput(event.target.value)}
            />
            <span>NOTE</span>
          </div>
        </Field>
        <Field
          label="Minimum payout (GATED, optional)"
          htmlFor="redeem-min-payout"
          hint={
            payout !== null ? (
              <button
                type="button"
                className="link-btn"
                onClick={() =>
                  setMinPayoutInput(
                    formatUnits(payout, { minFractionDigits: 0 }),
                  )
                }
              >
                Use today's estimate ({formatUnits(payout)})
              </button>
            ) : (
              "Empty means no minimum."
            )
          }
          error={!minPayout.ok ? minPayout.error : null}
        >
          <div className="input-unit">
            <input
              id="redeem-min-payout"
              className="input mono"
              inputMode="decimal"
              placeholder="0 (no minimum)"
              value={minPayoutInput}
              onChange={(event) => setMinPayoutInput(event.target.value)}
            />
            <span>GATED</span>
          </div>
        </Field>
        <p className="field-hint">
          If the pool rate at completion pays less than this minimum, the
          request stays pending. The holder can wait for the rate to recover
          or cancel below to recover the NOTE.
        </p>
        {redeemAmountPositive ? (
          <p
            className={`payout-preview ${poolEmpty || exceedsPool ? "bad" : ""}`.trim()}
          >
            {poolEmpty
              ? "The shared pool has no unrequested NOTE, so the request would revert with CoverError.ExceedsOutstanding."
              : exceedsPool
                ? `Amount is above the requestable NOTE (${formatUnits(requestable)}); the request would revert with CoverError.ExceedsOutstanding.`
                : payout !== null
                  ? `At today's rate ≈ ${formatAmount(payout, "GATED")} for ${formatAmount(redeemAmount.value, "NOTE")}; the rate is fixed at completion.`
                  : ""}
          </p>
        ) : null}
        {holderHasRequest ? (
          <Notice tone="warn">
            This holder already has a pending request; a second one is refused
            with <code>CoverError.RedeemPending</code> until the request is
            completed or cancelled.
          </Notice>
        ) : null}
        <ActionGate reason={redeemDecision.reason} />
        <button
          type="submit"
          className="btn btn-primary btn-block"
          disabled={redeemDisabled}
        >
          {redeemPending ? (
            <Spinner label="Requesting…" />
          ) : (
            "Request redemption"
          )}
        </button>
      </form>

      <PendingRedeemCard ctx={ctx} defaultHolder={signerAddress} />

      <SettleCard ctx={ctx} />
      <SyncOrphansCard ctx={ctx} />
    </div>
  );
}
