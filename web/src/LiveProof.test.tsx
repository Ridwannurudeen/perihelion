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
      label: "Try to send it",
      contractName: "NOTE",
      contractId: "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
      transaction: "note-query",
    },
    {
      id: "title-1",
      kind: "title-deliver",
      label: "Shares tied up in a sell order",
      contractName: "TitleDesk",
      contractId: DESK,
      escrow: "CA7U5XLM5BI2W2NVB7JM2IFGSYRTUKHCRRSYWIJQFAKHDMAXOTDR2PVO",
      transaction: "title-query-1",
      recorded: {
        verdict: "UnderwriterSide",
        pull: { tag: "Contract", code: 10 },
        probe: { tag: "Contract", code: 10 },
        date: "18 Dec",
      },
    },
    {
      id: "title-2",
      kind: "title-deliver",
      label: "Receiver's limit too low",
      contractName: "TitleDesk",
      contractId: DESK,
      escrow: "CADU7A3NYPLRTGPX7ZNLSENGG6SGXASQGCRWTGRSQ5XUG2SIE3QUIWZW",
      transaction: "title-query-2",
      recorded: {
        verdict: "BorrowerSide",
        pull: { tag: "Contract", code: 10 },
        probe: { tag: "Contract", code: 9001 },
        date: "18 Dec",
      },
    },
  ],
  noteBalance: {
    contractId: "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
    pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
    transaction: "balance-query",
  },
};

describe("LiveProof", () => {
  it("renders the controls as data without printing a stored answer", () => {
    const html = renderToStaticMarkup(createElement(LiveProof, { reads: READS }));
    expect(html).toContain("Ask the live contracts.");
    expect(html).toContain("Can the loan receipt go to an unregistered account?");
    expect(html).toContain(
      "When a covered loan opens, Blend holds a receipt for the shares, called NOTE. Only the lending pool and registered accounts may hold one. This asks the live contract to send one to an account that is not registered.",
    );
    expect(html).not.toContain("cover has registered");
    expect(html).toContain("A separate tool: share delivery");
    expect(html).toContain("A share delivery failed. Whose side was it?");
    expect(html).toContain("Only the desk&#x27;s admin can send this call for real.");
    expect(html).toContain("Try to send it");
    expect(html).toContain("Shares tied up in a sell order");
    expect(html).toContain("Receiver&#x27;s limit too low");
    expect(html).toContain(
      "Press a button to ask a Stellar testnet server to simulate one call",
    );
    expect(html).toContain("these are test runs, so nothing is signed, sent or changed");
    expect(html).not.toContain("Control 01");
    expect(html).not.toContain("Control 02");
    expect(html).not.toContain("The sender is at fault.");
    expect(html).not.toContain("NotAllowed");
    expect(html).not.toContain("UnderwriterSide");
    expect(html).not.toContain("Ledger ");
    expect(html).not.toContain("The pool holds no NOTE yet");
    expect(html).not.toContain("No loan is open, so the pool holds no receipts yet");
  });

  it("hides the share delivery card and uses one column when no title case is embedded", () => {
    const receiptOnly: LiveProofReads = {
      ...READS,
      queries: READS.queries.filter((query) => query.kind === "note-transfer"),
    };
    const html = renderToStaticMarkup(
      createElement(LiveProof, { reads: receiptOnly }),
    );
    expect(html).toContain("Can the loan receipt go to an unregistered account?");
    expect(html).not.toContain("A share delivery failed. Whose side was it?");
    expect(html).not.toContain("A separate tool: share delivery");
    expect(html).toContain('class="proof-grid single"');
  });

  it("shows only the one question on the home page when showDelivery is false", () => {
    const html = renderToStaticMarkup(
      createElement(LiveProof, { reads: READS, showDelivery: false }),
    );
    expect(html).toContain("Ask the live contract.");
    expect(html).toContain(
      "Can the loan receipt go to an unregistered account? Stellar testnet answers. Nothing is signed or sent.",
    );
    expect(html).toContain("Try to send it");
    expect(html).not.toContain("A share delivery failed. Whose side was it?");
    expect(html).not.toContain("A separate tool: share delivery");
  });

  it("says when no testnet proof is embedded in the build", () => {
    const html = renderToStaticMarkup(createElement(LiveProof, { reads: null }));
    expect(html).toContain("No Stellar testnet proof is embedded in this build");
    expect(html).not.toContain("Can the loan receipt go to an unregistered account?");
  });
});
