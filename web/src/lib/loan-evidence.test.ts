import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import fixture from "./fixtures/loan-evidence-local.json";
import paidFixture from "../../test-fixtures/loan-evidence-paid.json";
import {
  explorerUrlFor,
  parseLoanEvidence,
  type LoanEnding,
  type LoanEvidenceFile,
  type PartyKey,
} from "./loan-evidence";

function clone(): LoanEvidenceFile {
  return JSON.parse(JSON.stringify(fixture)) as LoanEvidenceFile;
}

const SCALE = 10_000_000n;

function toStroops(text: string): bigint {
  const negative = text.startsWith("-");
  const body = negative ? text.slice(1) : text;
  const [whole, fraction = ""] = body.split(".");
  const value =
    BigInt(whole || "0") * SCALE + BigInt((fraction + "0000000").slice(0, 7));
  return negative ? -value : value;
}

function fromStroops(stroops: bigint): string {
  const negative = stroops < 0n;
  const absolute = negative ? -stroops : stroops;
  const whole = absolute / SCALE;
  const fraction = (absolute % SCALE)
    .toString()
    .padStart(7, "0")
    .replace(/0+$/, "");
  return `${negative && absolute !== 0n ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

function makeLendersNegative(data: LoanEvidenceFile, ending: LoanEnding): void {
  const loan = data.loans[ending];
  const borrow = loan.flows.find(
    (flow) =>
      flow.step === "borrow" &&
      flow.from === "lenders" &&
      flow.to === "borrower" &&
      flow.unit === "USDC",
  )!;
  const lendersNet = toStroops(loan.net.lenders!.amounts.USDC!);
  const delta = lendersNet + 1n;
  const newBorrow = toStroops(borrow.amount) + delta;
  borrow.amount = fromStroops(newBorrow);
  loan.facts.find((fact) => fact.id === "borrowed")!.amount = fromStroops(newBorrow);
  const newLenders = lendersNet - delta;
  loan.net.lenders!.amounts.USDC = fromStroops(newLenders);
  loan.facts.find((fact) => fact.id === "lendersNet")!.amount = fromStroops(newLenders);
  loan.net.borrower!.amounts.USDC = fromStroops(
    toStroops(loan.net.borrower!.amounts.USDC!) + delta,
  );
}

function pendingFixture(): LoanEvidenceFile {
  const data = clone();
  const loan = data.loans.liquidated;
  const request = loan.steps.find((step) => step.kind === "redeem_request")!;
  loan.steps = loan.steps.filter((step) => step.kind !== "redeem_complete");
  loan.flows = loan.flows.filter((flow) => flow.step !== "redeem_complete");
  loan.net.bidder!.amounts.GATED = "0";
  loan.net.cover = {
    label: "Redemption pool",
    amounts: { USDC: "0", GATED: "19.8" },
  };
  loan.redemption = {
    status: "pending",
    requestTx: request.txHash,
    readyLedger: request.ledger + 17_280,
    earliestCompletionTime: "2026-12-20T19:48:00Z",
  };
  data.verifier.demo = {
    ...data.verifier.demo,
    result: "PENDING",
    checks: { passed: 1, total: 2 },
    pending: ["redemption_completion"],
  };
  return data;
}

function paidClone(): LoanEvidenceFile {
  return JSON.parse(JSON.stringify(paidFixture)) as LoanEvidenceFile;
}

describe("loan evidence parser", () => {
  it("accepts the clearly named local test fixture", () => {
    const view = parseLoanEvidence(fixture);
    expect(view.status).toBe("ready");
    expect(view.available).toBe(true);
    expect(view.error).toBeNull();
    expect(view.evidence?.network).toBe("local");
    expect(view.evidence?.loans.frozen.steps.map((step) => step.kind)).toEqual([
      "open",
      "authorize",
      "borrow",
      "freeze",
      "settle",
      "claim_cash",
      "reauthorize",
      "claim_shares",
    ]);
    expect(view.evidence?.loans.frozen.net.buyer?.amounts.USDC).toBe(
      "-17.0000076",
    );
    expect(view.evidence?.loans.clawback.net.issuer?.amounts.GATED).toBe("20");
    expect(view.evidence?.quoteLoans).toBeNull();
    expect(view.evidence?.fixtureNote).toContain("mixes two recorded local runs");
    expect(view.evidence?.fixtureNote).toContain("typed in by hand");
    expect(
      view.evidence?.loans.liquidated.facts.find(
        (fact) => fact.id === "backstopAbsorbed",
      )?.amount,
    ).toBe("0.6834");
  });

  it("refuses a repaid, frozen or taken-back loan whose lenders end below zero", () => {
    for (const ending of ["repaid", "frozen", "clawback"] as const) {
      const data = clone();
      makeLendersNegative(data, ending);
      const view = parseLoanEvidence(data);
      expect(view.available, ending).toBe(false);
      expect(view.status, ending).toBe("invalid");
      expect(view.error, ending).toMatch(/lenders\.amounts\.USDC must not be negative|net\.lenders\.USDC must not be negative/);
    }
  });

  it("requires backstopAbsorbed on a liquidation and zero elsewhere", () => {
    const missing = clone();
    missing.loans.liquidated.facts = missing.loans.liquidated.facts.filter(
      (fact) => fact.id !== "backstopAbsorbed",
    );
    expect(parseLoanEvidence(missing).error).toMatch(/missing fact backstopAbsorbed/);

    const nonZero = clone();
    nonZero.loans.repaid.facts.find((fact) => fact.id === "backstopAbsorbed")!.amount =
      "0.1";
    expect(parseLoanEvidence(nonZero).error).toMatch(/backstopAbsorbed must be 0/);

    const negative = clone();
    negative.loans.liquidated.facts.find(
      (fact) => fact.id === "backstopAbsorbed",
    )!.amount = "-0.1";
    expect(parseLoanEvidence(negative).error).toMatch(
      /backstopAbsorbed must not be negative/,
    );
  });

  it("accepts a pending liquidation cover share balance and refuses it elsewhere", () => {
    const pending = pendingFixture();
    const view = parseLoanEvidence(pending);
    expect(view.available).toBe(true);
    expect(view.evidence?.loans.liquidated.redemption).toMatchObject({
      status: "pending",
      readyLedger: 17829,
    });
    expect(view.evidence?.loans.liquidated.net.cover?.amounts.GATED).toBe("19.8");

    const onRepaid = clone();
    onRepaid.loans.repaid.redemption = pending.loans.liquidated.redemption;
    const repaidView = parseLoanEvidence(onRepaid);
    expect(repaidView.error).toMatch(/only allowed on a liquidated loan/);

    const noMarker = pendingFixture();
    noMarker.loans.liquidated = JSON.parse(
      JSON.stringify(pending.loans.liquidated),
    ) as LoanEvidenceFile["loans"]["liquidated"];
    delete noMarker.loans.liquidated.redemption;
    const noMarkerView = parseLoanEvidence(noMarker);
    expect(noMarkerView.available).toBe(false);
    expect(noMarkerView.error).toMatch(/flows leave a balance at cover for GATED/);

    const wrongReady = pendingFixture();
    wrongReady.loans.liquidated.redemption!.readyLedger = 17828;
    expect(parseLoanEvidence(wrongReady).error).toMatch(/plus 17280/);

    const withComplete = pendingFixture();
    withComplete.loans.liquidated.steps.push({
      kind: "redeem_complete",
      label: "Complete redemption",
      time: "2026-12-20T19:43:17Z",
      ledger: 17852,
      txHash: "8".repeat(64),
    });
    expect(parseLoanEvidence(withComplete).error).toMatch(
      /pending but a redeem_complete step is present/,
    );
  });

  it("allows pending only on the liquidated loan and its verifier, together", () => {
    const onlyVerifier = pendingFixture();
    onlyVerifier.loans.liquidated = clone().loans.liquidated;
    expect(parseLoanEvidence(onlyVerifier).error).toMatch(/pending.*without/);

    const onlyLoan = pendingFixture();
    onlyLoan.verifier.demo = clone().verifier.demo;
    expect(parseLoanEvidence(onlyLoan).error).toMatch(/pending.*without/);

    for (const name of ["issuer", "quote"] as const) {
      const other = pendingFixture();
      other.quoteLoans = paidClone().quoteLoans;
      other.verifier.quote = paidClone().verifier.quote;
      other.verifier[name] = { ...other.verifier.demo };
      expect(parseLoanEvidence(other).error, name).toMatch(
        new RegExp(`verifier\\.${name}\\.pending is only allowed on verifier\\.demo`),
      );
    }

    const calledPass = pendingFixture();
    calledPass.verifier.demo.result = "PASS";
    expect(parseLoanEvidence(calledPass).error).toMatch(/result must be PENDING/);
    const calledPending = clone();
    calledPending.verifier.demo.result = "PENDING";
    expect(parseLoanEvidence(calledPending).error).toMatch(/result must be PASS/);
  });

  it("follows the real run's debt from the borrow to the backstop", () => {
    const loan = parseLoanEvidence(fixture).evidence!.loans.liquidated;
    expect(loan.net.lenders?.amounts.USDC).toBe("-0.6833969");
    expect(loan.debt?.map(({ kind, amount }) => [kind, amount])).toEqual([
      ["borrowed", "17"],
      ["moved", "0.6834"],
      ["repaid", "0.1598001"],
      ["repaid", "16.156803"],
    ]);
  });

  it("refuses a backstop amount that contradicts the receipts", () => {
    const setAmount = (data: LoanEvidenceFile, amount: string) => {
      const loan = data.loans.liquidated;
      loan.facts.find((fact) => fact.id === "backstopAbsorbed")!.amount = amount;
    };
    const moved = (data: LoanEvidenceFile) =>
      data.loans.liquidated.debt!.find((entry) => entry.kind === "moved")!;
    const cases: Array<[string, (data: LoanEvidenceFile) => void, RegExp]> = [
      ["zero", (data) => setAmount(data, "0"), /backstop amount does not match/],
      ["999 USDC", (data) => setAmount(data, "999"), /backstop amount does not match/],
      ["one stroop", (data) => setAmount(data, "0.6834001"), /backstop amount does not match/],
      [
        "amount and entry",
        (data) => {
          setAmount(data, "999");
          moved(data).amount = "999";
        },
        /moved amount does not match its debt shares/,
      ],
      [
        "amount, entry and shares",
        (data) => {
          setAmount(data, "0.7834");
          moved(data).amount = "0.7834";
          moved(data).dTokens = "7833998";
        },
        /debt shares do not add up/,
      ],
      [
        "shares moved from the bidder's repayment",
        (data) => {
          setAmount(data, "1.6834002");
          moved(data).amount = "1.6834002";
          moved(data).dTokens = "16833998";
          const paid = data.loans.liquidated.debt![3]!;
          paid.dTokens = "151567990";
          paid.amount = "15.1568028";
        },
        /pool's cash does not match/,
      ],
      [
        "more than was borrowed",
        (data) => {
          const high = "2000000000000000";
          const debt = data.loans.liquidated.debt!;
          for (const entry of debt.slice(1)) entry.dRate = high;
          debt[1]!.dTokens = "169918405";
          debt[1]!.amount = "33983.681";
          debt[2]!.dTokens = "799";
          debt[3]!.dTokens = "80784";
          setAmount(data, "33983.681");
        },
        /more than was borrowed/,
      ],
      ["falling rate", (data) => { moved(data).dRate = "1000000000001"; }, /debt rate went down/],
      ["no entries", (data) => { data.loans.liquidated.debt = []; }, /debt/],
      ["missing entries", (data) => { delete data.loans.liquidated.debt; }, /debt is required/],
      [
        "unknown transaction",
        (data) => { moved(data).txHash = "9".repeat(64); },
        /has no step/,
      ],
      [
        "on another ending",
        (data) => { data.loans.repaid.debt = data.loans.liquidated.debt; },
        /only allowed on a liquidated loan/,
      ],
    ];
    for (const [label, mutate, pattern] of cases) {
      const data = clone();
      mutate(data);
      const view = parseLoanEvidence(data);
      expect(view.available, label).toBe(false);
      expect(view.error, label).toMatch(pattern);
    }
  });

  it("refuses a pool shortfall the moved debt does not explain", () => {
    const data = clone();
    const loan = data.loans.liquidated;
    const paidOut = loan.flows.find(
      (flow) => flow.step === "bidder_withdraw" && flow.from === "lenders",
    )!;
    paidOut.amount = "27.9999999";
    loan.net.lenders!.amounts.USDC = "-7.6833969";
    loan.net.bidder!.amounts.USDC = "-9.156803";
    loan.facts.find((fact) => fact.id === "lendersNet")!.amount = "-7.6833969";
    expect(parseLoanEvidence(data).error).toMatch(/pool's cash does not match/);
  });

  it("requires the export time", () => {
    const data = clone();
    delete (data as Partial<LoanEvidenceFile>).exportedAt;
    expect(parseLoanEvidence(data).error).toMatch(/missing exportedAt/);
  });

  it("rejects net lines changed by equal and opposite amounts", () => {
    const data = clone();
    const repaid = data.loans.repaid;
    repaid.net.borrower!.amounts.USDC = "-0.0000002";
    repaid.net.buyer!.amounts.USDC = "0.0000001";
    const view = parseLoanEvidence(data);
    expect(view.available).toBe(false);
    expect(view.error).toMatch(/does not match the flows/);
  });

  it("rejects flows that leave a balance at escrow or cover", () => {
    const escrow = clone();
    escrow.loans.repaid.flows.push({
      step: "repay",
      from: "escrow",
      to: "buyer",
      amount: "1",
      unit: "USDC",
    });
    expect(parseLoanEvidence(escrow).error).toMatch(
      /flows leave a balance at escrow for USDC/,
    );

    const cover = clone();
    cover.loans.liquidated.flows.push({
      step: "claim",
      from: "cover",
      to: "buyer",
      amount: "1",
      unit: "GATED",
    });
    expect(parseLoanEvidence(cover).error).toMatch(
      /flows leave a balance at cover for GATED/,
    );
  });

  it("rejects a flow from an unknown party", () => {
    const data = clone();
    data.loans.frozen.flows[0]!.from = "not-a-party" as never;
    expect(parseLoanEvidence(data).error).toMatch(/is not a known party/);
  });

  it("keeps a missing file as not run yet and never invents data", () => {
    const view = parseLoanEvidence(null);
    expect(view.status).toBe("missing");
    expect(view.available).toBe(false);
    expect(view.error).toBeNull();
    expect(view.evidence).toBeNull();
  });

  it("rejects an unknown kind, network or ending", () => {
    for (const [label, mutate] of [
      ["kind", (data: LoanEvidenceFile) => { (data as { kind: string }).kind = "other"; }],
      ["network", (data: LoanEvidenceFile) => { (data as { network: string }).network = "mainnet"; }],
      ["ending", (data: LoanEvidenceFile) => { data.loans.frozen.ending = "repaid"; }],
      ["unknown loan", (data: LoanEvidenceFile) => {
        (data.loans as Record<string, unknown>).extra = data.loans.frozen;
      }],
      ["missing loan", (data: LoanEvidenceFile) => {
        delete (data.loans as Partial<Record<string, unknown>>).clawback;
      }],
      ["top-level field", (data: LoanEvidenceFile) => {
        (data as unknown as Record<string, unknown>).extra = true;
      }],
    ] as const) {
      const data = clone();
      mutate(data);
      const view = parseLoanEvidence(data);
      expect(view.available, label).toBe(false);
      expect(view.status, label).toBe("invalid");
      expect(view.error, label).toBeTruthy();
    }
  });

  it("rejects a missing step, bad hash or changed order", () => {
    const missing = clone();
    missing.loans.frozen.steps = missing.loans.frozen.steps.filter(
      (step) => step.kind !== "freeze",
    );
    expect(parseLoanEvidence(missing).error).toMatch(/missing required step freeze/);

    const missingLiquidation = clone();
    missingLiquidation.loans.liquidated.steps =
      missingLiquidation.loans.liquidated.steps.filter(
        (step) => step.kind !== "liquidation",
      );
    expect(parseLoanEvidence(missingLiquidation).error).toMatch(
      /missing required step liquidation/,
    );

    const badHash = clone();
    badHash.loans.frozen.steps[0]!.txHash = "abcd";
    expect(parseLoanEvidence(badHash).error).toMatch(/64 hex/);

    const badWasm = clone();
    badWasm.wasmHashes.cover = "not-a-hash";
    expect(parseLoanEvidence(badWasm).error).toMatch(/64 hex/);

    const swapped = clone();
    const [first, second] = swapped.loans.frozen.steps;
    swapped.loans.frozen.steps[0] = second!;
    swapped.loans.frozen.steps[1] = first!;
    expect(parseLoanEvidence(swapped).error).toMatch(/ledger order|time order/);

    const wrongOrder = clone();
    const freeze = wrongOrder.loans.frozen.steps.find((step) => step.kind === "freeze")!;
    const settle = wrongOrder.loans.frozen.steps.find((step) => step.kind === "settle")!;
    freeze.kind = "settle";
    settle.kind = "freeze";
    const view = parseLoanEvidence(wrongOrder);
    expect(view.available).toBe(false);
  });

  it("rejects altered amounts, totals, flows and facts", () => {
    const cases: Array<[string, (data: LoanEvidenceFile) => void]> = [
      ["fact amount", (data) => { data.loans.frozen.facts[0]!.amount = "21"; }],
      ["flow amount", (data) => { data.loans.frozen.flows[0]!.amount = "21"; }],
      ["net amount", (data) => {
        data.loans.frozen.net.buyer!.amounts.USDC = "-17";
      }],
      ["totals", (data) => { data.loans.frozen.totals.USDC = "1"; }],
      ["clawback flow", (data) => { data.loans.clawback.flows[0]!.amount = "19"; }],
      ["liquidation net", (data) => {
        data.loans.liquidated.net.bidder!.amounts.GATED = "20";
      }],
      ["missing fact", (data) => {
        data.loans.repaid.facts = data.loans.repaid.facts.filter(
          (fact) => fact.id !== "lendersNet",
        );
      }],
    ];
    for (const [label, mutate] of cases) {
      const data = clone();
      mutate(data);
      const view = parseLoanEvidence(data);
      expect(view.available, label).toBe(false);
      expect(view.status, label).toBe("invalid");
      expect(view.error, label).toBeTruthy();
    }
  });

  it("rejects missing roles and verifier results that are not a full pass", () => {
    const roles = clone();
    roles.loans.frozen.roles = roles.loans.frozen.roles.filter(
      (role) => role.role !== "issuer",
    );
    expect(parseLoanEvidence(roles).error).toMatch(/missing role issuer/);

    const failed = clone();
    failed.verifier.demo.result = "FAIL" as "PASS";
    expect(parseLoanEvidence(failed).error).toMatch(/result must be PASS/);

    const offline = clone();
    (offline.verifier.demo as { offline: boolean }).offline = true;
    expect(parseLoanEvidence(offline).error).toMatch(/offline must be false/);

    const unchecked = clone();
    unchecked.verifier.issuer.checks.total = 2;
    expect(parseLoanEvidence(unchecked).error).toMatch(/passed and total/);

    const badRevision = clone();
    badRevision.sourceRevision = "abc";
    expect(parseLoanEvidence(badRevision).error).toMatch(/40-hex/);
  });

  it("validates quote-loans data strictly when it exists", () => {
    const withQuoteData = paidClone();
    const view = parseLoanEvidence(withQuoteData);
    expect(view.available).toBe(true);
    expect(view.evidence?.quoteLoans?.loans.clawback.net.buyer?.amounts.USDC).toBe(
      "-849.8590021",
    );
    expect(view.evidence?.quoteLoans?.loans.repaid.daysQuoted).toBe(1);

    const noVerifier = JSON.parse(JSON.stringify(withQuoteData)) as LoanEvidenceFile;
    delete noVerifier.verifier.quote;
    expect(parseLoanEvidence(noVerifier).error).toMatch(/verifier\.quote/);

    const badTotals = JSON.parse(JSON.stringify(withQuoteData)) as LoanEvidenceFile;
    badTotals.quoteLoans!.loans.clawback.totals.USDC = "1";
    expect(parseLoanEvidence(badTotals).error).toMatch(/does not add up/);

    const badDays = JSON.parse(JSON.stringify(withQuoteData)) as LoanEvidenceFile;
    badDays.quoteLoans!.loans.repaid.daysHeld = -1;
    expect(parseLoanEvidence(badDays).error).toMatch(/daysHeld/);

    const missingEnding = JSON.parse(JSON.stringify(withQuoteData)) as LoanEvidenceFile;
    delete (missingEnding.quoteLoans!.loans as Partial<Record<string, unknown>>).frozen;
    expect(parseLoanEvidence(missingEnding).error).toMatch(/missing frozen/);

    expect(view.evidence?.quoteLoans?.terms).toEqual({
      reserve: { amount: "860.0000000", unit: "USDC" },
      sharePrice: "1.00",
      takeoverPrice: "0.99415",
    });

    const missingTerms = JSON.parse(JSON.stringify(withQuoteData)) as LoanEvidenceFile;
    delete (
      missingTerms.quoteLoans as Partial<NonNullable<LoanEvidenceFile["quoteLoans"]>>
    ).terms;
    expect(parseLoanEvidence(missingTerms).error).toMatch(/quoteLoans is missing terms/);

    const wrongUnit = JSON.parse(JSON.stringify(withQuoteData)) as LoanEvidenceFile;
    wrongUnit.quoteLoans!.terms.reserve.unit = "GATED" as "USDC";
    expect(parseLoanEvidence(wrongUnit).error).toMatch(/reserve\.unit must be USDC/);

    const backwards = JSON.parse(JSON.stringify(withQuoteData)) as LoanEvidenceFile;
    backwards.quoteLoans!.terms.takeoverPrice = "1.01";
    expect(parseLoanEvidence(backwards).error).toMatch(/takeoverPrice must not exceed sharePrice/);
    const invented = paidClone();
    invented.quoteLoans!.terms.takeoverPrice = "0.5";
    expect(parseLoanEvidence(invented).error).toMatch(/takeoverPrice does not match the loan/);

    const noReserve = JSON.parse(JSON.stringify(withQuoteData)) as LoanEvidenceFile;
    noReserve.quoteLoans!.terms.reserve.amount = "-1";
    expect(parseLoanEvidence(noReserve).error).toMatch(/reserve\.amount must be 860/);

    const wrongValue = JSON.parse(JSON.stringify(withQuoteData)) as LoanEvidenceFile;
    wrongValue.quoteLoans!.loans.repaid.valuations[0]!.values.buyer = "0.5";
    expect(parseLoanEvidence(wrongValue).error).toMatch(/must equal net USDC plus GATED/);

    const missingHeld = JSON.parse(JSON.stringify(withQuoteData)) as LoanEvidenceFile;
    delete (missingHeld.quoteLoans!.loans.repaid as unknown as Record<string, unknown>).heldSeconds;
    expect(parseLoanEvidence(missingHeld).error).toMatch(/missing heldSeconds/);

    const badFeePaid = JSON.parse(JSON.stringify(withQuoteData)) as LoanEvidenceFile;
    badFeePaid.quoteLoans!.loans.repaid.feePaid.txHash = "abc";
    expect(parseLoanEvidence(badFeePaid).error).toMatch(/feePaid\.txHash/);
  });

  it("refuses paid loans whose figures cannot belong to the ending they name", () => {
    type Paid = NonNullable<LoanEvidenceFile["quoteLoans"]>;
    const cases: Array<[string, (paid: Paid) => void, RegExp]> = [
      ["net amounts all zero", (paid) => {
        for (const loan of Object.values(paid.loans)) {
          for (const line of Object.values(loan.net)) line.amounts = { USDC: "0", GATED: "0" };
          for (const item of loan.valuations) {
            for (const party of Object.keys(item.values)) {
              item.values[party as "buyer"] = "0";
            }
          }
        }
      }, /repaid\.net does not fit its ending: the buyer's USDC must equal the fee/],
      ["take-back replaced by the repaid loan", (paid) => {
        paid.loans.clawback = {
          ...JSON.parse(JSON.stringify(paid.loans.repaid)),
          feePaid: paid.loans.clawback.feePaid,
          closed: paid.loans.clawback.closed,
          heldSeconds: paid.loans.clawback.heldSeconds,
        };
      }, /clawback\.net does not fit its ending/],
      ["fee of 999", (paid) => {
        paid.loans.repaid.fee.amount = "999";
      }, /repaid\.fee\.amount is not 6\.00% a year/],
      ["buyer 200 down at 0.90", (paid) => {
        const loan = paid.loans.liquidated;
        loan.net.buyer!.amounts.USDC = "-1100";
        loan.net.borrower!.amounts.USDC = "1099.9999897";
      }, /the borrower must keep the 850 USDC loan less the fee/],
      ["26 minutes shown as 300 days", (paid) => {
        paid.loans.frozen.daysHeld = 300;
      }, /frozen\.daysHeld must count each day started/],
      ["reserve of 1,000 with the same fee", (paid) => {
        paid.terms.reserve.amount = "1000";
      }, /reserve\.amount must be 860/],
      ["one fee transaction for all loans", (paid) => {
        for (const loan of Object.values(paid.loans)) loan.feePaid.txHash = "ab".repeat(32);
      }, /is listed for both quoteLoans\.repaid\.feePaid and quoteLoans\.liquidated\.feePaid/],
      ["fee paid after the export", (paid) => {
        paid.loans.repaid.feePaid.at = "2030-01-01T00:00:00Z";
        paid.loans.repaid.closed.at = "2030-01-01T00:34:55Z";
      }, /repaid\.feePaid is dated after the export/],
    ];
    expect(parseLoanEvidence(paidClone()).error).toBeNull();
    for (const [label, mutate, message] of cases) {
      const data = paidClone();
      mutate(data.quoteLoans!);
      expect(parseLoanEvidence(data).error, label).toMatch(message);
    }
  });

  it("reads every field of the full paid export", () => {
    const { frozen, liquidated } = parseLoanEvidence(paidClone()).evidence!.quoteLoans!.loans;
    expect(frozen.heldSeconds).toBe(1560);
    expect(frozen.lockedSeconds).toBe(1584);
    expect(frozen.closed).toEqual(paidFixture.quoteLoans.loans.frozen.closed);
    expect(frozen.failedAttempts).toEqual(paidFixture.quoteLoans.loans.frozen.failedAttempts);
    expect(frozen.untilUnfreeze).toEqual({ USDC: "-849.8590722", frozenShares: "1000.0000000" });
    expect(liquidated).not.toHaveProperty("untilUnfreeze");
    expect(liquidated.valuations.map(({ priceTx }) => priceTx)).toEqual(
      paidFixture.quoteLoans.loans.liquidated.valuations.map(({ priceTx }) => priceTx),
    );

    const neverMade = paidClone();
    neverMade.quoteLoans!.loans.repaid.failedAttempts = [
      { attempt: 1, reason: "quote_never_made", txHash: null },
      { attempt: 2, reason: "closed_by_somebody_else", txHash: "ab".repeat(32) },
    ];
    neverMade.quoteLoans!.loans.clawback.closed.by = "outsider";
    expect(parseLoanEvidence(neverMade).error).toBeNull();
  });

  it("refuses a paid loan that breaks a rule of the full export", () => {
    type Loans = NonNullable<LoanEvidenceFile["quoteLoans"]>["loans"];
    const drop = (value: object, key: string) => {
      delete (value as Record<string, unknown>)[key];
    };
    const hash = "ab".repeat(32);
    const cases: Array<[string, (loans: Loans) => void, RegExp]> = [
      ["no lockedSeconds", (loans) => drop(loans.repaid, "lockedSeconds"), /repaid is missing lockedSeconds/],
      ["no closed", (loans) => drop(loans.repaid, "closed"), /repaid is missing closed/],
      ["no failedAttempts", (loans) => drop(loans.repaid, "failedAttempts"), /repaid is missing failedAttempts/],
      ["no priceTx", (loans) => drop(loans.repaid.valuations[0]!, "priceTx"), /valuations\[0\] is missing priceTx/],
      ["no untilUnfreeze", (loans) => drop(loans.frozen, "untilUnfreeze"), /frozen is missing untilUnfreeze/],
      ["locked for less than it was open", (loans) => {
        loans.repaid.lockedSeconds = loans.repaid.heldSeconds - 1;
      }, /lockedSeconds must be an integer no smaller than heldSeconds/],
      ["locked for part of a second", (loans) => {
        loans.repaid.lockedSeconds += 0.5;
      }, /lockedSeconds must be an integer/],
      ["closed a second later than heldSeconds says", (loans) => {
        loans.frozen.closed.at = "2026-12-24T10:33:37Z";
      }, /frozen\.closed\.at must be heldSeconds after feePaid\.at/],
      ["closed without a real hash", (loans) => {
        loans.frozen.closed.txHash = "abc";
      }, /frozen\.closed\.txHash must be 64 hex/],
      ["closed by an unknown party", (loans) => {
        loans.frozen.closed.by = "issuer" as "stranger";
      }, /closed\.by must be borrower, stranger or outsider/],
      ["repaid by a stranger", (loans) => {
        loans.repaid.closed.by = "stranger";
      }, /repaid\.closed\.by must be borrower on a repaid loan/],
      ["frozen loan closed by the borrower", (loans) => {
        loans.frozen.closed.by = "borrower";
      }, /frozen\.closed\.by must not be borrower/],
      ["extra field in closed", (loans) => {
        Object.assign(loans.frozen.closed, { note: "x" });
      }, /closed has unexpected field note/],
      ["liquidated loan with one valuation", (loans) => {
        loans.liquidated.valuations.pop();
      }, /liquidated\.valuations must have two entries/],
      ["repaid loan with two valuations", (loans) => {
        loans.repaid.valuations.push(loans.repaid.valuations[0]!);
      }, /repaid\.valuations must have one entry/],
      ["valuations in the wrong order", (loans) => {
        loans.liquidated.valuations.reverse();
      }, /valuations\[0\]\.sharePrice must be 0\.90/],
      ["another share price", (loans) => {
        loans.repaid.valuations[0]!.sharePrice = "1.10";
      }, /valuations\[0\]\.sharePrice must be 1\.00/],
      ["price transaction that is no hash", (loans) => {
        loans.repaid.valuations[0]!.priceTx = "abc";
      }, /priceTx must be 64 hex/],
      ["one transaction for both prices", (loans) => {
        loans.liquidated.valuations[0]!.priceTx = loans.liquidated.valuations[1]!.priceTx;
      }, /is listed for both the mock price 1\.00 and the mock price 0\.90/],
      ["two transactions for the price 1.00", (loans) => {
        loans.clawback.valuations[0]!.priceTx = hash;
      }, /clawback names another transaction for the mock price 1\.00/],
      ["attempts with a gap", (loans) => {
        loans.frozen.failedAttempts[0]!.attempt = 2;
      }, /failedAttempts must be numbered from 1 without a gap/],
      ["unknown reason", (loans) => {
        loans.frozen.failedAttempts[0]!.reason = "bad_luck" as "quote_expired";
      }, /reason bad_luck is not possible here/],
      ["reason of another ending", (loans) => {
        loans.frozen.failedAttempts[0]!.reason = "repay_window_missed";
      }, /reason repay_window_missed is not possible here/],
      ["failed attempt without its transaction", (loans) => {
        loans.frozen.failedAttempts[0]!.txHash = null;
      }, /txHash must be null only when the quote was never made/],
      ["transaction for a quote that was never made", (loans) => {
        loans.frozen.failedAttempts[0]!.reason = "quote_never_made";
      }, /txHash must be null only when the quote was never made/],
      ["failed attempt closed by the final close", (loans) => {
        loans.frozen.failedAttempts[0]!.txHash = loans.frozen.closed.txHash;
      }, /is listed for both quoteLoans\.frozen\.closed and quoteLoans\.frozen failed attempt 1/],
      ["one transaction for the draw and the close", (loans) => {
        loans.repaid.closed.txHash = loans.repaid.feePaid.txHash;
      }, /is listed for both quoteLoans\.repaid\.feePaid and quoteLoans\.repaid\.closed/],
      ["untilUnfreeze on another ending", (loans) => {
        loans.repaid.untilUnfreeze = loans.frozen.untilUnfreeze;
      }, /repaid has unexpected field untilUnfreeze/],
      ["other cash until the unfreeze", (loans) => {
        loans.frozen.untilUnfreeze!.USDC = "-849";
      }, /untilUnfreeze\.USDC must equal the buyer's net USDC/],
      ["other frozen shares", (loans) => {
        loans.frozen.untilUnfreeze!.frozenShares = "999";
      }, /untilUnfreeze\.frozenShares must equal the shares the buyer received/],
      ["closed after the export", (loans) => {
        const { closed, feePaid } = loans.frozen;
        closed.at = "2026-12-26T00:00:00Z";
        loans.frozen.heldSeconds = (Date.parse(closed.at) - Date.parse(feePaid.at)) / 1000;
        loans.frozen.lockedSeconds = loans.frozen.heldSeconds;
        loans.frozen.daysHeld = 2;
      }, /frozen\.closed is dated after the export/],
    ];
    for (const [label, mutate, message] of cases) {
      const data = paidClone();
      mutate(data.quoteLoans!.loans);
      expect(parseLoanEvidence(data).error, label).toMatch(message);
    }
  });

  it("refuses consistent paid figures that the exporter can never write", () => {
    type Paid = NonNullable<LoanEvidenceFile["quoteLoans"]>;
    type Loan = Paid["loans"]["repaid"];
    const units = (text: string) => BigInt(Math.round(Number(text) * 1e7));
    const decimal = (value: bigint) => {
      const size = value < 0n ? -value : value;
      return `${value < 0n ? "-" : ""}${size / 10_000_000n}.${String(size % 10_000_000n).padStart(7, "0")}`;
    };
    /** Moves an amount between two parties and works the values out again. */
    const move = (
      loan: Loan,
      from: PartyKey,
      to: PartyKey,
      amount: string,
      unit: "USDC" | "GATED" = "USDC",
    ) => {
      for (const [party, change] of [[from, -units(amount)], [to, units(amount)]] as const) {
        const { amounts } = loan.net[party]!;
        amounts[unit] = decimal(units(amounts[unit]!) + change);
      }
      for (const { sharePrice, values } of loan.valuations) {
        for (const [party, { amounts }] of Object.entries(loan.net)) {
          values[party as PartyKey] = decimal(
            units(amounts.USDC!) + (units(amounts.GATED!) * units(sharePrice)) / 10_000_000n,
          );
        }
      }
      if (loan.untilUnfreeze) {
        const { USDC, GATED } = loan.net.buyer!.amounts;
        loan.untilUnfreeze = { USDC: USDC!, frozenShares: GATED! };
      }
    };
    const openFor = (loan: Loan, seconds: number) => {
      loan.heldSeconds = seconds;
      loan.lockedSeconds = seconds + 20;
      loan.daysHeld = Math.ceil(seconds / 86_400);
      loan.feePaid.at = new Date(Date.parse(loan.closed.at) - seconds * 1000)
        .toISOString()
        .replace(".000Z", "Z");
    };
    const cases: Array<[string, (paid: Paid) => void, RegExp]> = [
      ["share price of 2.00", ({ terms }) => {
        terms.sharePrice = "2.00";
      }, /terms\.sharePrice must be 1\.00/],
      ["liquidated buyer pays 100", ({ loans }) => {
        move(loans.liquidated, "borrower", "buyer", "749.8586404");
      }, /liquidated.*the borrower must keep the 850 USDC loan less the fee/],
      ["frozen buyer pays 100", ({ loans }) => {
        move(loans.frozen, "borrower", "buyer", "749.8590722");
      }, /frozen.*the borrower must keep the 850 USDC loan less the fee/],
      ["frozen loan with 2,000 shares", ({ loans }) => {
        move(loans.frozen, "borrower", "buyer", "1000", "GATED");
      }, /frozen.*the borrower must give up 1000 shares/],
      ["liquidated lenders lose 100", ({ loans }) => {
        move(loans.liquidated, "lenders", "buyer", "100");
      }, /liquidated.*the lenders must gain 0 to 10 USDC/],
      ["repaid lenders gain 50", ({ loans }) => {
        move(loans.repaid, "borrower", "lenders", "50");
      }, /repaid.*the lenders must gain 0 to 10 USDC/],
      ["repaid issuer gains 50", ({ loans }) => {
        move(loans.repaid, "borrower", "issuer", "50");
      }, /repaid.*the issuer must have no USDC/],
      ["repaid loan open for 10 days", ({ loans }) => {
        openFor(loans.repaid, 864_000);
      }, /repaid\.heldSeconds must be less than the days quoted/],
      ["liquidated loan open for exactly its day", ({ loans }) => {
        openFor(loans.liquidated, 86_400);
      }, /liquidated\.heldSeconds must be less than the days quoted/],
      ["cash locked for a year", ({ loans }) => {
        loans.clawback.lockedSeconds = 31_536_000;
      }, /clawback\.lockedSeconds ends after the export/],
      ["invented price source", ({ loans }) => {
        loans.frozen.valuations[0]!.when = "real market price on Stellar mainnet";
      }, /frozen\.valuations\[0\]\.when must be "after the unfreeze"/],
      ["auction loan where the buyer got only part of the shares", ({ loans: { liquidated } }) => {
        move(liquidated, "buyer", "issuer", "100", "GATED");
      }, /liquidated.*the buyer must hold the shares/],
      ["bidder takes the shares", ({ loans: { liquidated } }) => {
        liquidated.net.bidder = { label: "Bidder", amounts: { USDC: "0", GATED: "0" } };
        move(liquidated, "bidder", "buyer", "849.8586404");
        move(liquidated, "buyer", "bidder", "1000", "GATED");
      }, /liquidated\.net has unexpected party bidder/],
      ["NOTE movements", ({ loans: { repaid } }) => {
        for (const line of Object.values(repaid.net)) line.amounts.NOTE = "0";
        repaid.net.buyer!.amounts.NOTE = "500";
        repaid.net.borrower!.amounts.NOTE = "-500";
        repaid.totals.NOTE = "0";
      }, /repaid\.net\.borrower\.amounts has unexpected unit NOTE/],
    ];
    for (const [label, mutate, message] of cases) {
      const data = paidClone();
      mutate(data.quoteLoans!);
      expect(parseLoanEvidence(data).error, label).toMatch(message);
    }
  });

  it("accepts the limits of what the exporter can write", () => {
    const cases: Array<[string, (loans: NonNullable<LoanEvidenceFile["quoteLoans"]>["loans"]) => void]> = [
      ["debt of exactly 850", ({ liquidated: { net, valuations } }) => {
        net.lenders!.amounts.USDC = "0";
        net.buyer!.amounts.USDC = "-849.8586301";
        for (const { values } of valuations) values.lenders = "0";
        valuations[0]!.values.buyer = "50.1413699";
        valuations[1]!.values.buyer = "150.1413699";
      }],
      ["debt of exactly 860", ({ liquidated: { net, valuations } }) => {
        net.lenders!.amounts.USDC = "10";
        net.buyer!.amounts.USDC = "-859.8586301";
        for (const { values } of valuations) values.lenders = "10";
        valuations[0]!.values.buyer = "40.1413699";
        valuations[1]!.values.buyer = "140.1413699";
      }],
      ["repaid a second before the day ends", ({ repaid }) => {
        repaid.heldSeconds = 86_399;
        repaid.lockedSeconds = 86_420;
        repaid.feePaid.at = "2026-12-23T10:08:43Z";
      }],
    ];
    for (const [label, mutate] of cases) {
      const data = paidClone();
      mutate(data.quoteLoans!.loans);
      expect(parseLoanEvidence(data).error, label).toBeNull();
    }
  });

  it("refuses empty, shared and impossible transactions and dates in the main loans", () => {
    const zero = clone();
    zero.loans.frozen.steps[0]!.txHash = "0".repeat(64);
    expect(parseLoanEvidence(zero).error).toMatch(/must not be all zeros/);

    const shared = clone();
    shared.loans.frozen.steps[0]!.txHash = shared.loans.repaid.steps[0]!.txHash;
    expect(parseLoanEvidence(shared).error).toMatch(
      /is listed for both loan repaid and loan frozen/,
    );

    const future = clone();
    for (const step of future.loans.frozen.steps) {
      step.time = step.time.replace("2026", "2030");
    }
    expect(parseLoanEvidence(future).error).toMatch(
      /frozen step open is dated after the runs were last updated/,
    );

    const early = clone();
    early.exportedAt = "2001-01-01T00:00:00Z";
    expect(parseLoanEvidence(early).error).toMatch(/generatedAt is after exportedAt/);

    for (const time of ["2026", "2026-12-23", "2026-12-23T12:00:00", "23 December 2026"]) {
      const loose = clone();
      loose.exportedAt = time;
      expect(parseLoanEvidence(loose).error, time).toMatch(/full ISO timestamp in UTC/);
    }
  });

  it("accepts the documented quote-loans example", () => {
    const doc = readFileSync(
      new URL("../../../docs/quote-loans-format.md", import.meta.url),
      "utf8",
    );
    const example = doc.indexOf("## One valid example");
    const start = doc.indexOf("```json", example);
    const end = doc.indexOf("```", start + 7);
    if (start < 0 || end < 0) {
      throw new Error("quote-loans format doc has no json example");
    }
    const quoteLoans = JSON.parse(
      doc.slice(start + 7, end).trim(),
    ) as LoanEvidenceFile["quoteLoans"];
    const data = clone();
    data.verifier.quote = {
      run: "quote-doc-example",
      result: "PASS",
      offline: false,
      checks: { passed: 1, total: 1 },
    };
    data.quoteLoans = quoteLoans;
    data.exportedAt = paidClone().exportedAt;
    const view = parseLoanEvidence(data);
    expect(view.available).toBe(true);
    expect(view.evidence?.quoteLoans).toEqual(paidClone().quoteLoans);
    expect(view.evidence?.quoteLoans?.terms.takeoverPrice).toBe("0.99415");
  });

  it("builds explorer links only for testnet evidence", () => {
    const local = parseLoanEvidence(fixture).evidence!;
    expect(explorerUrlFor(local, local.loans.frozen.steps[0]!.txHash)).toBeNull();
    const testnet = clone();
    delete testnet.fixtureNote;
    testnet.network = "testnet";
    const view = parseLoanEvidence(testnet);
    expect(view.available).toBe(true);
    const url = explorerUrlFor(
      view.evidence!,
      view.evidence!.loans.frozen.steps[0]!.txHash,
    );
    expect(url).toBe(
      `https://stellar.expert/explorer/testnet/tx/${view.evidence!.loans.frozen.steps[0]!.txHash}`,
    );
  });

  it("refuses to relabel the marked local fixture as testnet", () => {
    const relabelled = clone();
    relabelled.network = "testnet";
    const view = parseLoanEvidence(relabelled);
    expect(view.available).toBe(false);
    expect(view.error).toMatch(/fixtureNote marks local test data/);
  });
});
