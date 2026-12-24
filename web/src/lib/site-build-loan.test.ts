import { describe, expect, it } from "vitest";
import fixture from "./fixtures/loan-evidence-local.json";
import { readFileSync } from "node:fs";
import { parseLoanEvidenceForBuild } from "./site-build";
import type { Deployment } from "./deployment";

const manifest = readFileSync(
  new URL("../../../deployments/release.json", import.meta.url),
  "utf8",
);
const { templates } = JSON.parse(manifest) as {
  templates: Record<string, { sha256: string }>;
};

const fixtureContracts = (fixture as { contracts: Record<string, string> })
  .contracts;
const localJson = JSON.stringify(fixture);
const { fixtureNote: _fixtureNote, ...fixtureWithoutNote } = fixture as Record<
  string,
  unknown
>;
const relabelledTestnet = {
  ...fixtureWithoutNote,
  network: "testnet",
  wasmHashes: {
    note: templates.note!.sha256,
    governor: templates.poolGovernor!.sha256,
    cover: templates.cover!.sha256,
    coveredEscrow: templates.coveredEscrow!.sha256,
  },
};
const testnetJson = JSON.stringify(relabelledTestnet);
const matchingDeployment: Deployment = {
  network: "testnet",
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
  friendbotUrl: "https://friendbot.stellar.org",
  contracts: {
    pool: fixtureContracts.pool!,
    cover: fixtureContracts.cover!,
    note: fixtureContracts.note!,
    gated: fixtureContracts.gated!,
    usdc: fixtureContracts.usdc!,
    governor: fixtureContracts.governor,
    oracle: fixtureContracts.oracle,
    backstop: fixtureContracts.backstop,
  },
  loans: [],
  titleEscrows: [],
};
const otherDeployment: Deployment = {
  ...matchingDeployment,
  contracts: {
    ...matchingDeployment.contracts,
    pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
  },
};

describe("loan evidence build guard", () => {
  it("keeps a missing file as null", () => {
    expect(parseLoanEvidenceForBuild(null, false)).toBeNull();
    expect(parseLoanEvidenceForBuild(null, true, matchingDeployment)).toBeNull();
  });

  it("refuses malformed or schema-invalid files on a release build", () => {
    expect(() =>
      parseLoanEvidenceForBuild("{ not json", true, matchingDeployment),
    ).toThrow(/loan-evidence\.json is not valid JSON/);
    expect(() =>
      parseLoanEvidenceForBuild("{}", true, matchingDeployment),
    ).toThrow(/loan-evidence\.json fails the loan evidence schema/);
  });

  it("never ships a local-network file as testnet evidence in a release build", () => {
    expect(() =>
      parseLoanEvidenceForBuild(localJson, true, matchingDeployment),
    ).toThrow(
      /local, not testnet.*local-network file must never appear as testnet evidence/s,
    );
    expect(parseLoanEvidenceForBuild(localJson, false)).toMatchObject({
      network: "local",
    });
  });

  it("refuses a relabelled local fixture or stale contracts against the testnet deployment", () => {
    const relabelled = JSON.stringify({
      ...(fixture as Record<string, unknown>),
      network: "testnet",
    });
    expect(() =>
      parseLoanEvidenceForBuild(relabelled, true, matchingDeployment),
    ).toThrow(/fails the loan evidence schema|fixtureNote/);
    expect(() =>
      parseLoanEvidenceForBuild(testnetJson, true, otherDeployment),
    ).toThrow(
      /contract pool .* does not match the testnet deployment|does not match the testnet deployment/,
    );
    expect(() =>
      parseLoanEvidenceForBuild(testnetJson, true, null),
    ).toThrow(/cannot be checked against the testnet deployment/);
    const mismatchedContract = JSON.parse(testnetJson) as {
      contracts: Record<string, string>;
    };
    mismatchedContract.contracts.cover = "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX";
    expect(() =>
      parseLoanEvidenceForBuild(
        JSON.stringify(mismatchedContract),
        true,
        matchingDeployment,
      ),
    ).toThrow(/contract cover .* does not match the testnet deployment/);
  });

  it("accepts complete testnet loan evidence matched to the deployment on a release build", () => {
    expect(
      parseLoanEvidenceForBuild(testnetJson, true, matchingDeployment, manifest),
    ).toMatchObject({
      network: "testnet",
      kind: "loan-evidence",
    });
  });

  it("refuses broken JSON and another market's testnet file in preview builds too", () => {
    for (const raw of ["", "{ not json", localJson.slice(0, 500)]) {
      expect(() => parseLoanEvidenceForBuild(raw, false)).toThrow(
        /loan-evidence\.json is not valid JSON/,
      );
    }
    expect(() =>
      parseLoanEvidenceForBuild(testnetJson, false, otherDeployment),
    ).toThrow(/contract pool .* does not match the testnet deployment/);
    expect(
      parseLoanEvidenceForBuild(testnetJson, false, matchingDeployment),
    ).toMatchObject({ network: "testnet" });
  });

  it("refuses testnet evidence from code that was not released", () => {
    const other = { ...relabelledTestnet, wasmHashes: fixture.wasmHashes };
    expect(() =>
      parseLoanEvidenceForBuild(JSON.stringify(other), true, matchingDeployment, manifest),
    ).toThrow(/wasm hash note .* is not the released build/);
    expect(() =>
      parseLoanEvidenceForBuild(testnetJson, true, matchingDeployment, null),
    ).toThrow(/release\.json is missing/);
  });

  it("refuses a file exported after the build", () => {
    expect(() =>
      parseLoanEvidenceForBuild(
        testnetJson,
        true,
        matchingDeployment,
        manifest,
        Date.parse("2026-12-22T00:00:00Z"),
      ),
    ).toThrow(/exported in the future/);
  });
});
