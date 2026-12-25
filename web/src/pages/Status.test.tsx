import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Status from "./Status";
import fixture from "../lib/fixtures/loan-evidence-local.json";
import paidFixture from "../../test-fixtures/loan-evidence-paid.json";

const loanLocal = fixture as Record<string, unknown>;
const { fixtureNote: _loanNote, ...loanWithoutNote } = loanLocal;
const TESTNET_LOAN_EVIDENCE = { ...loanWithoutNote, network: "testnet" };

const { fixtureNote: _paidNote, ...paidWithoutNote } = paidFixture;
const PAID_TESTNET_EVIDENCE = { ...paidWithoutNote, network: "testnet" };

const HASH = "a".repeat(64);
const DEPLOYMENT = {
  network: "testnet",
  noteReserve: { unlockAt: "2026-12-26T13:47:55Z" },
};
const RECORDED = {
  network: "testnet",
  loans: {
    A: {
      status: "recorded",
      verified: true,
      cells: { borrowed: "17 USDC" },
      transactions: [{ label: "Repay", txHash: HASH, kind: "repayment" }],
      outcomes: { repayment: { status: "completed", txHash: HASH } },
    },
    B: { status: "pending" },
  },
};

describe("status page plan and evidence states", () => {
  it("opens with the four-loan plan and hides the pending table until evidence exists", () => {
    const html = renderToStaticMarkup(createElement(Status));
    expect(html).toContain(
      "Four covered loans are planned on Stellar testnet. None has run yet.",
    );
    expect(html.match(/None has run yet\./g)).toHaveLength(1);
    expect(html).toContain("Results appear here with their transactions.");
    expect(html).not.toContain("Origination");
    expect(html).not.toContain("Completed demo");
    expect(html).not.toContain("trace-table");
    expect(html).not.toContain("Loan A observed transactions");
    expect(html.indexOf('id="transactions"')).toBeLessThan(
      html.indexOf('id="trace"'),
    );
    expect(html).toContain(
      "Four covered loans on a new pool with a more precise price feed",
    );
    expect(html).toContain("one repaid, one liquidated, one with its shares frozen, one with its shares taken back.");
    expect(html).toContain("after the reserve unlock");
    expect(html).toContain("about 24 hours after the redemption request");
    expect(html).not.toContain("26 Dec");
  });

  it("reads the reserve date from the deployment file and puts loans before the redemption row", () => {
    const html = renderToStaticMarkup(
      createElement(Status, { rawDeployment: DEPLOYMENT }),
    );
    expect(html).toContain('dateTime="2026-12-26T13:47:55Z"');
    expect(html).toContain("26 Dec 2026 at 13:47:55 UTC");
    expect(html).toContain('<th scope="row">26 Dec</th>');
    expect(html).not.toContain("27 Dec");
    expect(html).toContain('<th scope="row">After the request</th>');
    expect(html.indexOf("Four covered loans on a new pool")).toBeLessThan(
      html.indexOf('<th scope="row">After the request</th>'),
    );
    expect(html).toContain(
      "The receipt reserve on our first pool can be applied.",
    );
    expect(html).toContain(
      "That pool&#x27;s price feed has only 7 decimal places and it lists the raw shares, so these contracts cannot run a covered loan on it. Covered loans will run on a new pool with a price feed of at least 14 decimal places.",
    );
    expect(html).not.toContain("Loan A (repayment)");
    expect(html).not.toContain("Loan B (liquidation)");
  });

  it("derives the opening sentence from recorded testnet evidence", () => {
    const html = renderToStaticMarkup(
      createElement(Status, {
        rawEvidence: RECORDED,
        rawDeployment: DEPLOYMENT,
      }),
    );
    expect(html).toContain("1 covered loan has run on Stellar testnet.");
    expect(html).not.toContain(
      "Four covered loans are planned on Stellar testnet. None has run yet.",
    );
  });

  it("says it is reading the deployment file until the file has loaded", () => {
    const loading = renderToStaticMarkup(
      createElement(Status, {
        rawLoanEvidence: TESTNET_LOAN_EVIDENCE,
        marketFile: "fresh.json",
      }),
    );
    expect(loading).toContain("Reading the deployment file.");
    expect(loading).not.toContain("has not listed a pool address yet");
    const withoutPool = renderToStaticMarkup(
      createElement(Status, {
        rawDeployment: DEPLOYMENT,
        rawLoanEvidence: TESTNET_LOAN_EVIDENCE,
        marketFile: "fresh.json",
      }),
    );
    expect(withoutPool).toContain("has not listed a pool address yet");
  });

  it("counts four from the loan evidence alone and drops the pending and next text", () => {
    const html = renderToStaticMarkup(
      createElement(Status, {
        rawEvidence: null,
        rawDeployment: DEPLOYMENT,
        rawLoanEvidence: TESTNET_LOAN_EVIDENCE,
        marketFile: "testnet.json",
      }),
    );
    expect(html).toContain("4 covered loans have run on Stellar testnet.");
    expect(html).not.toContain("None has run yet.");
    expect(html).not.toContain('<th scope="row">Next</th>');
    expect(html).not.toContain("Four covered loans on a new pool");
    expect(html).toContain("See the four loan endings with every transaction");
  });

  it("still says four when both evidence files exist, never the older two", () => {
    const html = renderToStaticMarkup(
      createElement(Status, {
        rawEvidence: RECORDED,
        rawDeployment: DEPLOYMENT,
        rawLoanEvidence: TESTNET_LOAN_EVIDENCE,
        marketFile: "testnet.json",
      }),
    );
    expect(html).toContain("4 covered loans have run on Stellar testnet.");
    expect(html).not.toContain("1 covered loan has run on Stellar testnet.");
    expect(html).not.toContain("2 covered loans have run on Stellar testnet.");
  });

  it("puts the old pool transactions under their own heading and reason in a fresh build", () => {
    const html = renderToStaticMarkup(
      createElement(Status, {
        rawEvidence: null,
        rawDeployment: null,
        rawLoanEvidence: null,
        marketFile: "fresh.json",
      }),
    );
    expect(html).toContain("Earlier tests on our first pool");
    expect(html).not.toContain("<h2>Recorded transactions</h2>");
    expect(html).toContain(
      "This pool cannot hold a covered loan: its price feed has only 7 decimal places and it lists the raw shares.",
    );
    expect(html).not.toContain("our first pool can be applied from");
    expect(html).not.toContain("26 Dec 2026");
    expect(html).not.toContain('<th scope="row">26 Dec</th>');
    expect(html).toContain(
      "The market has been live since 23 December 2026. No covered loan has run on it yet. Four are next: repaid, liquidated, frozen and taken back.",
    );
    expect(html).toContain(
      "We deployed that code ourselves, including the pool factory and backstop.",
    );
    expect(html).not.toContain("official testnet factory");
  });

  it("keeps first pool text and its unlock date in a build from testnet.json", () => {
    const html = renderToStaticMarkup(
      createElement(Status, {
        rawDeployment: DEPLOYMENT,
        marketFile: "testnet.json",
      }),
    );
    expect(html).toContain("Recorded transactions");
    expect(html).not.toContain("This pool cannot hold a covered loan");
    expect(html).toContain("26 Dec 2026 at 13:47:55 UTC");
    expect(html).toContain("our first pool can be applied");
  });

  it("puts the loans first, then the live market, mocks, plan and folded earlier tests in a fresh build", () => {
    const pool = "CDVSLKISHJWSBZKEPQKSHKDLJK2XLSY5QADSTGU4KUH2Y53ZPKFYMOIM";
    const cover = "CAZAUOG3MUKJX6I2QKYRN3DLPGGYH44HLBVFORLE3374QRUZQCOA7D5S";
    const html = renderToStaticMarkup(
      createElement(Status, {
        rawEvidence: null,
        rawDeployment: {
          network: "testnet",
          contracts: {
            pool,
            cover,
            note: "CAU25Q5VOBEYAYQITOMAFPQYTX6JNJSN2G3IYZ2V43TDQ473YNIPPLQB",
            gated: "CB4LNCDG27R7LPY3KG5O6I4BCKBEJGVUY2U7IVRXDLF5NSE5JYY356EY",
            usdc: "CAW4H4N7V3JC45B26DEBABRNAWIUCG3OXKZK4FTXIOJ7WHXON2PNAWC6",
            governor: "CC43OPK4SJYAMDNDU7T55NPEEXO5JUTF3ROND2XC2PQQ6LPLC2MD54TD",
          },
        },
        rawLoanEvidence: null,
        marketFile: "fresh.json",
      }),
    );
    expect(html).toContain('id="live-market"');
    expect(html).toContain("What is deployed");
    expect(html).toContain(`href="https://stellar.expert/explorer/testnet/contract/${pool}"`);
    expect(html).toContain(`href="https://stellar.expert/explorer/testnet/contract/${cover}"`);
    expect(html).toContain("Market states");
    expect(html).toContain('<details class="status-earlier" id="transactions">');
    expect(html).not.toMatch(/<details[^>]*id="transactions"[^>]*\bopen\b/);
    const live = html.indexOf('id="live-market"');
    const trace = html.indexOf('id="trace"');
    const mocks = html.indexOf('id="mocks"');
    const plan = html.indexOf('id="schedule"');
    const earlier = html.indexOf('id="transactions"');
    expect(trace).toBeGreaterThan(-1);
    expect(trace).toBeLessThan(live);
    expect(live).toBeLessThan(mocks);
    expect(mocks).toBeLessThan(plan);
    expect(plan).toBeLessThan(earlier);
    expect(html).toContain("Our lending pool on Stellar testnet");
    expect(html).toContain(
      "The cover and governor are deployed. Each loan gets its own escrow when it opens.",
    );
  });

  it("uses the shared count with loan evidence and hides the first pool plan in a fresh build", () => {
    const html = renderToStaticMarkup(
      createElement(Status, {
        rawEvidence: null,
        rawDeployment: { network: "testnet", noteReserve: { unlockAt: "2026-12-26T13:47:55Z" } },
        rawLoanEvidence: TESTNET_LOAN_EVIDENCE,
        marketFile: "fresh.json",
      }),
    );
    expect(html).toContain("4 covered loans have run on Stellar testnet.");
    expect(html).not.toContain("our first pool can be applied");
    expect(html).not.toContain("<h2>Reserve unlock</h2>");
    expect(html).not.toContain("26 Dec");
    expect(html).toContain("Earlier tests on our first pool");
  });

  it("counts the paid loans too and drops the redemption row once the shares were paid out", () => {
    const render = (rawLoanEvidence: unknown) =>
      renderToStaticMarkup(
        createElement(Status, {
          rawEvidence: null,
          rawDeployment: DEPLOYMENT,
          rawLoanEvidence,
          marketFile: "fresh.json",
        }),
      );
    expect(render(PAID_TESTNET_EVIDENCE)).toContain(
      "4 paid buyer loans have run on Stellar testnet.",
    );
    expect(render(PAID_TESTNET_EVIDENCE)).not.toContain("After the request");
    expect(render(null)).toContain("After the request");
    expect(render(null)).not.toContain("paid buyer loans");
  });

  it("names the requested redemption, its ledger and the open check while it is pending", () => {
    const data = JSON.parse(JSON.stringify(TESTNET_LOAN_EVIDENCE));
    const loan = data.loans.liquidated;
    const request = loan.steps.find(
      (step: { kind: string }) => step.kind === "redeem_request",
    );
    const notCompletion = (item: { kind?: string; step?: string }) =>
      item.kind !== "redeem_complete" && item.step !== "redeem_complete";
    loan.steps = loan.steps.filter(notCompletion);
    loan.flows = loan.flows.filter(notCompletion);
    loan.net.bidder.amounts.GATED = "0";
    loan.net.cover = {
      label: "Redemption pool",
      amounts: { USDC: "0", GATED: "19.8" },
    };
    loan.redemption = {
      status: "pending",
      requestTx: request.txHash,
      readyLedger: request.ledger + 17_280,
      earliestCompletionTime: "2026-12-21T15:00:00Z",
    };
    data.verifier.demo = {
      ...data.verifier.demo,
      result: "PENDING",
      checks: { passed: 1, total: 2 },
      pending: ["redemption_completion"],
    };
    const html = renderToStaticMarkup(
      createElement(Status, {
        rawEvidence: null,
        rawDeployment: DEPLOYMENT,
        rawLoanEvidence: data,
        marketFile: "fresh.json",
      }),
    );
    expect(html).toContain("About 21 Dec 2026 at 15:00:00 UTC");
    expect(html).toContain(
      `Complete the redemption requested on 20 Dec 2026 at 15:00:00 UTC. It can be paid from ledger ${request.ledger + 17_280}.`,
    );
    expect(html).not.toContain("After the request");
    expect(html).toContain(
      "Repaid and liquidated loans: 1 of 2 checks passed, and the redemption is still open. Frozen and taken-back loans: 1 of 1 passed.",
    );
  });
});
