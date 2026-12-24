import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { Server } from "@stellar/stellar-sdk/rpc";
import type { DecodedError } from "./errors";

/**
 * `covered-escrow::repay` on a partial-percent liquidation auction (for
 * example a 50% auction on an on-ice or frozen pool) fills the auction's half
 * from the cover before repaying the remaining debt. The full debt and the
 * cover's bid round up separately, so `debt - spent` can be one stroop below
 * the remaining debt: passing exactly the rounded debt leaves the loan Open
 * and reverts with a Blend error, while `debt + 1` repays it and refunds any
 * excess. The max repay is never prefilled below that one-stroop margin.
 */
export const REPAY_STROOP_MARGIN = 1n;

export function suggestedRepayMax(debt: bigint): bigint {
  if (debt <= 0n) return 0n;
  return debt + REPAY_STROOP_MARGIN;
}

/** The interest buffer in the prefill and the "Use debt + 0.1%" shortcut. */
export function repayWithBuffer(debt: bigint): bigint {
  if (debt <= 0n) return 0n;
  return debt + debt / 1000n + REPAY_STROOP_MARGIN;
}

/**
 * A liquidation fill can clear the escrow's Blend debt while leaving some
 * NOTE collateral in Blend (for example a full fill while the auction lot was
 * still ramping up). The loan is still Open and both exits remain available.
 */
export function zeroDebtResidualCollateral(
  debt: bigint,
  noteCollateralRaw: bigint,
): boolean {
  return debt === 0n && noteCollateralRaw > 0n;
}

export interface ZeroDebtExitInput {
  debt: bigint;
  /** NOTE underlying the escrow's Blend collateral withdraws (floor). */
  noteCollateral: bigint;
  noteCollateralRaw: bigint;
  /** The cover's outstanding NOTE count for the escrow before the exit. */
  outstanding: bigint;
  gatedHeld: bigint;
  borrowerGated: bigint;
}

export interface ZeroDebtExitPreview {
  /** NOTE withdrawn from Blend and burned by the exit; null when unknown. */
  noteBurned: bigint | null;
  /** GATED moved to the cover to back orphaned NOTE; null when unknown. */
  orphanBacking: bigint | null;
  /** GATED already reserved for the borrower's deferred withdrawal. */
  reservedBorrower: bigint;
  /** GATED above orphan backing, reserved for the borrower on repay and settle. */
  distributable: bigint | null;
  unknownReason: string | null;
}

/**
 * Expected distributable GATED in the zero-debt residual-collateral state.
 * Repay/settle withdraw and burn the escrow's NOTE, move one GATED per
 * orphaned NOTE to the cover, and reserve the excess above orphan backing
 * for the borrower through BorrowerGated. Returns null when the loan is not
 * in that state.
 */
export function zeroDebtExitPreview(
  input: ZeroDebtExitInput,
): ZeroDebtExitPreview | null {
  if (input.debt !== 0n || input.noteCollateralRaw <= 0n) return null;
  const reservedBorrower = input.borrowerGated;
  if (input.outstanding < input.noteCollateral) {
    return {
      noteBurned: null,
      orphanBacking: null,
      reservedBorrower,
      distributable: null,
      unknownReason:
        "the escrow's withdrawable NOTE exceeds its recorded outstanding NOTE, so the burn and backing amounts cannot be established from this snapshot",
    };
  }
  const orphanBacking = input.outstanding - input.noteCollateral;
  const available =
    input.gatedHeld > reservedBorrower
      ? input.gatedHeld - reservedBorrower
      : 0n;
  const distributable =
    available > orphanBacking ? available - orphanBacking : 0n;
  return {
    noteBurned: input.noteCollateral,
    orphanBacking,
    reservedBorrower,
    distributable,
    unknownReason: null,
  };
}

/**
 * Max repay to prefill. With debt it adds the 0.1% interest buffer, capped at
 * a known USDC balance because the contract pulls the whole max before
 * refunding, but never below the one-stroop margin. When Blend debt is zero
 * the contract refunds all of `max_amount` as unused, so the
 * tested refundable maximum is the borrower's whole USDC balance; without a
 * known balance the call uses the raw tested value `0`.
 */
export function refundableRepayMax(
  debt: bigint,
  usdcBalance: bigint | null,
): bigint {
  if (debt > 0n) {
    const wanted = repayWithBuffer(debt);
    const minimum = suggestedRepayMax(debt);
    if (usdcBalance === null || usdcBalance >= wanted) return wanted;
    return usdcBalance > minimum ? usdcBalance : minimum;
  }
  return usdcBalance !== null && usdcBalance > 0n ? usdcBalance : 0n;
}

export function borrowerGatedFromStorage(
  storage: readonly xdr.ScMapEntry[] | null | undefined,
): bigint {
  const key = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("BorrowerGated")]);
  const wanted = key.toXDR("base64");
  const entry = storage?.find((item) => item.key().toXDR("base64") === wanted);
  if (!entry) return 0n;
  const value = entry.val();
  const amount: unknown = scValToNative(value);
  if (value.switch() !== xdr.ScValType.scvI128() || typeof amount !== "bigint") {
    throw new Error("The escrow's BorrowerGated entry is not an i128.");
  }
  return amount;
}

export async function readBorrowerGated(
  server: Server,
  escrow: string,
): Promise<bigint> {
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(escrow).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
  const { entries } = await server.getLedgerEntries(key);
  const entry = entries[0];
  if (!entry) throw new Error("The escrow's contract instance was not found.");
  return borrowerGatedFromStorage(
    entry.val.contractData().val().instance().storage(),
  );
}

export function buyerClaimableGated(
  held: bigint,
  outstanding: bigint,
  borrowerGated: bigint,
): bigint {
  const excess = held - outstanding - borrowerGated;
  return excess > 0n ? excess : 0n;
}

export function borrowerGatedWithdrawal(owed: bigint, balance: bigint): {
  withdrawable: bigint;
  remaining: bigint;
} {
  const withdrawable = owed < balance ? owed : balance;
  return { withdrawable, remaining: owed - withdrawable };
}

export function withdrawGatedHint(error: DecodedError): string | undefined {
  if (error.source === "sac" && error.code === 11) {
    return "Your GATED is still held. Ask the issuer to authorize the escrow and your wallet on GATED, then try again.";
  }
}
