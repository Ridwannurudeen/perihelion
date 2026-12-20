import { describe, expect, it } from "vitest";
import { ERROR_TABLES, describeError, errorLabel, type ErrorSource } from "./errors";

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

  it("maps escrow, pool and title-desk codes", () => {
    const notSettleable = describeError("Error(Contract, #3)", {
      sources: ["escrow"],
    });
    expect(notSettleable.short).toBe("EscrowError.NotSettleable (#3)");
    expect(notSettleable.explanation).toContain("maturity");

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

  it("names the two-step redemption errors", () => {
    expect(
      describeError("Error(Contract, #12)", { sources: ["cover"] }).short,
    ).toBe("CoverError.RedeemTooEarly (#12)");
    expect(
      describeError("Error(Contract, #10)", { sources: ["cover"] }).short,
    ).toBe("CoverError.RedeemPending (#10)");
  });
});
