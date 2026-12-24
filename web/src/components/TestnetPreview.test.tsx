import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TestnetPreview, prelaunchMessage } from "./TestnetPreview";
import type { Deployment } from "../lib/deployment";
import { NetworkProvider } from "../lib/network";
import type { TestnetOverview } from "../lib/testnet";
import { parseLoanEvidence, type LoanEvidenceView } from "../lib/loan-evidence";
import fixture from "../lib/fixtures/loan-evidence-local.json";

const loanLocal = fixture as Record<string, unknown>;
const { fixtureNote: _loanNote, ...loanWithoutNote } = loanLocal;
const TESTNET_LOAN_EVIDENCE = { ...loanWithoutNote, network: "testnet" };
const PARSED_LOAN_EVIDENCE: LoanEvidenceView = parseLoanEvidence(TESTNET_LOAN_EVIDENCE);

const DEPLOYMENT: Deployment = {
  network: "testnet",
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
  friendbotUrl: "https://friendbot.stellar.org",
  contracts: {
    pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
    cover: "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW",
    note: "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
    gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
    usdc: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
    titleDesk: "CCPAXTFSD2RVCKYVGNY6BKFHY2D2AMB2F3IU44DIGKGLNYE4HMO6YKEQ",
  },
  loans: [],
  titleEscrows: [],
};

const OVERVIEW: TestnetOverview = {
  ledger: 6374173,
  ledgerTime: 1797900000,
  deployed: {
    pool: true,
    note: true,
    cover: false,
    governor: false,
    oracle: true,
    titleDesk: true,
  },
  pool: { config: null, reserves: [], admin: null },
  governor: { note: null, cash: null },
  note: { name: "NOTE", symbol: "NOTE", decimals: 7 },
  noteReserve: { applied: null, queued: null },
  oracle: { base: null, decimals: 14, resolution: 60, prices: [] },
  coverAuthorized: null,
  coverConfig: null,
  fetchedAt: 0,
  rpcUrl: DEPLOYMENT.rpcUrl,
};

const HASH_A = "a".repeat(64);
const RECORDED = {
  network: "testnet",
  loans: {
    A: {
      status: "recorded",
      verified: true,
      cells: {
        startingCollateral: "20 GATED",
        reservedCash: "20 USDC",
        borrowed: "17 USDC",
        exit: "Repayment",
      },
      transactions: [
        { label: "Repay", txHash: HASH_A, kind: "repayment", network: "testnet" },
      ],
      outcomes: { repayment: { status: "completed", txHash: HASH_A } },
    },
    B: { status: "pending" },
  },
};

function render(
  deployment = DEPLOYMENT,
  overview: TestnetOverview | null = OVERVIEW,
  failure: { onRetry: () => void } | null = null,
  loanEvidence: LoanEvidenceView | null = null,
): string {
  return renderToStaticMarkup(
    createElement(NetworkProvider, {
      deployment,
      children: createElement(TestnetPreview, {
        overview,
        deployment,
        evidence: null,
        loanEvidence,
        failure,
      }),
    }),
  );
}

describe("prelaunch panel", () => {
  it("shows the short plan copy, buttons and ledger line without a dark hero", () => {
    const html = render();
    expect(html).toContain("The four loans have not run yet.");
    expect(html).toContain(
      "The lending pool, the test price feed and the receipt contract are on Stellar testnet. The contracts that open covered loans are not. Next, we will run four covered loans on a new pool with at least a 14-decimal price feed: one repaid, one liquidated, one with its shares frozen, and one with its shares taken back. Until then, you can test the rules of the contracts already there.",
    );
    expect(html).toContain('href="/#live-proof"');
    expect(html).toContain("Try the live contracts");
    expect(html).toContain('href="/status#schedule"');
    expect(html).toContain("See the plan");
    expect(html).toContain("Read from testnet at ledger 6,374,173");
    expect(html).not.toContain("prelaunch-chip");
    expect(html).not.toContain("Market readiness");
  });

  it("shows the static heading at once while testnet is loading", () => {
    const html = render(DEPLOYMENT, null);
    expect(html).toContain("The four loans have not run yet.");
    expect(html).toContain("Reading the contracts from Stellar testnet.");
    expect(html).not.toContain("Read from testnet at ledger");
    expect(html).not.toContain(
      "The lending pool, the test price feed and the receipt contract are on Stellar testnet.",
    );
    expect(html).toContain('href="/status#schedule"');
    expect(html).toContain(">Contract details</summary>");
    expect(html).not.toMatch(/<details[^>]*open/);
    expect(html).toContain("Reading the live contracts");
  });

  it("shows the failure text, retry and recorded transactions link", () => {
    const html = render(DEPLOYMENT, null, {
      onRetry: () => undefined,
    });
    expect(html).toContain(
      "Testnet did not answer. Live contract details are not shown.",
    );
    expect(html).toContain("Testnet is not answering");
    expect(html).toContain("Try again");
    expect(html).toContain('href="/status#transactions"');
    expect(html).toContain("See the recorded testnet transactions");
    expect(html).not.toContain("The lending pool, the test price feed");
  });

  it("keeps every detail card inside one closed Contract details section", () => {
    const html = render();
    expect(html).toContain('<details class="contract-details panel">');
    expect(html).not.toMatch(/<details[^>]*open/);
    expect(html).toContain(">Contract details</summary>");
    expect(html).toContain("Deployment readiness");
    expect(html).toContain("Pool status and reserves");
    expect(html).toContain("Metadata");
    expect(html).toContain("NOTE reserve");
    expect(html).toContain("Oracle prices");
  });

  it("formats oracle prices with the decimals read from the oracle, never an assumed 7", () => {
    const html = render(
      DEPLOYMENT,
      {
        ...OVERVIEW,
        oracle: {
          base: { tag: "Other", values: ["USD"] },
          decimals: 14,
          resolution: 60,
          prices: [
            {
              asset: {
                tag: "Stellar",
                values: [
                  "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
                ],
              },
              price: { price: 100_000_000_000_000n, timestamp: 1n },
            },
          ],
        },
      } as TestnetOverview,
    );
    expect(html).toContain("<strong>1.00</strong>");
    expect(html).not.toContain("10,000,000.00");

    const unknown = render(
      DEPLOYMENT,
      {
        ...OVERVIEW,
        oracle: {
          base: null,
          decimals: null,
          resolution: 60,
          prices: [
            {
              asset: {
                tag: "Stellar",
                values: [
                  "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
                ],
              },
              price: { price: 10_000_000n, timestamp: 1n },
            },
          ],
        },
      } as TestnetOverview,
    );
    expect(unknown).toContain("<strong>10000000</strong> raw (decimals unknown)");
    expect(unknown).not.toContain("<strong>1.00</strong>");
  });

  it("says the cover and governor need a new pool, with or without an unlock date", () => {
    const html = render();
    expect(html.match(/not deployed · needs a new pool/g)?.length).toBe(2);
    expect(html).not.toContain("26 Dec");
    expect(html).not.toContain("waiting for the reserve unlock");

    const withDate: Deployment = {
      ...DEPLOYMENT,
      noteReserve: { unlockAt: "2026-12-26T13:47:55Z" },
    };
    const dated = render(withDate);
    expect(dated.match(/not deployed · needs a new pool/g)?.length).toBe(2);
    expect(dated).not.toContain("after 26 Dec unlock");
  });

  it("derives the panel state from evidence and deployed contracts", () => {
    const panel = prelaunchMessage({ overview: OVERVIEW, evidence: null });
    expect(panel.title).toBe("The four loans have not run yet.");
    expect(panel.body).toContain("The contracts that open covered loans are not.");
    const parsed = {
      loaded: true,
      error: null,
      generatedAt: null,
      sourceRevision: null,
      network: "testnet",
      states: {},
      loans: {
        A: {
          status: "recorded" as const,
          cells: { borrowed: "17 USDC" },
          transactions: [],
          outcomes: {},
        },
        B: {
          status: "pending" as const,
          cells: {},
          transactions: [],
          outcomes: {},
        },
      },
    };
    const ran = prelaunchMessage({ overview: OVERVIEW, evidence: parsed });
    expect(ran.title).toBe("Covered loans have run on Stellar testnet.");
    expect(ran.body).not.toContain("Until they are");
  });

  it("uses the loan evidence count in the preview and drops the next-four-loans text", () => {
    const panel = prelaunchMessage({
      overview: OVERVIEW,
      evidence: null,
      loanEvidence: PARSED_LOAN_EVIDENCE,
    });
    expect(panel.title).toBe("Covered loans have run on Stellar testnet.");
    expect(panel.body).not.toContain("Next, we will run four covered loans");
    const html = render(DEPLOYMENT, OVERVIEW, null, PARSED_LOAN_EVIDENCE);
    expect(html).toContain("Covered loans have run on Stellar testnet.");
    expect(html).not.toContain("The four loans have not run yet.");
    expect(html).not.toContain("Next, we will run four covered loans");
  });

  it("stays at four when the older evidence also records loans", () => {
    const parsed = {
      loaded: true,
      error: null,
      generatedAt: null,
      sourceRevision: null,
      network: "testnet",
      states: {},
      loans: {
        A: {
          status: "recorded" as const,
          cells: { borrowed: "17 USDC" },
          transactions: [],
          outcomes: {},
        },
        B: {
          status: "recorded" as const,
          cells: { exit: "Liquidation" },
          transactions: [],
          outcomes: {},
        },
      },
    };
    const panel = prelaunchMessage({
      overview: OVERVIEW,
      evidence: parsed,
      loanEvidence: PARSED_LOAN_EVIDENCE,
    });
    expect(panel.title).toBe("Covered loans have run on Stellar testnet.");
    expect(panel.body).not.toContain("2 covered loans");
    expect(panel.body).not.toContain("Next, we will run four covered loans");
  });
});
