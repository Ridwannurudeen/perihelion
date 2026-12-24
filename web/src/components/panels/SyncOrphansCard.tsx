import { syncOrphansAction } from "../../lib/actions";
import { formatAmount, formatUnits, shortAddress } from "../../lib/format";
import { canSyncOrphans } from "../../lib/roles";
import { buildGateContext, type ConsoleContext } from "../types";
import { ActionGate, Spinner } from "../ui";

/**
 * `covered-escrow.sync_orphans`: anyone moves a loan's orphaned NOTE (NOTE a
 * liquidation filler seized, still counted against the escrow) and the
 * matching GATED into the cover's shared redemption pool.
 */
export function SyncOrphansCard({ ctx }: { ctx: ConsoleContext }) {
  const role = ctx.wallet.activeRole;
  const decision = canSyncOrphans(buildGateContext(role, ctx));
  const loan = ctx.selectedLoan;
  const escrow = ctx.selectedEscrow;
  // Mirrors the escrow's orphan count: outstanding NOTE above its own
  // collateral, which the contract rounds up.
  const orphans =
    loan && loan.outstanding > loan.noteBacking
      ? loan.outstanding - loan.noteBacking
      : 0n;
  const key = escrow ? `sync-orphans:${escrow}` : "sync-orphans";
  const disabled =
    !decision.allowed || !ctx.actionCtx || !escrow || ctx.pendingKey !== null;

  const handleSync = async () => {
    const actionCtx = ctx.actionCtx;
    if (!actionCtx || !escrow) return;
    await ctx.performAction(
      {
        key,
        actionKey: `sync-orphans:${escrow}`,
        role,
        action: "Move leftover loan receipts to the pool",
        sources: ["escrow", "cover", "sac"],
        successSummary: (result) =>
          result.pooled === null
            ? `Transaction confirmed for escrow ${shortAddress(escrow, 6, 5)}, but the pooled NOTE balance could not be read before and after.`
            : result.pooled > 0n
              ? `Moved ${formatAmount(result.pooled, "NOTE")} of leftover loan receipts from escrow ${shortAddress(escrow, 6, 5)} into the shared pool, with the GATED that backs it.`
              : `Escrow ${shortAddress(escrow, 6, 5)} had no leftover loan receipts to move into the shared pool.`,
      },
      () => syncOrphansAction(actionCtx, escrow),
    );
  };

  return (
    <div className="action-card action-card-anyone" title="escrow.sync_orphans">
      <div className="action-head">
        <div>
          <div className="eyebrow">Anyone · Open or Settled</div>
          <h3>Move leftover loan receipts to the pool</h3>
        </div>
      </div>
      <p className="action-copy">
        Loan receipts (NOTE) that a bidder took at an auction still count
        against this loan. This moves them, with up to the same number of the
        loan's shares (GATED), into the shared redemption pool, so every holder
        redeems at one rate.
      </p>
      {loan ? (
        <div className="inline-figures">
          <span>
            NOTE outstanding <strong>{formatUnits(loan.outstanding)}</strong>
          </span>
          <span>
            Own collateral <strong>{formatUnits(loan.noteBacking)}</strong>
          </span>
          <span>
            Leftover{" "}
            <strong className="orphan-count">{formatUnits(orphans)}</strong>
          </span>
        </div>
      ) : null}
      <ActionGate reason={decision.reason} />
      <button
        type="button"
        className="btn btn-secondary btn-block"
        onClick={() => void handleSync()}
        disabled={disabled}
      >
        {ctx.pendingKey === key ? <Spinner label="Moving…" /> : "Move leftover loan receipts"}
      </button>
    </div>
  );
}
