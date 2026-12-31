/** The one interface between the app's screens and the chain. Amounts are in stroops, 7 decimals; times are Unix seconds. */

export type Address = string;

export type LoanState = "waiting" | "open" | "closed" | "cancelled";
export type Ending = "repaid" | "paid-by-cash" | null;
export type ShareState = "free" | "frozen" | "taken-back";

export interface Ask {
  borrower: Address;
  shares: bigint;
  loan: bigint;
  term: number;
  fee: bigint;
  posted: number;
  /** The visitor's own ask, which newer ones pushed off the public list. A link to it still works. */
  unlisted?: true;
  /** The visitor's own ask for more shares than the account now holds. Nobody else is shown it. */
  short?: true;
}

export interface Loan {
  escrow: Address;
  /** The paid buyer contract, or null when a visitor backs our own program's loan directly. */
  quote: Address | null;
  borrower: Address;
  backer: Address;
  shares: bigint;
  loan: bigint;
  reserve: bigint;
  fee: bigint;
  maturity: number;
  drawBy: number;
  state: LoanState;
  ending: Ending;
  /** Testnet's RPC no longer keeps the transaction that closed this loan, so `ending` stays unknown. */
  endingGone?: true;
  shareState: ShareState;
  /** What the loan owes now, interest included. Zero once closed. */
  debt: bigint;
  /** What the lenders were paid at the close, or null while open or unread. */
  paid: bigint | null;
  /** What a closer earned from the buyer's cash at the close, on a market whose locked cash works in the pool. */
  closerFee: bigint;
  /** Cash and shares the borrower or the backer can still collect. */
  borrowerShares: bigint;
  backerCash: bigint;
  /** The part of `backerCash` still deposited in the pool, on a market whose locked cash works there. */
  inPool: bigint;
  backerShares: bigint;
}

export interface Account {
  address: Address;
  cash: bigint;
  shares: bigint;
  lent: bigint;
}

export interface Pool {
  supplied: bigint;
  borrowed: bigint;
}

/** What this market lends against what, and the addresses to look it up by. */
export interface MarketFacts {
  share: { code: string; issuer: Address };
  cash: { code: string; issuer: Address };
  pool: Address;
}

export interface Limits {
  minLoan: bigint;
  maxLoan: bigint;
  faucet: bigint;
  minTerm: number;
  maxTerm: number;
}

export interface Snapshot {
  now: number;
  /** The address of our own program, so that a screen can say "our program". */
  program: Address;
  /** The market's loans run working-escrow, whose locked cash is a deposit in the pool. */
  working: boolean;
  limits: Limits;
  pool: Pool;
  account: Account | null;
  mine: Loan[];
  asks: Ask[];
  recent: Loan[];
  /** Parts that could not be read this time and show the last known value, or nothing yet. Absent when all were read. */
  stale?: SnapshotPart[];
  /** A step sent before this page was loaded, while the network can still carry it out. */
  pending?: { hash: string; until: number };
}

export type SnapshotPart = "limits" | "pool" | "account" | "mine" | "asks" | "recent";

export interface HistoryEntry {
  hash: string;
  at: number;
  /** What the visitor did, in the screen's own words, or null when only the chain knows. */
  label: string | null;
  escrow: Address | null;
}

export type FailureKind =
  | "wallet-refused"
  /** The wallet is installed but gave no account: it is locked. */
  | "wallet-locked"
  /** The wallet is on another account than the one connected here. */
  | "wallet-account"
  /** The wallet did not sign, or signed something else, and nobody declined. */
  | "wallet-failed"
  /** No wallet extension answered in this browser. */
  | "wallet-missing"
  | "wrong-network"
  | "offline"
  | "unknown-result"
  | "ask-taken"
  | "board-full"
  | "not-due"
  | "already-ended"
  | "not-enough"
  /** Too little test XLM for the network fee, and the faucet did not send more. */
  | "no-fees"
  | "refused";

export type Result<T = null> =
  | { ok: true; hash: string; value: T }
  | { ok: false; kind: FailureKind; hash: string | null; detail: string };

/** Where a pressed button is. The same envelope is offered again silently; only a fresh one is a new `attempt`. */
export interface Progress {
  phase: "preparing" | "signing" | "sent";
  /** 1 for the first transaction. 2 and up when the network never took the one before. */
  attempt: number;
}

/** Everything a screen may ask of the chain. The fake and the real client both implement it. */
export interface AppChain {
  kind: "test-account" | "freighter" | null;
  market: MarketFacts;
  startTestAccount(onStep: (step: 1 | 2) => void): Promise<Result<Address>>;
  connectFreighter(): Promise<Result<Address>>;
  forget(): void;
  /** The saved secret key while the account is the free test account; null for no account or a wallet. */
  testKey(): string | null;
  /** Called at each step of every signed call, until the returned function is called. */
  onProgress?(listener: (progress: Progress) => void): () => void;
  /** What to draw for a new visitor before the first read has answered. */
  blank?(): Snapshot;
  /** `invited` is an account whose ask is shown too when the public list lacks it. Anything else is ignored. */
  read(invited?: Address | null): Promise<Snapshot>;
  history(): Promise<HistoryEntry[]>;
  faucet(): Promise<Result>;
  borrow(shares: bigint, loan: bigint, term: number): Promise<Result<Address>>;
  ask(shares: bigint, loan: bigint, term: number, fee: bigint): Promise<Result>;
  cancelAsk(): Promise<Result>;
  /** Takes the ask as the visitor saw it, and signs only if the contract would lock cash for exactly that. */
  back(ask: Ask): Promise<Result<Address>>;
  /** Takes the loan the visitor saw, and signs only if it is still the one that would open. */
  draw(loan: Loan): Promise<Result<Address>>;
  repay(loan: Loan): Promise<Result>;
  collectShares(loan: Loan): Promise<Result>;
  close(loan: Loan): Promise<Result>;
  freeze(loan: Loan): Promise<Result>;
  unfreeze(loan: Loan): Promise<Result>;
  takeBack(loan: Loan): Promise<Result>;
  lend(amount: bigint): Promise<Result>;
  takeOut(amount: bigint | "all"): Promise<Result>;
  fundProgramLoan(shares: bigint, loan: bigint, term: number): Promise<Result<Address>>;
  cancelBacking(loan: Loan): Promise<Result>;
  openProgramLoan(loan: Loan): Promise<Result>;
  repayProgramLoan(loan: Loan): Promise<Result>;
  /** Take what the pool lets out of a closed loan's deposit into the loan, on a market whose locked cash works there. */
  release(loan: Loan): Promise<Result>;
  collectBacking(loan: Loan): Promise<Result>;
}
