import { describe, expect, it } from "vitest";
import { Actions, EVERYTHING, explainRefusal } from "./actions";
import type { Loan } from "./chain-types";
import { accountId, appMarket, contractFrom, DESK } from "./test-support";

const market = appMarket();
const actions = new Actions(market);
const ME = accountId(5);
const NOW = 1_800_000_000;
const quoted = { escrow: contractFrom("escrow"), quote: contractFrom("quote") } as Loan;
const program = { escrow: contractFrom("escrow"), quote: null } as Loan;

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
    expect(actions.back(ME, accountId(6)).args(NOW)).toMatchObject({ draw_by: BigInt(NOW + 600) });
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
    expect(why(1207, market.contracts.pool, "pool", market.contracts.pool)).toBe("not-enough");
  });

  it("tells a backer that a vanished ask is taken", () => {
    const step = actions.back(ME, accountId(6));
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
