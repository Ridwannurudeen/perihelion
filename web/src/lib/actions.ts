/**
 * Write side: one function per contract call the UI exposes. Each returns a
 * confirmed transaction hash, ledger and parsed result, or throws so the
 * receipt layer can decode the rejection. No optimistic state is written here.
 */

import {
  SorobanDataBuilder,
  StrKey,
  inspectAuthEntry,
  type Transaction,
  type xdr,
} from "@stellar/stellar-sdk";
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
import { deskAdminBlockReason } from "./title";
import type { ActionReceipt, TitleResourceUse } from "./types";
import type { FullSigner } from "./wallet";

export interface TransactionWindow {
  /** Signed transaction minTime in unix seconds (0 when unset). */
  validFrom?: number;
  /** Signed transaction maxTime in unix seconds (0 when unset). */
  validUntil?: number;
}

export interface ActionContext {
  deployment: Deployment;
  signer: FullSigner;
  /** Finds a stored local/imported signer (or Freighter) for a co-signer. */
  resolveSigner: (address: string) => FullSigner | null;
  /** Records a submitted transaction hash immediately, before confirmation. */
  reportSubmitted?: (hash: string, window?: TransactionWindow) => void;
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

export type RefusalStatus = "ERROR" | "TRY_AGAIN_LATER";

/** The network explicitly refused the signed transaction before applying it. */
export class SubmissionRefusalError extends Error {
  readonly hash: string;
  readonly status: RefusalStatus;

  constructor(message: string, hash: string, status: RefusalStatus) {
    super(message);
    this.name = "SubmissionRefusalError";
    this.hash = hash;
    this.status = status;
  }
}

export interface SignedEnvelope {
  hash(): Uint8Array;
  /** Signed transaction time bounds, with unix timestamps as strings. */
  timeBounds?: { minTime: string; maxTime: string };
}

export interface SubmittableTransaction<
  T,
  E extends SignedEnvelope = SignedEnvelope,
> {
  sign(): Promise<void>;
  signed?: E;
  options: {
    parseResultXdr: (value: xdr.ScVal) => T;
    timeoutInSeconds?: number;
  };
  readonly result?: T;
}

export interface SubmissionTransport<
  E extends SignedEnvelope = SignedEnvelope,
> {
  sendTransaction(signed: E): Promise<Api.SendTransactionResponse>;
  getTransaction(hash: string): Promise<Api.GetTransactionResponse>;
}

export interface SubmissionTiming {
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

function rpcTransport(deployment: Deployment): SubmissionTransport<Transaction> {
  const server = rpcServer(deployment);
  return {
    sendTransaction: (signed) => server.sendTransaction(signed),
    getTransaction: (hash) => server.getTransaction(hash),
  };
}

/**
 * Sign the transaction, persist its signed hash before dispatch, and handle
 * every submission response separately. Explicit refusals are not reported
 * as possibly-sent; ambiguous submissions keep the hash and stay unknown.
 */
export async function signAndSubmit<T, E extends SignedEnvelope>(
  tx: SubmittableTransaction<T, E>,
  ctx: Pick<ActionContext, "reportSubmitted">,
  transport: SubmissionTransport<E>,
  timing: SubmissionTiming = {},
): Promise<{
  hash: string;
  ledger: number | null;
  result: T;
  response: Api.GetSuccessfulTransactionResponse;
}> {
  await tx.sign();
  if (!tx.signed) {
    throw new Error("The transaction was not signed.");
  }
  const signed = tx.signed;
  const hash = Array.from(signed.hash(), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const bounds = signed.timeBounds;
  const minTime = bounds ? Number(bounds.minTime) : Number.NaN;
  const maxTime = bounds ? Number(bounds.maxTime) : Number.NaN;
  const window: TransactionWindow | undefined =
    Number.isFinite(minTime) && Number.isFinite(maxTime)
      ? { validFrom: minTime, validUntil: maxTime }
      : undefined;
  // Persist before dispatch: an accepted response lost in transit must never
  // make a sent transaction invisible.
  ctx.reportSubmitted?.(hash, window);

  let sent: Api.SendTransactionResponse;
  try {
    sent = await transport.sendTransaction(signed);
  } catch (error) {
    const firstLine =
      extractErrorMessage(error).split("\n")[0] ?? "submission failed";
    throw new OnChainActionError(
      `The submission response was lost; the transaction may have reached the network (${firstLine}).`,
      hash,
      null,
      false,
    );
  }

  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
    const detail = JSON.stringify(sent).slice(0, 300);
    throw new SubmissionRefusalError(
      sent.status === "ERROR"
        ? `The network refused the signed transaction (status ERROR): ${detail}`
        : `The network did not accept the transaction right now (status TRY_AGAIN_LATER): ${detail}`,
      hash,
      sent.status,
    );
  }
  // PENDING and DUPLICATE both mean the transaction may be on chain (a
  // duplicate is the same signed hash). Poll for its final status.
  const timeoutMs =
    timing.timeoutMs ?? (tx.options.timeoutInSeconds ?? 60) * 1000;
  const pollMs = timing.pollMs ?? 1000;
  const sleep =
    timing.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let response: Api.GetTransactionResponse;
    try {
      response = await transport.getTransaction(hash);
    } catch (error) {
      const firstLine =
        extractErrorMessage(error).split("\n")[0] ?? "confirmation read failed";
      throw new OnChainActionError(
        `The transaction was submitted but its confirmation could not be read (${firstLine}).`,
        hash,
        null,
        false,
      );
    }
    if (response.status === Api.GetTransactionStatus.SUCCESS) {
      const ledger =
        "ledger" in response && typeof response.ledger === "number"
          ? response.ledger
          : null;
      let result: T;
      try {
        if (response.returnValue !== undefined) {
          result = tx.options.parseResultXdr(response.returnValue);
        } else if (tx.result !== undefined) {
          result = tx.result;
        } else {
          throw new Error("missing return value");
        }
      } catch (error) {
        throw new OnChainActionError(
          `The transaction confirmed, but its return value could not be parsed: ${extractErrorMessage(error)}`,
          hash,
          ledger,
          false,
        );
      }
      return { hash, ledger, result, response };
    }
    if (response.status === Api.GetTransactionStatus.FAILED) {
      const ledger =
        "ledger" in response && typeof response.ledger === "number"
          ? response.ledger
          : null;
      throw new OnChainActionError(
        "The transaction failed on chain (status FAILED).",
        hash,
        ledger,
        true,
      );
    }
    if (Date.now() >= deadline) {
      throw new OnChainActionError(
        "The transaction was submitted but was not confirmed before the timeout.",
        hash,
        null,
        false,
      );
    }
    await sleep(Math.min(pollMs, Math.max(deadline - Date.now(), 1)));
  }
}

/**
 * Recheck a signer's bound network and, for extension-backed roles, the live
 * account and network, before any signature is requested.
 */
export async function revalidateSigner(
  signer: FullSigner,
  expectedPassphrase: string,
): Promise<void> {
  if (signer.networkPassphrase !== expectedPassphrase) {
    throw new Error(
      `Network mismatch: the signer for ${signer.address} is bound to "${signer.networkPassphrase}", but this action targets "${expectedPassphrase}". Nothing was signed.`,
    );
  }
  if (signer.revalidate) {
    await signer.revalidate();
  }
}

export interface SubmitOptions<T> {
  /** Adjust the simulated transaction before the envelope is signed. */
  beforeSign?: (tx: AssembledTransaction<T>) => void | Promise<void>;
  /** Inspect the signed transaction (for example to record resource use). */
  afterSign?: (tx: AssembledTransaction<T>) => void;
}

/**
 * Multi-party flows (open_loan needs the borrower as well as the buyer, and
 * escrow.open now needs both the borrower and the buyer) sign every G-address
 * auth entry we hold a key for in this browser.
 */
export async function signCoSignerEntries<T>(
  tx: Pick<AssembledTransaction<T>, "needsNonInvokerSigningBy" | "signAuthEntries">,
  ctx: Pick<ActionContext, "signer" | "resolveSigner" | "deployment">,
): Promise<void> {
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
    await revalidateSigner(coSigner, ctx.deployment.networkPassphrase);
    await tx.signAuthEntries({
      address,
      signAuthEntry: coSigner.signAuthEntry,
    });
  }
}

function invokeAuthOperation(
  tx: AssembledTransaction<unknown>,
): { auth?: xdr.SorobanAuthorizationEntry[] } | null {
  const built = tx.built;
  if (!built) return null;
  const operation = built.operations[0];
  if (!operation || operation.type !== "invokeHostFunction") return null;
  return operation as unknown as { auth?: xdr.SorobanAuthorizationEntry[] };
}

/**
 * Copy already signed auth entries (for example the borrower's open_loan
 * approval) from an older simulation into a fresh one with the same terms.
 * The invocation is unchanged; only the footprint and resource data moved.
 */
export function mergeSignedAuthEntries<T, U>(
  source: AssembledTransaction<T>,
  target: AssembledTransaction<U>,
): number {
  const sourceAuth = invokeAuthOperation(
    source as unknown as AssembledTransaction<unknown>,
  )?.auth;
  const targetOperation = invokeAuthOperation(
    target as unknown as AssembledTransaction<unknown>,
  );
  if (!sourceAuth || !targetOperation?.auth) return 0;
  const signed = new Map<string, xdr.SorobanAuthorizationEntry>();
  for (const entry of sourceAuth) {
    const info = inspectAuthEntry(entry);
    if (info.address !== null && info.signed) signed.set(info.address, entry);
  }
  let merged = 0;
  const targetAuth = targetOperation.auth;
  for (let index = 0; index < targetAuth.length; index += 1) {
    const entry = targetAuth[index];
    if (!entry) continue;
    const info = inspectAuthEntry(entry);
    const replacement = info.address === null ? undefined : signed.get(info.address);
    if (!replacement) continue;
    targetAuth[index] = replacement;
    merged += 1;
  }
  return merged;
}

/** A failed simulation or transaction caused by a missing storage footprint. */
export function isFootprintMissError(message: string): boolean {
  return (
    /Error\(Storage,\s*MissingValue\)/i.test(message) ||
    /footprint/i.test(message) ||
    /read.?write.*missing/i.test(message)
  );
}

async function resimulateApprovedOpenLoan(
  ctx: ActionContext,
  approval: BorrowerOpenLoanApproval,
  client: CoverClient,
): Promise<AssembledTransaction<string>> {
  const fresh = await client.open_loan(
    {
      borrower: approval.terms.borrower,
      buyer: approval.terms.buyer,
      reserve: approval.terms.reserve,
      maturity: approval.terms.maturity,
    },
    TX_OPTIONS,
  );
  if (fresh.simulation && Api.isSimulationError(fresh.simulation)) {
    throw new Error(`Transaction simulation failed: "${fresh.simulation.error}"`);
  }
  const prepared = client.fromJSON.open_loan(approval.txJson);
  if (mergeSignedAuthEntries(prepared, fresh) === 0) {
    throw new Error(
      "The borrower approval did not match the re-simulated open_loan transaction.",
    );
  }
  const remaining = fresh
    .needsNonInvokerSigningBy()
    .filter((address) => address.startsWith("G"));
  if (remaining.length > 0) {
    throw new Error(
      `Borrower approval is missing or no longer covers this transaction. Missing signer(s): ${remaining.join(", ")}.`,
    );
  }
  return fresh;
}

async function submitAssembled<T>(
  call: Promise<AssembledTransaction<T>>,
  ctx: ActionContext,
  options: SubmitOptions<T> = {},
): Promise<TxOutcome<T> & { response: Api.GetSuccessfulTransactionResponse }> {
  const tx = await call;
  if (tx.simulation && Api.isSimulationError(tx.simulation)) {
    throw new Error(`Transaction simulation failed: "${tx.simulation.error}"`);
  }
  await revalidateSigner(ctx.signer, ctx.deployment.networkPassphrase);
  await signCoSignerEntries(tx, ctx);

  if (options.beforeSign) await options.beforeSign(tx);
  await revalidateSigner(ctx.signer, ctx.deployment.networkPassphrase);
  const submitted = await signAndSubmit(
    tx,
    ctx,
    rpcTransport(ctx.deployment),
  );
  options.afterSign?.(tx);
  return {
    hash: submitted.hash,
    ledger: submitted.ledger,
    result: submitted.result,
    signerAddress: ctx.signer.address,
    response: submitted.response,
  };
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

export interface OpenLoanRequestInput {
  borrower: string;
  reserve: bigint;
  termDays: number;
  ledgerTime: number;
  signer: string;
  receipts: readonly ActionReceipt[];
}

/**
 * Stable form-intent identity for the buyer's open-loan form: borrower,
 * reserve, requested term and acting signer (appended by the action runner).
 * Refreshing the ledger time never changes it.
 */
export function openLoanRequest(input: OpenLoanRequestInput): {
  actionKey: string;
  maturity: bigint;
  freshMaturity: bigint;
} {
  const actionKey = `open-loan:${input.borrower}:${input.reserve}:${input.termDays}`;
  const operationKey = `${actionKey}|${input.signer}`;
  const unresolved = input.receipts.find(
    (receipt) =>
      receipt.actionKey === operationKey &&
      (receipt.status === "pending" || receipt.status === "unknown") &&
      typeof receipt.operationMaturity === "number",
  );
  const freshSeconds = input.ledgerTime + input.termDays * 86_400;
  const maturitySeconds = unresolved?.operationMaturity ?? freshSeconds;
  return {
    actionKey,
    maturity: BigInt(maturitySeconds),
    freshMaturity: BigInt(freshSeconds),
  };
}

export interface OpenLoanTerms {
  borrower: string;
  buyer: string;
  reserve: bigint;
  maturity: bigint;
}

/** Stable identity for one exact set of open_loan terms on this deployment. */
export function openLoanTermsKey(
  deployment: Deployment,
  terms: OpenLoanTerms,
): string {
  return [
    deployment.network,
    deployment.networkPassphrase,
    deployment.contracts.cover,
    terms.buyer,
    terms.borrower,
    terms.reserve.toString(),
    terms.maturity.toString(),
  ].join("|");
}

export interface PreparedOpenLoan {
  terms: OpenLoanTerms;
  termsKey: string;
  tx: AssembledTransaction<string>;
}

/**
 * Simulate cover.open_loan with the buyer as invoker without signing it, so
 * the borrower can approve these exact terms in a separate signing session.
 */
export async function prepareOpenLoan(
  ctx: ActionContext,
  args: OpenLoanArgs,
): Promise<PreparedOpenLoan> {
  const terms: OpenLoanTerms = {
    borrower: args.borrower,
    buyer: ctx.signer.address,
    reserve: args.reserve,
    maturity: args.maturity,
  };
  const tx = await coverClient(ctx).open_loan(
    {
      borrower: terms.borrower,
      buyer: terms.buyer,
      reserve: terms.reserve,
      maturity: terms.maturity,
    },
    TX_OPTIONS,
  );
  if (tx.simulation && Api.isSimulationError(tx.simulation)) {
    throw new Error(`Transaction simulation failed: "${tx.simulation.error}"`);
  }
  return {
    terms,
    termsKey: openLoanTermsKey(ctx.deployment, terms),
    tx,
  };
}

/** The borrower's independent authorization for one prepared open_loan. */
export interface BorrowerOpenLoanApproval {
  termsKey: string;
  terms: OpenLoanTerms;
  borrower: string;
  /** Serialized assembled transaction including the borrower's signed auth entry. */
  txJson: string;
  /** The exact signed authorization entry XDR(s), base64. */
  authEntries: string[];
}

/** The signed approval together with the form values it was produced for. */
export interface OpenLoanApprovalRecord {
  approval: BorrowerOpenLoanApproval;
  days: number;
  reserveInput: string;
}

export interface OpenLoanApprovalState {
  current: OpenLoanApprovalRecord | null;
  discarded: OpenLoanApprovalRecord | null;
}

export interface OpenLoanFormTerms {
  buyer: string;
  borrower: string;
  reserve: bigint | null;
  days: number | null;
  reserveInput: string;
}

export function approvalRecordMatchesTerms(
  record: OpenLoanApprovalRecord,
  terms: OpenLoanFormTerms,
): boolean {
  return (
    record.approval.terms.buyer === terms.buyer &&
    record.approval.terms.borrower === terms.borrower &&
    record.days === terms.days &&
    record.reserveInput === terms.reserveInput &&
    record.approval.terms.reserve === terms.reserve
  );
}

/**
 * Discard a stored approval as soon as the form terms change. Restoring the
 * previous values later does not revive the discarded record.
 */
export function invalidateApprovalOnTermsChange(
  state: OpenLoanApprovalState,
  terms: OpenLoanFormTerms,
): OpenLoanApprovalState {
  const current = state.current;
  if (current === null || approvalRecordMatchesTerms(current, terms)) {
    return state;
  }
  return { current: null, discarded: current };
}

/**
 * Sign only the borrower's authorization entry for the prepared terms. This is
 * a separate classic-account signing session: the buyer has not signed the
 * envelope yet, and changing the terms discards this approval.
 */
export async function approveOpenLoanAsBorrower(
  ctx: ActionContext,
  prepared: PreparedOpenLoan,
): Promise<BorrowerOpenLoanApproval> {
  const borrowerSigner =
    prepared.terms.borrower === ctx.signer.address
      ? ctx.signer
      : ctx.resolveSigner(prepared.terms.borrower);
  if (!borrowerSigner || borrowerSigner.address !== prepared.terms.borrower) {
    throw new Error(
      `Missing co-signer: ${prepared.terms.borrower} needs to sign this transaction. Set that account's key on its role (local or imported) first.`,
    );
  }
  if (!prepared.tx.needsNonInvokerSigningBy().includes(borrowerSigner.address)) {
    throw new Error(
      `This transaction does not need ${borrowerSigner.address}'s authorization.`,
    );
  }
  await revalidateSigner(borrowerSigner, ctx.deployment.networkPassphrase);
  const authEntries: string[] = [];
  await prepared.tx.signAuthEntries({
    address: borrowerSigner.address,
    signAuthEntry: async (preimage, options) => {
      const signed = await borrowerSigner.signAuthEntry(preimage, options);
      authEntries.push(signed.signedAuthEntry);
      return signed;
    },
  });
  if (authEntries.length === 0) {
    throw new Error(
      `The borrower's authorization entry was not signed for ${borrowerSigner.address}.`,
    );
  }
  return {
    termsKey: prepared.termsKey,
    terms: prepared.terms,
    borrower: borrowerSigner.address,
    txJson: prepared.tx.toJSON(),
    authEntries,
  };
}

/**
 * Submit a prepared open_loan using the borrower's already-signed
 * authorization and the buyer's envelope signature. The approval must match
 * the exact terms prepared for this deployment.
 */
export async function submitApprovedOpenLoan(
  ctx: ActionContext,
  approval: BorrowerOpenLoanApproval,
  expectedTermsKey: string,
): Promise<TxOutcome<string>> {
  const recordedTermsKey = openLoanTermsKey(ctx.deployment, approval.terms);
  if (
    approval.termsKey !== recordedTermsKey ||
    expectedTermsKey !== recordedTermsKey
  ) {
    throw new Error(
      "Loan terms changed after the borrower approved them. Ask the borrower to approve the new terms before opening the loan.",
    );
  }
  if (approval.terms.buyer !== ctx.signer.address) {
    throw new Error(
      `The active signer ${ctx.signer.address} is not the buyer ${approval.terms.buyer} who prepared these terms.`,
    );
  }
  if (
    approval.borrower !== approval.terms.borrower ||
    approval.authEntries.length === 0
  ) {
    throw new Error(
      "The borrower approval does not match these terms or contains no signed authorization entry.",
    );
  }
  const client = coverClient(ctx);
  const prepared = client.fromJSON.open_loan(approval.txJson);
  const remaining = prepared
    .needsNonInvokerSigningBy()
    .filter((address) => address.startsWith("G"));
  if (remaining.length > 0) {
    throw new Error(
      `Borrower approval is missing or no longer covers this transaction. Missing signer(s): ${remaining.join(", ")}.`,
    );
  }
  // Re-simulate with the same terms so a new loan landing first, which moves
  // the global loan_at index, gets a fresh footprint. The per-buyer escrow
  // address in the borrower's approval is unchanged.
  const fresh = await resimulateApprovedOpenLoan(ctx, approval, client);
  try {
    return await submitAssembled(Promise.resolve(fresh), ctx);
  } catch (error) {
    if (!isFootprintMissError(extractErrorMessage(error))) throw error;
    const retry = await resimulateApprovedOpenLoan(ctx, approval, client);
    return submitAssembled(Promise.resolve(retry), ctx);
  }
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
  /** Net USDC the caller contributed (top-up minus refund); null when unknown. */
  toppedUp: bigint | null;
  /** Net USDC paid to the cover and pool by the escrow and caller; null when unknown. */
  paid: bigint | null;
  /** Net USDC the escrow paid out including refunds; null when unknown. */
  escrowSpent: bigint | null;
  /** Which branch actually ran and its USDC flows, from confirmed events. */
  evidence: SettleEvidence;
}

export async function settleLoanAction(
  ctx: ActionContext,
  escrow: string,
  maxTopup: bigint,
): Promise<TxOutcome<SettleOutcome>> {
  const caller = ctx.signer.address;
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
  const usdc = await safeRead(
    getSacClient(ctx.deployment, ctx.deployment.contracts.usdc),
  );
  const cashLeft = usdc
    ? await safeRead(
        usdc.balance({ id: escrow }).then((tx) => tx.result),
      )
    : null;
  return {
    ...out,
    result: {
      cashLeft,
      toppedUp: evidence.callerSpent,
      paid: evidence.paid,
      escrowSpent: evidence.escrowSpent,
      evidence,
    },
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

/**
 * Headroom applied to TitleDesk.deliver before signing. A failed pull writes
 * back the allowance entry at full size even though simulation drops entries
 * first loaded inside the rolled-back call: Gate F recorded 296 write bytes
 * against a simulated 0. The flat margin of 4,096 write bytes and 1,000,000
 * stroops of resource fee leaves room on every measured delivery outcome; the
 * signed envelope is checked for the adjusted figures.
 */
export const TITLE_DELIVERY_WRITE_MARGIN = 4_096;
export const TITLE_DELIVERY_FEE_MARGIN = 1_000_000n;

interface SimulationResources {
  instructions: number;
  diskReadBytes: number;
  writeBytes: number;
  resourceFee: bigint;
}

function simulationBuilder<T>(
  tx: AssembledTransaction<T>,
): SorobanDataBuilder {
  const simulation = tx.simulation;
  if (!simulation || Api.isSimulationError(simulation)) {
    throw new Error(
      "The simulation did not return transaction resource data, so delivery headroom cannot be applied.",
    );
  }
  return simulation.transactionData;
}

export function readSimulationResources<T>(
  tx: AssembledTransaction<T>,
): SimulationResources {
  const data = simulationBuilder(tx).build();
  const resources = data.resources();
  return {
    instructions: resources.instructions(),
    diskReadBytes: resources.diskReadBytes(),
    writeBytes: resources.writeBytes(),
    resourceFee: BigInt(data.resourceFee().toString()),
  };
}

export function applyDeliveryHeadroom<T>(
  tx: AssembledTransaction<T>,
  writeMargin = TITLE_DELIVERY_WRITE_MARGIN,
  feeMargin = TITLE_DELIVERY_FEE_MARGIN,
): SimulationResources {
  const builder = simulationBuilder(tx);
  const simulated = readSimulationResources(tx);
  builder
    .setResources(
      simulated.instructions,
      simulated.diskReadBytes,
      simulated.writeBytes + writeMargin,
    )
    .setResourceFee(simulated.resourceFee + feeMargin);
  if (!tx.built) {
    throw new Error(
      "The transaction has not been built, so delivery headroom cannot be applied.",
    );
  }
  return simulated;
}

export function readSignedTitleResources<T>(
  tx: AssembledTransaction<T>,
): { writeBytes: number; resourceFee: bigint; fee: bigint } | null {
  const signed = tx.signed;
  if (!signed) return null;
  const envelope = signed.toEnvelope();
  const txExt = envelope.v1().tx().ext();
  if (txExt.switch() !== 1) return null;
  const data = txExt.sorobanData();
  return {
    writeBytes: data.resources().writeBytes(),
    resourceFee: BigInt(data.resourceFee().toString()),
    fee: BigInt(signed.fee),
  };
}

export interface TitleDeliveryResult {
  delivery: Delivery;
  /** Simulated vs submitted resource use, verified from the signed envelope. */
  resources: TitleResourceUse | null;
}

export function deliverTitleAction(
  ctx: ActionContext,
  escrow: string,
): Promise<TxOutcome<TitleDeliveryResult>> {
  const titleDesk = ctx.deployment.contracts.titleDesk;
  if (!titleDesk) {
    throw new Error(
      "TitleDesk is not in this deployment file, so deliver cannot be called.",
    );
  }
  const adminBlock = deskAdminBlockReason(
    ctx.signer.address,
    ctx.deployment.titleAdmin,
  );
  if (adminBlock) {
    return Promise.reject(new Error(adminBlock));
  }
  const client = new TitleDeskClient(
    clientOptions(ctx.deployment, titleDesk, ctx.signer),
  );
  let resources: TitleResourceUse | null = null;
  let beforeSignMetrics: {
    simulated: SimulationResources;
    simulatedFee: bigint;
  } | null = null;
  return submitAssembled(client.deliver({ escrow }, TX_OPTIONS), ctx, {
    beforeSign: (tx) => {
      if (!tx.built) {
        throw new Error(
          "The transaction has not been built, so delivery headroom cannot be applied.",
        );
      }
      const simulatedFee = BigInt(tx.built.fee);
      const simulated = applyDeliveryHeadroom(tx);
      beforeSignMetrics = { simulated, simulatedFee };
    },
    afterSign: (tx) => {
      if (!beforeSignMetrics) return;
      const signed = readSignedTitleResources(tx);
      if (!signed) {
        throw new Error(
          "The signed delivery envelope has no Soroban resource data to verify.",
        );
      }
      const { simulated, simulatedFee } = beforeSignMetrics;
      if (
        signed.writeBytes !==
          simulated.writeBytes + TITLE_DELIVERY_WRITE_MARGIN ||
        signed.resourceFee !==
          simulated.resourceFee + TITLE_DELIVERY_FEE_MARGIN ||
        signed.fee < simulatedFee + TITLE_DELIVERY_FEE_MARGIN ||
        signed.fee < signed.resourceFee
      ) {
        throw new Error(
          "The signed delivery envelope did not keep the simulated resource headroom.",
        );
      }
      resources = {
        simulatedWriteBytes: simulated.writeBytes,
        submittedWriteBytes: signed.writeBytes,
        writeMargin: TITLE_DELIVERY_WRITE_MARGIN,
        simulatedResourceFee: simulated.resourceFee.toString(),
        submittedResourceFee: signed.resourceFee.toString(),
        feeMargin: TITLE_DELIVERY_FEE_MARGIN.toString(),
        simulatedFee: simulatedFee.toString(),
        submittedFee: signed.fee.toString(),
      };
    },
  }).then((out) => ({
    ...out,
    result: { delivery: out.result, resources },
  }));
}

// ---------------------------------------------------------------- reconciliation

export interface TransactionCheck {
  status: "confirmed" | "failed" | "unknown";
  ledger: number | null;
  /** The successful RPC response, with its return value, when confirmed. */
  response: Api.GetSuccessfulTransactionResponse | null;
  /** True when an expired NOT_FOUND is resolved by covered ledger history. */
  expired?: boolean;
}

export interface TransactionCheckWindow {
  /** Unix seconds when the transaction was submitted. */
  submittedAt: number;
  /** False if a legacy receipt might contain the confirmation timeout time. */
  dispatchTimeTrusted?: boolean;
  validFrom?: number;
  validUntil?: number;
}

// Older receipts stored the timeout callback time in place of dispatch time.
// Those envelopes used a 60-second timeout measured from transaction assembly.
const LEGACY_SIGNED_TIMEOUT_SECONDS = 60;

/**
 * Re-read a previously submitted hash to resolve a pending/unknown receipt.
 * A NOT_FOUND transaction resolves as expired only when its signed validity
 * window has passed and the RPC's retained ledger history covers the whole
 * window since submission; otherwise it stays unknown.
 */
export async function checkTransactionStatus(
  deployment: Deployment,
  hash: string,
  getTransaction?: (
    hash: string,
  ) => Promise<Api.GetTransactionResponse>,
  window?: TransactionCheckWindow,
): Promise<TransactionCheck> {
  try {
    const tx = getTransaction
      ? await getTransaction(hash)
      : await rpcServer(deployment).getTransaction(hash);
    const ledger =
      "ledger" in tx && typeof tx.ledger === "number" ? tx.ledger : null;
    if (tx.status === Api.GetTransactionStatus.SUCCESS) {
      return { status: "confirmed", ledger, response: tx };
    }
    if (tx.status === Api.GetTransactionStatus.FAILED) {
      return { status: "failed", ledger, response: null };
    }
    if (
      tx.status === Api.GetTransactionStatus.NOT_FOUND &&
      window &&
      typeof window.validUntil === "number" &&
      window.validUntil > 0
    ) {
      const oldestClose = Number(tx.oldestLedgerCloseTime);
      const latestClose = Number(tx.latestLedgerCloseTime);
      const requiredFrom =
        typeof window.validFrom === "number" && window.validFrom > 0
          ? Math.min(window.submittedAt, window.validFrom)
          : window.dispatchTimeTrusted === false
            ? Math.min(window.submittedAt, window.validUntil - LEGACY_SIGNED_TIMEOUT_SECONDS)
            : window.submittedAt;
      if (
        Number.isFinite(oldestClose) &&
        Number.isFinite(latestClose) &&
        oldestClose > 0 &&
        latestClose > window.validUntil &&
        oldestClose <= requiredFrom
      ) {
        return {
          status: "failed",
          ledger: null,
          response: null,
          expired: true,
        };
      }
    }
    return { status: "unknown", ledger: null, response: null };
  } catch {
    return { status: "unknown", ledger: null, response: null };
  }
}

/** Decode and validate the escrow address returned by a confirmed open_loan. */
export function decodeOpenLoanEscrow(
  deployment: Deployment,
  response: Api.GetSuccessfulTransactionResponse | null,
): string | null {
  if (!response || response.returnValue === undefined) return null;
  try {
    const client = new CoverClient(
      clientOptions(deployment, deployment.contracts.cover),
    );
    const value: unknown = client.spec.funcResToNative(
      "open_loan",
      response.returnValue,
    );
    return typeof value === "string" && StrKey.isValidContract(value)
      ? value
      : null;
  } catch {
    return null;
  }
}

export type EscrowDrawPreview =
  | { status: "ok" }
  | { status: "rejected"; error: string; explanation: string }
  | { status: "unavailable"; error: string; explanation: string };

export type ShownDrawPreview = { status: "pending" } | EscrowDrawPreview;

/**
 * The preview to display synchronously for the current key. A result stored
 * for a previous key never leaks into the new key before the effect runs.
 */
export function shownDrawPreview(
  key: string | null,
  stored: { key: string; preview: ShownDrawPreview } | null,
): ShownDrawPreview | null {
  if (key === null) return null;
  return stored && stored.key === key ? stored.preview : { status: "pending" };
}

/** Identity of a draw preview: deployment, escrow, amounts and observation ledger. */
export function drawPreviewKey(
  deployment: Deployment,
  escrow: string,
  args: OpenEscrowArgs,
  ledger: number,
): string {
  return [
    deployment.network,
    deployment.rpcUrl,
    deployment.networkPassphrase,
    deployment.contracts.cover,
    deployment.contracts.pool,
    escrow,
    args.collateral.toString(),
    args.borrow.toString(),
    String(ledger),
  ].join("|");
}

/**
 * Simulate the borrower's proposed draw (`escrow.open`) with the current
 * chain state, without signing or sending anything. Distinguishes an actual
 * simulation rejection from an unavailable RPC read.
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
        status: "rejected",
        error: decoded.short,
        explanation: decoded.explanation,
      };
    }
    return { status: "ok" };
  } catch (error) {
    const message = extractErrorMessage(error);
    const decoded = describeError(error, {
      sources: ["escrow", "pool", "note", "sac"],
    });
    const rejected =
      decoded.kind === "contract" ||
      decoded.kind === "host" ||
      /simulation failed|hosterror|error\(\s*(contract|wasmvm)/i.test(message);
    if (rejected) {
      return {
        status: "rejected",
        error: decoded.short,
        explanation: decoded.explanation,
      };
    }
    return {
      status: "unavailable",
      error: decoded.short,
      explanation: decoded.explanation,
    };
  }
}
