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
} from "./chain";
import type { Deployment } from "./deployment";
import { extractErrorMessage } from "./errors";
import { confirmedGatedWithdrawal } from "./events";
import type { FullSigner } from "./wallet";

export interface ActionContext {
  deployment: Deployment;
  signer: FullSigner;
  /** Finds a stored local/imported signer (or Freighter) for a co-signer. */
  resolveSigner: (address: string) => FullSigner | null;
}

export interface TxOutcome<T> {
  hash: string;
  ledger: number | null;
  result: T;
  signerAddress: string;
}

/** A transaction that reached the chain but failed (has a real hash). */
export class OnChainActionError extends Error {
  readonly hash: string;
  readonly ledger: number | null;

  constructor(message: string, hash: string, ledger: number | null) {
    super(message);
    this.name = "OnChainActionError";
    this.hash = hash;
    this.ledger = ledger;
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
  const response = sent.getTransactionResponse;
  const ledger =
    response && "ledger" in response && typeof response.ledger === "number"
      ? response.ledger
      : null;
  if (!response || response.status !== Api.GetTransactionStatus.SUCCESS) {
    throw new OnChainActionError(
      response
        ? `The transaction failed on chain (status ${response.status}).`
        : "The transaction was not confirmed before the timeout.",
      hash,
      ledger,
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
    });
  } catch (error) {
    const message = extractErrorMessage(error);
    const hashMatch = /"hash"\s*:\s*"([0-9a-fA-F]{64})"/.exec(message);
    if (hashMatch?.[1]) {
      const firstLine = message.split("\n")[0] ?? message;
      throw new OnChainActionError(
        firstLine.slice(0, 300),
        hashMatch[1],
        null,
      );
    }
    throw error;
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
   * USDC left in the escrow after repay. Repay sends any refund to the
   * borrower and the reserve to the buyer, so a positive balance is the
   * reserve the contract kept (`cash_held`) because the buyer's transfer
   * failed; `claim` pays it later.
   */
  cashHeld: bigint;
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
  const usdc = await getSacClient(ctx.deployment, ctx.deployment.contracts.usdc);
  const cashHeld = (await usdc.balance({ id: escrow })).result;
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
  /** USDC left in the escrow after settle: the buyer's claimable cash. */
  cashLeft: bigint;
  /** USDC the caller's top-up added. */
  toppedUp: bigint;
  /**
   * USDC that left the escrow and the caller together. The reserve path
   * repays Blend's whole live debt; the cover-fill path pays only the cover's
   * decayed bid, and Blend moves the rest of the debt to the backstop.
   */
  paid: bigint;
}

export async function settleLoanAction(
  ctx: ActionContext,
  escrow: string,
  maxTopup: bigint,
): Promise<TxOutcome<SettleOutcome>> {
  const usdc = await getSacClient(ctx.deployment, ctx.deployment.contracts.usdc);
  const caller = ctx.signer.address;
  const escrowBefore = (await usdc.balance({ id: escrow })).result;
  const callerBefore = (await usdc.balance({ id: caller })).result;
  const out = await submitAssembled(
    escrowClient(ctx, escrow).settle({ caller, max_topup: maxTopup }, TX_OPTIONS),
    ctx,
  );
  const cashLeft = (await usdc.balance({ id: escrow })).result;
  const toppedUp = callerBefore - (await usdc.balance({ id: caller })).result;
  return {
    ...out,
    result: { cashLeft, toppedUp, paid: escrowBefore - cashLeft + toppedUp },
  };
}

/**
 * Move the escrow's orphaned NOTE backing into the shared redemption pool.
 * Anyone may call it while the loan is Open or Settled.
 */
export async function syncOrphansAction(
  ctx: ActionContext,
  escrow: string,
): Promise<TxOutcome<{ pooled: bigint }>> {
  const cover = new CoverClient(
    clientOptions(ctx.deployment, ctx.deployment.contracts.cover),
  );
  const before = (await cover.pooled_notes()).result;
  const out = await submitAssembled(
    escrowClient(ctx, escrow).sync_orphans(TX_OPTIONS),
    ctx,
  );
  const after = (await cover.pooled_notes()).result;
  return { ...out, result: { pooled: after - before } };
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

/**
 * Anyone may complete a holder's request once its ready ledger has passed.
 * Returns the GATED the holder actually received, read before and after.
 */
export async function completeRedeemAction(
  ctx: ActionContext,
  holder: string,
): Promise<TxOutcome<{ paid: bigint }>> {
  const gated = await getSacClient(ctx.deployment, ctx.deployment.contracts.gated);
  const before = (await gated.balance({ id: holder })).result;
  const out = await submitAssembled(
    coverClient(ctx).complete_redeem({ holder }, TX_OPTIONS),
    ctx,
  );
  const after = (await gated.balance({ id: holder })).result;
  return { ...out, result: { paid: after - before } };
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
