import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import NotFound from "./NotFound";

const HASH_A = "a".repeat(64);
const RECORDED_TESTNET = {
  network: "testnet",
  loans: {
    A: {
      status: "recorded",
      verified: true,
      cells: {
        startingCollateral: "20 GATED",
        reservedCash: "20 USDC",
        borrowed: "17 USDC",
        exit: "Repayment",
      },
      transactions: [
        { label: "Repay", txHash: HASH_A, kind: "repayment", network: "testnet" },
      ],
      outcomes: { repayment: { status: "completed", txHash: HASH_A } },
    },
    B: { status: "pending" },
  },
};

describe("not found page", () => {
  it("explains the missing page and offers real destinations", () => {
    const html = renderToStaticMarkup(<NotFound evidence={null} />);
    expect(html).toContain("Page not found");
    expect(html).toContain('href="/"');
    expect(html).toContain('href="/status"');
    expect(html).toContain("Testnet status");
    expect(html).not.toContain("Recorded run");
    expect(html).toContain('href="/how-it-works"');
    expect(html).toContain('href="/docs"');
    expect(html).toContain('id="content"');
    expect(html).not.toContain("—");
  });

  it("points at the recorded loans once verified testnet loans exist", () => {
    const html = renderToStaticMarkup(
      <NotFound evidence={RECORDED_TESTNET} />,
    );
    expect(html).toContain('href="/status#trace"');
    expect(html).toContain("See the recorded loans");
    expect(html).not.toContain("/app?loan=frozen");
    expect(html).not.toContain('href="/status"');
  });
});
