/**
 * Write side: one function per contract call the UI exposes. Each returns a
 * confirmed transaction hash, ledger and parsed result, or throws so the
 * receipt layer can decode the rejection. No optimistic state is written here.
 */

import type { AssembledTransaction } from "@stellar/stellar-sdk/contract";
import { Api } from "@stellar/stellar-sdk/rpc";
import { Client as CoverClient } from "../contracts/cover";
import { Client as EscrowClient } from "../contracts/covered-escrow";
import { Client as PoolClient, type Positions, type Request } from "../contracts/pool";
import { Client as TitleDeskClient, type Delivery } from "../contracts/title-desk";
import {
  REQ_BORROW,
  REQ_FILL_USER_LIQUIDATION,
  REQ_REPAY,
  REQ_SUPPLY_COLLATERAL,
  REQ_WITHDRAW_COLLATERAL,
  TX_OPTIONS,
  clientOptions,
  getSacClient,
  rpcServer,
} from "./chain";
import type { Deployment } from "./deployment";
import {
  describeError,
  extractErrorMessage,
  type DecodedError,
} from "./errors";
import {
  confirmedGatedWithdrawal,
  confirmedRedeemPayout,
  confirmedTokenTransfers,
  type TokenTransfer,
} from "./events";
import { settleEvidence, type SettleEvidence } from "./settle";
import type { FullSigner } from "./wallet";

export interface ActionContext {
  deployment: Deployment;
  signer: FullSigner;
  /** Finds a stored local/imported signer (or Freighter) for a co-signer. */
  resolveSigner: (address: string) => FullSigner | null;
  /** Records a submitted transaction hash immediately, before confirmation. */
  reportSubmitted?: (hash: string) => void;
}

export interface TxOutcome<T> {
  hash: string;
  ledger: number | null;
  result: T;
  signerAddress: string;
}

/** A transaction that reached the chain (or may have): it has a real hash. */
export class OnChainActionError extends Error {
  readonly hash: string;
  readonly ledger: number | null;
  /** True when the chain returned a failed status; false when confirmation is unknown. */
  readonly confirmed: boolean;

  constructor(
    message: string,
    hash: string,
    ledger: number | null,
    confirmed: boolean,
  ) {
    super(message);
    this.name = "OnChainActionError";
    this.hash = hash;
    this.ledger = ledger;
    this.confirmed = confirmed;
  }
}

async function submitAssembled<T>(
  call: Promise<AssembledTransaction<T>>,
  ctx: ActionContext,
): Promise<TxOutcome<T> & { response: Api.GetSuccessfulTransactionResponse }> {
  const tx = await call;
  if (tx.simulation && Api.isSimulationError(tx.simulation)) {
    throw new Error(`Transaction simulation failed: "${tx.simulation.error}"`);
  }

  // Multi-party flows (open_loan needs the borrower as well as the buyer)
  // sign every G-address auth entry we hold a key for in this browser.
  for (const address of tx.needsNonInvokerSigningBy()) {
    if (!address.startsWith("G")) continue;
    const coSigner =
      address === ctx.signer.address
        ? ctx.signer
        : ctx.resolveSigner(address);
    if (!coSigner) {
      throw new Error(
        `Missing co-signer: ${address} needs to sign this transaction. Set that account's key on its role (local or imported) first.`,
      );
    }
    await tx.signAuthEntries({
      address,
      signAuthEntry: coSigner.signAuthEntry,
    });
  }

  const sent = await sendSigned(tx, ctx);
  const hash =
    sent.sendTransactionResponse?.hash ??
    sent.getTransactionResponse?.txHash ??
    "";
  if (hash) ctx.reportSubmitted?.(hash);
  const response = sent.getTransactionResponse;
  const ledger =
    response && "ledger" in response && typeof response.ledger === "number"
      ? response.ledger
      : null;
  if (!response) {
    throw new OnChainActionError(
      "The transaction was not confirmed before the timeout.",
      hash,
      null,
      false,
    );
  }
  if (response.status !== Api.GetTransactionStatus.SUCCESS) {
    throw new OnChainActionError(
      `The transaction failed on chain (status ${response.status}).`,
      hash,
      ledger,
      true,
    );
  }
  return {
    hash,
    ledger,
    result: sent.result,
    signerAddress: ctx.signer.address,
    response,
  };
}

async function sendSigned<T>(
  tx: AssembledTransaction<T>,
  ctx: ActionContext,
) {
  try {
    return await tx.signAndSend({
      signTransaction: ctx.signer.signTransaction,
      watcher: {
        onSubmitted: (response) => {
          if (response?.hash) ctx.reportSubmitted?.(response.hash);
        },
      },
    });
  } catch (error) {
    const message = extractErrorMessage(error);
    const hashMatch = /"hash"\s*:\s*"([0-9a-fA-F]{64})"/.exec(message);
    if (hashMatch?.[1]) {
      const hash = hashMatch[1];
      ctx.reportSubmitted?.(hash);
      const firstLine = message.split("\n")[0] ?? message;
      throw new OnChainActionError(
        firstLine.slice(0, 300),
        hash,
        null,
        false,
      );
    }
    throw error;
  }
}

async function safeRead<T>(call: Promise<T>): Promise<T | null> {
  try {
    return await call;
  } catch {
    return null;
  }
}

function coverClient(ctx: ActionContext): CoverClient {
  return new CoverClient(
    clientOptions(ctx.deployment, ctx.deployment.contracts.cover, ctx.signer),
  );
}

function escrowClient(ctx: ActionContext, escrow: string): EscrowClient {
  return new EscrowClient(
    clientOptions(ctx.deployment, escrow, ctx.signer),
  );
}

function poolClient(ctx: ActionContext): PoolClient {
  return new PoolClient(
    clientOptions(ctx.deployment, ctx.deployment.contracts.pool, ctx.signer),
  );
}

// ---------------------------------------------------------------- buyer

export interface OpenLoanArgs {
  borrower: string;
  reserve: bigint;
  maturity: bigint;
}

export function openLoanAction(
  ctx: ActionContext,
  args: OpenLoanArgs,
): Promise<TxOutcome<string>> {
  return submitAssembled(
    coverClient(ctx).open_loan(
      {
        borrower: args.borrower,
        buyer: ctx.signer.address,
        reserve: args.reserve,
        maturity: args.maturity,
      },
      TX_OPTIONS,
    ),
    ctx,
  );
}

export function cancelLoanAction(
  ctx: ActionContext,
  escrow: string,
): Promise<TxOutcome<null>> {
  return submitAssembled(escrowClient(ctx, escrow).cancel(TX_OPTIONS), ctx);
}

export function claimLoanAction(
  ctx: ActionContext,
  escrow: string,
): Promise<TxOutcome<null>> {
  return submitAssembled(escrowClient(ctx, escrow).claim(TX_OPTIONS), ctx);
}

// ---------------------------------------------------------------- borrower

export interface OpenEscrowArgs {
  collateral: bigint;
  borrow: bigint;
}

export function openEscrowAction(
  ctx: ActionContext,
  escrow: string,
  args: OpenEscrowArgs,
): Promise<TxOutcome<null>> {
  return submitAssembled(
    escrowClient(ctx, escrow).open(
      {
        collateral_amount: args.collateral,
        borrow_amount: args.borrow,
      },
      TX_OPTIONS,
    ),
    ctx,
  );
}

export interface RepayOutcome {
  /**
   * USDC left in the escrow after repay, or null when the post-call balance
   * read failed. A positive value is the reserve the contract kept
   * (`cash_held`) because the buyer's transfer failed; `claim` pays it later.
   */
  cashHeld: bigint | null;
}

export async function repayLoanAction(
  ctx: ActionContext,
  escrow: string,
  maxAmount: bigint,
): Promise<TxOutcome<RepayOutcome>> {
  const out = await submitAssembled(
    escrowClient(ctx, escrow).repay({ max_amount: maxAmount }, TX_OPTIONS),
    ctx,
  );
  const cashHeld = await safeRead(
    getSacClient(ctx.deployment, ctx.deployment.contracts.usdc).then((usdc) =>
      usdc.balance({ id: escrow }).then((tx) => tx.result),
    ),
  );
  return { ...out, result: { cashHeld } };
}

export async function withdrawGatedAction(
  ctx: ActionContext,
  escrow: string,
): Promise<TxOutcome<bigint | null>> {
  const { response, ...out } = await submitAssembled(
    escrowClient(ctx, escrow).withdraw_gated(TX_OPTIONS),
    ctx,
  );
  return { ...out, result: confirmedGatedWithdrawal(response, escrow, out.signerAddress) };
}

// ---------------------------------------------------------------- anyone

export interface SettleOutcome {
  /** USDC left in the escrow after settle; null when the read failed. */
  cashLeft: bigint | null;
  /** USDC the caller's top-up added; null when the reads failed. */
  toppedUp: bigint | null;
  /** USDC spent from the escrow plus the caller's top-up; null when unknown. */
  paid: bigint | null;
  /** USDC the escrow itself spent; null when the reads failed. */
  escrowSpent: bigint | null;
  /** Which branch actually ran, from confirmed USDC transfer events. */
  evidence: SettleEvidence;
}

export async function settleLoanAction(
  ctx: ActionContext,
  escrow: string,
  maxTopup: bigint,
): Promise<TxOutcome<SettleOutcome>> {
  const usdc = await safeRead(
    getSacClient(ctx.deployment, ctx.deployment.contracts.usdc),
  );
  const caller = ctx.signer.address;
  const balanceOf = (address: string) =>
    usdc
      ? safeRead(usdc.balance({ id: address }).then((tx) => tx.result))
      : Promise.resolve(null);
  const [escrowBefore, callerBefore] = await Promise.all([
    balanceOf(escrow),
    balanceOf(caller),
  ]);
  const out = await submitAssembled(
    escrowClient(ctx, escrow).settle({ caller, max_topup: maxTopup }, TX_OPTIONS),
    ctx,
  );
  let transfers: TokenTransfer[] | null = null;
  try {
    transfers = confirmedTokenTransfers(
      out.response,
      ctx.deployment.contracts.usdc,
    );
  } catch {
    transfers = null;
  }
  const evidence = settleEvidence(transfers, {
    escrow,
    cover: ctx.deployment.contracts.cover,
    pool: ctx.deployment.contracts.pool,
    caller,
  });
  const [cashLeft, callerAfter] = await Promise.all([
    balanceOf(escrow),
    balanceOf(caller),
  ]);
  const escrowSpent =
    escrowBefore !== null && cashLeft !== null ? escrowBefore - cashLeft : null;
  const toppedUp =
    callerBefore !== null && callerAfter !== null
      ? callerBefore - callerAfter
      : null;
  const paid =
    escrowSpent !== null && toppedUp !== null
      ? escrowSpent + toppedUp
      : null;
  return {
    ...out,
    result: { cashLeft, toppedUp, paid, escrowSpent, evidence },
  };
}

/**
 * Move the escrow's orphaned NOTE backing into the shared redemption pool.
 * Anyone may call it while the loan is Open or Settled.
 */
export async function syncOrphansAction(
  ctx: ActionContext,
  escrow: string,
): Promise<TxOutcome<{ pooled: bigint | null }>> {
  const cover = new CoverClient(
    clientOptions(ctx.deployment, ctx.deployment.contracts.cover),
  );
  const before = await safeRead(cover.pooled_notes().then((tx) => tx.result));
  const out = await submitAssembled(
    escrowClient(ctx, escrow).sync_orphans(TX_OPTIONS),
    ctx,
  );
  const after = await safeRead(cover.pooled_notes().then((tx) => tx.result));
  const pooled =
    before !== null && after !== null ? after - before : null;
  return { ...out, result: { pooled } };
}

// ---------------------------------------------------------------- issuer

export async function setGatedAuthorizedAction(
  ctx: ActionContext,
  target: string,
  authorize: boolean,
): Promise<TxOutcome<null>> {
  const gated = await getSacClient(
    ctx.deployment,
    ctx.deployment.contracts.gated,
    ctx.signer,
  );
  return submitAssembled(
    gated.set_authorized({ id: target, authorize }, TX_OPTIONS),
    ctx,
  );
}

export async function mintGatedAction(
  ctx: ActionContext,
  target: string,
  amount: bigint,
): Promise<TxOutcome<null>> {
  const gated = await getSacClient(
    ctx.deployment,
    ctx.deployment.contracts.gated,
    ctx.signer,
  );
  return submitAssembled(gated.mint({ to: target, amount }, TX_OPTIONS), ctx);
}

// ---------------------------------------------------------------- outsider

export function fillAuctionAction(
  ctx: ActionContext,
  escrow: string,
  percent: number,
): Promise<TxOutcome<Positions>> {
  const requests: Request[] = [
    {
      request_type: REQ_FILL_USER_LIQUIDATION,
      address: escrow,
      amount: BigInt(percent),
    },
  ];
  return submitAssembled(
    poolClient(ctx).submit(
      {
        from: ctx.signer.address,
        spender: ctx.signer.address,
        to: ctx.signer.address,
        requests,
      },
      TX_OPTIONS,
    ),
    ctx,
  );
}

export function repayBlendDebtAction(
  ctx: ActionContext,
  amount: bigint,
): Promise<TxOutcome<Positions>> {
  const requests: Request[] = [
    {
      request_type: REQ_REPAY,
      address: ctx.deployment.contracts.usdc,
      amount,
    },
  ];
  return submitAssembled(
    poolClient(ctx).submit(
      {
        from: ctx.signer.address,
        spender: ctx.signer.address,
        to: ctx.signer.address,
        requests,
      },
      TX_OPTIONS,
    ),
    ctx,
  );
}

/**
 * Withdraw the whole seized NOTE position from Blend. The tests and the
 * escrow contract pass 2x the stored collateral for WithdrawCollateral, which
 * Blend caps at the position; mirror that exact request shape.
 */
export function withdrawSeizedNoteAction(
  ctx: ActionContext,
  rawCollateral: bigint,
): Promise<TxOutcome<Positions>> {
  const requests: Request[] = [
    {
      request_type: REQ_WITHDRAW_COLLATERAL,
      address: ctx.deployment.contracts.note,
      amount: rawCollateral * 2n,
    },
  ];
  return submitAssembled(
    poolClient(ctx).submit(
      {
        from: ctx.signer.address,
        spender: ctx.signer.address,
        to: ctx.signer.address,
        requests,
      },
      TX_OPTIONS,
    ),
    ctx,
  );
}

export function registerRedeemerAction(
  ctx: ActionContext,
  holder: string,
): Promise<TxOutcome<null>> {
  return submitAssembled(
    coverClient(ctx).register_redeemer({ holder }, TX_OPTIONS),
    ctx,
  );
}

/** Burn `amount` NOTE now; the payout is fixed by `complete_redeem` a day later. */
export function requestRedeemAction(
  ctx: ActionContext,
  holder: string,
  amount: bigint,
  minPayout: bigint,
): Promise<TxOutcome<null>> {
  return submitAssembled(
    coverClient(ctx).request_redeem(
      { holder, amount, min_payout: minPayout },
      TX_OPTIONS,
    ),
    ctx,
  );
}

export function cancelRedeemAction(ctx: ActionContext): Promise<TxOutcome<null>> {
  return submitAssembled(
    coverClient(ctx).cancel_redeem({ holder: ctx.signer.address }, TX_OPTIONS),
    ctx,
  );
}

export interface CompleteRedeemOutcome {
  /** Confirmed payout: the event amount first, else the balance delta. */
  paid: bigint | null;
  eventPaid: bigint | null;
  balancePaid: bigint | null;
}

/**
 * Anyone may complete a holder's request once its ready ledger has passed.
 * The payout comes from the confirmed `redeem_completed` event; a balance
 * read is kept separately and never discards a confirmed transaction.
 */
export async function completeRedeemAction(
  ctx: ActionContext,
  holder: string,
): Promise<TxOutcome<CompleteRedeemOutcome>> {
  const gated = await safeRead(
    getSacClient(ctx.deployment, ctx.deployment.contracts.gated),
  );
  const balanceOf = () =>
    gated
      ? safeRead(gated.balance({ id: holder }).then((tx) => tx.result))
      : Promise.resolve(null);
  const before = await balanceOf();
  const out = await submitAssembled(
    coverClient(ctx).complete_redeem({ holder }, TX_OPTIONS),
    ctx,
  );
  let eventPaid: bigint | null = null;
  try {
    eventPaid = confirmedRedeemPayout(
      out.response,
      ctx.deployment.contracts.cover,
      holder,
    );
  } catch {
    eventPaid = null;
  }
  const after = await balanceOf();
  const balancePaid =
    before !== null && after !== null ? after - before : null;
  return {
    ...out,
    result: { paid: eventPaid ?? balancePaid, eventPaid, balancePaid },
  };
}

// ---------------------------------------------------------------- stranger

/**
 * The stranger's attempt to get GATED by becoming a registered redeemer.
 * A cover refuses any address the issuer has not authorized on GATED
 * (CoverError.NotAuthorized); tests cover this in
 * `unauthorized_outsider_cannot_register_or_withdraw_note`.
 */
export function attemptTakeGatedAction(
  ctx: ActionContext,
): Promise<TxOutcome<null>> {
  return registerRedeemerAction(ctx, ctx.signer.address);
}

export function attemptWithdrawSeizedNoteAction(
  ctx: ActionContext,
  rawCollateral: bigint,
): Promise<TxOutcome<Positions>> {
  return withdrawSeizedNoteAction(ctx, rawCollateral);
}

/**
 * Try to request a redemption against the shared pool while the selected
 * loan is Open. The minimum payout is zero, so only the pool cap can refuse it.
 */
export function attemptRedeemOpenLoanAction(
  ctx: ActionContext,
  amount: bigint,
): Promise<TxOutcome<null>> {
  return requestRedeemAction(ctx, ctx.signer.address, amount, 0n);
}

/** Supply USDC collateral and try to borrow NOTE from Blend. */
export function attemptBorrowNoteAction(
  ctx: ActionContext,
  args: { usdcCollateral: bigint; noteBorrow: bigint },
): Promise<TxOutcome<Positions>> {
  const requests: Request[] = [
    {
      request_type: REQ_SUPPLY_COLLATERAL,
      address: ctx.deployment.contracts.usdc,
      amount: args.usdcCollateral,
    },
    {
      request_type: REQ_BORROW,
      address: ctx.deployment.contracts.note,
      amount: args.noteBorrow,
    },
  ];
  return submitAssembled(
    poolClient(ctx).submit(
      {
        from: ctx.signer.address,
        spender: ctx.signer.address,
        to: ctx.signer.address,
        requests,
      },
      TX_OPTIONS,
    ),
    ctx,
  );
}

// ---------------------------------------------------------------- title mode

export function deliverTitleAction(
  ctx: ActionContext,
  escrow: string,
): Promise<TxOutcome<Delivery>> {
  const titleDesk = ctx.deployment.contracts.titleDesk;
  if (!titleDesk) {
    throw new Error(
      "TitleDesk is not in this deployment file, so deliver cannot be called.",
    );
  }
  const client = new TitleDeskClient(
    clientOptions(ctx.deployment, titleDesk, ctx.signer),
  );
  return submitAssembled(client.deliver({ escrow }, TX_OPTIONS), ctx);
}

// ---------------------------------------------------------------- reconciliation

export interface TransactionCheck {
  status: "confirmed" | "failed" | "unknown";
  ledger: number | null;
}

/** Re-read a previously submitted hash to resolve a pending/unknown receipt. */
export async function checkTransactionStatus(
  deployment: Deployment,
  hash: string,
): Promise<TransactionCheck> {
  try {
    const tx = await rpcServer(deployment).getTransaction(hash);
    const ledger =
      "ledger" in tx && typeof tx.ledger === "number" ? tx.ledger : null;
    if (tx.status === Api.GetTransactionStatus.SUCCESS) {
      return { status: "confirmed", ledger };
    }
    if (tx.status === Api.GetTransactionStatus.FAILED) {
      return { status: "failed", ledger };
    }
    return { status: "unknown", ledger: null };
  } catch {
    return { status: "unknown", ledger: null };
  }
}

export type EscrowDrawPreview =
  | { ok: true }
  | { ok: false; error: string; explanation: string };

/**
 * Simulate the borrower's proposed draw (`escrow.open`) with the current
 * chain state, without signing or sending anything. Used for the guided draw
 * preview and feasibility hint.
 */
export async function previewOpenEscrow(
  deployment: Deployment,
  escrow: string,
  args: OpenEscrowArgs,
): Promise<EscrowDrawPreview> {
  try {
    const client = new EscrowClient(clientOptions(deployment, escrow));
    const tx = await client.open(
      { collateral_amount: args.collateral, borrow_amount: args.borrow },
      TX_OPTIONS,
    );
    if (tx.simulation && Api.isSimulationError(tx.simulation)) {
      const decoded: DecodedError = describeError(
        `Transaction simulation failed: "${tx.simulation.error}"`,
        { sources: ["escrow", "pool", "note", "sac"] },
      );
      return {
        ok: false,
        error: decoded.short,
        explanation: decoded.explanation,
      };
    }
    return { ok: true };
  } catch (error) {
    const decoded = describeError(error, {
      sources: ["escrow", "pool", "note", "sac"],
    });
    return {
      ok: false,
      error: decoded.short,
      explanation: decoded.explanation,
    };
  }
}
