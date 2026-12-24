import { describe, expect, it } from "vitest";
import { parseEvidence } from "./evidence";
import { parseLoanEvidence } from "./loan-evidence";
import { mainLink, proofLink } from "./main-link";
import local from "./fixtures/loan-evidence-local.json";
import olderRun from "./fixtures/sample-evidence-testnet-complete.json";

const { fixtureNote: _note, ...withoutNote } = local;
const none = parseLoanEvidence(null);
const noRun = parseEvidence(null);
const publicLoans = parseLoanEvidence({ ...withoutNote, network: "testnet" });

describe("main link", () => {
  it("shows the best proof that exists and never counts a local file as public", () => {
    expect(proofLink(none, noRun).href).toBe("/security#measured");
    expect(proofLink(parseLoanEvidence(local), noRun).href).toBe(
      "/security#measured",
    );
    expect(proofLink(none, parseEvidence(olderRun)).href).toBe("/status#trace");
    expect(proofLink(publicLoans, parseEvidence(olderRun)).href).toBe(
      "/app?loan=frozen",
    );
  });

  it("prefers the try-out page once it exists", () => {
    expect(mainLink(publicLoans, noRun, true)).toEqual({
      href: "/try",
      label: "Freeze a loan yourself",
    });
    expect(mainLink(publicLoans, noRun, false)).toEqual(
      proofLink(publicLoans, noRun),
    );
  });
});
