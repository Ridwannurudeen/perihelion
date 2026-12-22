import { describe, expect, it } from "vitest";
import {
  ERROR_TABLES,
  describeError,
  errorLabel,
  redeemCompletionHint,
  registrationHint,
  type ErrorSource,
} from "./errors";

describe("describeError: contract errors from generated bindings", () => {
  it("maps a NOTE code with the note source", () => {
    const decoded = describeError("HostError: Error(Contract, #1)", {
      sources: ["note"],
    });
    expect(decoded.kind).toBe("contract");
    expect(decoded.errorName).toBe("NotAllowed");
    expect(decoded.short).toBe("NoteError.NotAllowed (#1)");
    expect(decoded.explanation).toContain("registered");
  });

  it("maps cover errors and follows source order for overlapping codes", () => {
    const cover = describeError("Error(Contract, #7)", { sources: ["cover"] });
    expect(cover.errorName).toBe("NotAuthorized");
    expect(cover.short).toBe("CoverError.NotAuthorized (#7)");

    const redeemEmpty = describeError("HostError: Error(Contract, #6)", {
      sources: ["note", "cover"],
      sourceOverrides: { 6: "cover" },
    });
    expect(redeemEmpty.source).toBe("cover");
    expect(redeemEmpty.errorName).toBe("ExceedsOutstanding");
    expect(redeemEmpty.explanation).toContain("shared redemption pool");

    const noteZero = describeError("Error(Contract, #6)", {
      sources: ["note", "cover"],
    });
    expect(noteZero.source).toBe("note");
    expect(noteZero.errorName).toBe("ZeroAmount");
    expect(noteZero.explanation).toContain("greater than zero");

    const redeemNoNote = describeError("Error(Contract, #2)", {
      sources: ["note", "cover"],
    });
    expect(redeemNoNote.source).toBe("note");
    expect(redeemNoNote.errorName).toBe("InsufficientBalance");

    const coverInvalidAmount = describeError("Error(Contract, #3)", {
      sources: ["note", "cover"],
      sourceOverrides: { 3: "cover" },
    });
    expect(coverInvalidAmount.source).toBe("cover");
    expect(coverInvalidAmount.errorName).toBe("InvalidAmount");
  });

  it("maps escrow PositionNotEmpty (#20) and LoanMatured (#21) with readable text", () => {
    const position = describeError("Error(Contract, #20)", {
      sources: ["escrow"],
    });
    expect(position.short).toBe("EscrowError.PositionNotEmpty (#20)");
    expect(position.errorName).toBe("PositionNotEmpty");
    expect(position.explanation).toContain("Blend position");

    const matured = describeError("Error(Contract, #21)", {
      sources: ["escrow"],
    });
    expect(matured.short).toBe("EscrowError.LoanMatured (#21)");
    expect(matured.errorName).toBe("LoanMatured");
    expect(matured.explanation).toContain("maturity");
    expect(matured.explanation).toContain("cancel");

    expect(describeError("Error(Contract, #10)", { sources: ["escrow"] }).source).not.toBe(
      "escrow",
    );
  });

  it("maps the cover oracle decimal refusal (#15) with readable text", () => {
    const decoded = describeError("Error(Contract, #15)", { sources: ["cover"] });
    expect(decoded.short).toBe("CoverError.OracleDecimalsTooLow (#15)");
    expect(decoded.explanation).toContain("14");
  });

  it("maps escrow, pool and title-desk codes", () => {
    const notSettleable = describeError("Error(Contract, #3)", {
      sources: ["escrow"],
    });
    expect(notSettleable.short).toBe("EscrowError.NotSettleable (#3)");
    expect(notSettleable.explanation).toContain("maturity");
    expect(notSettleable.explanation).toContain("no Blend debt");
    expect(notSettleable.explanation).not.toContain("no collateral");

    const noteBorrowable = describeError("Error(Contract, #7)", {
      sources: ["escrow"],
    });
    expect(noteBorrowable.errorName).toBe("NoteBorrowable");

    const liquidation = describeError("HostError: Error(Contract, #1211)", {
      sources: ["pool"],
    });
    expect(liquidation.short).toBe("PoolError.InvalidLiquidation (#1211)");

    const unknownEscrow = describeError("Error(Contract, #9101)", {
      sources: ["titleDesk"],
    });
    expect(unknownEscrow.short).toBe("DeskError.UnknownEscrow (#9101)");
  });

  it("maps SAC codes as descriptive errors", () => {
    const trustline = describeError("Error(Contract, #13)", {
      sources: ["sac"],
    });
    expect(trustline.source).toBe("sac");
    expect(trustline.short).toBe("SAC #13 (trustline missing)");
    expect(trustline.errorName).toBe("trustline missing");
  });

  it("falls back when a source order is absent and the code is unique", () => {
    const unique = describeError("Error(Contract, #1211)");
    expect(unique.short).toBe("PoolError.InvalidLiquidation (#1211)");

    const ambiguous = describeError("Error(Contract, #1)");
    expect(ambiguous.errorName).toBe("Contract #1");
    expect(ambiguous.short).toBe("Contract #1");

    const unknown = describeError("Error(Contract, #9999)", {
      sources: ["cover"],
    });
    expect(unknown.errorName).toBe("Contract #9999");
    expect(unknown.explanation).toContain("#9999");
  });

  it("uses a hint when supplied for the explanation only", () => {
    const decoded = describeError("Error(Contract, #1)", {
      sources: ["note"],
      hint: "Custom hint for this call.",
    });
    expect(decoded.short).toBe("NoteError.NotAllowed (#1)");
    expect(decoded.explanation).toBe("Custom hint for this call.");
  });
});

describe("describeError: host and wallet errors", () => {
  it("extracts host Context.InvalidAction from a nested simulation failure", () => {
    const decoded = describeError(
      'Transaction simulation failed: "HostError: Error(Context, InvalidAction)"',
      {
        sources: ["pool"],
        hint: "Blend rejected the NOTE borrow (l_factor is 0).",
      },
    );
    expect(decoded.kind).toBe("host");
    expect(decoded.errorName).toBe("Context.InvalidAction");
    expect(decoded.short).toBe("HostError · Context.InvalidAction");
    expect(decoded.hostType).toBe("Context");
    expect(decoded.hostCode).toBe("InvalidAction");
    expect(decoded.explanation).toBe(
      "Blend rejected the NOTE borrow (l_factor is 0).",
    );
  });

  it("handles other host error types", () => {
    const decoded = describeError("Error(WasmVm, InvalidAction)");
    expect(decoded.kind).toBe("host");
    expect(decoded.errorName).toBe("WasmVm.InvalidAction");
  });

  it("recognises wallet, account and co-signer failures", () => {
    expect(describeError("User declined access").errorName).toBe("UserRejected");
    expect(describeError("Account not found: GABC").errorName).toBe(
      "AccountNotFunded",
    );
    const coSigner = describeError(
      "Missing co-signer: GABCDEF needs to sign this transaction.",
    );
    expect(coSigner.kind).toBe("signer");
    expect(coSigner.errorName).toBe("MissingCoSignature");
    expect(coSigner.explanation).toContain("GABCDEF");
  });

  it("passes through unknown errors without inventing a contract name", () => {
    const decoded = describeError(new Error("something odd happened"));
    expect(decoded.kind).toBe("unknown");
    expect(decoded.errorName).toBe("Error");
    expect(decoded.explanation).toBe("something odd happened");
    expect(errorLabel(new Error("something odd happened"))).toBe("Call failed");
  });
});

describe("every Perihelion contract error has a readable explanation", () => {
  const sources: ErrorSource[] = ["cover", "escrow", "note", "titleDesk"];
  for (const source of sources) {
    it(`covers every ${ERROR_TABLES[source].label} code`, () => {
      for (const [code, name] of Object.entries(ERROR_TABLES[source].names)) {
        const decoded = describeError(`Error(Contract, #${code})`, {
          sources: [source],
        });
        expect(decoded.errorName).toBe(name);
        expect(decoded.explanation).not.toBe(
          `The ${ERROR_TABLES[source].label} rejected the call with ${name}.`,
        );
      }
    });
  }

  it("explains AuctionDecaying as waiting for the stale-auction delete", () => {
    const decoded = describeError("Error(Contract, #8)", {
      sources: ["escrow"],
    });
    expect(decoded.short).toBe("EscrowError.AuctionDecaying (#8)");
    expect(decoded.explanation).toContain("stale");
    expect(decoded.explanation).toContain("del_auction");
    expect(decoded.explanation).toContain("500");
  });

  it("explains TopupTooLow with the whole max top-up pull and refund", () => {
    const decoded = describeError("Error(Contract, #5)", {
      sources: ["escrow"],
    });
    expect(decoded.short).toBe("EscrowError.TopupTooLow (#5)");
    expect(decoded.explanation).toContain("pulls the whole max top-up first");
    expect(decoded.explanation).toContain("refunds the unused part after the call");
    expect(decoded.explanation).not.toContain("which is pulled before the fill");
  });

  it("names the two-step redemption errors", () => {
    expect(
      describeError("Error(Contract, #12)", { sources: ["cover"] }).short,
    ).toBe("CoverError.RedeemTooEarly (#12)");
    expect(
      describeError("Error(Contract, #10)", { sources: ["cover"] }).short,
    ).toBe("CoverError.RedeemPending (#10)");
  });
});

describe("action-specific error attribution", () => {
  const registrationSources = {
    sources: ["cover", "sac"] as const,
    sourceOverrides: { 6: "sac", 9: "sac", 10: "sac", 11: "sac", 13: "sac" } as const,
  };

  it("separates a missing trustline, a deauthorized trustline and an unauthorized holder", () => {
    const missing = describeError("Error(Contract, #13)", registrationSources);
    expect(missing.source).toBe("sac");
    expect(missing.short).toBe("SAC #13 (trustline missing)");
    expect(registrationHint(missing)).toContain("no GATED trustline");
    expect(registrationHint(missing)).toContain("issuer");

    const deauthorized = describeError("Error(Contract, #11)", registrationSources);
    expect(deauthorized.source).toBe("sac");
    expect(registrationHint(deauthorized)).toContain("deauthorized");

    const unauthorized = describeError("Error(Contract, #7)", registrationSources);
    expect(unauthorized.source).toBe("cover");
    expect(unauthorized.short).toBe("CoverError.NotAuthorized (#7)");
    expect(registrationHint(unauthorized)).toContain("has not authorized");
    expect(registrationHint(unauthorized)).not.toEqual(registrationHint(missing));
  });

  it("gives different recovery copy for too early, below minimum and zero payout", () => {
    const cover = { sources: ["cover", "sac"] as const, sourceOverrides: { 13: "cover" } as const };
    const tooEarly = describeError("Error(Contract, #12)", cover);
    expect(redeemCompletionHint(tooEarly, 18_000, 42)).toContain("18,000");
    expect(redeemCompletionHint(tooEarly, 18_000, 42)).toContain("42 ledgers");

    const belowMin = describeError("Error(Contract, #13)", cover);
    expect(belowMin.short).toBe("CoverError.PayoutBelowMin (#13)");
    expect(redeemCompletionHint(belowMin, 18_000, 0)).toContain("below this request's minimum");
    expect(redeemCompletionHint(belowMin, 18_000, 0)).toContain("cancel");

    const zero = describeError("Error(Contract, #14)", cover);
    expect(zero.short).toBe("CoverError.ZeroPayout (#14)");
    expect(redeemCompletionHint(zero, 18_000, 0)).toContain("zero GATED");

    expect(redeemCompletionHint(describeError("Error(Contract, #1)", cover), 1, 0)).toBeUndefined();
  });
});
