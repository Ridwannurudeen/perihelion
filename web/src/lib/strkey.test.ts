import { describe, expect, it } from "vitest";
import { isValidContract, isValidEd25519PublicKey } from "./strkey";

const ACCOUNT = "GDMBNMFJ3TRFLASJ6UGETFME3PJPNKPU24C7KFDBEBPQFG2CI6UC3JG6";
const CONTRACT = "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2";

describe("StrKey validation without the Stellar SDK", () => {
  it("accepts valid account and contract addresses", () => {
    expect(isValidEd25519PublicKey(ACCOUNT)).toBe(true);
    expect(isValidContract(CONTRACT)).toBe(true);
    expect(isValidContract(ACCOUNT)).toBe(false);
    expect(isValidEd25519PublicKey(CONTRACT)).toBe(false);
  });

  it("rejects a changed character, wrong length and non-strings", () => {
    const broken = CONTRACT.slice(0, -1) + "A";
    expect(isValidContract(broken)).toBe(false);
    expect(isValidContract(CONTRACT.slice(0, 55))).toBe(false);
    expect(isValidContract("C" + "0".repeat(55))).toBe(false);
    expect(isValidContract(null)).toBe(false);
    expect(isValidEd25519PublicKey(123)).toBe(false);
  });
});
