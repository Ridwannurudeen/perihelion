import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import LiveProof from "./LiveProof";
import type { LiveProofReads } from "./lib/liveProof";

const DESK = "CCPAXTFSD2RVCKYVGNY6BKFHY2D2AMB2F3IU44DIGKGLNYE4HMO6YKEQ";
const READS: LiveProofReads = {
  rpcUrl: "https://rpc.example",
  queries: [
    {
      id: "note-transfer",
      kind: "note-transfer",
      label: "Try to take the collateral receipt",
      contractName: "NOTE",
      contractId: "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
      transaction: "note-query",
    },
    {
      id: "title-1",
      kind: "title-deliver",
      label: "Seller's shares are locked by a sell offer",
      contractName: "TitleDesk",
      contractId: DESK,
      escrow: "CA7U5XLM5BI2W2NVB7JM2IFGSYRTUKHCRRSYWIJQFAKHDMAXOTDR2PVO",
      transaction: "title-query-1",
    },
    {
      id: "title-2",
      kind: "title-deliver",
      label: "Buyer's trustline limit is too low",
      contractName: "TitleDesk",
      contractId: DESK,
      escrow: "CADU7A3NYPLRTGPX7ZNLSENGG6SGXASQGCRWTGRSQ5XUG2SIE3QUIWZW",
      transaction: "title-query-2",
    },
  ],
};

describe("LiveProof", () => {
  it("renders the controls as data without printing a stored answer", () => {
    const html = renderToStaticMarkup(createElement(LiveProof, { reads: READS }));
    expect(html).toContain("Who broke this delivery?");
    expect(html).toContain("Try to take the collateral receipt");
    expect(html).toContain("Seller&#x27;s shares are locked by a sell offer");
    expect(html).toContain("Buyer&#x27;s trustline limit is too low");
    expect(html).toContain("Simulated on Stellar testnet. Nothing was signed or sent.");
    expect(html).toContain("Simulation does not check signatures");
    expect(html).not.toContain("The seller is at fault.");
    expect(html).not.toContain("NotAllowed");
    expect(html).not.toContain("UnderwriterSide");
    expect(html).not.toContain("Ledger ");
  });

  it("says when no testnet proof is embedded in the build", () => {
    const html = renderToStaticMarkup(createElement(LiveProof, { reads: null }));
    expect(html).toContain("No Stellar testnet proof is embedded in this build");
    expect(html).not.toContain("Try to take the collateral receipt");
  });
});
