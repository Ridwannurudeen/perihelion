/** Every signed call of the app, and what a refusal of each one means. */

import { StrKey } from "@stellar/stellar-sdk";
import type { Spec } from "@stellar/stellar-sdk/contract";
import { Client as EscrowClient, EscrowError } from "../contracts/covered-escrow";
import {
  Client as WorkingEscrowClient,
  EscrowError as WorkingEscrowError,
} from "../contracts/working-escrow";
import { Client as PoolClient, PoolError } from "../contracts/pool";
import type { AppMarket } from "./app-market";
import { Client as DeskClient, DeskError, type LoanRef } from "./bindings/open-desk";
import { Client as QuoteClient, QuoteError } from "./bindings/reserve-quote";
import type { Address, Ask, FailureKind, Loan } from "./chain-types";
import { LABELS } from "./history";
import { LENT_OUT, type Explained, type Refusal, type Step } from "./invoke";
import { clientOptions } from "./reads";

const RELEASE_LABEL = "Took the locked cash out of the pool";

/** How long a borrower has to draw after a backer locks cash. */
export const DRAW_WINDOW_SECONDS = 600;
/** Blend takes out at most what the account holds, so any larger amount means all of it. */
export const EVERYTHING = 10n ** 18n;
const SUPPLY = 0;
const WITHDRAW = 1;

type Codes = Partial<Record<number, Explained>>;

const say = (kind: FailureKind, detail: string): Explained => ({ kind, detail });

const ASK_CHANGED = say("ask-taken", "This ask is not the one you were shown any more.");
const DRAW_CHANGED = say("already-ended", "Another buyer locked cash for you since. Look at the new loan first.");

const DESK: Codes = {
  1: say("refused", "The amounts are outside what this market allows."),
  2: say("refused", "The due time is outside what this market allows."),
  3: say("refused", "You already have an ask waiting. Take it down first."),
  4: say("refused", "There is no ask or backed loan here."),
  5: say("ask-taken", "Someone else backed this loan a moment ago."),
  6: say("refused", "Only the two sides of a loan can do this."),
  8: say("board-full", "The board is full."),
  9: say("refused", "The market does not know this loan."),
  30: say("already-ended", "This loan holds no shares any more."),
  31: say("already-ended", "The shares are not frozen."),
  32: say("not-enough", "The account holds too little for this."),
  33: say("refused", "Test money comes at most once a minute. Wait a moment."),
  34: say("refused", "This account has had all the test money one account can get."),
  35: say("already-ended", "The time to borrow has passed."),
  36: say("already-ended", "The backer took the cash back."),
  37: say("refused", "You cannot back your own ask."),
  38: say("already-ended", "The loan is not at this stage any more."),
  39: say("refused", "The borrower no longer holds the shares this ask promised."),
  40: say("refused", "The pool still has cash to lend."),
};

const ESCROW: Codes = {
  1: say("already-ended", "This loan has already ended."),
  3: say("not-due", "The loan is not due yet."),
  4: say("already-ended", "There is nothing left to collect."),
  5: say("refused", "The locked cash does not cover the debt."),
  6: say("not-enough", "The payment is smaller than the debt."),
  21: say("already-ended", "The due time has passed, so the loan cannot open."),
  // Only the escrow whose locked cash works in the pool has these.
  22: say("refused", "The locked cash is less than the shares let the loan owe before anyone may close it."),
  23: say("refused", "The price feed has no price for the shares or the cash right now. Try again later."),
  24: say("refused", "The pool cannot pay out enough cash to close the loan right now. Try again when it has more."),
};

const QUOTE: Codes = {
  4: say("already-ended", "This backing is not at that stage any more."),
  5: say("already-ended", "The time to borrow has passed."),
  11: say("not-due", "The loan has not ended yet."),
  12: say("already-ended", "There is nothing left to collect."),
};

const TOKEN: Codes = {
  10: say("not-enough", "The account holds too little for this."),
  11: say("refused", "The shares are frozen, so they cannot move."),
  13: say("not-enough", "Get test money first."),
};

const POOL: Codes = {
  10: say("not-enough", "The account has not lent that much."),
  1206: say("refused", "The pool is not taking this right now."),
  1207: LENT_OUT,
};

type Target = "desk" | "escrow" | "quote" | "pool";

const TARGETS: Record<Target, { codes: Codes; names: Partial<Record<number, { message: string }>> }> = {
  desk: { codes: DESK, names: DeskError },
  escrow: { codes: ESCROW, names: { ...EscrowError, ...WorkingEscrowError } },
  quote: { codes: QUOTE, names: QuoteError },
  pool: { codes: POOL, names: PoolError },
};

/** The working escrow's own numbers, which no desk, token or pool uses. */
const WORKING_ONLY: ReadonlySet<number> = new Set([22, 23, 24]);

/**
 * Error numbers repeat between contracts, so the contract that refused decides.
 * Some nodes send the number alone. Then one the called contract does not have
 * came from a contract it called: a token or the pool, or on a market whose
 * locked cash works in the pool, the loan's escrow the desk called.
 */
export function explainRefusal(
  refusal: Refusal,
  target: Target,
  targetId: Address,
  market: AppMarket,
): Explained {
  const { contract, code, message } = refusal;
  if (code === null) return say("refused", message.split("\n")[0]!.slice(0, 200));
  const { desk, pool, cash, share } = market.contracts;
  const token = contract === cash || contract === share;
  // The desk opens and repays a loan through its escrow, a contract the market does not list.
  const behindDesk =
    market.working &&
    target === "desk" &&
    WORKING_ONLY.has(code) &&
    (contract === null || !Object.values(market.contracts).includes(contract));
  if (behindDesk) return ESCROW[code]!;
  const from: Target | null =
    contract === null || contract === targetId
      ? target
      : contract === desk
        ? "desk"
        : contract === pool
          ? "pool"
          : null;
  const codes = token ? TOKEN : from ? TARGETS[from].codes : {};
  const passedOn =
    contract === null && !TARGETS[target].names[code] ? (TOKEN[code] ?? POOL[code]) : undefined;
  const known = codes[code] ?? passedOn;
  if (known) return known;
  const name = from && !token ? TARGETS[from].names[code]?.message : undefined;
  return say("refused", `The contract refused this (${name ?? "error"} ${code}).`);
}

/** The interface is the same at every escrow and every quote; the address is given per call. */
const ANY_CONTRACT = StrKey.encodeContract(new Uint8Array(32));

export class Actions {
  private readonly market: AppMarket;
  private readonly specs: Record<Target, Spec>;

  constructor(market: AppMarket) {
    this.market = market;
    const { desk, pool } = market.contracts;
    this.specs = {
      desk: new DeskClient(clientOptions(market, desk)).spec,
      // The working escrow has every call of the released one, and `release`.
      escrow: (market.working
        ? new WorkingEscrowClient(clientOptions(market, ANY_CONTRACT))
        : new EscrowClient(clientOptions(market, ANY_CONTRACT))
      ).spec,
      quote: new QuoteClient(clientOptions(market, ANY_CONTRACT)).spec,
      pool: new PoolClient(clientOptions(market, pool)).spec,
    };
  }

  private step<T>(
    target: Target,
    contractId: Address,
    method: string,
    args: Step<T>["args"],
    more: {
      key?: string;
      label?: string;
      opensLoan?: boolean;
      check?: Step<T>["check"];
      parse: Step<T>["parse"];
      escrow: Step<T>["escrow"];
      explain?: Codes;
    },
  ): Step<T> {
    return {
      key: `${contractId}.${method}.${more.key ?? ""}`,
      label: more.label ?? LABELS[method as keyof typeof LABELS],
      contractId,
      spec: this.specs[target],
      method,
      args,
      ...(more.opensLoan ? { opensLoan: true } : {}),
      ...(more.check ? { check: more.check } : {}),
      ...(method === "refill" ? {} : { whenLentOut: () => this.refill() }),
      parse: more.parse,
      escrow: more.escrow,
      explain: (refusal) => {
        const own = refusal.contract === null || refusal.contract === contractId;
        const special = own && refusal.code !== null ? more.explain?.[refusal.code] : undefined;
        return special ?? explainRefusal(refusal, target, contractId, this.market);
      },
    };
  }

  /** A desk call that returns nothing. */
  private order(
    method: string,
    args: object,
    escrow: Address | null = null,
    explain: Codes = {},
  ): Step<null> {
    return this.step<null>("desk", this.market.contracts.desk, method, () => args, {
      key: escrow ?? "",
      parse: () => null,
      escrow: () => escrow,
      explain,
    });
  }

  /** A desk call that answers with the loan it made. */
  private opening(
    method: string,
    key: string,
    args: Step<Address>["args"],
    opensLoan: boolean,
    explain: Codes = {},
    check?: (made: LoanRef) => Explained | null,
  ): Step<Address> {
    return this.step<Address>("desk", this.market.contracts.desk, method, args, {
      key,
      opensLoan,
      ...(check ? { check: (native: unknown) => check(native as LoanRef) } : {}),
      parse: (native) => {
        const { escrow } = native as LoanRef;
        if (typeof escrow !== "string") throw new Error("The desk named no loan.");
        return escrow;
      },
      escrow: (escrow) => escrow,
      explain,
    });
  }

  /** Anyone may put more test money in a pool that is almost lent out. */
  private refill(): Step<null> {
    return this.order("refill", {});
  }

  private onEscrow(escrow: Address, method: string, args: object, label?: string): Step<null> {
    return this.step<null>("escrow", escrow, method, () => args, {
      ...(label ? { label } : {}),
      parse: () => null,
      escrow: () => escrow,
    });
  }

  private onQuote(quote: Address, escrow: Address, method: string): Step<null> {
    return this.step<null>("quote", quote, method, () => ({}), {
      parse: () => null,
      escrow: () => escrow,
    });
  }

  private onPool(me: Address, kind: number, amount: bigint, name: "lend" | "take_out"): Step<null> {
    const { pool, cash } = this.market.contracts;
    const requests = [{ request_type: kind, address: cash, amount }];
    return this.step<null>(
      "pool",
      pool,
      "submit",
      () => ({ from: me, spender: me, to: me, requests }),
      { key: `${name}.${amount}`, label: LABELS[name], parse: () => null, escrow: () => null },
    );
  }

  faucet(me: Address): Step<null> {
    return this.order("faucet", { visitor: me });
  }

  borrow(me: Address, shares: bigint, loan: bigint, term: number): Step<Address> {
    return this.opening(
      "borrow",
      `${shares}.${loan}.${term}`,
      (now) => ({ visitor: me, shares, loan, maturity: BigInt(now + term) }),
      true,
    );
  }

  ask(me: Address, shares: bigint, loan: bigint, term: number, fee: bigint): Step<null> {
    return this.order("ask", { visitor: me, shares, loan, term: BigInt(term), fee }, null, {
      5: say("refused", "Someone already locked cash for you. Borrow it first."),
    });
  }

  cancelAsk(me: Address): Step<null> {
    return this.order("cancel_ask", { visitor: me });
  }

  back(me: Address, ask: Ask): Step<Address> {
    const { borrower, shares, loan, term, fee } = ask;
    return this.opening(
      "back",
      `${borrower}.${shares}.${loan}.${term}.${fee}.${ask.posted}`,
      (now) => ({ backer: me, borrower, draw_by: BigInt(now + DRAW_WINDOW_SECONDS) }),
      false,
      { 4: say("ask-taken", "This ask is not there any more.") },
      (made) =>
        made.shares === shares &&
        made.loan === loan &&
        made.fee === fee &&
        made.maturity - made.draw_by === BigInt(term)
          ? null
          : ASK_CHANGED,
    );
  }

  draw(me: Address, { escrow }: Loan): Step<Address> {
    return this.opening(
      "draw",
      escrow,
      () => ({ visitor: me }),
      true,
      {},
      (made) => (made.escrow === escrow ? null : DRAW_CHANGED),
    );
  }

  /** `most` may be more than the debt: the escrow returns the rest in the same transaction. */
  repay(loan: Loan, most: bigint): Step<null> {
    return this.onEscrow(loan.escrow, "repay", { max_amount: most });
  }

  collectShares(loan: Loan): Step<null> {
    return this.onEscrow(loan.escrow, "withdraw_gated", {});
  }

  close(me: Address, loan: Loan): Step<null> {
    return this.onEscrow(loan.escrow, "settle", { caller: me, max_topup: 0n });
  }

  freeze(me: Address, loan: Loan): Step<null> {
    return this.order("freeze", { visitor: me, escrow: loan.escrow }, loan.escrow);
  }

  unfreeze(me: Address, loan: Loan): Step<null> {
    return this.order("unfreeze", { visitor: me, escrow: loan.escrow }, loan.escrow);
  }

  takeBack(me: Address, loan: Loan): Step<null> {
    return this.order("take_back", { visitor: me, escrow: loan.escrow }, loan.escrow);
  }

  lend(me: Address, amount: bigint): Step<null> {
    return this.onPool(me, SUPPLY, amount, "lend");
  }

  takeOut(me: Address, amount: bigint | "all"): Step<null> {
    return this.onPool(me, WITHDRAW, amount === "all" ? EVERYTHING : amount, "take_out");
  }

  fundProgramLoan(me: Address, shares: bigint, loan: bigint, term: number): Step<Address> {
    return this.opening(
      "house_fund",
      `${shares}.${loan}.${term}`,
      (now) => ({ backer: me, shares, loan, maturity: BigInt(now + term) }),
      true,
    );
  }

  cancelBacking(loan: Loan): Step<null> {
    return loan.quote
      ? this.onQuote(loan.quote, loan.escrow, "cancel")
      : this.onEscrow(loan.escrow, "cancel", {});
  }

  openProgramLoan(me: Address, loan: Loan): Step<null> {
    return this.order("house_open", { backer: me, escrow: loan.escrow }, loan.escrow);
  }

  repayProgramLoan(me: Address, loan: Loan): Step<null> {
    return this.order("house_repay", { backer: me, escrow: loan.escrow }, loan.escrow);
  }

  /**
   * On a market whose locked cash works in the pool: take what the pool lets out
   * of a closed loan's deposit into its contract, and pay a closer any fee it is
   * owed. Anyone may. A paid buyer contract collects only cash its loan holds.
   */
  release(loan: Loan): Step<null> {
    return this.onEscrow(loan.escrow, "release", {}, RELEASE_LABEL);
  }

  collectBacking(loan: Loan): Step<null> {
    return loan.quote
      ? this.onQuote(loan.quote, loan.escrow, "release")
      : this.onEscrow(loan.escrow, "claim", {});
  }
}
