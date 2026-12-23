import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deploymentFileDisplay,
  embeddedDeploymentSource,
} from "./market-file";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("deployment file shown for this build", () => {
  it("names fresh.json when the build used the fresh market file", () => {
    vi.stubGlobal("__DEPLOYMENT_FILE__", "deployments/fresh.json");
    expect(embeddedDeploymentSource()).toBe("deployments/fresh.json");
    expect(deploymentFileDisplay("testnet")).toBe("deployments/fresh.json");
    expect(deploymentFileDisplay("local")).toBe("deployments/local.json");
  });

  it("names a scratch file by its filename when the build used a local preview file", () => {
    expect(deploymentFileDisplay("testnet", "fresh.json")).toBe("fresh.json");
    expect(deploymentFileDisplay("testnet", "deployments/testnet.json")).toBe(
      "deployments/testnet.json",
    );
    expect(deploymentFileDisplay("testnet", null)).toBe(
      "deployments/testnet.json",
    );
  });
});
