import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { parseEvidence, verifiedTestnetLoanCount } from "./evidence";
import Status from "../pages/Status";
import sampleEvidence from "./fixtures/evidence-exporter-sample.json";
import localEvidence from "./fixtures/sample-evidence-local.json";
import testnetComplete from "./fixtures/sample-evidence-testnet-complete.json";
import testnetPendingRedemption from "./fixtures/sample-evidence-testnet-redemption-pending.json";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function validEvidence(): Record<string, unknown> {
  return {
    network: "testnet",
    generatedAt: "2026-12-28T12:00:00Z",
    sourceRevision: "abc1234",
    states: { reserve: "applied", demo: "completed" },
    loans: {
      A: {
        status: "recorded",
        verified: true,
        cells: {
          startingCollateral: "20 GATED",
          reservedCash: { display: "20 USDC", verified: true },
          borrowed: { amount: "17", unit: "USDC", display: "17 USDC", verified: true },
          exit: "Repayment",
          borrowerPosition: "Repaid and GATED returned",
          buyerExpenditure: "0 USDC net",
        },
        transactions: [
          {
            label: "Open loan",
            txHash: HASH_A,
            kind: "open",
            network: "testnet",
            verified: true,
          },
        ],
      },
      B: {
        status: "recorded",
        verified: true,
        cells: {
          bidderPosition: "still unauthorized for GATED; holds NOTE",
          backstopLiabilityChange: "+4.2075 USDC debt measured",
          exit: "Liquidation and settlement",
          redemption: "Completed: 17.5 GATED paid",
        },
        transactions: [
          {
            label: "Fill",
            txHash: HASH_B,
            kind: "liquidation",
            network: "testnet",
            verified: true,
          },
        ],
      },
    },
  };
}

describe("generated evidence parser", () => {
  it("counts recorded testnet loans from parsed evidence only", () => {
    expect(verifiedTestnetLoanCount(null)).toBe(0);
    expect(verifiedTestnetLoanCount(parseEvidence(validEvidence()))).toBe(2);
    expect(verifiedTestnetLoanCount(parseEvidence(localEvidence))).toBe(0);
    expect(
      verifiedTestnetLoanCount(
        parseEvidence({
          ...validEvidence(),
          loans: {
            A: { status: "pending" },
            B: { status: "pending" },
          },
        }),
      ),
    ).toBe(0);
  });

  it("keeps missing evidence honestly pending without invented values", () => {
    const view = parseEvidence(null);
    expect(view.loaded).toBe(false);
    expect(view.loans.A.status).toBe("pending");
    expect(view.loans.A.cells).toEqual({});
    expect(view.loans.B.status).toBe("pending");
    expect(view.loans.B.transactions).toEqual([]);
  });

  it("displays only verified values and transactions present in the generated file", () => {
    const data = validEvidence();
    const loans = data.loans as Record<string, Record<string, unknown>>;
    loans.B!.transactions = [
      { label: "Fill", txHash: HASH_B, network: "testnet", verified: true },
    ];
    const view = parseEvidence(data);
    expect(view.loaded).toBe(true);
    expect(view.error).toBeNull();
    expect(view.generatedAt).toBe("2026-12-28T12:00:00Z");
    expect(view.sourceRevision).toBe("abc1234");
    expect(view.network).toBe("testnet");
    expect(view.states).toEqual({ reserve: "applied", demo: "completed" });
    expect(view.loans.A.status).toBe("recorded");
    expect(view.loans.A.cells.startingCollateral).toBe("20 GATED");
    expect(view.loans.A.cells.reservedCash).toBe("20 USDC");
    expect(view.loans.A.cells.borrowed).toBe("17 USDC");
    expect(view.loans.A.cells.redemption).toBeUndefined();
    expect(view.loans.A.transactions[0]).toEqual({
      label: "Open loan",
      txHash: HASH_A,
      kind: "open",
      url: `https://stellar.expert/explorer/testnet/tx/${HASH_A}`,
      network: "testnet",
    });
    expect(view.loans.B.cells.bidderPosition).toContain("unauthorized");
    expect(view.loans.B.transactions).toHaveLength(1);
    expect(view.loans.B.transactions[0]?.url).toBe(
      `https://stellar.expert/explorer/testnet/tx/${HASH_B}`,
    );
  });

  it("respects an explicit pending loan even when fields are present", () => {
    const data = validEvidence();
    const loans = data.loans as Record<string, Record<string, unknown>>;
    loans.A = {
      status: "pending",
      verified: true,
      borrowed: "17 USDC",
      transactions: [{ label: "Open loan", txHash: HASH_A, verified: true }],
    };
    const view = parseEvidence(data);
    expect(view.loaded).toBe(true);
    expect(view.loans.A.status).toBe("pending");
    expect(view.loans.A.cells).toEqual({});
    expect(view.loans.A.transactions).toEqual([]);
  });

  it("requires verified observations before displaying outcomes", () => {
    const data = validEvidence();
    const loans = data.loans as Record<string, Record<string, unknown>>;
    loans.A = {
      status: "recorded",
      cells: {
        borrowed: "17 USDC",
        exit: { display: "Repayment", verification: "simulated" },
      },
      transactions: [
        { label: "Open loan", txHash: HASH_A, verified: false },
      ],
    };
    const view = parseEvidence(data);
    expect(view.loaded).toBe(true);
    expect(view.loans.A.status).toBe("pending");
    expect(view.loans.A.cells).toEqual({});
    expect(view.loans.A.transactions).toEqual([]);
  });

  it("rejects numeric values and unsafe numbers for financial quantities", () => {
    const unsafe = validEvidence();
    const loans = unsafe.loans as Record<string, Record<string, unknown>>;
    loans.A = {
      status: "pending",
      borrowed: 9007199254740993,
    };
    const unsafeView = parseEvidence(unsafe);
    expect(unsafeView.loaded).toBe(false);
    expect(unsafeView.error).toContain("unsafe numeric value");
    expect(unsafeView.loans.A.status).toBe("pending");
    expect(unsafeView.loans.A.cells).toEqual({});

    const numeric = validEvidence();
    const numericLoans = numeric.loans as Record<string, Record<string, unknown>>;
    numericLoans.A = {
      status: "recorded",
      verified: true,
      borrowed: 17,
    };
    const numericView = parseEvidence(numeric);
    expect(numericView.loaded).toBe(false);
    expect(numericView.error).toContain("decimal string");

    const nested = validEvidence();
    const nestedLoans = nested.loans as Record<string, Record<string, unknown>>;
    nestedLoans.A = {
      status: "recorded",
      verified: true,
      borrowed: { display: "17 USDC", amount: 17, verified: true },
    };
    const nestedView = parseEvidence(nested);
    expect(nestedView.loaded).toBe(false);
    expect(nestedView.error).toContain("decimal string");
  });

  it("validates complete financial decimal tokens, grouping and permitted units", () => {
    const malformed = validEvidence();
    const malformedLoans = malformed.loans as Record<string, Record<string, unknown>>;
    malformedLoans.A = {
      status: "recorded",
      verified: true,
      cells: { startingCollateral: "17,, USDC" },
    };
    expect(parseEvidence(malformed).loaded).toBe(false);
    expect(parseEvidence(malformed).error).toContain("decimal string");

    const badGrouping = validEvidence();
    const groupingLoans = badGrouping.loans as Record<string, Record<string, unknown>>;
    groupingLoans.A = {
      status: "recorded",
      verified: true,
      cells: { borrowed: "1,50 USDC" },
    };
    expect(parseEvidence(badGrouping).loaded).toBe(false);

    const badUnit = validEvidence();
    const unitLoans = badUnit.loans as Record<string, Record<string, unknown>>;
    unitLoans.A = {
      status: "recorded",
      verified: true,
      cells: { borrowed: "17 DOLLARS" },
    };
    expect(parseEvidence(badUnit).error).toContain("decimal string");

    const nestedMalformed = validEvidence();
    const nestedLoans = nestedMalformed.loans as Record<string, Record<string, unknown>>;
    nestedLoans.A = {
      status: "recorded",
      verified: true,
      borrowed: { amount: "17,,", unit: "USDC", display: "17 USDC", verified: true },
    };
    expect(parseEvidence(nestedMalformed).loaded).toBe(false);
    expect(parseEvidence(nestedMalformed).error).toContain("decimal string");

    const nestedUnit = validEvidence();
    const nestedUnitLoans = nestedUnit.loans as Record<string, Record<string, unknown>>;
    nestedUnitLoans.A = {
      status: "recorded",
      verified: true,
      borrowed: { amount: "17", unit: "DOLLARS", display: "17 USDC", verified: true },
    };
    expect(parseEvidence(nestedUnit).error).toContain("permitted unit");

    const grouped = validEvidence();
    const groupedLoans = grouped.loans as Record<string, Record<string, unknown>>;
    groupedLoans.A = {
      status: "recorded",
      verified: true,
      cells: { borrowed: "1,700.25 USDC" },
    };
    const groupedView = parseEvidence(grouped);
    expect(groupedView.loaded).toBe(true);
    expect(groupedView.loans.A.cells.borrowed).toBe("1,700.25 USDC");
  });

  it("rejects malformed secondary observation fields and unknown nested cell names", () => {
    const malformedSecondary = validEvidence();
    const secondaryLoans = malformedSecondary.loans as Record<string, Record<string, unknown>>;
    secondaryLoans.A = {
      status: "recorded",
      verified: true,
      borrowed: { display: "17 USDC", value: "17,, USDC", verified: true },
    };
    const secondaryView = parseEvidence(malformedSecondary);
    expect(secondaryView.loaded).toBe(false);
    expect(secondaryView.error).toContain("decimal string");

    const malformedCellContainer = validEvidence();
    const containerLoans = malformedCellContainer.loans as Record<string, Record<string, unknown>>;
    containerLoans.A = {
      status: "recorded",
      verified: true,
      cells: {
        borrowed: {
          amount: "17",
          display: "17 USDC",
          text: "1,50 USDC",
          unit: "USDC",
          verified: true,
        },
      },
    };
    const containerView = parseEvidence(malformedCellContainer);
    expect(containerView.loaded).toBe(false);
    expect(containerView.error).toContain("decimal string");

    for (const container of ["cells", "values", "results"] as const) {
      const unknownNested = validEvidence();
      const unknownLoans = unknownNested.loans as Record<string, Record<string, unknown>>;
      unknownLoans.A = {
        status: "recorded",
        verified: true,
        [container]: { borrowedd: "17 USDC" },
      };
      const unknownView = parseEvidence(unknownNested);
      expect(unknownView.loaded).toBe(false);
      expect(unknownView.error).toContain("unexpected field borrowedd");
    }

    const documented = validEvidence();
    const documentedLoans = documented.loans as Record<string, Record<string, unknown>>;
    documentedLoans.A = {
      status: "recorded",
      verified: true,
      cells: {
        borrowed: {
          amount: "17",
          display: "17 USDC",
          unit: "USDC",
          verified: true,
        },
      },
      backstopLiabilityChange: {
        display: "+4.2075 USDC debt measured",
        verified: true,
      },
    };
    const documentedView = parseEvidence(documented);
    expect(documentedView.loaded).toBe(true);
    expect(documentedView.loans.A.cells.borrowed).toBe("17 USDC");
    expect(documentedView.loans.A.cells.backstopLiabilityChange).toBe(
      "+4.2075 USDC debt measured",
    );
  });

  it("validates every supplied observation field and container before merging", () => {
    const mixedCase = validEvidence();
    const mixedLoans = mixedCase.loans as Record<string, Record<string, unknown>>;
    mixedLoans.A = {
      status: "recorded",
      verified: true,
      cells: {
        borrowed: { display: "17 USDC", Value: "17,, USDC", verified: true },
      },
    };
    const mixedView = parseEvidence(mixedCase);
    expect(mixedView.loaded).toBe(false);
    expect(mixedView.error).toContain("decimal string");

    const malformedUnitCase = validEvidence();
    const unitLoans = malformedUnitCase.loans as Record<string, Record<string, unknown>>;
    unitLoans.A = {
      status: "recorded",
      verified: true,
      cells: {
        borrowed: { display: "17 USDC", Unit: "DOLLARS", verified: true },
      },
    };
    const unitView = parseEvidence(malformedUnitCase);
    expect(unitView.loaded).toBe(false);
    expect(unitView.error).toContain("permitted unit");

    const overriddenContainer = validEvidence();
    const containerLoans = overriddenContainer.loans as Record<string, Record<string, unknown>>;
    containerLoans.A = {
      status: "recorded",
      verified: true,
      cells: { borrowed: "17,, USDC" },
      values: { borrowed: "17 USDC" },
    };
    const containerView = parseEvidence(overriddenContainer);
    expect(containerView.loaded).toBe(false);
    expect(containerView.error).toContain("decimal string");

    const overriddenFlat = validEvidence();
    const flatLoans = overriddenFlat.loans as Record<string, Record<string, unknown>>;
    flatLoans.A = {
      status: "recorded",
      verified: true,
      borrowed: "17,, USDC",
      cells: { borrowed: "17 USDC" },
    };
    const flatView = parseEvidence(overriddenFlat);
    expect(flatView.loaded).toBe(false);
    expect(flatView.error).toContain("decimal string");
  });

  it("rejects conflicting normalized outcome aliases in both orders", () => {
    for (const outcomes of [
      {
        redemption: { status: "failed", txHash: HASH_B, verified: true },
        redeem: { status: "completed", txHash: HASH_B, verified: true },
      },
      {
        redeem: { status: "completed", txHash: HASH_B, verified: true },
        redemption: { status: "failed", txHash: HASH_B, verified: true },
      },
    ]) {
      const data = validEvidence();
      const loans = data.loans as Record<string, Record<string, unknown>>;
      loans.A = {
        status: "recorded",
        verified: true,
        transactions: [
          { label: "Repay", txHash: HASH_A, kind: "repayment", verified: true },
        ],
        outcomes: {
          repayment: { status: "completed", txHash: HASH_A, verified: true },
        },
      };
      loans.B = {
        status: "recorded",
        verified: true,
        transactions: [
          { label: "Liquidate", txHash: HASH_B, kind: "liquidation", verified: true },
          { label: "Redeem", txHash: HASH_B, kind: "redemption", verified: true },
        ],
        outcomes: {
          liquidation: { status: "completed", txHash: HASH_B, verified: true },
          ...outcomes,
        },
      };
      const view = parseEvidence(data);
      expect(view.loaded).toBe(false);
      expect(view.error).toContain("duplicate entry for redemption");
      const rendered = renderToStaticMarkup(
        createElement(Status, { rawEvidence: data }),
      );
      expect(rendered).not.toContain(
        "Validated, matching-network evidence records",
      );
      expect(rendered).toContain("The covered-loan demonstration is pending");
    }
  });

  it.each([
    { verified: false, Verified: true },
    { Verified: true, verified: false },
  ])("WEB-40 rejects conflicting loan verification markers %j", (markers) => {
    const data = validEvidence();
    const loans = data.loans as Record<string, Record<string, unknown>>;
    const redeemHash = "f".repeat(64);
    loans.A = {
      status: "recorded",
      ...markers,
      cells: { borrowed: "17 USDC" },
      transactions: [{ label: "Repay", txHash: HASH_A, kind: "repayment" }],
      outcomes: { repayment: { status: "completed", txHash: HASH_A } },
    };
    loans.B = {
      status: "recorded",
      verified: true,
      transactions: [
        { label: "Liquidate", txHash: HASH_B, kind: "liquidation" },
        { label: "Redeem", txHash: redeemHash, kind: "redemption" },
      ],
      outcomes: {
        liquidation: { status: "completed", txHash: HASH_B },
        redemption: { status: "completed", txHash: redeemHash },
      },
    };
    const view = parseEvidence(data);
    const rendered = renderToStaticMarkup(
      createElement(Status, { rawEvidence: data }),
    );
    expect({
      loaded: view.loaded,
      borrowed: view.loans.A.cells.borrowed,
      pending: rendered.includes("The covered-loan demonstration is pending"),
      recorded: rendered.includes("Validated, matching-network evidence records"),
    }).toEqual({ loaded: false, borrowed: undefined, pending: true, recorded: false });
    expect(view.error).toContain("duplicate");
  });

  it.each([
    ["root network", { Network: "local" }, {}],
    ["root state containers", { readiness: { reserve: "queued" } }, {}],
    ["root loan containers", { Loans: {} }, {}],
    ["root schema version", { schemaVersion: 1, schema_version: 2 }, {}],
    ["root metadata", { Source_Revision: "different" }, {}],
    ["normalized state", { states: { reserve: "queued", Reserve: "applied" } }, {}],
    ["loan status", {}, { state: "pending" }],
    ["loan observation containers", {}, { Cells: { borrowed: "18 USDC" } }],
    ["flat and nested cell aliases", {}, { borrow: "18 USDC" }],
    ["cell aliases within a container", {}, { cells: { borrowed: "17 USDC", Borrow: "18 USDC" } }],
    ["cell aliases across containers", {}, { values: { borrow: { display: "17 USDC", verified: false } } }],
    ["normalized observation unit", {}, { cells: { borrowed: { display: "17 USDC", unit: "USDC", Unit: "NOTE" } } }],
    ["observation display aliases", {}, { cells: { borrowed: { display: "17 USDC", text: "18 USDC" } } }],
    ["observation verification status", {}, { cells: { borrowed: { display: "17 USDC", verification: "live", verificationStatus: "simulated" } } }],
    ["normalized observation verification marker", {}, { cells: { borrowed: { display: "17 USDC", verified: true, Verified: false } } }],
    ["transaction lists", {}, { steps: [] }],
    ["transaction verification status", {}, { transactions: [{ txHash: HASH_A, verification: "live", verificationStatus: "pending" }] }],
    ["transaction network", {}, { transactions: [{ txHash: HASH_A, network: "testnet", Network: "local" }] }],
    ["transaction kind", {}, { transactions: [{ txHash: HASH_A, kind: "repayment", purpose: "open" }] }],
    ["transaction hash", {}, { transactions: [{ txHash: HASH_A, hash: HASH_B }] }],
    ["transaction label", {}, { transactions: [{ txHash: HASH_A, label: "Repay", title: "Open" }] }],
    ["outcome containers", {}, { outcomes: {}, Outcomes: {} }],
    ["outcome status", {}, { outcomes: { repayment: { status: "completed", state: "failed", txHash: HASH_A } } }],
    ["outcome hash", {}, { outcomes: { repayment: { status: "completed", txHash: HASH_A, transaction: HASH_B } } }],
    ["outcome verification status", {}, { outcomes: { repayment: { status: "completed", txHash: HASH_A, verification: "live", Verification_Status: "simulated" } } }],
  ] as const)("rejects duplicate aliases in %s", (_name, rootFields, loanFields) => {
    const data = validEvidence();
    const loans = data.loans as Record<string, Record<string, unknown>>;
    Object.assign(data, rootFields);
    Object.assign(loans.A!, loanFields);
    const view = parseEvidence(data);
    expect(view.loaded).toBe(false);
    expect(view.error).toContain("duplicate");
  });

  it.each([
    { loans: { A: { status: "pending" }, loan_A: { status: "recorded", verified: true, borrowed: "17 USDC" } } },
    { loans: [{ id: "A", status: "pending" }, { id: "Loan A", verified: true, borrowed: "17 USDC" }] },
    { loans: [{ id: "A", name: "B", verified: true, borrowed: "17 USDC" }] },
  ])("rejects ambiguous loan identities %j", ({ loans }) => {
    const view = parseEvidence({ ...validEvidence(), loans });
    expect(view.loaded).toBe(false);
    expect(view.error).toContain("duplicate");
  });

  it("validates the schema version after normalizing its spelling", () => {
    expect(parseEvidence({ ...validEvidence(), schema_version: 1 }).loaded).toBe(true);
    expect(parseEvidence({ ...validEvidence(), schema_version: 2 }).error).toContain("schemaVersion must be 1");
    expect(parseEvidence({ ...validEvidence(), schemaVersion: null }).error).toContain("schemaVersion must be 1");
  });

  it("rejects a loan key and an inner loan identity that name different loans", () => {
    const data = validEvidence();
    const loans = data.loans as Record<string, Record<string, unknown>>;
    loans.A!.id = "Loan B";
    const view = parseEvidence(data);
    expect(view.loaded).toBe(false);
    expect(view.error).toContain("conflicting loan identity");
  });

  it("rejects unknown nested observation fields and outcome kinds", () => {
    const unknownObservation = validEvidence();
    const loans = unknownObservation.loans as Record<string, Record<string, unknown>>;
    loans.A = {
      status: "recorded",
      verified: true,
      borrowed: {
        display: "17 USDC",
        verified: true,
        mystery: "not in the schema",
      },
    };
    const view = parseEvidence(unknownObservation);
    expect(view.loaded).toBe(false);
    expect(view.error).toContain("unexpected observation field");

    const unknownOutcome = validEvidence();
    const outcomeLoans = unknownOutcome.loans as Record<string, Record<string, unknown>>;
    outcomeLoans.A = {
      status: "recorded",
      verified: true,
      outcomes: { mystery: { status: "completed", verified: true } },
    };
    const outcomeView = parseEvidence(unknownOutcome);
    expect(outcomeView.loaded).toBe(false);
    expect(outcomeView.error).toContain("unexpected field");

    const badOutcomeStatus = validEvidence();
    const badStatusLoans = badOutcomeStatus.loans as Record<string, Record<string, unknown>>;
    badStatusLoans.A = {
      status: "recorded",
      verified: true,
      outcomes: { repayment: { status: "sort-of", verified: true } },
    };
    expect(parseEvidence(badOutcomeStatus).error).toContain("invalid status");
  });

  it("rejects malformed schema objects instead of accepting any JSON object", () => {
    expect(parseEvidence("nope").error).toContain("not a JSON object");
    expect(parseEvidence({}).loaded).toBe(false);
    expect(parseEvidence({ loans: {} }).error).toContain("network");
    expect(parseEvidence({ network: "mainnet", loans: {} }).error).toContain(
      "testnet or local",
    );
    expect(
      parseEvidence({ network: "testnet", unexpected: true, loans: {} }).error,
    ).toContain("unexpected field");
    expect(
      parseEvidence({ network: "testnet", loans: "nope" }).error,
    ).toContain("loans");
    expect(
      parseEvidence({
        network: "testnet",
        loans: { A: { status: "recorded", unknownCell: "x" } },
      }).error,
    ).toContain("unexpected field");
    expect(
      parseEvidence({
        network: "testnet",
        loans: { A: { status: "maybe" } },
      }).error,
    ).toContain("invalid status");
  });

  it("does not attach public explorer links to local evidence and rejects conflicting networks", () => {
    const hash = "c".repeat(64);
    const view = parseEvidence({
      network: "local",
      loans: {
        A: {
          status: "recorded",
          verified: true,
          transactions: [{ label: "Local step", txHash: hash }],
        },
      },
    });
    expect(view.loaded).toBe(true);
    expect(view.loans.A.transactions[0]?.url).toBeNull();
    expect(view.loans.A.transactions[0]?.network).toBe("local");
    expect(view.loans.B.status).toBe("pending");

    const conflict = parseEvidence({
      network: "local",
      loans: {
        A: {
          status: "recorded",
          verified: true,
          transactions: [{ label: "Conflict", txHash: hash, network: "testnet" }],
        },
      },
    });
    expect(conflict.loaded).toBe(false);
    expect(conflict.error).toContain("conflicting network");
  });

  it("removes arbitrary URL acceptance and builds only canonical testnet links", () => {
    const arbitrary = parseEvidence({
      network: "testnet",
      loans: {
        A: {
          status: "recorded",
          verified: true,
          transactions: [
            {
              label: "Malicious",
              txHash: HASH_A,
              network: "testnet",
              url: "https://evil.example/phish",
              explorerUrl: "https://evil.example/also",
            },
          ],
        },
      },
    });
    expect(arbitrary.loaded).toBe(true);
    expect(arbitrary.loans.A.transactions[0]?.url).toBe(
      `https://stellar.expert/explorer/testnet/tx/${HASH_A}`,
    );
    expect(arbitrary.loans.A.transactions[0]?.url).not.toContain("evil.example");

    const canonical = parseEvidence({
      network: "testnet",
      loans: {
        A: {
          status: "recorded",
          verified: true,
          transactions: [{ label: "Open loan", txHash: HASH_A }],
        },
      },
    });
    expect(canonical.loaded).toBe(true);
    expect(canonical.loans.A.transactions[0]?.url).toBe(
      `https://stellar.expert/explorer/testnet/tx/${HASH_A}`,
    );
  });

  it("renders the Trace a loan table honestly from verified evidence", () => {
    const rendered = renderToStaticMarkup(
      createElement(Status, { rawEvidence: validEvidence() }),
    );
    expect(rendered).toContain("20 GATED");
    expect(rendered).toContain("17 USDC");
    expect(rendered).toContain(
      `href="https://stellar.expert/explorer/testnet/tx/${HASH_A}"`,
    );
    expect(rendered).toContain("make verify-demo");
    expect(rendered).toContain(
      "receipts, token movements and on-chain state have been checked by the read-only verifier.",
    );
    expect(rendered).not.toContain(
      "not yet on a recorded testnet covered-market run",
    );
    expect(rendered).not.toContain("verifier is");

    const pendingData = validEvidence();
    const loans = pendingData.loans as Record<string, Record<string, unknown>>;
    loans.A = { status: "pending", verified: true, borrowed: "17 USDC" };
    const pendingRendered = renderToStaticMarkup(
      createElement(Status, { rawEvidence: pendingData }),
    );
    expect(pendingRendered).toContain(
      "Pending. No transaction is listed for Loan A yet.",
    );
    expect(pendingRendered).toContain(
      '<td class="trace-pending-cell">Pending</td>',
    );
    expect(pendingRendered).not.toContain("Repaid and GATED returned");
    expect(pendingRendered).toContain(
      "not yet on a recorded testnet covered-market run",
    );

    const invalid = renderToStaticMarkup(
      createElement(Status, {
        rawEvidence: { network: "testnet", loans: { A: { borrowed: 9007199254740993, status: "pending" } } },
      }),
    );
    expect(invalid).toContain("Evidence could not be read");
    expect(invalid).not.toContain('class="trace-recorded"');
  });

  it("renders real exporter output with all four states and no contradiction of a completed run", () => {
    const raw = sampleEvidence as unknown;
    const view = parseEvidence(raw);
    expect(view.loaded).toBe(true);
    expect(view.error).toBeNull();
    expect(view.network).toBe("testnet");
    expect(Object.keys(view.states).sort()).toEqual([
      "authorization",
      "deployment",
      "origination",
      "reserve",
    ]);
    for (const state of Object.values(view.states)) {
      expect(state).not.toMatch(/queued|deploy after|waits on|must authorize/i);
    }
    const rendered = renderToStaticMarkup(
      createElement(Status, { rawEvidence: raw }),
    );
    expect(rendered).toContain("Applied. NOTE");
    expect(rendered).toContain("Deployed live.");
    expect(rendered).toContain("Authorized.");
    expect(rendered).toContain("Originated.");
    expect(rendered).toContain(
      "Validated, matching-network evidence records Loan A repayment",
    );
    expect(rendered).toContain(
      "The loan against 20 GATED was liquidated and settled",
    );
    expect(rendered).toMatch(
      /Backstop liability change<\/th><td[^>]*>Not applicable<\/td><td[^>]*>\+/,
    );
    expect(rendered).not.toContain(">Pending<");
    expect(rendered).not.toContain("Pending · no recorded testnet evidence yet.");
    expect(rendered).not.toContain("not yet on a recorded testnet covered-market run");
    expect(rendered).not.toContain("The team must then apply the reserve");
    expect(rendered).not.toContain("have run on a local network only");
  });

  it("renders complete testnet exporter output without a contradiction or a keeper evidence claim", () => {
    const raw = testnetComplete as unknown;
    const view = parseEvidence(raw);
    expect(view.loaded).toBe(true);
    expect(view.network).toBe("testnet");
    const rendered = renderToStaticMarkup(
      createElement(Status, { rawEvidence: raw }),
    );
    expect(rendered).toContain("Applied. NOTE");
    expect(rendered).toContain("Deployed live.");
    expect(rendered).toContain("Authorized.");
    expect(rendered).toContain("Originated.");
    expect(rendered).toContain(
      "Validated, matching-network evidence records Loan A repayment",
    );
    expect(rendered).toContain(
      "The reserve is applied, the escrow code, governor and cover are deployed",
    );
    expect(rendered).toContain(
      "The covered loan flow is recorded in the verified testnet evidence above.",
    );
    expect(rendered).toContain("The keeper has run on a local network only.");
    expect(rendered).not.toContain(
      "The covered loan flow and keeper are recorded",
    );
    expect(rendered).not.toContain("The team must then apply the reserve");
    expect(rendered).not.toContain("have run on a local network only");
    expect(rendered).not.toContain(
      "not yet on a recorded testnet covered-market run",
    );
    expect(rendered).not.toContain("The covered-loan demonstration is pending");
  });

  it("renders a verified testnet run with pending redemption without contradicting its states", () => {
    const raw = testnetPendingRedemption as unknown;
    const view = parseEvidence(raw);
    expect(view.loaded).toBe(true);
    expect(view.network).toBe("testnet");
    expect(view.states.origination).toContain("is pending");
    const rendered = renderToStaticMarkup(
      createElement(Status, { rawEvidence: raw }),
    );
    expect(rendered).toContain("Applied. NOTE");
    expect(rendered).toContain("Deployed live.");
    expect(rendered).toContain("Authorized.");
    expect(rendered).toContain("Originated.");
    expect(rendered).toContain("The covered-loan demonstration is pending");
    expect(rendered).not.toContain(
      "Validated, matching-network evidence records",
    );
    expect(rendered).toContain(
      "The reserve is applied, the escrow code, governor and cover are deployed",
    );
    expect(rendered).toContain(
      "The covered loan flow is recorded in the verified testnet evidence above.",
    );
    expect(rendered).toContain(
      "receipts, token movements and on-chain state have been checked by the read-only verifier.",
    );
    expect(rendered).not.toContain("The team must then apply the reserve");
    expect(rendered).not.toContain("have run on a local network only");
    expect(rendered).not.toContain(
      "not yet on a recorded testnet covered-market run",
    );
    expect(rendered).not.toContain(
      "The covered loan flow and keeper are recorded",
    );
  });

  it("renders local exporter evidence as pending states, never as testnet states", () => {
    const raw = localEvidence as unknown;
    const view = parseEvidence(raw);
    expect(view.loaded).toBe(true);
    expect(view.network).toBe("local");
    expect(Object.values(view.states).some((state) => state.startsWith("Applied. NOTE"))).toBe(
      true,
    );
    const rendered = renderToStaticMarkup(
      createElement(Status, { rawEvidence: raw }),
    );
    expect(rendered).toContain(
      "Not recorded in the evidence file. Live state is read on the app preview.",
    );
    expect(rendered).toContain(
      "The issuer must authorize the cover on GATED before origination.",
    );
    expect(rendered).toContain(
      "Waits on a pool with a price feed of at least 14 decimals",
    );
    expect(rendered).toContain("The demonstration is pending");
    expect(rendered).toContain("evidence is for local, not testnet");
    expect(rendered).not.toContain("Applied. NOTE");
    expect(rendered).not.toContain("Deployed live.");
    expect(rendered).not.toContain("Authorized. The issuer authorized");
    expect(rendered).not.toContain("Originated. Loan A");
    expect(rendered).toContain(
      "so with these contracts it cannot run a covered loan. Covered loans will run on a new pool with a price feed of at least 14 decimals.",
    );
    expect(rendered).toContain(
      "The covered loan flow and keeper have run on a local network only",
    );
    expect(rendered).not.toContain("The reserve is applied");
    expect(rendered).not.toContain(
      "This recorded testnet run's receipts",
    );
    expect(rendered).toContain(
      "not yet on a recorded testnet covered-market run",
    );
  });

  it("names the issuer controller contract in the mocks note", () => {
    const rendered = renderToStaticMarkup(
      createElement(Status, { rawEvidence: testnetComplete as unknown }),
    );
    expect(rendered).toContain(
      "Testing the issuer controller contract with GATED and the actual cover on testnet remains open.",
    );
    expect(rendered).not.toContain(
      "Testing issuer authorization with GATED and the actual cover on testnet remains open.",
    );
  });

  it("keeps the public Status demonstration pending for complete local evidence", () => {
    const localData = validEvidence();
    localData.network = "local";
    const loans = localData.loans as Record<string, Record<string, unknown>>;
    const repayHash = "e".repeat(64);
    const redeemHash = "f".repeat(64);
    loans.A = {
      status: "recorded",
      verified: true,
      transactions: [
        { label: "Open loan", txHash: HASH_A, kind: "open", verified: true },
        { label: "Repay", txHash: repayHash, kind: "repayment", verified: true },
      ],
      outcomes: {
        repayment: { status: "completed", txHash: repayHash, verified: true },
      },
    };
    loans.B = {
      status: "recorded",
      verified: true,
      transactions: [
        { label: "Liquidate", txHash: HASH_B, kind: "liquidation", verified: true },
        { label: "Redeem", txHash: redeemHash, kind: "redemption", verified: true },
      ],
      outcomes: {
        liquidation: { status: "completed", txHash: HASH_B, verified: true },
        redemption: { status: "completed", txHash: redeemHash, verified: true },
      },
    };
    localData.states = { demo: "completed locally" };
    const parsed = parseEvidence(localData);
    expect(parsed.loaded).toBe(true);
    expect(parsed.network).toBe("local");
    const rendered = renderToStaticMarkup(
      createElement(Status, { rawEvidence: localData }),
    );
    expect(rendered).toContain("The demonstration is pending");
    expect(rendered).toContain("evidence is for local, not testnet");
    expect(rendered).not.toContain(
      "Validated, matching-network evidence records",
    );
    expect(rendered).not.toContain("completed locally");
  });

  it("derives the Status completed-demo state from structured outcomes, not supplied state text", () => {
    const data = validEvidence();
    const loans = data.loans as Record<string, Record<string, unknown>>;
    const repayHash = "e".repeat(64);
    const redeemHash = "f".repeat(64);
    loans.A = {
      status: "recorded",
      verified: true,
      transactions: [
        { label: "Repay", txHash: repayHash, kind: "repayment", verified: true },
      ],
      outcomes: {
        repayment: { status: "completed", txHash: repayHash, verified: true },
      },
    };
    loans.B = {
      status: "recorded",
      verified: true,
      transactions: [
        { label: "Liquidate", txHash: HASH_B, kind: "liquidation", verified: true },
        { label: "Redeem", txHash: redeemHash, kind: "redemption", verified: true },
      ],
      outcomes: {
        liquidation: { status: "completed", txHash: HASH_B, verified: true },
        redemption: { status: "failed", txHash: redeemHash, verified: true },
      },
    };
    data.states = { demo: "FAKE-COMPLETED-TEXT" };
    const failed = renderToStaticMarkup(
      createElement(Status, { rawEvidence: data }),
    );
    expect(failed).toContain("The covered-loan demonstration is pending");
    expect(failed).not.toContain("FAKE-COMPLETED-TEXT");

    const completed = validEvidence();
    const completedLoans = completed.loans as Record<string, Record<string, unknown>>;
    completedLoans.A = {
      status: "recorded",
      verified: true,
      transactions: [
        { label: "Repay", txHash: repayHash, kind: "repayment", verified: true },
      ],
      outcomes: {
        repayment: { status: "completed", txHash: repayHash, verified: true },
      },
    };
    completedLoans.B = {
      status: "recorded",
      verified: true,
      transactions: [
        { label: "Liquidate", txHash: HASH_B, kind: "liquidation", verified: true },
        { label: "Redeem", txHash: redeemHash, kind: "redemption", verified: true },
      ],
      outcomes: {
        liquidation: { status: "completed", txHash: HASH_B, verified: true },
        redemption: { status: "completed", txHash: redeemHash, verified: true },
      },
    };
    completed.states = { demo: "stale pending text" };
    const recorded = renderToStaticMarkup(
      createElement(Status, { rawEvidence: completed }),
    );
    expect(recorded).toContain(
      "Validated, matching-network evidence records Loan A repayment",
    );
    expect(recorded).not.toContain("stale pending text");
  });
});
