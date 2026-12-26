import { describe, expect, it } from "vitest";
import {
  appMarketNetwork,
  buildReleaseMarker,
  deploymentFileOverride,
  localDeploymentForBuild,
  marketFileForBuild,
  parseEvidenceForBuild,
  parseReleaseBuildFlag,
  parseTitleHistoryForBuild,
  requireEvidenceOnMarket,
  testnetDeploymentForBuild,
  sandboxMarketsForBuild,
} from "./site-build";
import { marketFixture } from "../sandbox/test-support";
import titleHistory from "../../../deployments/title-history.json";
import loanFixture from "./fixtures/loan-evidence-local.json";
import { parseEvidence } from "./evidence";

const VALID_DEPLOYMENT = JSON.stringify({
  network: "testnet",
  networkPassphrase: "Test SDF Network ; September 2015",
  contracts: {
    cover: "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW",
    pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
    note: "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
    gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
    usdc: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
  },
});

const VALID_TITLE_HISTORY = JSON.stringify({
  schemaVersion: 1,
  network: "testnet",
  events: [],
});

describe("release build inputs", () => {
  it("fails a release build on malformed evidence.json", () => {
    expect(() => parseEvidenceForBuild("{ not json", true)).toThrow(
      /evidence\.json is not valid JSON/,
    );
  });

  it("fails a release build when evidence.json fails the schema", () => {
    expect(() => parseEvidenceForBuild('{"schemaVersion":1}', true)).toThrow(
      /evidence\.json fails the evidence schema/,
    );
  });

  const RECORDED = JSON.stringify({
    schemaVersion: 1,
    network: "testnet",
    loans: {
      A: {
        status: "recorded",
        verified: true,
        cells: { borrowed: "17 USDC" },
      },
    },
  });

  it("rejects unknown or malformed loan names in evidence", () => {
    for (const loans of [
      { frozen: { status: "pending" } },
      { repaid: { status: "recorded" }, C: { status: "pending" } },
      [{ id: "frozen", status: "pending" }],
      [{ status: "pending" }],
      ["not an object"],
    ]) {
      const view = parseEvidence({ schemaVersion: 1, network: "testnet", loans });
      expect(view.loaded).toBe(false);
      expect(view.error).toMatch(/unknown loan|missing a loan name|must be an object/);
    }
  });

  it("fails a release build for local evidence or evidence with no recorded loan", () => {
    expect(() =>
      parseEvidenceForBuild(
        JSON.stringify({
          schemaVersion: 1,
          network: "local",
          loans: {
            A: { status: "recorded", verified: true, cells: { borrowed: "17 USDC" } },
          },
        }),
        true,
      ),
    ).toThrow(/not testnet/);
    expect(() =>
      parseEvidenceForBuild(
        JSON.stringify({
          schemaVersion: 1,
          network: "testnet",
          loans: { A: { status: "pending" }, B: { status: "pending" } },
        }),
        true,
      ),
    ).toThrow(/records no covered loan/);
    expect(parseEvidenceForBuild(RECORDED, true)).not.toBeNull();
  });

  it("keeps a missing or malformed evidence file as pending outside release builds", () => {
    expect(parseEvidenceForBuild(null, true)).toBeNull();
    expect(parseEvidenceForBuild("{ not json", false)).toBeNull();
    expect(parseEvidenceForBuild('{"schemaVersion":1}', false)).toEqual({
      schemaVersion: 1,
    });
  });

  it("fails a release build when testnet.json is not ready", () => {
    expect(() => testnetDeploymentForBuild(null, true)).toThrow(
      /testnet\.json is not ready/,
    );
    expect(() => testnetDeploymentForBuild("{ not json", true)).toThrow(
      /testnet\.json is not ready/,
    );
    expect(() =>
      testnetDeploymentForBuild('{"network":"testnet"}', true),
    ).toThrow(/testnet\.json is not ready/);
    expect(testnetDeploymentForBuild(null, false)).toBeNull();
    expect(testnetDeploymentForBuild(VALID_DEPLOYMENT, true)).toMatchObject({
      network: "testnet",
    });
  });

  it("fails a release build when title-history.json exists but does not parse", () => {
    expect(() => parseTitleHistoryForBuild("{ not json", true)).toThrow(
      /title-history\.json is not valid JSON/,
    );
    expect(() =>
      parseTitleHistoryForBuild('{"schemaVersion":2}', true),
    ).toThrow(/title-history\.json fails the title-history schema/);
    expect(parseTitleHistoryForBuild('{"schemaVersion":2}', false)).toEqual({
      schemaVersion: 2,
    });
    expect(parseTitleHistoryForBuild(null, true)).toBeNull();
    expect(parseTitleHistoryForBuild(VALID_TITLE_HISTORY, true)).toMatchObject({
      schemaVersion: 1,
    });
  });

  it("allows a scratch deployment file only outside release builds", () => {
    expect(deploymentFileOverride(undefined, false)).toBeNull();
    expect(deploymentFileOverride("   ", false)).toBeNull();
    expect(deploymentFileOverride(" ../scratch/fresh.json ", false)).toBe(
      "../scratch/fresh.json",
    );
    expect(() =>
      deploymentFileOverride("../scratch/fresh.json", true),
    ).toThrow(/DEPLOYMENT_FILE is only for local preview or scratch builds/);
  });

  it("uses one deployment file for the whole site", () => {
    const both = () => true;
    expect(marketFileForBuild(undefined, both)).toBe("fresh.json");
    expect(marketFileForBuild("", both)).toBe("fresh.json");
    expect(marketFileForBuild("fresh", both)).toBe("fresh.json");
    expect(marketFileForBuild("testnet", both, true)).toBe("testnet.json");
    expect(marketFileForBuild("fresh", both, true)).toBe("fresh.json");
    expect(() => marketFileForBuild("", both, true)).toThrow(/Both markets exist/);
    expect(marketFileForBuild("", (file) => file === "testnet.json", true)).toBe("testnet.json");
    expect(marketFileForBuild(undefined, (file) => file === "fresh.json")).toBe("fresh.json");
    expect(marketFileForBuild(undefined, () => false)).toBe("testnet.json");
    expect(marketFileForBuild("fresh", (file) => file === "testnet.json")).toBe("fresh.json");
    for (const market of ["Fresh", "Testnet", "old"]) {
      expect(() => marketFileForBuild(market, both)).toThrow(/MARKET must be empty, fresh or testnet/);
    }
    expect(() => testnetDeploymentForBuild(null, true, "fresh.json")).toThrow(
      /deployments\/fresh\.json is not ready for a release build: the file is missing/,
    );
  });

  it("refuses status page evidence from another market", () => {
    const loans = loanFixture.loans;
    const hashOf = (ending: "repaid" | "liquidated") =>
      loans[ending].steps.find((step) => step.kind === "borrow")!.txHash;
    const evidence = (a: string, b: string) => ({
      schemaVersion: 1,
      network: "testnet",
      loans: Object.fromEntries(
        [["A", a], ["B", b]].map(([name, txHash]) => [
          name,
          {
            status: "recorded",
            verified: true,
            cells: { borrowed: "17 USDC" },
            transactions: [{ label: "Borrow", txHash, network: "testnet", kind: "open" }],
          },
        ]),
      ),
    });
    const market = (...hashes: string[]) =>
      JSON.stringify({ lastDemo: { txs: hashes.map((hash) => ({ label: "x", hash })) } });
    const a = hashOf("repaid");
    const b = hashOf("liquidated");
    const other = "9".repeat(64);
    expect(parseEvidence(evidence(a, b)).error).toBeNull();
    expect(() => requireEvidenceOnMarket(evidence(a, b), null, market(a, b))).not.toThrow();
    expect(() => requireEvidenceOnMarket(evidence(a, b), loanFixture, market())).not.toThrow();
    expect(() => requireEvidenceOnMarket(null, null, market())).not.toThrow();
    expect(() => requireEvidenceOnMarket(evidence(a, other), loanFixture, market(a))).toThrow(
      /evidence\.json Loan B has no transaction from this market/,
    );
    expect(() => requireEvidenceOnMarket(evidence(a, b), null, market(other))).toThrow(
      /evidence\.json Loan A has no transaction from this market/,
    );
  });

  it("leaves another market's title history out of a release build", () => {
    const deployment = testnetDeploymentForBuild(VALID_DEPLOYMENT, true)!;
    const raw = JSON.stringify(titleHistory);
    const own = {
      ...deployment,
      contracts: { ...deployment.contracts, titleDesk: titleHistory.run.desk },
    };
    expect(parseTitleHistoryForBuild(raw, true, own)).not.toBeNull();
    expect(parseTitleHistoryForBuild(raw, true, deployment)).toBeNull();
    expect(parseTitleHistoryForBuild(raw, false, deployment)).not.toBeNull();
  });

  it("rejects any non-empty RELEASE_BUILD value other than 1", () => {
    expect(parseReleaseBuildFlag(undefined)).toBe(false);
    expect(parseReleaseBuildFlag("")).toBe(false);
    expect(parseReleaseBuildFlag("1")).toBe(true);
    expect(() => parseReleaseBuildFlag("true")).toThrow(/RELEASE_BUILD/);
    expect(() => parseReleaseBuildFlag("0")).toThrow(/RELEASE_BUILD/);
  });

  it("records commit, market, pool, cover and build time in the release marker", () => {
    const contracts = testnetDeploymentForBuild(VALID_DEPLOYMENT, true)!.contracts;
    const marker = JSON.parse(
      buildReleaseMarker({
        origin: "https://release.example",
        commit: "a".repeat(40),
        market: "fresh",
        poolId: contracts.pool,
        coverId: contracts.cover,
        builtAt: "2026-12-23T17:00:00.000Z",
      }),
    ) as Record<string, unknown>;
    expect(marker).toEqual({
      release: true,
      origin: "https://release.example",
      commit: "a".repeat(40),
      market: "fresh",
      poolId: contracts.pool,
      coverId: contracts.cover,
      builtAt: "2026-12-23T17:00:00.000Z",
    });
    expect(() =>
      buildReleaseMarker({
        origin: "https://release.example",
        commit: "not-a-commit",
        market: "fresh",
        poolId: contracts.pool,
        coverId: contracts.cover,
        builtAt: "2026-12-23T17:00:00.000Z",
      }),
    ).toThrow(/40-character commit/);
    expect(() =>
      buildReleaseMarker({
        origin: "https://release.example",
        commit: "a".repeat(40),
        market: "old",
        poolId: contracts.pool,
        coverId: contracts.cover,
        builtAt: "2026-12-23T17:00:00.000Z",
      }),
    ).toThrow(/market must be testnet or fresh/);
    expect(() =>
      buildReleaseMarker({
        origin: "https://release.example",
        commit: "a".repeat(40),
        market: "fresh",
        poolId: "not-a-pool",
        coverId: contracts.cover,
        builtAt: "not-a-date",
      }),
    ).toThrow(/pool id/);
  });

  it("fails a release build when a leftover local.json is present", () => {
    expect(() => localDeploymentForBuild(true, true)).toThrow(/local\.json/);
    expect(localDeploymentForBuild(false, true)).toBe(false);
    expect(localDeploymentForBuild(true, false)).toBe(true);
  });
});

describe("sandbox market files in a build", () => {
  const files = (testnet: unknown, local: unknown) => (file: string) => {
    const value = file === "market.testnet.json" ? testnet : local;
    return value === null ? null : JSON.stringify(value);
  };
  const testnet = marketFixture();
  const local = marketFixture({ network: "local" });

  it("never puts the local market in a public build", () => {
    expect(Object.keys(sandboxMarketsForBuild(files(testnet, local), true))).toEqual([
      "market.testnet.json",
    ]);
    expect(sandboxMarketsForBuild(files(null, local), true)).toEqual({});
    expect(Object.keys(sandboxMarketsForBuild(files(null, local), false))).toEqual([
      "market.local.json",
    ]);
  });

  it("stops the build when the public file is broken or holds another network", () => {
    for (const bad of [{}, local, { ...local, network: "testnet" }]) {
      expect(() => sandboxMarketsForBuild(files(bad, null), true)).toThrow(
        /not a complete public testnet market/,
      );
    }
  });
});

describe("the practice app's market in a build", () => {
  it("is the public one unless a local build asks for the local one", () => {
    expect(appMarketNetwork(undefined, false)).toBe("testnet");
    expect(appMarketNetwork("testnet", true)).toBe("testnet");
    expect(appMarketNetwork("local", false)).toBe("local");
  });

  it("never lets a public build carry the local one", () => {
    expect(() => appMarketNetwork("local", true)).toThrow(/local build only/);
    expect(() => appMarketNetwork("mainnet", false)).toThrow(/APP_MARKET/);
  });
});
