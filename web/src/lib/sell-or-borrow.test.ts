import { expect, it } from "vitest";
import { exampleFee } from "./paid-example";
import { sellOrBorrow } from "./sell-or-borrow";

it("charges the example fee plus the example interest", () => {
  const { borrowCost } = sellOrBorrow(850, 30, null);
  expect(borrowCost).toBeCloseTo(Number(exampleFee(30)) + (850 * 0.05 * 30) / 365, 2);
});

it("counts the extra shares sold to raise the full amount at a loss", () => {
  expect(sellOrBorrow(850, 30, 50).sellCost).toBe(850);
});

it("says sell when a sale is cheaper, borrow when it is dearer or impossible, wait when cash is due today", () => {
  expect(sellOrBorrow(850, 30, 0).answer).toBe("sell");
  expect(sellOrBorrow(850, 30, 10).answer).toBe("borrow");
  expect(sellOrBorrow(850, 90, null)).toMatchObject({ answer: "borrow", sellCost: null });
  expect(sellOrBorrow(850, 0, null).answer).toBe("wait");
});
