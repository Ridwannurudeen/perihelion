import { describe, expect, it } from "vitest";
import {
  localDeploymentForBuild,
  parseEvidenceForBuild,
  parseReleaseBuildFlag,
  parseTitleHistoryForBuild,
  testnetDeploymentForBuild,
} from "./site-build";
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

  it("rejects any non-empty RELEASE_BUILD value other than 1", () => {
    expect(parseReleaseBuildFlag(undefined)).toBe(false);
    expect(parseReleaseBuildFlag("")).toBe(false);
    expect(parseReleaseBuildFlag("1")).toBe(true);
    expect(() => parseReleaseBuildFlag("true")).toThrow(/RELEASE_BUILD/);
    expect(() => parseReleaseBuildFlag("0")).toThrow(/RELEASE_BUILD/);
  });

  it("fails a release build when a leftover local.json is present", () => {
    expect(() => localDeploymentForBuild(true, true)).toThrow(/local\.json/);
    expect(localDeploymentForBuild(false, true)).toBe(false);
    expect(localDeploymentForBuild(true, false)).toBe(true);
  });
});
