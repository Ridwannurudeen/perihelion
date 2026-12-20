export const SCALAR_12 = 1_000_000_000_000n;
export const AUCTION_USER_LIQUIDATION = 0;
export const BLEND_AUCTION_STALE_BLOCKS = 500;

export type LoanStatus = "Funded" | "Open" | "Settled";

export interface AuctionState {
  block: number;
}

export interface LoanState {
  escrow: string;
  pool: string;
  status: LoanStatus;
  maturity: bigint;
  /** USDC debt from Blend's dTokens and d_rate, rounded up like the escrow. */
  debt: bigint;
  /** USDC cash held by the escrow. */
  cashBalance: bigint;
  /** USDC cash held by the keeper; read only when a top-up is configured. */
  keeperCashBalance: bigint;
  /** cover.outstanding(escrow): NOTE minted for the escrow and not yet burned. */
  outstanding: bigint;
  /** The escrow's own NOTE collateral in the Blend pool, rounded up. */
  noteCollateral: bigint;
  /** The escrow's user-liquidation auction, if one exists. */
  auction: AuctionState | null;
}

export interface KeeperClock {
  ledgerSequence: number;
  ledgerTimestamp: bigint;
}

export interface KeeperPolicy {
  /** Maximum shortfall the keeper may pay from its own USDC; zero by default. */
  maxTopup: bigint;
}

export interface KeeperState {
  clock: KeeperClock;
  cover: string;
  loans: LoanState[];
  /** Pending two-step redemption requests read from each known holder. */
  redeemRequests: RedeemRequestState[];
  /** Whether redemption discovery and storage reads completed this cycle. */
  redemption: RedemptionState;
}

export interface RedemptionState {
  status: "ok" | "degraded";
  error: string | null;
}

export interface RedeemRequestState {
  holder: string;
  amount: bigint;
  minPayout: bigint;
  readyLedger: number;
}

export interface DecisionContext {
  clock: KeeperClock;
  policy: KeeperPolicy;
}

export interface SyncOrphansAction {
  kind: "sync_orphans";
  escrow: string;
  orphans: bigint;
  reason: string;
}

export interface SettleAction {
  kind: "settle";
  escrow: string;
  maxTopup: bigint;
  /** Block of the live liquidation auction, if one triggered this settle. */
  auctionBlock: number | null;
  reason: string;
}

export interface DelAuctionAction {
  kind: "del_auction";
  escrow: string;
  pool: string;
  auctionBlock: number;
  ledgerSequence: number;
  reason: string;
}

export interface CompleteRedeemAction {
  kind: "complete_redeem";
  holder: string;
  amount: bigint;
  minPayout: bigint;
  readyLedger: number;
  reason: string;
}

export type KeeperAction =
  | SyncOrphansAction
  | SettleAction
  | DelAuctionAction
  | CompleteRedeemAction;

export function actionSubject(action: KeeperAction): string {
  return action.kind === "complete_redeem"
    ? `holder=${action.holder}`
    : `escrow=${action.escrow}`;
}

export interface Evaluation {
  actions: KeeperAction[];
  notes: string[];
}

export type LoanRule = (loan: LoanState, context: DecisionContext) => Evaluation;
export type MarketRule = (state: KeeperState, context: DecisionContext) => Evaluation;

export interface RuleSet {
  loans: readonly LoanRule[];
  market: readonly MarketRule[];
}

export interface LoanDecision {
  escrow: string;
  actions: KeeperAction[];
  notes: string[];
}

export interface Decision {
  actions: KeeperAction[];
  loans: LoanDecision[];
  marketActions: KeeperAction[];
  marketNotes: string[];
}

export function debtFromPosition(dTokens: bigint, dRate: bigint): bigint {
  if (dTokens <= 0n) return 0n;
  return (dTokens * dRate + SCALAR_12 - 1n) / SCALAR_12;
}

export function noteCollateralFromPosition(bTokens: bigint, bRate: bigint): bigint {
  if (bTokens <= 0n) return 0n;
  return (bTokens * bRate + SCALAR_12 - 1n) / SCALAR_12;
}

export function orphansFrom(outstanding: bigint, ownNoteCollateral: bigint): bigint {
  if (outstanding <= 0n) return 0n;
  return outstanding > ownNoteCollateral ? outstanding - ownNoteCollateral : 0n;
}

export function isAuctionStale(auction: AuctionState, ledgerSequence: number): boolean {
  return auction.block + BLEND_AUCTION_STALE_BLOCKS <= ledgerSequence;
}

export function shortfallFrom(debt: bigint, cashBalance: bigint): bigint {
  return debt > cashBalance ? debt - cashBalance : 0n;
}

function syncOrphansRule(loan: LoanState, _context: DecisionContext): Evaluation {
  const orphans = orphansFrom(loan.outstanding, loan.noteCollateral);
  if (loan.status === "Funded") {
    return {
      actions: [],
      notes: [
        orphans > 0n
          ? `sync_orphans skipped: loan is Funded (orphans=${orphans})`
          : "sync_orphans skipped: loan is Funded",
      ],
    };
  }
  if (orphans > 0n) {
    return {
      actions: [
        {
          kind: "sync_orphans",
          escrow: loan.escrow,
          orphans,
          reason: `${orphans} orphaned NOTE while ${loan.status} (outstanding ${loan.outstanding} > own NOTE ${loan.noteCollateral})`,
        },
      ],
      notes: [],
    };
  }
  return {
    actions: [],
    notes: [
      `sync_orphans skipped: no orphaned NOTE (outstanding ${loan.outstanding} <= own NOTE ${loan.noteCollateral})`,
    ],
  };
}

function settleRule(loan: LoanState, context: DecisionContext): Evaluation {
  if (loan.status !== "Open") {
    return { actions: [], notes: [`settle skipped: loan is ${loan.status}`] };
  }
  const auctionLive = loan.auction !== null;
  const matured = context.clock.ledgerTimestamp >= loan.maturity;
  if (!auctionLive && !matured) {
    return {
      actions: [],
      notes: [
        `settle skipped: no live auction and ledger time ${context.clock.ledgerTimestamp} < maturity ${loan.maturity}`,
      ],
    };
  }
  const shortfall = shortfallFrom(loan.debt, loan.cashBalance);
  // A live liquidation auction can settle through a decayed fill whose cash
  // requirement is below the nominal debt. Let simulation and the contract's
  // max_topup check decide; matured loans without a live auction keep the
  // nominal shortfall gate.
  if (!auctionLive) {
    if (shortfall > context.policy.maxTopup) {
      return {
        actions: [],
        notes: [
          `settle skipped: cash shortfall ${shortfall} exceeds configured max top-up ${context.policy.maxTopup} (debt ${loan.debt}, escrow cash ${loan.cashBalance})`,
        ],
      };
    }
    if (shortfall > loan.keeperCashBalance) {
      return {
        actions: [],
        notes: [
          `settle skipped: keeper USDC balance ${loan.keeperCashBalance} is below shortfall ${shortfall}`,
        ],
      };
    }
  }
  const triggers: string[] = [];
  if (auctionLive) triggers.push("live liquidation auction");
  if (matured) triggers.push("matured");
  const funding =
    shortfall === 0n
      ? "escrow cash covers debt"
      : auctionLive
        ? `simulate settlement with max top-up ${context.policy.maxTopup} (nominal shortfall ${shortfall}; contract enforces max_topup)`
        : `top-up ${shortfall} within configured max ${context.policy.maxTopup}`;
  return {
    actions: [
      {
        kind: "settle",
        escrow: loan.escrow,
        maxTopup: context.policy.maxTopup,
        auctionBlock: loan.auction ? loan.auction.block : null,
        reason: `settle allowed: ${triggers.join(" and ")}; ${funding} (debt ${loan.debt}, escrow cash ${loan.cashBalance})`,
      },
    ],
    notes: [],
  };
}

function delAuctionRule(loan: LoanState, context: DecisionContext): Evaluation {
  if (loan.auction === null) {
    return { actions: [], notes: ["del_auction skipped: no user liquidation auction"] };
  }
  if (!isAuctionStale(loan.auction, context.clock.ledgerSequence)) {
    return {
      actions: [],
      notes: [
        `del_auction skipped: auction block ${loan.auction.block} is fresh (stale at ledger ${loan.auction.block + BLEND_AUCTION_STALE_BLOCKS}, current ledger ${context.clock.ledgerSequence})`,
      ],
    };
  }
  return {
    actions: [
      {
        kind: "del_auction",
        escrow: loan.escrow,
        pool: loan.pool,
        auctionBlock: loan.auction.block,
        ledgerSequence: context.clock.ledgerSequence,
        reason: `del_auction: auction block ${loan.auction.block} + ${BLEND_AUCTION_STALE_BLOCKS} <= ledger ${context.clock.ledgerSequence}`,
      },
    ],
    notes: [],
  };
}

/**
 * Two-step redemption: complete_redeem is permissionless, so the keeper
 * completes any pending request once the ready ledger has passed. The cover
 * still enforces the holder's min_payout and the pool payout at simulation;
 * the keeper only schedules the call and the executor skips on rejection.
 */
function completeRedeemRule(state: KeeperState, context: DecisionContext): Evaluation {
  if (state.redemption.status === "degraded") {
    return {
      actions: [],
      notes: [
        `complete_redeem skipped: redemption reads degraded (${state.redemption.error ?? "unknown error"})`,
      ],
    };
  }
  const actions: KeeperAction[] = [];
  const notes: string[] = [];
  for (const request of state.redeemRequests) {
    if (context.clock.ledgerSequence < request.readyLedger) {
      notes.push(
        `complete_redeem skipped: holder ${request.holder} not ready until ledger ${request.readyLedger} (current ledger ${context.clock.ledgerSequence}, amount ${request.amount}, min payout ${request.minPayout})`,
      );
      continue;
    }
    actions.push({
      kind: "complete_redeem",
      holder: request.holder,
      amount: request.amount,
      minPayout: request.minPayout,
      readyLedger: request.readyLedger,
      reason: `ready ledger passed: ledger ${context.clock.ledgerSequence} >= ${request.readyLedger} (amount ${request.amount}, min payout ${request.minPayout})`,
    });
  }
  return { actions, notes };
}

export const DEFAULT_LOAN_RULES: readonly LoanRule[] = [
  syncOrphansRule,
  settleRule,
  delAuctionRule,
];

export const DEFAULT_MARKET_RULES: readonly MarketRule[] = [completeRedeemRule];

export const DEFAULT_RULES: RuleSet = {
  loans: DEFAULT_LOAN_RULES,
  market: DEFAULT_MARKET_RULES,
};

export function evaluateLoan(
  loan: LoanState,
  context: DecisionContext,
  rules: readonly LoanRule[] = DEFAULT_LOAN_RULES,
): Evaluation {
  const actions: KeeperAction[] = [];
  const notes: string[] = [];
  for (const rule of rules) {
    const result = rule(loan, context);
    actions.push(...result.actions);
    notes.push(...result.notes);
  }
  return { actions, notes };
}

/**
 * Pure decision function: every loan's state plus the ledger clock and policy
 * map to the ordered actions the keeper should simulate and send.
 */
export function decide(
  state: KeeperState,
  policy: KeeperPolicy,
  rules: RuleSet = DEFAULT_RULES,
): Decision {
  const context: DecisionContext = { clock: state.clock, policy };
  const loans: LoanDecision[] = state.loans.map((loan) => {
    const evaluation = evaluateLoan(loan, context, rules.loans);
    return { escrow: loan.escrow, actions: evaluation.actions, notes: evaluation.notes };
  });
  const marketActions: KeeperAction[] = [];
  const marketNotes: string[] = [];
  for (const rule of rules.market) {
    const evaluation = rule(state, context);
    marketActions.push(...evaluation.actions);
    marketNotes.push(...evaluation.notes);
  }
  return {
    actions: [...loans.flatMap((entry) => entry.actions), ...marketActions],
    loans,
    marketActions,
    marketNotes,
  };
}
