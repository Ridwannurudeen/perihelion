import { describe, expect, it } from "vitest";
import fixture from "./fixtures/loan-evidence-local.json";
import { parseLoanEvidenceForBuild } from "./site-build";

const localJson = JSON.stringify(fixture);
const testnetJson = JSON.stringify({
  ...(fixture as Record<string, unknown>),
  network: "testnet",
});

describe("loan evidence build guard", () => {
  it("keeps a missing file as null", () => {
    expect(parseLoanEvidenceForBuild(null, false)).toBeNull();
    expect(parseLoanEvidenceForBuild(null, true)).toBeNull();
  });

  it("refuses malformed or schema-invalid files on a release build", () => {
    expect(() => parseLoanEvidenceForBuild("{ not json", true)).toThrow(
      /loan-evidence\.json is not valid JSON/,
    );
    expect(() => parseLoanEvidenceForBuild("{}", true)).toThrow(
      /loan-evidence\.json fails the loan evidence schema/,
    );
  });

  it("never ships a local-network file as testnet evidence in a release build", () => {
    expect(() => parseLoanEvidenceForBuild(localJson, true)).toThrow(
      /local, not testnet.*local-network file must never appear as testnet evidence/s,
    );
    expect(parseLoanEvidenceForBuild(localJson, false)).toMatchObject({
      network: "local",
    });
  });

  it("accepts complete testnet loan evidence on a release build", () => {
    expect(parseLoanEvidenceForBuild(testnetJson, true)).toMatchObject({
      network: "testnet",
      kind: "loan-evidence",
    });
  });

  it("keeps malformed JSON as missing outside release builds", () => {
    expect(parseLoanEvidenceForBuild("{ not json", false)).toBeNull();
  });
});
