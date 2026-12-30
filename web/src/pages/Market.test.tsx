import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import Market from "./Market";
import { SellOrBorrow } from "../components/RealAssets";

it("says who the buyer is, what it earns, when it should not and who would use it first", () => {
  const html = renderToStaticMarkup(<Market sandbox={false} />).replace(/<!-- -->/g, "");
  expect(html.indexOf('id="buyer"')).toBeLessThan(html.indexOf('id="holders"'));
  expect(html).toContain("locks 860 USDC behind an 850 USDC loan for 30 days and is paid 4.24 USDC at the start");
  expect(html).toContain("Lending the same cash at 5%, our example rate, earns only 0.71 USDC less.");
  expect(html).toContain("A dealer that does not want the shares should simply lend.");
  expect(html).toContain("No dealer has agreed to them");
  expect(html).toContain("cut-off, 3:30 p.m. in New York, when");
});

it("does not deny the sandbox's public loans once the sandbox is deployed", () => {
  const without = renderToStaticMarkup(<Market sandbox={false} />);
  expect(without).toContain(
    "Our own covered loans have run locally, not yet on a public network.",
  );
  const deployed = renderToStaticMarkup(<Market sandbox />);
  expect(deployed).not.toContain("not yet on a public network");
  expect(deployed).toContain(
    "Our own covered loans have run locally and in our test sandbox, not yet on our main testnet market.",
  );
});


it("links the mainnet take-back replay and the USDY mainnet fork, neither a live loan", () => {
  const plain = renderToStaticMarkup(<Market sandbox={false} />).replace(/<!-- -->/g, "");
  expect(plain).toContain("docs/replay.md in the repository");
  expect(plain).toContain("docs/asset-no-approval.md in the repository");
  expect(plain).toContain("as a hypothetical loan, not a live loan.");
  expect(plain).toContain(
    "tests opening and repaying loans that need no issuer approval and simulates freezing shares and taking them back, against the real USDY contract on a copy of mainnet state, with nothing sent to mainnet.",
  );
  const globals = globalThis as unknown as Record<string, unknown>;
  const had = Object.prototype.hasOwnProperty.call(globals, "__SITE_REPO_URL__");
  const previous = globals.__SITE_REPO_URL__;
  globals.__SITE_REPO_URL__ = "https://github.com/example/perihelion/";
  try {
    const html = renderToStaticMarkup(<Market sandbox={false} />).replace(/<!-- -->/g, "");
    expect(html).toContain(
      'href="https://github.com/example/perihelion/blob/HEAD/docs/replay.md"',
    );
    expect(html).toContain(
      'href="https://github.com/example/perihelion/blob/HEAD/docs/asset-no-approval.md"',
    );
  } finally {
    if (had) globals.__SITE_REPO_URL__ = previous;
    else delete globals.__SITE_REPO_URL__;
  }
});

it("starts the sell-or-borrow form on a holder who cannot sell, so the first answer is the loan", () => {
  const html = renderToStaticMarkup(<SellOrBorrow />).replace(/<!-- -->/g, "");
  expect(html).not.toMatch(/type="checkbox"[^>]*checked/);
  expect(html).not.toContain("Percent lost by selling today");
  expect(html).toContain("On cost alone, a loan comes out ahead.");
  expect(html).toContain("You cannot sell. Borrowing costs about");
  expect(html).not.toContain("Sell. It costs less than this loan.");
});
