import { describe, expect, it } from "vitest";
import {
  localDeploymentForBuild,
  parseEvidenceForBuild,
} from "./site-build";

describe("release build inputs", () => {
  it("fails a release build on malformed evidence.json", () => {
    expect(() => parseEvidenceForBuild("{ not json", true)).toThrow(
      /evidence\.json is not valid JSON/,
    );
  });

  it("keeps a missing or malformed evidence file as pending outside release builds", () => {
    expect(parseEvidenceForBuild(null, true)).toBeNull();
    expect(parseEvidenceForBuild("{ not json", false)).toBeNull();
    expect(parseEvidenceForBuild('{"schemaVersion":1}', false)).toEqual({
      schemaVersion: 1,
    });
    expect(parseEvidenceForBuild('{"schemaVersion":1}', true)).toEqual({
      schemaVersion: 1,
    });
  });

  it("fails a release build when a leftover local.json is present", () => {
    expect(() => localDeploymentForBuild(true, true)).toThrow(/local\.json/);
    expect(localDeploymentForBuild(false, true)).toBe(false);
    expect(localDeploymentForBuild(true, false)).toBe(true);
  });
});
