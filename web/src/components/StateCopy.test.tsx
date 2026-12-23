import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DeploymentCard } from "./DeploymentCard";
import { DeploymentLoading, NotDeployed } from "./DeploymentStates";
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
  generateLocalKey: () => ({ ok: true }),
  importSecret: () => ({ ok: false, error: "not used" }),
  connectFreighter: async () => ({ ok: false, error: "not used" }),
  clearSigner: () => ({ ok: true }),
  resolveSigner: () => null,
} satisfies WalletApi;

describe("deployment state copy", () => {
  it("names the network being resolved in the loading state", () => {
    const testnet = renderToStaticMarkup(
      createElement(DeploymentLoading, {
        network: "testnet",
        onNetworkChange: () => undefined,
      }),
    );
    expect(testnet).toContain("Stellar Testnet");
    expect(testnet).toContain("/deployments/testnet.json");
    expect(testnet).not.toContain("local.json");

    const resolving = renderToStaticMarkup(
      createElement(DeploymentLoading, {
        network: null,
        onNetworkChange: () => undefined,
      }),
    );
    expect(resolving).toContain("Stellar Testnet");
    expect(resolving).not.toContain("local.json");

    const local = renderToStaticMarkup(
      createElement(DeploymentLoading, {
        network: "local",
        onNetworkChange: () => undefined,
      }),
    );
    expect(local).toContain("Local network");
    expect(local).toContain("/deployments/local.json");
  });

  it("labels planned contracts without explorer links until they deploy", () => {
    const deployment: Deployment = {
      ...DEPLOYMENT,
      noteReserve: { unlockAt: "2026-12-26T13:47:55Z" },
      contracts: {
        ...DEPLOYMENT.contracts,
        governor: "CAV65UVWOSUBTY3FOKTKTZD3AJ3XYCQXPCV32WRUSMILME3OVN3HV6OS",
      },
    };
    const rendered = renderToStaticMarkup(
      createElement(NetworkProvider, {
        deployment,
        children: createElement(DeploymentCard, {
          deployment,
          overview: {
            deployed: {
              pool: true,
              note: true,
              cover: false,
              governor: false,
              oracle: true,
              titleDesk: true,
            },
          },
          onReloadDeployment: () => undefined,
        }),
      }),
    );
    expect(rendered).toContain("planned address · not deployed yet");
    expect(rendered).not.toContain("26 Dec");
    expect(rendered).toContain("Planned addresses are not on chain yet.");
    expect(rendered).not.toContain(
      `https://stellar.expert/explorer/testnet/contract/${deployment.contracts.cover}`,
    );
    expect(rendered).not.toContain(
      `https://stellar.expert/explorer/testnet/contract/${deployment.contracts.governor}`,
    );
    expect(rendered).toContain(
      `https://stellar.expert/explorer/testnet/contract/${deployment.contracts.pool}`,
    );
  });

  it("omits the planned-address sentence when every contract is deployed", () => {
    const deployment: Deployment = {
      ...DEPLOYMENT,
      contracts: {
        ...DEPLOYMENT.contracts,
        governor: "CAV65UVWOSUBTY3FOKTKTZD3AJ3XYCQXPCV32WRUSMILME3OVN3HV6OS",
      },
    };
    const rendered = renderToStaticMarkup(
      createElement(NetworkProvider, {
        deployment,
        children: createElement(DeploymentCard, {
          deployment,
          overview: {
            deployed: {
              pool: true,
              note: true,
              cover: true,
              governor: true,
              oracle: true,
              titleDesk: true,
            },
          },
          onReloadDeployment: () => undefined,
        }),
      }),
    );
    expect(rendered).not.toContain(
      "Planned addresses are not on chain yet.",
    );
    expect(rendered).not.toContain("planned address · not deployed yet");
    expect(rendered).toContain(
      `https://stellar.expert/explorer/testnet/contract/${deployment.contracts.cover}`,
    );
    expect(rendered).toContain(
      `https://stellar.expert/explorer/testnet/contract/${deployment.contracts.governor}`,
    );
  });

  it("renders no testnet links for cover and governor before the overview loads", () => {
    const deployment: Deployment = {
      ...DEPLOYMENT,
      contracts: {
        ...DEPLOYMENT.contracts,
        governor: "CAV65UVWOSUBTY3FOKTKTZD3AJ3XYCQXPCV32WRUSMILME3OVN3HV6OS",
      },
    };
    const rendered = renderToStaticMarkup(
      createElement(NetworkProvider, {
        deployment,
        children: createElement(DeploymentCard, {
          deployment,
          overview: null,
          onReloadDeployment: () => undefined,
        }),
      }),
    );
    expect(rendered).not.toContain(
      `https://stellar.expert/explorer/testnet/contract/${deployment.contracts.cover}`,
    );
    expect(rendered).not.toContain(
      `https://stellar.expert/explorer/testnet/contract/${deployment.contracts.governor}`,
    );
    expect(rendered).toContain(
      `https://stellar.expert/explorer/testnet/contract/${deployment.contracts.pool}`,
    );
    expect(rendered).not.toContain(
      "Planned addresses are not on chain yet.",
    );
    expect(rendered).toContain("not checked");
    expect(rendered.match(/not checked/g)?.length).toBe(2);
  });

  it("runs the web dev server from the repository root", () => {
    const rendered = renderToStaticMarkup(
      createElement(NotDeployed, {
        network: "local",
        hosted: true,
        onNetworkChange: () => undefined,
        onReload: () => undefined,
      }),
    );
    expect(rendered).toContain(
      "From the repository root, run <code>cd web &amp;&amp; npm ci &amp;&amp; npm run dev</code>",
    );
    expect(rendered).not.toContain("In the web app");
  });

  it("explains local setup on a hosted site and keeps localhost instructions", () => {
    const hosted = renderToStaticMarkup(
      createElement(NotDeployed, {
        network: "local",
        hosted: true,
        onNetworkChange: () => undefined,
        onReload: () => undefined,
      }),
    );
    expect(hosted).toContain("The local network runs on your own machine");
    expect(hosted).toContain("Clone the repository on your machine.");
    expect(hosted).toContain("bash scripts/local/deploy.sh");
    expect(hosted).toContain("cd web &amp;&amp; npm ci &amp;&amp; npm run dev");
    expect(hosted).toContain("http://localhost:5173/app?network=local");
    expect(hosted).toContain('href="/docs#local"');
    expect(hosted).not.toContain("Not deployed yet");
    expect(hosted).not.toContain("—");

    const localhost = renderToStaticMarkup(
      createElement(NotDeployed, {
        network: "local",
        hosted: false,
        onNetworkChange: () => undefined,
        onReload: () => undefined,
      }),
    );
    expect(localhost).toContain("Not deployed yet");
    expect(localhost).toContain("Run scripts/local/deploy.sh");
    expect(localhost).toContain("Covered-loan ledger</strong>: status");
    expect(localhost).not.toContain("—");
  });

  it("names make demo NETWORK=testnet MARKET=fresh as the testnet deployment file writer", () => {
    const rendered = renderToStaticMarkup(
      createElement(NotDeployed, {
        network: "testnet",
        onNetworkChange: () => undefined,
        onReload: () => undefined,
      }),
    );
    expect(rendered).toContain("make demo NETWORK=testnet MARKET=fresh");
    expect(rendered).toContain("covered-market demo on Stellar Testnet");
    expect(rendered).toContain("Stellar Testnet");
    expect(rendered).toContain("Varial (formerly Freighter)");
    expect(rendered).not.toContain("or Freighter");
    expect(rendered).not.toContain("ops lane");
  });

  it("uses the Varial name in the title signer panel", () => {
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
    expect(rendered).toContain("Varial (formerly Freighter)");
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
      "A testnet demo run (<code>make demo NETWORK=testnet MARKET=fresh</code>) can add them to <code>titleEscrows</code>",
    );
    expect(rendered).not.toContain("ops demo");
  });
});
