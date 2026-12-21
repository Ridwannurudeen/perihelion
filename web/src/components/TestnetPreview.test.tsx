import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TestnetPreview } from "./TestnetPreview";
import type { Deployment } from "../lib/deployment";
import { NetworkProvider } from "../lib/network";
import type { TestnetOverview } from "../lib/testnet";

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
  oracle: { base: null, decimals: 7, resolution: 60, prices: [] },
  coverAuthorized: null,
  coverConfig: null,
  fetchedAt: 0,
  rpcUrl: DEPLOYMENT.rpcUrl,
};

describe("testnet readiness card", () => {
  it("labels the deployment and market readiness lists separately", () => {
    const html = renderToStaticMarkup(
      createElement(NetworkProvider, {
        deployment: DEPLOYMENT,
        children: createElement(TestnetPreview, {
          overview: OVERVIEW,
          deployment: DEPLOYMENT,
          evidence: null,
        }),
      }),
    );
    const deploymentHeading = html.indexOf("Deployment readiness");
    const marketHeading = html.indexOf("Market readiness");
    const readinessList = html.indexOf('class="readiness-list"');
    expect(deploymentHeading).toBeGreaterThan(-1);
    expect(marketHeading).toBeGreaterThan(deploymentHeading);
    expect(readinessList).toBeGreaterThan(marketHeading);
  });
});
