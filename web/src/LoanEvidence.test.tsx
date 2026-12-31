import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  afterEach(() => vi.unstubAllGlobals());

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
    for (const label of ["Repaid", "Auctioned", "Frozen", "Taken back"]) {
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

  it("opens the borrow page from the header when the practice market is built", () => {
    vi.stubGlobal("__SANDBOX_AVAILABLE__", true);
    const html = render(fixture, null);
    expect(html).toContain('href="/app">Open app</a>');
    expect(html).not.toContain("Loan console");
  });

  it("defaults to the frozen loan, first in the tabs, and shows the local label", () => {
    const html = render(fixture, null);
    const text = decode(html);
    const duration = durationFromFile("frozen");

    expect(text).toContain(
      "The issuer froze the shares, a separate test account closed the loan, and the lenders were repaid.",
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
    expect(html).toContain('href="/app">Loan console</a>');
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
    expect(text).toContain("The buyer locks 20 USDC for this loan");
    expect(text).toContain(
      "The issuer's controller contract approves this loan's account to hold the shares",
    );
    expect(text).toContain("The borrower puts in 20 shares and receives 17 USDC");
    expect(text).toContain("The issuer freezes the shares");
    expect(text).toContain(
      "The loan is due. A separate test account closes it, and the locked cash repays the lenders.",
    );
    expect(text).toContain("The buyer takes back the unused 3.00 USDC");
    expect(text).toContain("The issuer lifts the freeze");
    expect(text).toContain("The buyer receives the 20 shares");
    for (const step of base.loans.frozen.steps) {
      expect(text).toContain(
        step.label.replace("Stranger", "Separate test account"),
      );
    }
    expect(text).not.toMatch(/stranger/i);

    // The key step is marked once, in the list.
    const keyIndex = keyStepIndex("frozen");
    expect(html.match(/class="loan-step loan-step-key"/g)).toHaveLength(1);
    expect(html).toContain(
      `<li id="loan-step-${keyIndex + 1}" class="loan-step loan-step-key">`,
    );
    expect(text).toContain(`class="loan-step-key-badge">Key step</span>`);

    // Shares are called shares in prose and GATED is explained once.
    expect(text).toContain(
      `The buyer paid 17.00 USDC and received 20 shares after the issuer lifted the freeze. The borrower kept 17 USDC and gave up 20 shares. The lenders earned less than 0.01 USDC in ${duration}.`,
    );
    expect(text.split("test shares (GATED)").length - 1).toBe(1);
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
    expect(repaid).toContain(
      "The borrower repaid the loan, and the lenders were repaid.",
    );
    expect(repaid).toContain(
      "This is one of the two ordinary endings. The borrower repaid the loan and took back the shares.",
    );
    expect(repaid).toContain("The lenders were repaid in full.");
    expect(repaid).toContain(
      `The borrower paid less than 0.01 USDC in interest for a loan that lasted ${durationFromFile("repaid")} and got the 20 shares back. The pool interest is far below a real market.`,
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
      `The buyer paid 20 USDC and got back 19.84 USDC and 0.20 shares. The borrower gave up 20 shares and kept 17 USDC. The loan was open for ${durationFromFile("liquidated")}.`,
    );
    expect(liquidated).toContain("<th scope=\"row\">Lending pool</th>");
    expect(liquidated).not.toContain("<th scope=\"row\">Lenders</th>");
    expect(liquidated).toContain(
      "The locked cash repaid only its part of the debt, 0.16 USDC. The 0.68 USDC still owed moved to Blend's backstop, the pool's safety fund, which took on the debt but did not pay it in this loan.",
    );
    expect(liquidated).toContain(
      "After the closing the backstop owed the lenders' pool that 0.68 USDC. If a backstop cannot pay, the lenders lose it.",
    );
    expect(liquidated).toContain(
      "A separate test account closes the loan. The locked cash repays 0.16 USDC of the debt, and Blend's safety fund (the backstop) takes on the 0.68 USDC still owed.",
    );
    // The bidder's 19.8 shares are never rounded to 20 or to nothing.
    expect(liquidated).toContain("+19.80 GATED</td>");
    expect(liquidated).toContain("+0.20 GATED</td>");
    expect(liquidated).toContain(
      `${netAmount("liquidated", "lenders", "USDC")} USDC`,
    );
    expect(liquidated).toContain(
      "The debt that moved to the backstop comes from the pool's bad-debt record in the closing receipt, converted to USDC at the pool's debt rate in the same receipt.",
    );
    expect(liquidated).toContain("Debt moved to the backstop");
    expect(liquidated).not.toMatch(/safety fund covered|absorbed|locked cash repays the lenders/i);
    expect(liquidated).not.toContain("The lenders were repaid in full.");
    expect(liquidated).toContain("The issuer approves the bidder to hold the shares");
    expect(liquidated).toContain("We lower the mock price of the loan receipt");
    expect(liquidated).toContain("A liquidation auction starts for the loan receipt");
    expect(liquidated).toContain(
      `The bidder puts up ${base.loans.liquidated.flows.find((flow) => flow.step === "bidder_supply")!.amount} USDC for the auction`,
    );
    expect(liquidated.match(/class="loan-step loan-step-key"/g)).toHaveLength(1);

    const frozen = decode(render(fixture, "frozen"));
    expect(frozen).toContain(
      "The issuer froze the shares, a separate test account closed the loan, and the lenders were repaid.",
    );
    expect(frozen).toContain(
      "The shares could not move, so nobody could sell them to repay the loan. It closed anyway, because the buyer's cash was locked before the loan started.",
    );

    const clawback = decode(render(fixture, "clawback"));
    expect(clawback).toContain(
      "The issuer took the shares back, a separate test account closed the loan, and the lenders were repaid.",
    );
    expect(clawback).toContain(
      "The shares were gone, so there was nothing to sell. It closed anyway, because the buyer's cash was locked before the loan started. Another loan was open at the time, and the take-back did not touch it.",
    );
    expect(clawback).toContain(
      "The buyer lost 17 USDC and got no shares.",
    );
    expect(clawback).toContain(
      `The issuer took back ${factAmount("clawback", "sharesTakenBack")} shares.`,
    );
    expect(clawback).toContain(
      `The borrower gave up ${factAmount("clawback", "collateral")} shares and kept ${factAmount("clawback", "borrowed")} USDC.`,
    );
    expect(clawback).toContain(
      `A separate test account paid less than 0.01 USDC to close the loan. That is the interest for a loan that lasted ${durationFromFile("clawback")}.`,
    );
    expect(clawback).toContain("A holder funds the account that will close the loan");
    expect(clawback).toContain(
      "The loan is due. A separate test account closes it. The locked 17 USDC, plus less than 0.01 USDC from that account, repay the lenders.",
    );
    expect(clawback).toContain("Funded the separate test account");
    expect(clawback).not.toMatch(/stranger/i);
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
      `The lenders earned less than 0.01 USDC in ${retimedDuration}.`,
    );
    expect(retimedDuration).not.toBe(durationFromFile("frozen"));
  });

  it("gives the result and the cost in one card", () => {
    const cards =
      render(fixture, "frozen").match(
        /<section class="loan-outcome-card"[^>]*>[\s\S]*?<\/section>/g,
      ) ?? [];
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain("The lenders were repaid in full.");
    expect(cards[0]).toContain("The buyer paid 17.00 USDC");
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

  it("links every testnet step to Horizon as well, which keeps the transaction after the RPC's week", () => {
    const testnet = clone();
    delete testnet.fixtureNote;
    testnet.network = "testnet";
    const html = render(testnet, "frozen");
    for (const step of testnet.loans.frozen.steps) {
      expect(html).toContain(`href="https://horizon-testnet.stellar.org/transactions/${step.txHash}"`);
    }
    const short = `${testnet.loans.frozen.steps[0]!.txHash.slice(0, 10)}…${testnet.loans.frozen.steps[0]!.txHash.slice(-8)}`;
    expect(html).toContain(`aria-label="View transaction ${short} on Horizon (opens in a new tab)"`);
    expect(html).toContain("Each transaction opens on Stellar Expert and on Horizon, Stellar&#x27;s own record of it.");
    expect(render(fixture, "frozen")).not.toContain("horizon-testnet.stellar.org");
  });

  it("gives the paid buyer its own tab only when quote-loans data exists", () => {
    const hidden = render(fixture, "paid");
    expect(hidden).not.toContain("Paid buyer");
    expect(hidden).toMatch(/href="\/app\?loan=frozen"[^>]*aria-current="page"/);
    const other = render(paidFixture, "frozen");
    expect(other).toContain('href="/app?loan=paid"');
    expect(other).not.toContain("loan-paid-table");
    const shown = decode(render(paidFixture, "paid"));
    expect(shown).toMatch(/href="\/app\?loan=paid"[^>]*aria-current="page"/);
    expect(shown).toContain(
      "The fee a paid buyer earned, and the cash it lost when the shares were taken back.</h1>",
    );
    expect(shown).toContain("The lenders were repaid in full.");
    expect(shown).toContain(
      "A buyer locked 860 test USDC in each loan. The borrower paid 0.14 USDC for one day each time.",
    );
    expect(shown).toContain(
      "The buyer was paid 0.14 USDC and still ended 849.86 USDC down on the taken-back loan. The fee is paid for taking the risk and does not cover the loss. A real buyer would need a legal claim on the borrower or limits on the issuer.",
    );
    expect(shown).toContain(
      "If the share price falls about 0.6% (to 0.99415 or lower), anyone can start an auction and then close the loan. Unless a bidder takes them first, the buyer gets all the shares for the debt.",
    );
    expect(shown).toContain("is not refunded if the borrower repays early");
  });

  it("shows paid cash and shares as separate movements, two decimals in the table and seven in the fold", () => {
    const html = decode(render(paidFixture, "paid"));
    expect(html).toContain("+849.86 USDC, -1,000 GATED");
    expect(html).toContain("-849.86 USDC, +1,000 GATED");
    expect(html).toContain('data-label="Fee">0.14 USDC for 1 day</td>');
    expect(html).toContain(
      "On the loan closed during an auction, nobody bid, so the buyer got all 1,000 shares. On paper, at the mock price, it is ahead by about 50 USDC with shares at 0.90 and ahead by about 150 USDC with shares at 1.00. No share was sold. After a take-back, the buyer is down by about 850 USDC.",
    );
    expect(html).toContain("Full paid figures, seven decimals");
    expect(html).toContain("On paper, at a mock share price of 0.90 (");
    expect(html).toContain("0.1413699 USDC");
    expect(html).toContain("24 Dec 2026, 09:32:19 UTC");
  });

  it("shows how long each paid loan was open, how long the cash was locked and who closed it", () => {
    const html = decode(render(paidFixture, "paid"));
    expect(html).toContain('data-label="Loan open for">26 minutes</td>');
    expect(html).toContain('data-label="Cash locked for">26 minutes 24 seconds</td>');
    expect(html).toContain(
      "The buyer's cash is locked from the quote until the first payout, so for longer than the loan is open.",
    );
    expect(html.match(/data-label="Closed by">Separate test account</g)).toHaveLength(3);
    expect(html.match(/data-label="Closed by">Borrower</g)).toHaveLength(1);
    const outside = JSON.parse(JSON.stringify(paidFixture)) as typeof paidFixture;
    outside.quoteLoans.loans.clawback.closed.by = "outsider";
    expect(render(outside, "paid")).toContain('data-label="Closed by">Account outside the run<');
  });

  it("shows who paid the missing part of the liquidated loan, with its transactions", () => {
    const { fixtureNote: _note, ...local } = fixture;
    const data = { ...local, network: "testnet" };
    const close = base.loans.liquidated.steps.find((step) => step.kind === "settle")!;
    const after = (seconds: number) =>
      new Date(Date.parse(close.time) + seconds * 1000).toISOString();
    const debtRepayment = {
      closeTx: close.txHash,
      closedAt: close.time,
      debt: "0.6758127",
      paid: "0.6758129",
      fundTokens: "0.0270096",
      auction: { time: after(440), txHash: "a".repeat(64) },
      payment: { time: after(470), txHash: "b".repeat(64) },
    };
    const page = (initialLoan: LoanEnding, closeTx = close.txHash) =>
      decode(
        renderToStaticMarkup(
          createElement(LoanEvidencePage, {
            rawEvidence: data,
            initialLoan,
            runLoans: { escrows: {}, loans: [], debtRepayment: { ...debtRepayment, closeTx } },
          }),
        ).replace(/<!-- -->/g, ""),
      );
    const html = page("liquidated");
    expect(html).toContain("The missing 0.68 USDC, and who paid it");
    expect(html).toContain("Our own account pays 0.68 USDC");
    expect(html).toContain(
      'Our own account then paid that debt, 7 minutes 50 seconds after the closing. <a href="#loan-debt">See the transactions</a>',
    );
    expect(html).toContain("In general the safety fund carries such a debt with its own deposits.");
    expect(html).toContain("The amounts by party below do not include this payment.");
    const section = html.slice(html.indexOf('id="loan-debt"'), html.indexOf('id="loan-net-title"'));
    for (const hash of [close.txHash, "a".repeat(64), "b".repeat(64)]) {
      expect(section).toContain(`href="https://stellar.expert/explorer/testnet/tx/${hash}"`);
    }
    expect(page("frozen")).not.toContain("who paid it");
    expect(page("liquidated", "c".repeat(64))).not.toContain("who paid it");
  });

  it("says so when the address names a loan there is not", () => {
    expect(render(fixture, "zzz")).toContain("We have no loan of that name. This is the frozen one.");
    for (const known of ["frozen", null]) expect(render(fixture, known)).not.toContain("no loan of that name");
  });

  it("does not call a paid loan liquidated, because nobody bid in its auction", () => {
    const file = JSON.parse(JSON.stringify(paidFixture)) as typeof paidFixture;
    const loans: Record<string, { closed: { by: string }; failedAttempts: unknown[] }> =
      file.quoteLoans.loans;
    loans.liquidated!.closed.by = "outsider";
    loans.liquidated!.failedAttempts = [
      { attempt: 1, reason: "liquidation_window_missed", txHash: "ab".repeat(32) },
    ];
    const html = decode(render(file, "paid"));
    const page = html.slice(html.indexOf('<article class="loan-panel loan-paid"'), html.indexOf("</article>"));
    expect(page).toContain('<th scope="row">Closed during an auction</th>');
    expect(page).toContain("<h3>Closed during an auction</h3>");
    expect(page).toContain("closed this loan: Closed during an auction.");
    expect(page).toContain(
      "<strong>Closed during an auction, attempt 1:</strong> the run missed the time to close the loan during an auction, so the loan was closed later.",
    );
    expect(page).not.toMatch(/liquidat/i);
    expect(html).toMatch(/href="\/app\?loan=liquidated"[^>]*>(?:<[^>]*>)*Auctioned</);
  });

  it("does not claim an outside account that closed a paid loan", () => {
    const outside = JSON.parse(JSON.stringify(paidFixture)) as typeof paidFixture;
    outside.quoteLoans.loans.frozen.closed.by = "outsider";
    outside.quoteLoans.loans.clawback.closed.by = "outsider";
    const html = decode(render(outside, "paid"));
    expect(html).not.toContain("accounts run by our team");
    expect(html).toContain("Test assets, a mock price, and our team runs every account in the run.");
    expect(html).toContain(
      "An account outside the run closed these loans: Frozen, Taken back. The file does not say whose account it is. It may be our own keeper.",
    );
    expect(decode(render(paidFixture, "paid"))).not.toContain("An account outside the run");
  });

  it("says that the paid loans' price is a mock and every account is ours", () => {
    expect(decode(render(paidFixture, "paid"))).toContain(
      "The share price is a mock that our team sets.",
    );
  });

  it("says what the buyer was out until the unfreeze", () => {
    expect(decode(render(paidFixture, "paid"))).toContain(
      "On the frozen loan, the buyer was 849.86 USDC down with 1,000 shares still frozen, until the issuer lifted the freeze.",
    );
  });

  it("lists failed attempts only when there are any", () => {
    const html = decode(render(paidFixture, "paid"));
    expect(html).toContain("Failed attempts");
    expect(html).toContain(
      "<strong>Frozen, attempt 1:</strong> the issuer missed the time to freeze the shares, so the loan was closed.",
    );
    expect(html).toContain(paidFixture.quoteLoans.loans.frozen.failedAttempts[0]!.txHash);
    const none = JSON.parse(JSON.stringify(paidFixture)) as typeof paidFixture;
    none.quoteLoans.loans.frozen.failedAttempts = [];
    expect(render(none, "paid")).not.toContain("Failed attempts");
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
    expect(html).toContain("+19.80 GATED");
    expect(html).toContain(`from ledger ${redemption.readyLedger}`);
    expect(html).toContain(
      `The request was still waiting when this file was exported on <time dateTime="${pending.exportedAt}">23 Dec 2026, 12:00:00 UTC</time>.`,
    );
    expect(html).toContain("PENDING, 1 of 2 checks passed, waiting for redemption_completion");
  });

  it("links each paid-buyer transaction to the explorer for public loans only", () => {
    const { fixtureNote: _note, ...withoutNote } = paidFixture;
    const html = render({ ...withoutNote, network: "testnet" }, "paid");
    for (const ending of ["repaid", "liquidated", "frozen", "clawback"] as const) {
      const loan = paidFixture.quoteLoans.loans[ending];
      for (const txHash of [
        loan.feePaid.txHash,
        loan.closed.txHash,
        ...loan.valuations.map(({ priceTx }) => priceTx),
        ...loan.failedAttempts.map((failed) => failed.txHash),
      ]) {
        expect(html).toContain(
          `href="https://stellar.expert/explorer/testnet/tx/${txHash}"`,
        );
      }
    }
    expect(render(paidFixture, "paid")).not.toContain("https://stellar.expert");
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
    expect(html).toContain("The locked cash repays the 0.84 USDC still owed.");
    expect(html.split('<details class="loan-source">')[0]).not.toMatch(/backstop/i);
  });

  it("shows the fixture warning that the local file mixes refused runs", () => {
    const html = decode(render(fixture, "frozen"));
    expect(html).toContain("mixes two recorded local runs");
    expect(html).toContain("typed in by hand");
  });
});
