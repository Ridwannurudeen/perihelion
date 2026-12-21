import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NotDeployed } from "./DeploymentStates";
import { TitleMode } from "./TitleMode";
import type { Deployment } from "../lib/deployment";
import { NetworkProvider } from "../lib/network";
import type { TitleHistoryView } from "../lib/title";
import type { PerformAction } from "../lib/perform";
import type { WalletApi } from "../lib/useWallet";

const PERFORM_ACTION: PerformAction = async () => null;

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
  },
  loans: [],
  titleEscrows: [],
};

const HISTORY: TitleHistoryView = {
  loaded: false,
  error: null,
  network: null,
  recordedAt: null,
  source: {},
  run: null,
  events: [],
  unknown: [],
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
  generateLocalKey: () => undefined,
  importSecret: () => ({ ok: false, error: "not used" }),
  connectFreighter: async () => ({ ok: false, error: "not used" }),
  clearSigner: () => undefined,
  resolveSigner: () => null,
} satisfies WalletApi;

describe("deployment state copy", () => {
  it("names make demo NETWORK=testnet as the testnet deployment file writer", () => {
    const rendered = renderToStaticMarkup(
      createElement(NotDeployed, {
        network: "testnet",
        onNetworkChange: () => undefined,
        onReload: () => undefined,
      }),
    );
    expect(rendered).toContain("make demo NETWORK=testnet");
    expect(rendered).toContain("26 Dec NOTE reserve unlock");
    expect(rendered).not.toContain("ops lane");
  });

  it("does not call the title demo an ops demo", () => {
    const rendered = renderToStaticMarkup(
      createElement(NetworkProvider, {
        deployment: DEPLOYMENT,
        children: createElement(TitleMode, {
          deployment: DEPLOYMENT,
          wallet: WALLET,
          signerSnapshot: null,
          titleRefs: [],
          deliveries: {},
          titleHistory: HISTORY,
          onTrackTitleEscrow: () => null,
          performAction: PERFORM_ACTION,
          actionCtx: null,
          pendingKey: null,
          onRecordDelivery: () => undefined,
          latestReceipt: null,
        }),
      }),
    );
    expect(rendered).toContain(
      "A testnet demo run (<code>make demo NETWORK=testnet</code>) can add them to <code>titleEscrows</code>",
    );
    expect(rendered).not.toContain("ops demo");
  });
});
