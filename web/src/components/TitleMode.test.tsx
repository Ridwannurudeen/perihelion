import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import titleHistoryJson from "../../../deployments/title-history.json";
import type { Deployment } from "../lib/deployment";
import { NetworkProvider } from "../lib/network";
import type { PerformAction } from "../lib/perform";
import { parseTitleHistory } from "../lib/title";
import type { WalletApi } from "../lib/useWallet";
import { TitleMode } from "./TitleMode";

const DESK = "CCPAXTFSD2RVCKYVGNY6BKFHY2D2AMB2F3IU44DIGKGLNYE4HMO6YKEQ";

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
    titleDesk: DESK,
  },
  titleAdmin: "GCIDICGQ7STMXYFRRLKDEEPFHXHLSCNZRR6G2DPF37VFRPUMJHTMGUZ6",
  loans: [],
  titleEscrows: [],
};

const WALLET = {
  slots: {},
  slotsError: null,
  activeRole: "borrower",
  setActiveRole: () => undefined,
  signersByRole: {
    borrower: null,
    buyer: null,
    issuer: null,
    liquidator: null,
    stranger: null,
  },
  activeSigner: null,
  freighterStatus: {
    address: null,
    networkPassphrase: null,
    network: null,
    error: null,
  },
  activeSignerIssue: null,
  issueForRole: () => null,
  generateLocalKey: () => ({ ok: true }),
  importSecret: () => ({ ok: false, error: "not used" }),
  connectFreighter: async () => ({ ok: false, error: "not used" }),
  clearSigner: () => ({ ok: true }),
  resolveSigner: () => null,
} satisfies WalletApi;

const PERFORM_ACTION: PerformAction = async () => null;

function render(
  history = parseTitleHistory(titleHistoryJson),
  children?: ReactNode,
): string {
  return renderToStaticMarkup(
    createElement(NetworkProvider, {
      deployment: DEPLOYMENT,
      children: createElement(
        TitleMode,
        {
          deployment: DEPLOYMENT,
          wallet: WALLET,
          signerSnapshot: null,
          titleRefs: [],
          deliveries: {},
          titleHistory: history,
          onTrackTitleEscrow: () => null,
          performAction: PERFORM_ACTION,
          actionCtx: null,
          pendingKey: null,
          onRecordDelivery: () => undefined,
          latestReceipt: null,
        },
        children,
      ),
    }),
  );
}

describe("title mode page", () => {
  it("says first that the loans do not use this tool, then explains the two sides", () => {
    const html = render();
    expect(html).toContain(">Extra tool, separate from the loans<");
    expect(html).toContain(
      "Shares also change hands outside a loan, for example when a buyer sells them on. No covered loan uses this contract.",
    );
    expect(html).toContain("A share delivery failed. Whose side was it?");
    expect(html).toContain(
      "The same error can mean the sender locked the shares or the receiver cannot receive them. This contract tells the two apart in one call.",
    );
  });

  it("leads with three plain delivery rows and keeps the tools inside closed contract details", () => {
    const html = render();
    expect(html).toContain("Shares tied up in a sell order: sender&#x27;s side");
    expect(html).toContain("Receiver&#x27;s limit too low: receiver&#x27;s side");
    expect(html).toContain("Receiver not set up: receiver&#x27;s side");
    expect(html).toContain("Sender&#x27;s side (UnderwriterSide)");
    expect(html).toContain("Receiver&#x27;s side (BorrowerSide)");
    expect(html).toMatch(
      /<details class="contract-details panel"><summary>Contract details<\/summary>[\s\S]*class="role-strip"[\s\S]*Historical deliveries, chronologically[\s\S]*Uncommitted working tree|uncommitted working tree[\s\S]*<\/details>/,
    );
    expect(html).not.toContain("<details class=\"contract-details panel\" open");
  });

  it("keeps the Action ledger and Contract registry inside the closed Contract details section", () => {
    const html = render(parseTitleHistory(titleHistoryJson), [
      createElement("section", { key: "ledger", "aria-label": "Action ledger" }, "Action ledger"),
      createElement("section", { key: "registry", "aria-label": "Deployment" }, "Contract registry"),
    ]);
    expect(html).toMatch(
      /<details class="contract-details panel"><summary>Contract details<\/summary>[\s\S]*Action ledger[\s\S]*Contract registry[\s\S]*<\/details>/,
    );
    expect(html).not.toContain('<details class="contract-details panel" open');
  });

  it("lists the three recorded failing escrows with plain labels", () => {
    const html = render();
    const items = html.match(/class="title-escrow-item"/g) ?? [];
    expect(items.length).toBeGreaterThanOrEqual(3);
    expect(html).toContain("Shares tied up in a sell order");
    expect(html).toContain("Receiver&#x27;s limit too low");
    expect(html).toContain("Receiver not set up");
    expect(html).toContain(
      "CA7U5XLM5BI2W2NVB7JM2IFGSYRTUKHCRRSYWIJQFAKHDMAXOTDR2PVO",
    );
  });

  it("keeps the build provenance inside a details section", () => {
    const html = render();
    expect(html).toMatch(
      /<details[^>]*>(?:(?!<\/details>)[\s\S])*uncommitted working tree[\s\S]*?<\/details>/,
    );
  });
});
