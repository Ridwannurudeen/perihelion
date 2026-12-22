import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Docs, { deploymentAddressRows } from "./Docs";

const NEW_POOL = "CAZOQSDX7ZQG6Q372K4F6GDDXLL5L2DYWPPS47ZDTOMZVJ3HDTOUH3OA";
const NEW_NOTE = "CCTNSSKQO5HSE4N5NDGXHTBPRIYXNGBPAJHSYAAUXJZYP52KKCJQCT6F";
const ISSUER = "GAWRVE2ZP4CXDIMSFOCKRUTLMO7BEGVGZAVJGB4RV4NH63Q6O6VJEQD6";
const ESCROW = "CCE4Z3NH3LZUFOOTWCKYUOYXM464TCXQD374XDRCAMW2RJR2LGUOBP5E";

describe("docs addresses", () => {
  const raw = {
    network: "testnet",
    contracts: {
      pool: NEW_POOL,
      note: NEW_NOTE,
      cover: "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW",
      gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
      usdc: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
      titleDesk: "CCPAXTFSD2RVCKYVGNY6BKFHY2D2AMB2F3IU44DIGKGLNYE4HMO6YKEQ",
    },
    issuer: ISSUER,
    titleEscrows: [{ escrow: ESCROW, label: "Happy path" }],
  };

  it("reads rows from the deployment file and omits missing fields", () => {
    const rows = deploymentAddressRows(raw);
    expect(rows).toContainEqual(["Blend pool", NEW_POOL]);
    expect(rows).toContainEqual(["NOTE", NEW_NOTE]);
    expect(rows).toContainEqual(["TGATE issuer", ISSUER]);
    expect(rows).toContainEqual(["Title escrow (Happy path)", ESCROW]);
    expect(rows.some(([name]) => name === "Mock oracle")).toBe(false);
    expect(rows.some(([name]) => name === "Pool governor")).toBe(false);
    expect(rows.some(([name]) => name === "Pool factory v2")).toBe(false);
  });

  it("renders the live deployment ids without stale hardcoded addresses or dates", () => {
    const html = renderToStaticMarkup(createElement(Docs, { rawDeployment: raw }));
    expect(html).toContain(NEW_POOL);
    expect(html).toContain(NEW_NOTE);
    expect(html).toContain(ISSUER);
    expect(html).not.toContain(
      "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
    );
    expect(html).not.toContain("Recorded through 20 December 2026");
    expect(html).not.toContain("still pending");
    expect(html).toContain("sender’s allowance");
    expect(html).toMatch(/fixed\s+receiver/);
  });

  it("shows no invented ids when the deployment file has no addresses", () => {
    const html = renderToStaticMarkup(createElement(Docs, { rawDeployment: {} }));
    expect(html).toContain("The deployment file has no contract addresses yet.");
    expect(html).not.toContain("CAHGCS5O3");
  });
});
