import { describe, expect, it } from "vitest";
import { classifyActionFailure } from "./perform";
import type { DecodedError } from "./errors";

function decoded(overrides: Partial<DecodedError>): DecodedError {
  return {
    kind: "unknown",
    errorName: "Error",
    short: "Call failed",
    explanation: "The call failed before reaching the chain.",
    raw: "",
    ...overrides,
  };
}

describe("receipt failure classification", () => {
  it("marks a simulation rejection as rejected and a wallet cancel as cancelled", () => {
    const rejected = classifyActionFailure(
      decoded({
        kind: "contract",
        errorName: "NotAllowed",
        short: "NoteError.NotAllowed (#1)",
        explanation: "NOTE refused.",
      }),
      null,
      false,
    );
    expect(rejected.status).toBe("rejected");
    expect(rejected.errorLabel).toBe("NoteError.NotAllowed (#1)");
    expect(rejected.summary).toBe("NOTE refused.");

    const cancelled = classifyActionFailure(
      decoded({
        kind: "wallet",
        errorName: "UserRejected",
        short: "Wallet rejected",
        explanation: "The wallet declined to sign the transaction.",
      }),
      null,
      false,
    );
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.summary).toContain("No transaction was sent");
  });

  it("keeps the hash for a confirmed failure and for unknown confirmation", () => {
    const failed = classifyActionFailure(
      decoded({ kind: "unknown" }),
      { hash: "a".repeat(64), ledger: 42, confirmed: true },
      true,
    );
    expect(failed.status).toBe("failed");
    expect(failed.summary).toContain("failed there");
    expect(failed.errorLabel).toBe("Transaction failed on chain");

    const unknown = classifyActionFailure(
      decoded({ kind: "unknown" }),
      { hash: "b".repeat(64), ledger: null, confirmed: false },
      true,
    );
    expect(unknown.status).toBe("unknown");
    expect(unknown.summary).toContain("may still succeed");
    expect(unknown.summary).toContain("bbbbbbbbbb");
  });

  it("classifies pre-submission errors as not sent unless a hash was already recorded", () => {
    const network = classifyActionFailure(
      decoded({ kind: "wallet", errorName: "NetworkError", short: "Network error" }),
      null,
      false,
    );
    expect(network.status).toBe("failed");

    const afterHash = classifyActionFailure(
      decoded({ kind: "wallet", errorName: "NetworkError", short: "Network error" }),
      null,
      true,
    );
    expect(afterHash.status).toBe("unknown");
    expect(afterHash.summary).toContain("check its hash");
  });
});
