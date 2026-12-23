import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import LoanEvidencePage from "./LoanEvidence";
import { headlineFor } from "./lib/loan-evidence-view";
import fixture from "./lib/fixtures/loan-evidence-local.json";
import paidFixture from "../test-fixtures/loan-evidence-paid.json";
import type {
  LoanEnding,
  LoanEvidenceFile,
  LoanFact,
  PartyKey,
  StepKind,
  TokenUnit,
} from "./lib/loan-evidence";

const base = fixture as unknown as LoanEvidenceFile;

function clone(): LoanEvidenceFile {
  return JSON.parse(JSON.stringify(fixture)) as LoanEvidenceFile;
}

function factAmount(ending: LoanEnding, id: LoanFact["id"]): string {
  const fact = base.loans[ending].facts.find((item) => item.id === id);
  if (!fact) throw new Error(`fixture ${ending} is missing fact ${id}`);
  return fact.amount;
}

function netAmount(
  ending: LoanEnding,
  party: PartyKey,
  unit: TokenUnit,
): string {
  return base.loans[ending].net[party]?.amounts[unit] ?? "0";
}

function absAmount(amount: string): string {
  return amount.startsWith("-") ? amount.slice(1) : amount;
}

function keyStepIndex(ending: LoanEnding): number {
  const kind: StepKind =
    ending === "repaid"
      ? "repay"
      : ending === "liquidated"
        ? "liquidation"
        : ending === "frozen"
          ? "freeze"
          : "clawback";
  return base.loans[ending].steps.findIndex((item) => item.kind === kind);
}

function durationForLoan(
  loan: LoanEvidenceFile["loans"][LoanEnding],
): string {
  const start = loan.steps.find((item) => item.kind === "borrow");
  const close =
    loan.steps.find((item) => item.kind === "repay") ??
    loan.steps.find((item) => item.kind === "settle");
  if (!start || !close) throw new Error("fixture is missing borrow or close");
  const totalSeconds = Math.round(
    (Date.parse(close.time) - Date.parse(start.time)) / 1000,
  );
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) {
    return `${seconds} second${seconds === 1 ? "" : "s"}`;
  }
  const rest =
    seconds > 0 ? ` ${seconds} second${seconds === 1 ? "" : "s"}` : "";
  return `${minutes} minute${minutes === 1 ? "" : "s"}${rest}`;
}

function durationFromFile(ending: LoanEnding): string {
  return durationForLoan(base.loans[ending]);
}

function withQuote(source: LoanEvidenceFile): LoanEvidenceFile {
  const quoteLoan = (
    fee: string,
    daysQuoted: number,
    daysHeld: number,
    buyerUsdc: string,
  ) => {
    const borrowerUsdc =
      buyerUsdc.startsWith("-") ? buyerUsdc.slice(1) : buyerUsdc;
    const borrowerValue = buyerUsdc === "0" ? "0" : buyerUsdc.startsWith("-") ? buyerUsdc.slice(1) : `-${buyerUsdc}`;
    return {
      fee: { amount: fee, unit: "USDC" as const },
      daysQuoted,
      daysHeld,
      heldSeconds: daysHeld * 60,
      feePaid: {
        at: "2026-12-23T11:00:00Z",
        txHash: "a".repeat(64),
      },
      net: {
        borrower: { label: "Borrower", amounts: { USDC: borrowerUsdc, GATED: "0" } },
        buyer: { label: "Buyer", amounts: { USDC: buyerUsdc, GATED: "0" } },
        lenders: { label: "Lenders", amounts: { USDC: "0", GATED: "0" } },
        issuer: { label: "Issuer", amounts: { USDC: "0", GATED: "0" } },
      },
      valuations: [
        {
          sharePrice: "1.00",
          when: "in the local test",
          values: {
            borrower: borrowerValue,
            buyer: buyerUsdc,
            lenders: "0",
            issuer: "0",
          },
        },
      ],
      totals: { USDC: "0", GATED: "0" },
    };
  };
  return {
    ...source,
    verifier: {
      ...source.verifier,
      quote: {
        run: "quote-local-test",
        result: "PASS",
        offline: false,
        checks: { passed: 1, total: 1 },
      },
    },
    quoteLoans: {
      terms: {
        reserve: { amount: "860", unit: "USDC" },
        sharePrice: "1.00",
        takeoverPrice: "0.99415",
      },
      loans: {
        repaid: quoteLoan("0.4241096", 3, 3, "0"),
        liquidated: quoteLoan("0.1413699", 1, 1, "0"),
        frozen: quoteLoan("0.1413699", 1, 1, "0"),
        clawback: quoteLoan("0.1413699", 1, 1, "-849.88"),
      },
    },
  };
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

function render(rawEvidence: unknown, initialLoan?: string | null): string {
  return renderToStaticMarkup(
    createElement(LoanEvidencePage, { rawEvidence, initialLoan }),
  );
}

function decode(html: string): string {
  return html.replaceAll("&#x27;", "'").replaceAll("&quot;", '"');
}

describe("loan evidence screen", () => {
  it("says the loans have not run yet and shows what the four endings will cover", () => {
    const html = render(null, "frozen");
    const text = decode(html);
    expect(text).toContain("The loans have not run yet.");
    expect(text).toContain(
      "No verified loan evidence file is loaded.",
    );
    expect(text).toContain(
      "Stellar testnet. Test assets, a mock price, accounts run by our team.",
    );
    expect(text).toContain("What the four loans will show");
    for (const label of ["Repaid", "Liquidated", "Frozen", "Taken back"]) {
      expect(text).toContain(label);
    }
    expect(text).toContain("What is proven today");
    expect(html).toContain('href="/status"');
    expect(html).toContain('href="/security"');
    expect(html).toContain('href="/how-it-works"');
    expect(html).not.toContain("USDC");
    expect(html).not.toContain("loan-tab");
    expect(html.split('<main')[1]).not.toContain("/app?loan=");
    expect(text).not.toMatch(/\b(19|20)\d{2}\b/);
  });

  it("shows not available with no partial result when the file is invalid", () => {
    const html = render({ kind: "loan-evidence" }, "frozen");
    expect(html).toContain("Evidence is not available.");
    expect(html).not.toContain("USDC");
    expect(html).not.toContain("loan-tab");
  });

  it("defaults to the frozen loan, first in the tabs, and shows the local label", () => {
    const html = render(fixture, null);
    const text = decode(html);
    const reserve = factAmount("frozen", "reserve");
    const borrowed = factAmount("frozen", "borrowed");
    const collateral = factAmount("frozen", "collateral");
    const buyerReturned = factAmount("frozen", "buyerReturned");
    const buyerShares = factAmount("frozen", "buyerShares");
    const lendersNet = factAmount("frozen", "lendersNet");
    const buyerNet = absAmount(netAmount("frozen", "buyer", "USDC"));
    const duration = durationFromFile("frozen");

    expect(text).toContain(
      "The issuer froze the shares, a stranger closed the loan, and the lenders were repaid.",
    );
    expect(text).toContain(
      "The shares could not move, so nobody could sell them to repay the loan. It closed anyway, because the buyer's cash was locked before the loan started.",
    );
    expect(html).toContain("Local test data, not Stellar testnet.");
    expect(html).toContain("Test assets, a mock price, accounts run by our team.");
    expect(html).not.toContain('aria-label="Key pages"');
    expect(html).not.toContain("quick-links");
    expect(html).toContain('href="/security"');
    expect(html).toContain('href="/docs"');
    expect(html).toContain('href="/app"');
    const freezeTabStart = html.indexOf('class="loan-tabs"');
    const frozenTab = html.indexOf('href="/app?loan=frozen"', freezeTabStart);
    const repaidTab = html.indexOf('href="/app?loan=repaid"');
    const liquidatedTab = html.indexOf('href="/app?loan=liquidated"');
    const clawbackTab = html.indexOf('href="/app?loan=clawback"');
    expect(frozenTab).toBeGreaterThan(-1);
    expect(frozenTab).toBeLessThan(repaidTab);
    expect(repaidTab).toBeLessThan(liquidatedTab);
    expect(liquidatedTab).toBeLessThan(clawbackTab);
    expect(html).toMatch(/href="\/app\?loan=frozen"[^>]*aria-current="page"/);
    expect(html).not.toContain("https://stellar.expert");
    expect(html).toContain("Local test run. These hashes have no public explorer.");
    expect(html).toContain("Ledger 882");
    expect(html).toContain("The lenders were repaid in full.");

    // Plain step names come from amounts in the file, with the technical
    // label kept as small secondary text.
    expect(text).toContain(`The buyer locks ${reserve} USDC for this loan`);
    expect(text).toContain("The issuer approves this loan's account to hold the shares");
    expect(text).toContain(
      `The borrower puts in ${collateral} shares and receives ${borrowed} USDC`,
    );
    expect(text).toContain("The issuer freezes the shares");
    expect(text).toContain(
      "A stranger closes the loan. The locked cash repays the lenders.",
    );
    expect(text).toContain(`The buyer takes back the unused ${buyerReturned} USDC`);
    expect(text).toContain("The issuer lifts the freeze");
    expect(text).toContain(`The buyer receives the ${buyerShares} shares`);
    for (const step of base.loans.frozen.steps) {
      expect(text).toContain(step.label);
    }

    // The key step is called out once near the top and marked in the list.
    const keyIndex = keyStepIndex("frozen");
    expect(text).toContain(
      `<p class="loan-key-step"><span class="loan-key-step-tag">Key step</span><span>The issuer freezes the shares</span><a href="#loan-step-${keyIndex + 1}">See step ${keyIndex + 1}</a></p>`,
    );
    expect(html.match(/class="loan-step loan-step-key"/g)).toHaveLength(1);
    expect(html).toContain(
      `<li id="loan-step-${keyIndex + 1}" class="loan-step loan-step-key">`,
    );
    expect(text).toContain(`class="loan-step-key-badge">Key step</span>`);

    // Shares are called shares in prose and GATED is explained once.
    expect(text).toContain(
      `The buyer paid ${buyerNet} USDC and received ${buyerShares} shares only after the issuer lifted the freeze. The borrower gave up ${collateral} shares and kept ${borrowed} USDC. The lenders received ${lendersNet} USDC in interest for a loan that lasted ${duration}.`,
    );
    expect(text.split("test shares (GATED)").length - 1).toBe(1);
    expect(text).not.toContain(`lost ${collateral} GATED`);
    expect(text).not.toContain(`received ${buyerShares} GATED`);
    expect(text).toContain("No real issuer, buyer or lender took part. No outside audit was done.");

    // Accounts are closed by default and hold the wallet addresses.
    const accounts = html.match(
      /<details class="loan-section loan-accounts">[\s\S]*?<\/details>/,
    )?.[0];
    expect(accounts).toBeTruthy();
    expect(accounts).not.toContain(" open=");
    expect(accounts).toContain("<summary>Accounts</summary>");
    expect(accounts).toContain(base.loans.frozen.roles[0]!.address);

    expect(html).not.toContain("—");
    expect(html).not.toContain("850.0004272");
  });

  it("renders all four endings with their own headline, why-it-matters and limits", () => {
    const repaid = decode(render(fixture, "repaid"));
    const repaidInterest = absAmount(netAmount("repaid", "borrower", "USDC"));
    expect(repaid).toContain(
      "The borrower repaid the loan, and the lenders were repaid.",
    );
    expect(repaid).toContain(
      "This is one of the two ordinary endings. The borrower repaid the loan and took back the shares.",
    );
    expect(repaid).toContain("The lenders were repaid in full.");
    expect(repaid).toContain(
      `The borrower paid ${repaidInterest} USDC in interest for a loan that lasted ${durationFromFile("repaid")} and got the ${factAmount("repaid", "collateral")} shares back. The pool interest is far below a real market.`,
    );
    expect(repaid).toContain(
      `The borrower repays the loan and takes back the ${factAmount("repaid", "collateral")} shares`,
    );
    expect(repaid.match(/class="loan-step loan-step-key"/g)).toHaveLength(1);

    const liquidated = decode(render(fixture, "liquidated"));
    expect(liquidated).toContain(
      "The price fell, a bidder took over debt and the loan receipt, and the loan closed.",
    );
    expect(liquidated).toContain(
      "The price falls and Blend opens an auction. A bidder takes over debt and the loan receipt. The shares stay out of Blend, and the bidder needs the issuer's approval to receive them.",
    );
    expect(liquidated).not.toContain("shares were sold at auction");
    expect(liquidated).toContain("The loan closed through the liquidation auction.");
    expect(liquidated).toContain(
      `The buyer paid ${factAmount("liquidated", "reserve")} USDC and got back ${factAmount("liquidated", "buyerReturned")} USDC and ${factAmount("liquidated", "buyerShares")} shares. The borrower gave up ${factAmount("liquidated", "collateral")} shares and kept ${factAmount("liquidated", "borrowed")} USDC. The loan was open for ${durationFromFile("liquidated")}.`,
    );
    expect(liquidated).toContain("<th scope=\"row\">Lending pool</th>");
    expect(liquidated).not.toContain("<th scope=\"row\">Lenders</th>");
    expect(liquidated).toContain(
      `The locked cash repaid only its part of the debt, ${absAmount(netAmount("liquidated", "buyer", "USDC"))} USDC. The ${factAmount("liquidated", "backstopAbsorbed")} USDC still owed moved to Blend's backstop, the pool's safety fund, which took on the debt but did not pay it in this loan.`,
    );
    expect(liquidated).toContain(
      `For the lenders, this means the backstop now owes their pool that ${factAmount("liquidated", "backstopAbsorbed")} USDC, and they lose it if the backstop cannot pay.`,
    );
    expect(liquidated).toContain(
      `A stranger closes the loan. The locked cash repays ${absAmount(netAmount("liquidated", "buyer", "USDC"))} USDC of the debt, and Blend's backstop takes on the ${factAmount("liquidated", "backstopAbsorbed")} USDC still owed.`,
    );
    expect(liquidated).toContain(
      "The debt that moved to the backstop comes from the pool's bad-debt record in the closing receipt, converted to USDC at the pool's debt rate in the same receipt.",
    );
    expect(liquidated).toContain("Debt moved to the backstop");
    expect(liquidated).not.toMatch(/safety fund covered|absorbed|locked cash repays the lenders/i);
    expect(liquidated).not.toContain("The lenders were repaid in full.");
    expect(liquidated).toContain("The issuer approves the bidder to hold the shares");
    expect(liquidated).toContain(
      `The bidder puts up ${base.loans.liquidated.flows.find((flow) => flow.step === "bidder_supply")!.amount} USDC for the auction`,
    );
    expect(liquidated.match(/class="loan-step loan-step-key"/g)).toHaveLength(1);

    const frozen = decode(render(fixture, "frozen"));
    expect(frozen).toContain(
      "The issuer froze the shares, a stranger closed the loan, and the lenders were repaid.",
    );
    expect(frozen).toContain(
      "The shares could not move, so nobody could sell them to repay the loan. It closed anyway, because the buyer's cash was locked before the loan started.",
    );

    const clawback = decode(render(fixture, "clawback"));
    expect(clawback).toContain(
      "The issuer took the shares back, a stranger closed the loan, and the lenders were repaid.",
    );
    expect(clawback).toContain(
      "The shares were gone, so there was nothing to sell. It closed anyway, because the buyer's cash was locked before the loan started.",
    );
    expect(clawback).toContain(
      `The buyer lost ${absAmount(netAmount("clawback", "buyer", "USDC"))} USDC and got nothing back.`,
    );
    expect(clawback).toContain(
      `The issuer took back ${factAmount("clawback", "sharesTakenBack")} shares.`,
    );
    expect(clawback).toContain(
      `The borrower gave up ${factAmount("clawback", "collateral")} shares and kept ${factAmount("clawback", "borrowed")} USDC.`,
    );
    expect(clawback).toContain(
      `The stranger paid ${absAmount(netAmount("clawback", "stranger", "USDC"))} USDC to close the loan. That is the interest for a loan that lasted ${durationFromFile("clawback")}.`,
    );
    expect(clawback).toContain("A holder funds the stranger's account");
    expect(clawback).toContain(
      `The issuer takes back the ${factAmount("clawback", "sharesTakenBack")} shares`,
    );
    expect(clawback.match(/class="loan-step loan-step-key"/g)).toHaveLength(1);
  });

  it("reads step amounts, facts and duration from the file", () => {
    const changed = clone();
    const repaid = changed.loans.repaid;
    const openFlow = repaid.flows.find(
      (flow) =>
        flow.step === "open" &&
        flow.from === "buyer" &&
        flow.to === "escrow" &&
        flow.unit === "USDC",
    )!;
    const returnFlow = repaid.flows.find(
      (flow) =>
        flow.step === "repay" &&
        flow.from === "escrow" &&
        flow.to === "buyer" &&
        flow.unit === "USDC",
    )!;
    openFlow.amount = "25";
    returnFlow.amount = "25";
    repaid.facts.find((fact) => fact.id === "reserve")!.amount = "25";
    repaid.facts.find((fact) => fact.id === "buyerReturned")!.amount = "25";
    const html = decode(render(changed, "repaid"));
    expect(html).toContain("The buyer locks 25 USDC for this loan");
    expect(html).not.toContain("The buyer locks 20 USDC for this loan");

    const retimed = clone();
    const frozen = retimed.loans.frozen;
    const shiftSettle = (time: string) =>
      new Date(Date.parse(time) + 4 * 60 * 1000).toISOString().replace(".000Z", "Z");
    for (const step of frozen.steps) {
      if (["settle", "claim_cash", "reauthorize", "claim_shares"].includes(step.kind)) {
        step.time = shiftSettle(step.time);
      }
    }
    const retimedHtml = decode(render(retimed, "frozen"));
    const retimedDuration = durationForLoan(retimed.loans.frozen);
    expect(retimedHtml).toContain(
      `The lenders received ${factAmount("frozen", "lendersNet")} USDC in interest for a loan that lasted ${retimedDuration}.`,
    );
    expect(retimedDuration).not.toBe(durationFromFile("frozen"));
  });

  it("gives the limits and the good news the same card and text size", () => {
    const html = render(fixture, "frozen");
    const good = html.match(/<section class="loan-outcome-card"[^>]*>[\s\S]*?<\/section>/g) ?? [];
    expect(good).toHaveLength(2);
    for (const card of good) {
      expect(card).toContain("loan-outcome-card");
      expect(card).toContain("<p>");
    }
    expect(good[0]).toContain("The lenders were repaid in full.");
    expect(good[1]).toContain(
      `The buyer paid ${absAmount(netAmount("frozen", "buyer", "USDC"))} USDC`,
    );
  });

  it("links testnet steps to the explorer with clear link labels", () => {
    const testnet = clone();
    delete testnet.fixtureNote;
    testnet.network = "testnet";
    const html = render(testnet, "frozen");
    expect(html).toContain(
      "Stellar testnet. Test assets, a mock price, accounts run by our team.",
    );
    const hash = testnet.loans.frozen.steps[0]!.txHash;
    const short = `${hash.slice(0, 10)}…${hash.slice(-8)}`;
    expect(html).toContain(
      `href="https://stellar.expert/explorer/testnet/tx/${hash}"`,
    );
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noreferrer"');
    expect(html).toContain(
      `aria-label="View transaction ${short} on Stellar Expert (opens in a new tab)"`,
    );
    expect(html).toContain(">View transaction<span aria-hidden=\"true\"> ↗</span></a>");
    expect(html).not.toContain("Local test data");
  });

  it("hides the paid buyer table until quote-loans data exists", () => {
    const hidden = render(fixture, "frozen");
    expect(hidden).not.toContain("Paid buyer");
    expect(hidden).not.toContain("Days quoted");
    const shown = render(withQuote(clone()), "frozen");
    expect(shown).toContain("Paid buyer");
    expect(shown).toContain("Fee");
    expect(shown).toContain("Days quoted");
    expect(shown).toContain("Days held");
    expect(shown).toContain("0.4241096 USDC");
    expect(shown).toContain("-849.88 USDC");
    expect(shown).toContain("The lenders were repaid in full.");
    expect(shown).toContain(
      "The buyer was paid 0.14 USDC and lost 849.88 USDC on the taken-back loan. The fee does not price that risk. A real buyer would need a legal claim on the borrower or limits on the issuer.",
    );
    expect(shown).toContain(
      "A buyer locked 860 test USDC in each loan and was paid 0.42 USDC for a 3-day loan, 0.14 USDC for a 1-day loan, 0.14 USDC for a 1-day loan, 0.14 USDC for a 1-day loan.",
    );
    expect(shown).toContain("Full paid figures, seven decimals");
    expect(shown).toContain("Fee paid");
    expect(shown).toContain("A stranger is a separate test account of ours.");
    expect(shown).toContain(
      "If the share price falls about 0.6% (to 0.99415 or lower), anyone can close the loan and the buyer gets all the shares for the debt.",
    );
  });

  it("shows paid cash and shares as separate movements, with two decimals in the table and three valuation lines", () => {
    const html = decode(render(paidFixture, "liquidated"));
    expect(html).toContain("+849.86 USDC, -1,000 GATED");
    expect(html).toContain("-849.86 USDC, +1,000 GATED");
    expect(html).not.toContain("+50.14 USDC, +1,000 GATED");
    expect(html).not.toContain("+50.12 USDC");
    expect(html).toContain(
      "With shares at 0.90, the buyer is ahead by about 50 USDC. With shares at 1.00, by about 150 USDC. After a take-back, the buyer is down by about 850 USDC.",
    );
    expect(html).toContain("Full paid figures, seven decimals");
    expect(html).toContain("0.1413699 USDC");
    expect(html).toContain("1 minute 11 seconds");
    expect(html).toContain("23 Dec 2026, 11:42:00 UTC");
    expect(html).toContain("Our first integration target is WisdomTree's WTGX");
  });

  it("marks a pending redemption with its request transaction and earliest completion time", () => {
    const pending = pendingFixture();
    const html = decode(render(pending, "liquidated"));
    const redemption = pending.loans.liquidated.redemption!;
    expect(html).toContain("Redemption pending");
    expect(html).toContain(redemption.requestTx);
    expect(html).toContain(
      `Earliest completion: about <time dateTime="${redemption.earliestCompletionTime}">20 Dec 2026, 19:48:00 UTC</time>`,
    );
    expect(html).toContain("<th scope=\"row\">Redemption pool</th>");
    expect(html).toContain("+19.8 GATED");
    expect(html).toContain(`from ledger ${redemption.readyLedger}`);
    expect(html).toContain(
      `The request was still waiting when this file was exported on <time dateTime="${pending.exportedAt}">23 Dec 2026, 12:00:00 UTC</time>.`,
    );
    expect(html).toContain("PENDING, 1 of 2 checks passed, waiting for redemption_completion");
  });

  it("does not claim the liquidated paid loan was repaid, and computes the paid-buyer card", () => {
    const quoted = withQuote(clone());
    const liquidated = quoted.quoteLoans!.loans.liquidated;
    liquidated.net.lenders!.amounts.USDC = "-0.14";
    liquidated.net.borrower!.amounts.USDC = "0.14";
    liquidated.valuations[0]!.values.lenders = "-0.14";
    liquidated.valuations[0]!.values.borrower = "0.14";
    const html = decode(render(quoted, "liquidated"));
    expect(html).toContain(
      "The lenders were repaid in full on the repaid, frozen and taken back paid loans.",
    );
    expect(html).toContain("On the liquidated paid loan, the lending pool was -0.14 USDC.");
    expect(html).not.toContain("The lenders were repaid in full.");
  });

  it("shows on every ending when the file was exported", () => {
    for (const ending of ["repaid", "liquidated", "frozen", "clawback"] as const) {
      expect(decode(render(fixture, ending)), ending).toContain(
        'Exported <time dateTime="2026-12-23T12:00:00.000Z">23 Dec 2026, 12:00:00 UTC</time>.',
      );
    }
  });

  it("takes the headline from the lenders' net", () => {
    for (const ending of ["repaid", "frozen", "clawback"] as const) {
      const loan = clone().loans[ending];
      expect(headlineFor(loan)).toMatch(/the lenders were repaid\.$/);
      loan.net.lenders!.amounts.USDC = "-0.0000001";
      expect(headlineFor(loan)).toMatch(/the lenders were not repaid in full\.$/);
    }
  });

  it("does not mention the backstop when no debt moved to it", () => {
    const data = clone();
    const loan = data.loans.liquidated;
    const debt = loan.debt!;
    // The locked cash pays all that was left: 0.8432 USDC.
    loan.debt = [
      debt[0]!,
      { ...debt[2]!, dTokens: "8431998", amount: "0.8432" },
      debt[3]!,
    ];
    const setNet = (party: PartyKey, amount: string) => {
      loan.net[party]!.amounts.USDC = amount;
    };
    loan.flows.find((flow) => flow.step === "settle" && flow.from === "lenders")!.amount = "19.1568";
    loan.flows.find((flow) => flow.step === "claim" && flow.unit === "USDC")!.amount = "19.1568";
    setNet("buyer", "-0.8432");
    setNet("lenders", "0.000003");
    const setFact = (id: LoanFact["id"], amount: string) => {
      loan.facts.find((fact) => fact.id === id)!.amount = amount;
    };
    setFact("buyerReturned", "19.1568");
    setFact("lendersNet", "0.000003");
    setFact("backstopAbsorbed", "0");
    const html = decode(render(data, "liquidated"));
    expect(html).toContain("The locked cash repays the 0.8432 USDC still owed.");
    expect(html.split('<details class="loan-source">')[0]).not.toMatch(/backstop/i);
  });

  it("shows the fixture warning that the local file mixes refused runs", () => {
    const html = decode(render(fixture, "frozen"));
    expect(html).toContain("mixes two recorded local runs");
    expect(html).toContain("typed in by hand");
  });
});
