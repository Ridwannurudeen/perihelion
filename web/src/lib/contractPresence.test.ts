import { describe, expect, it } from "vitest";
import { contractInstanceKey } from "./contractPresence";

describe("public contract presence key", () => {
  it("encodes a contract instance ledger key without the Stellar SDK", () => {
    expect(
      contractInstanceKey("CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW"),
    ).toBe("AAAABgAAAAFGJQGfY2JcRzO3+cNb/O6KTOrGNzVjkkohYXzcF6qehAAAABQAAAAB");
    expect(contractInstanceKey("not-a-contract")).toBeNull();
    expect(contractInstanceKey("G".concat("A".repeat(55)))).toBeNull();
  });
});
