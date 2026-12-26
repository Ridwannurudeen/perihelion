/** What the drill screen may ask of the drill market, on top of what the app asks of any market. */

import type { Address, AppChain, Loan, Result, Snapshot } from "../chain-types";

const UNIT = 10_000_000n;
/** The loan a visitor tests: 800.00 against 1,000 shares, due in five minutes. */
export const TEST_LOAN = { shares: 1_000n * UNIT, loan: 800n * UNIT, term: 300 } as const;

/** Which of the two things goes wrong with the price. */
export type Path = "falls" | "stops";

export interface DrillState {
  /** This loan's own price with 14 decimals, 0 when stopped, null while the market's 1.00 applies. */
  price: bigint | null;
  until: number;
  /** Blend's auction of this loan is running. */
  auction: boolean;
}

export const CALM: DrillState = { price: null, until: 0, auction: false };

export interface DrillSnapshot extends Snapshot {
  /** Every open loan the snapshot names. */
  drills: Record<Address, DrillState>;
}

export interface DrillChain extends AppChain {
  read(): Promise<DrillSnapshot>;
  /** Test money first if the account holds too few shares, then the test loan. */
  openTestLoan(shares: bigint): Promise<Result<Address>>;
  move(loan: Loan, path: Path): Promise<Result>;
  /** True when Blend's auction started, false when it refused for want of a price. */
  auction(loan: Loan, path: Path): Promise<Result<boolean>>;
  closeDrilled(loan: Loan): Promise<Result>;
}

/** The names of the steps in the visitor's history. The screen finds each step's transaction by them. */
export const LABELS = {
  move: { falls: "Lowered the price", stops: "Stopped the price" },
  auction: { falls: "Started Blend's auction", stops: "Tried Blend's auction" },
  close: "Closed the loan in the drill",
} as const;

export async function openTestLoan(chain: AppChain, shares: bigint): Promise<Result<Address>> {
  if (shares < TEST_LOAN.shares) {
    const money = await chain.faucet();
    if (!money.ok) return money;
  }
  return chain.borrow(TEST_LOAN.shares, TEST_LOAN.loan, TEST_LOAN.term);
}
