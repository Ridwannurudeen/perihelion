import { describe, expect, it } from "vitest";
import { Actions, EVERYTHING, explainRefusal } from "./actions";
import type { Ask, Loan } from "./chain-types";
import { LENT_OUT } from "./invoke";
import { accountId, appMarket, contractFrom, DESK } from "./test-support";

const market = appMarket();
const actions = new Actions(market);
const ME = accountId(5);
const NOW = 1_800_000_000;
const quoted = { escrow: contractFrom("escrow"), quote: contractFrom("quote") } as Loan;
const program = { escrow: contractFrom("escrow"), quote: null } as Loan;

const ASK: Ask = { borrower: accountId(6), shares: 10n, loan: 8n, term: 300, fee: 1n, posted: 7 };

const why = (code: number, contract: string | null, target: "desk" | "escrow" | "quote" | "pool", id: string) =>
  explainRefusal({ code, contract, message: "" }, target, id, market).kind;

describe("the calls behind the buttons", () => {
  it("turns a term into a due time from the ledger's clock", () => {
    expect(actions.borrow(ME, 10n, 8n, 300).args(NOW)).toEqual({
      visitor: ME, shares: 10n, loan: 8n, maturity: BigInt(NOW + 300),
    });
    expect(actions.fundProgramLoan(ME, 10n, 8n, 3600).args(NOW)).toMatchObject({
      maturity: BigInt(NOW + 3600),
    });
    expect(actions.back(ME, ASK).args(NOW)).toMatchObject({ draw_by: BigInt(NOW + 600) });
    expect(actions.ask(ME, 10n, 8n, 300, 1n).args(NOW)).toMatchObject({ term: 300n, fee: 1n });
  });

  it("asks the paid buyer for a person's loan and the escrow for a program loan", () => {
    expect(actions.collectBacking(quoted)).toMatchObject({ contractId: quoted.quote, method: "release" });
    expect(actions.collectBacking(program)).toMatchObject({ contractId: program.escrow, method: "claim" });
    expect(actions.cancelBacking(quoted)).toMatchObject({ contractId: quoted.quote, method: "cancel" });
    expect(actions.cancelBacking(program)).toMatchObject({ contractId: program.escrow, method: "cancel" });
  });

  it("takes everything out with one large amount", () => {
    expect(actions.takeOut(ME, "all").args(NOW)).toMatchObject({
      requests: [{ request_type: 1, address: market.contracts.cash, amount: EVERYTHING }],
    });
    expect(actions.lend(ME, 7n).args(NOW)).toMatchObject({
      requests: [{ request_type: 0, address: market.contracts.cash, amount: 7n }],
    });
  });

  it("locks cash only for the ask as it was shown", () => {
    const step = actions.back(ME, ASK);
    const made = { shares: 10n, loan: 8n, fee: 1n, draw_by: 600n, maturity: 900n };
    expect(step.check!(made)).toBeNull();
    for (const other of [{ shares: 11n }, { loan: 7n }, { fee: 2n }, { maturity: 901n }]) {
      expect(step.check!({ ...made, ...other })).toMatchObject({ kind: "ask-taken" });
    }
    expect(actions.back(ME, { ...ASK, fee: 2n }).key).not.toBe(step.key);
  });

  it("gives different amounts different keys, and the same amounts the same key", () => {
    const key = (loan: bigint) => actions.borrow(ME, 1000n, loan, 300).key;
    expect(key(800n)).toBe(key(800n));
    expect(key(800n)).not.toBe(key(700n));
    expect(actions.lend(ME, 5n).key).not.toBe(actions.takeOut(ME, 5n).key);
  });
});

describe("what a refusal means", () => {
  it("reads the same number by the contract that refused", () => {
    expect(why(5, DESK, "desk", DESK)).toBe("ask-taken");
    expect(why(5, quoted.quote, "quote", quoted.quote!)).toBe("already-ended");
    expect(why(3, quoted.escrow, "escrow", quoted.escrow)).toBe("not-due");
    expect(why(3, DESK, "desk", DESK)).toBe("refused");
    expect(why(10, market.contracts.cash, "pool", market.contracts.pool)).toBe("not-enough");
  });

  it("tells a pool that is lent out from an account that holds too little", () => {
    const step = actions.borrow(ME, 10n, 8n, 300);
    const refusal = { code: 1207, contract: market.contracts.pool, message: "" };
    expect(step.explain(refusal)).toBe(LENT_OUT);
    expect(step.whenLentOut!()).toMatchObject({ contractId: DESK, method: "refill" });
    expect(step.whenLentOut!().whenLentOut).toBeUndefined();
  });

  it("knows a token's and the pool's numbers when the node does not say who refused", () => {
    const alone = (code: number) => ({ code, contract: null, message: "" });
    const step = actions.borrow(ME, 10n, 8n, 300);
    expect(step.explain(alone(13)).detail).toBe("Get test money first.");
    expect(step.explain(alone(1207))).toBe(LENT_OUT);
    expect(step.explain(alone(5)).kind).toBe("ask-taken");
    expect(actions.collectBacking(quoted).explain(alone(11)).kind).toBe("not-due");
  });

  it("sends an account the faucet never filled there first", () => {
    const refusal = { code: 13, contract: market.contracts.share, message: "" };
    const nothing = { kind: "not-enough", detail: "Get test money first." };
    expect(actions.ask(ME, 10n, 8n, 300, 1n).explain(refusal)).toEqual(nothing);
    expect(actions.borrow(ME, 10n, 8n, 300).explain(refusal)).toEqual(nothing);
    const cash = { ...refusal, contract: market.contracts.cash };
    expect(actions.back(ME, ASK).explain(cash)).toEqual(nothing);
    expect(actions.fundProgramLoan(ME, 10n, 8n, 300).explain(cash)).toEqual(nothing);
  });

  it("says when a borrower no longer holds the shares", () => {
    const { detail } = actions.back(ME, ASK).explain({ code: 39, contract: DESK, message: "" });
    expect(detail).toBe("The borrower no longer holds the shares this ask promised.");
  });

  it("tells a backer that a vanished ask is taken", () => {
    const step = actions.back(ME, ASK);
    for (const code of [4, 5]) {
      expect(step.explain({ code, contract: DESK, message: "" }).kind).toBe("ask-taken");
    }
  });

  it("names an error it does not know by its number", () => {
    expect(explainRefusal({ code: 77, contract: null, message: "" }, "desk", DESK, market)).toEqual({
      kind: "refused",
      detail: "The contract refused this (error 77).",
    });
  });
});

describe("a market whose locked cash works in the pool", () => {
  const working = new Actions({ ...market, working: true });

  it("takes a closed loan's deposit out of the pool through the escrow, with the working escrow's own calls", () => {
    const step = working.release(quoted);
    expect(step).toMatchObject({ contractId: quoted.escrow, method: "release", label: "Took the locked cash out of the pool" });
    expect(step.args(NOW)).toEqual({});
    expect(step.spec.funcs().map((fn) => fn.name().toString())).toContain("release");
    expect(actions.release(quoted).spec.funcs().map((fn) => fn.name().toString())).not.toContain("release");
  });

  it("says why the working escrow refused", () => {
    for (const code of [22, 23, 24]) {
      const said = explainRefusal({ code, contract: quoted.escrow, message: "" }, "escrow", quoted.escrow, market);
      expect(said.kind).toBe("refused");
      expect(said.detail).not.toMatch(/error/);
    }
  });

  it("says why the working escrow refused a draw, a program loan's opening or its repayment, which go through the desk", () => {
    const steps = [working.draw(ME, quoted), working.openProgramLoan(ME, program), working.repayProgramLoan(ME, program)];
    for (const step of steps) {
      expect(step.contractId).toBe(DESK);
      for (const code of [22, 23, 24]) {
        const direct = explainRefusal({ code, contract: quoted.escrow, message: "" }, "escrow", quoted.escrow, market);
        // Some nodes name the escrow that refused, some send the number alone.
        for (const contract of [program.escrow, null]) {
          expect(step.explain({ code, contract, message: "" })).toEqual(direct);
        }
      }
    }
    expect(working.draw(ME, quoted).explain({ code: 22, contract: null, message: "" }).detail).toBe(
      "The locked cash is less than the shares let the loan owe before anyone may close it.",
    );
  });

  it("leaves those numbers unread on a market whose escrow cannot send them", () => {
    expect(actions.draw(ME, quoted).explain({ code: 22, contract: null, message: "" }).detail).toBe(
      "The contract refused this (error 22).",
    );
  });
});